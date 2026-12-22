/**
 * Google CC Briefing Agent
 * GmailService.js — Extraction des e-mails non lus, déduplication pré-IA, nettoyage des corps
 * et détection du compte de destination (Principal, Compte Pro, Ancien Perso).
 * Lecture seule : aucun e-mail n'est marqué comme lu, archivé ou supprimé.
 *
 * @author Kouroufia
 * @version 3.0.0
 */

const GmailService = (() => {
  /** Expéditeurs promotionnels regroupés en une seule entrée par campagne. */
  const PROMO_GROUPS = Object.freeze(['aprizo', 'asos', 'twistshake']);

  /**
   * Compte de destination d'un message d'après ses destinataires (To / Cc).
   * Les comptes secondaires sont prioritaires (un transfert garde l'adresse d'origine).
   *
   * @param {GoogleAppsScript.Gmail.GmailMessage} msg
   * @returns {Object} Entrée de Config.KNOWN_ACCOUNTS (compte principal par défaut).
   */
  const detectAccount = (msg) => {
    const accounts = Config.KNOWN_ACCOUNTS;
    const mainAccount = accounts.find((a) => a.type === 'main') || accounts[0];
    let recipients = '';
    try {
      recipients = `${msg.getTo() || ''} ${msg.getCc() || ''}`.toLowerCase();
    } catch {
      return mainAccount;
    }
    return (
      accounts.find((a) => a.type !== 'main' && recipients.includes(a.email.toLowerCase())) ||
      mainAccount
    );
  };

  /** Chemins d'URL typiques d'une offre d'emploi (LinkedIn, Indeed, Jobup, Meteojob, HelloWork, Apec, Michael Page…). */
  const JOB_LINK_PATTERN = /\/job\/|\/jobs?\/view\/|\/viewjob|\/jobs\/\d{5,}|\/emplois?\/|\/offres?[-_/]|\/offre-d-emploi|\/job-detail|\/stellen|\/stelle\/|\/vacanc|\/annonce|jobup\.ch\/[a-z]{2}\/|\/detail\//i;
  const MAX_JOB_LINKS_PER_EMAIL = 15;
  /** Boutons qui mènent à l'offre sans en donner l'intitulé (« Voir l'emploi », « Postuler »…). */
  const GENERIC_LINK_TEXT = /^(?:voir l['’](?:emploi|offre|annonce)|voir (?:le poste|l['’]offre d['’]emploi)|en savoir plus|postuler(?: maintenant)?|candidater|je postule|view job|apply(?: now)?|d[ée]tails?)$/i;

  /**
   * Liens d'offres d'emploi d'un e-mail HTML : texte du lien (intitulé) + adresse.
   * Les liens de suivi (Indeed…) sont déballés pour retrouver l'adresse de l'offre,
   * et les liens LinkedIn sont nettoyés de leurs paramètres de suivi.
   * Quand le même lien apparaît deux fois (« Voir l'emploi » puis l'intitulé), l'intitulé est gardé.
   *
   * @param {string} html
   * @param {number} [max] - Nombre maximal de liens gardés.
   * @returns {Array<{text: string, url: string}>}
   */
  const extractJobLinks = (html, max = MAX_JOB_LINKS_PER_EMAIL) => {
    const links = [];
    const byKey = new Map();
    for (const m of String(html || '').matchAll(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      let url = Utils.unwrapTrackingUrl(Utils.decodeHtmlEntities(m[1]).trim());
      const text = Utils.stripMarkup(m[2]).replace(/\s+/g, ' ').trim();
      const tracker = Utils.isClickTracker(url);
      if (!/^https?:\/\//i.test(url) || !(tracker || JOB_LINK_PATTERN.test(url))) continue;
      // Un compteur de clics ne dit pas où il mène : seul un lien qui porte l'intitulé de l'offre est utile.
      if (tracker && GENERIC_LINK_TEXT.test(text)) continue;
      // Boutons du site (« Voir ma candidature », « Vers le profil ») : ce ne sont pas des offres.
      if (/\/(?:application|inscription|compte|connexion|login|profil)\//i.test(url.split('?')[0]) || /voir ma candidature|vers le profil|toutes les recommandations|afficher (?:toutes )?les offres/i.test(text)) continue;
      if (text.length < 6 || text.length > 160 || /désabonn|unsubscribe|voir toutes|see all|paramètres|settings|afficher plus/i.test(text)) continue;
      const linkedIn = url.match(/linkedin\.com\/(?:comm\/)?jobs\/view\/(\d+)/i);
      if (linkedIn) url = `https://www.linkedin.com/jobs/view/${linkedIn[1]}`;
      const key = tracker || /indeed\./i.test(url) ? url : url.split('?')[0];
      const known = byKey.get(key);
      if (known) {
        if (GENERIC_LINK_TEXT.test(known.text) && !GENERIC_LINK_TEXT.test(text)) known.text = text;
        continue;
      }
      if (links.length >= max) continue;
      const link = { text, url };
      byKey.set(key, link);
      links.push(link);
    }
    return links;
  };

  /**
   * Adresse e-mail de l'expéditeur (ex. "news@twistshake.com").
   * @param {string} fromRaw
   * @returns {string}
   */
  const senderAddress = (fromRaw) => {
    const m = String(fromRaw || '').match(/<([^>]+@[^>]+)>/) || String(fromRaw || '').match(/([\w.+-]+@[\w.-]+\.[a-z]{2,})/i);
    return m ? m[1].toLowerCase() : '';
  };


  /**
   * Objet d'un e-mail de position envoyé par l'utilisateur, ex. « Position : Genève ».
   * Ces e-mails servent uniquement à régler la ville de la météo : ils ne sont pas résumés.
   */
  const POSITION_SUBJECT = /^\s*(?:ma\s+)?position\s*(?:[:：-]\s*|\s+)([^:\s].{1,39}?)\s*[.!]*\s*$/i;

  /** Durée de validité d'une position déclarée (jours). */
  const POSITION_MAX_AGE_DAYS = 14; // un déplacement dure rarement plus longtemps ; ensuite, retour à la ville par défaut

  /**
   * Dernière position déclarée par l'utilisateur : e-mail dont l'objet est « Position : Ville »,
   * envoyé depuis l'un de ses comptes (Config.KNOWN_ACCOUNTS). Lecture seule, non bloquant.
   *
   * @returns {{city: string, date: Date}|null}
   */
  const findDeclaredPosition = () => {
    try {
      const own = Config.KNOWN_ACCOUNTS.map((a) => a.email.toLowerCase());
      const threads = GmailApp.search(`subject:position newer_than:${POSITION_MAX_AGE_DAYS}d -in:trash -in:spam`, 0, 15) || [];
      if (threads.length === 0) return null;
      let best = null;
      for (const messages of GmailApp.getMessagesForThreads(threads)) {
        for (const msg of messages || []) {
          const match = String(msg.getSubject() || '').match(POSITION_SUBJECT);
          if (!match || !own.includes(senderAddress(msg.getFrom()))) continue;
          const date = msg.getDate();
          if (!best || date.getTime() > best.date.getTime()) {
            // Code postal retiré (« Evreux 27000 » ou « 27000 Evreux » -> « Evreux »).
            const city = Utils.sanitizeText(match[1]).replace(/\b\d{4,5}\b/g, ' ').replace(/\s{2,}/g, ' ').replace(/^[\s,-]+|[\s,-]+$/g, '');
            if (/\p{L}{2,}/u.test(city)) best = { city, date };
          }
        }
      }
      if (best) console.log(`Position déclarée : ${best.city} (${best.date.toISOString()}).`);
      return best && best.city.length >= 2 ? best : null;
    } catch (error) {
      console.warn(`Position déclarée illisible : ${error.message}`);
      return null;
    }
  };

  /**
   * Objet d'un e-mail de suivi envoyé par l'utilisateur, ex. « Suivi : Huissier ».
   * Le texte du mail donne des nouvelles du dossier (virement fait, appel passé…) : il n'est pas résumé
   * comme un e-mail reçu, il met à jour le dossier urgent correspondant.
   */
  const FOLLOW_UP_SUBJECT = /^\s*suivi\s*(?:[:：-]\s*|\s+)([^:\s].{0,59}?)\s*[.!]*\s*$/i;

  /** Ancienneté maximale d'une note de suivi prise en compte (jours). */
  const FOLLOW_UP_MAX_AGE_DAYS = 120;
  /** Longueur maximale d'une note de suivi. */
  const FOLLOW_UP_MAX_CHARS = 600;

  /**
   * Texte utile d'une note : sans la signature (« -- », « Envoyé de mon iPhone ») ni un message cité.
   * @param {string} body
   * @returns {string}
   */
  const cleanNoteBody = (body) => {
    const lines = [];
    for (const line of String(body || '').replace(/\r\n?/g, '\n').split('\n')) {
      if (/^\s*(?:--\s*$|>|envoy[ée] (?:de|depuis) mon|sent from my|le .{4,80} a [ée]crit\s*:|on .{4,80} wrote\s*:)/i.test(line)) break;
      lines.push(line);
    }
    const text = Utils.sanitizeText(lines.join(' ').replace(/\s+/g, ' ')).trim();
    return text.length > FOLLOW_UP_MAX_CHARS ? `${text.slice(0, FOLLOW_UP_MAX_CHARS)}…` : text;
  };

  /**
   * Notes de suivi des dossiers : e-mails « Suivi : Dossier » envoyés depuis l'un des comptes de
   * l'utilisateur, du plus ancien au plus récent. Lecture seule, non bloquant.
   *
   * @returns {Array<{id: string, dossier: string, note: string, date: Date}>}
   */
  const findFollowUpNotes = () => {
    try {
      const own = Config.KNOWN_ACCOUNTS.map((a) => a.email.toLowerCase());
      const threads = GmailApp.search(`subject:suivi newer_than:${FOLLOW_UP_MAX_AGE_DAYS}d -in:trash -in:spam`, 0, 40) || [];
      const notes = [];
      const seen = new Set();
      for (const messages of threads.length ? GmailApp.getMessagesForThreads(threads) : []) {
        for (const msg of messages || []) {
          const match = String(msg.getSubject() || '').match(FOLLOW_UP_SUBJECT);
          if (!match || seen.has(msg.getId()) || !own.includes(senderAddress(msg.getFrom()))) continue;
          let body = '';
          try {
            body = msg.getPlainBody() || '';
          } catch {}
          const note = cleanNoteBody(body);
          if (note.length < 3) continue;
          seen.add(msg.getId());
          notes.push({ id: msg.getId(), dossier: Utils.sanitizeText(match[1]), note, date: msg.getDate() });
        }
      }
      notes.sort((a, b) => a.date.getTime() - b.date.getTime());
      if (notes.length > 0) console.log(`Notes de suivi : ${notes.length} trouvée(s).`);
      return notes;
    } catch (error) {
      console.warn(`Notes de suivi illisibles : ${error.message}`);
      return [];
    }
  };

  /**
   * Objet d'une consigne envoyée par l'utilisateur à son assistant, ex. « Consigne : ne plus me montrer Vinted ».
   * Une consigne reste active tant que le mail existe (moins d'un an) : pour l'annuler, on supprime le mail.
   */
  const INSTRUCTION_SUBJECT = /^\s*consignes?\s*(?:[:：-]\s*|\s+)(.{1,120}?)\s*$/i;
  const INSTRUCTION_MAX_AGE_DAYS = 365;
  const INSTRUCTION_MAX = 15;

  /** Mails produits par l'assistant lui-même : jamais résumés comme des e-mails reçus. */
  const OWN_REPORT_SUBJECT = /agenda quotidien|Mon Briefing Quotidien|Mon Débriefing du soir|^\s*Rappel\s*:\s*échéance|^\s*\[Diagnostic\]|^\s*Offre à saisir\s*:/i;

  /**
   * Consignes actives : e-mails « Consigne : … » envoyés depuis l'un des comptes de l'utilisateur,
   * du plus ancien au plus récent. Lecture seule, non bloquant, lu une seule fois par exécution.
   *
   * @returns {Array<{id: string, title: string, text: string, date: Date}>}
   */
  let instructionsCache = null;
  const findInstructions = () => {
    if (instructionsCache) return instructionsCache;
    try {
      const own = Config.KNOWN_ACCOUNTS.map((a) => a.email.toLowerCase());
      const threads = GmailApp.search(`subject:consigne newer_than:${INSTRUCTION_MAX_AGE_DAYS}d -in:trash -in:spam`, 0, 30) || [];
      const list = [];
      const seen = new Set();
      for (const messages of threads.length ? GmailApp.getMessagesForThreads(threads) : []) {
        for (const msg of messages || []) {
          const match = String(msg.getSubject() || '').match(INSTRUCTION_SUBJECT);
          if (!match || seen.has(msg.getId()) || !own.includes(senderAddress(msg.getFrom()))) continue;
          seen.add(msg.getId());
          let body = '';
          try {
            body = msg.getPlainBody() || '';
          } catch {}
          list.push({ id: msg.getId(), title: Utils.sanitizeText(match[1]), text: cleanNoteBody(body), date: msg.getDate() });
        }
      }
      list.sort((a, b) => a.date.getTime() - b.date.getTime());
      instructionsCache = list.slice(-INSTRUCTION_MAX);
      if (list.length > 0) console.log(`Consignes : ${list.length} active(s).`);
    } catch (error) {
      console.warn(`Consignes illisibles : ${error.message}`);
      instructionsCache = [];
    }
    return instructionsCache;
  };

  /**
   * Organisme d'une adresse : domaine sans sous-domaine technique
   * (« cio35236.qonto.com » -> « qonto.com », « dgfip.finances.gouv.fr » -> « finances.gouv.fr »).
   * @param {string} address
   * @returns {string}
   */
  const organisationOf = (address) => {
    const domain = String(address || '').split('@')[1] || String(address || '');
    const parts = domain.toLowerCase().split('.').filter(Boolean);
    if (parts.length <= 2) return parts.join('.');
    const keep = /^(?:gouv|co|com|org|net|ac|asso)$/.test(parts[parts.length - 2]) ? 3 : 2;
    return parts.slice(-keep).join('.');
  };

  /** Nombre de mails récents d'un dossier transmis à l'analyse IA. */
  const URGENT_CONTEXT_MESSAGES = 8;
  /** Longueur maximale du texte de chaque mail transmis à l'analyse IA. */
  const URGENT_CONTEXT_BODY_CHARS = 1500;
  /** Vos propres mails sont lus plus loin : le montant ou le délai que vous proposez est souvent à la fin. */
  const URGENT_OWN_BODY_CHARS = 3000;
  /** PDF joints transmis à l'analyse IA (les plus récents), et taille maximale de chacun. */
  const URGENT_MAX_PDFS = 2;
  const URGENT_MAX_PDF_BYTES = 3 * 1024 * 1024;

  /**
   * Contenu d'un dossier pour l'analyse IA : derniers mails (texte abrégé) et PDF joints les plus récents
   * (les lettres d'huissier ou des impôts ne sont souvent que dans le PDF).
   *
   * @param {Array<GoogleAppsScript.Gmail.GmailMessage>} chronological - Mails du dossier, du plus ancien au plus récent.
   * @param {Array<string>} own - Adresses de l'utilisateur.
   * @returns {{messages: Array<Object>, pdfs: Array<{name: string, date: string, data: string}>, addresses: Array<string>}}
   */
  const buildUrgentContext = (chronological, own) => {
    const tz = Config.DEFAULTS.TIMEZONE;
    const recent = chronological.slice(-URGENT_CONTEXT_MESSAGES);
    const messages = recent.map((m) => {
      let body = '';
      try {
        body = m.getPlainBody() || '';
      } catch {}
      body = Utils.sanitizeText(body.replace(/\s+/g, ' '));
      const mine = own.includes(senderAddress(m.getFrom()));
      const maxChars = mine ? URGENT_OWN_BODY_CHARS : URGENT_CONTEXT_BODY_CHARS;
      let attachments = [];
      try {
        attachments = m.getAttachments({ includeInlineImages: false }).map((a) => a.getName());
      } catch {}
      // Coordonnées lues dans TOUT le mail (la signature, souvent en bas, dépasse le texte abrégé).
      const emailsInBody = [...new Set((body.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi) || []).map((e) => e.toLowerCase()))]
        .filter((e) => !own.includes(e))
        .slice(0, 5);
      return {
        date: Utilities.formatDate(m.getDate(), tz, 'dd/MM/yyyy'),
        de: mine ? 'Vous (Kouroufia)' : Utils.cleanSenderName(m.getFrom()),
        objet: Utils.sanitizeText(m.getSubject() || ''),
        texte: body.length > maxChars ? `${body.slice(0, maxChars)}…` : body,
        telephonesDuMail: Utils.findPhones(body).slice(0, 5),
        emailsDuMail: emailsInBody,
        piecesJointes: attachments
      };
    });

    // Adresses où une réponse humaine est possible (expéditeur ou « Répondre à »), hors robots « noreply ».
    const addresses = [];
    for (const m of chronological.slice().reverse()) {
      let replyTo = '';
      try {
        replyTo = m.getReplyTo() || '';
      } catch {}
      for (const raw of [replyTo, m.getFrom()]) {
        const address = senderAddress(raw);
        if (!address || own.includes(address) || addresses.includes(address)) continue;
        if (/(?:no-?reply|ne-?pas-?repondre|donotreply|notification|mailer-daemon)/i.test(address)) continue;
        addresses.push(address);
      }
      if (addresses.length >= 4) break;
    }

    const pdfs = [];
    for (const m of chronological.slice().reverse()) {
      if (pdfs.length >= URGENT_MAX_PDFS) break;
      let attachments = [];
      try {
        attachments = m.getAttachments({ includeInlineImages: false });
      } catch {}
      for (const a of attachments) {
        if (pdfs.length >= URGENT_MAX_PDFS) break;
        if (!/pdf/i.test(a.getContentType()) || a.getSize() > URGENT_MAX_PDF_BYTES) continue;
        pdfs.push({
          name: a.getName(),
          date: Utilities.formatDate(m.getDate(), tz, 'dd/MM/yyyy'),
          data: Utilities.base64Encode(a.getBytes())
        });
      }
    }
    return { messages, pdfs, addresses };
  };

  /** Objet d'un mail qui prouve qu'une étape est faite : paiement reçu, confirmation, accusé de réception. */
  const PROOF_PATTERN = /paiement|pay[ée]|r[èe]glement|virement|re[çc]u|quittance|confirm|accus[ée] de r[ée]ception|bien enregistr|attestation|valid[ée]|rembours|transaction|sold[ée]/i;
  /** Mails de banque récents qui parlent d'un virement ou d'un paiement envoyé. */
  const BANK_PROOF_QUERY = 'newer_than:14d (from:revolut.com OR from:societegenerale.fr OR from:paypal.fr OR from:paypal.com OR from:wise.com OR from:boursobank.com OR from:qonto.com OR from:lydia-app.com) (virement OR paiement OR envoyé OR transfert)';
  /** Mots trop courants pour reconnaître un organisme dans un relevé bancaire. */
  const GENERIC_NAME_WORDS = /^(?:votre|notre|madame|monsieur|message|messages|information|informations|cabinet|service|services|client|clients|france|groupe|contact|noreply|notification|notifications|banque|huissier|huissiers|justice|recouvrement|avocat|avocats|commissaire|support|compte|equipe|bonjour|direction|centre|public|publique|national|nationale|agence|etude|etudes|office|societe)$/;
  const LINK_MAX_PER_FILE = 3;
  /** Mails de fin de dossier (compte clôturé, contrat résilié…) : cherchés plus loin, et comptés à part. */
  const CLOSURE_MAX_PER_FILE = 2;
  const CLOSURE_WINDOW_DAYS = 180;
  const CLOSURE_QUERY = '(clôture OR clôturé OR clôturée OR cloture OR fermeture OR fermé OR résiliation OR résilié OR mainlevée OR annulation OR annulé OR soldé OR dégrèvement)';
  /** Mêmes mots, sur un objet sans accents. */
  const CLOSURE_SUBJECT = /clotur|\bferme(?:e|ture)?\b|resili|mainlevee|annul|\bsoldee?\b|degrevement/;
  /** Fin CONFIRMÉE (« Votre compte … est clôturé »), et non annoncée (« sera clôturé », « demande de clôture »). */
  const CLOSURE_CONFIRMED = /\b(?:compte|contrat|abonnement)\b.{0,80}\b(?:est|a ete)\s+(?:(?:bien|desormais|maintenant|definitivement)\s+)*(?:cloture|ferme|resilie)\b/;
  const CLOSURE_NOT_YET = /\b(?:si|lorsque|quand|avant que|pas)\b/;
  /** Une somme est encore réclamée : la fin du compte ne suffit pas à dire que tout est terminé. */
  const CLAIM_PATTERN = /relance|impaye|mise en demeure|regularis|recouvrement|dernier rappel|reste(?:nt)? du|solde (?:debiteur|insuffisant|negatif)|\bfrais\b.{0,30}\bdus?\b|\bsont dus\b|ajoutez de l.argent/;
  /** Dette envers un AUTRE organisme, signalée par la banque : la clôture du compte ne l'efface pas. */
  const THIRD_PARTY_CLAIM = /\bsaisie\b|tiers detenteur/;
  /** Messageries personnelles : le domaine ne désigne pas un organisme. */
  const WEBMAIL_DOMAINS = /^(?:gmail|googlemail|outlook|hotmail|live|msn|yahoo|icloud|me|orange|wanadoo|free|sfr|laposte|gmx|bluewin|proton|protonmail)\./;

  const plainText = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

  /** Mots distinctifs d'un organisme (nom de l'expéditeur et domaine), pour le retrouver dans un mail de banque. */
  const nameTokens = (entry) => {
    const base = /\./.test(entry.key) ? entry.key.split('.')[0] : '';
    return [...new Set(plainText(`${entry.sender} ${base}`).split(/[^a-z0-9]+/))]
      .filter((w) => w.length >= 5 && !GENERIC_NAME_WORDS.test(w));
  };

  /**
   * Rattache aux dossiers les mails qui prouvent qu'une étape est faite, même hors libellé :
   * 1) fin du dossier annoncée par l'organisme (compte clôturé, contrat résilié…), jusqu'à 180 jours ;
   * 2) confirmation ou reçu venus du même organisme, depuis le dernier mail rangé (21 jours au moins) ;
   * 3) mail de banque (virement, paiement) qui cite le nom de l'organisme.
   * Sans le point 1, un dossier restait « Urgent » sur la foi de vieilles relances alors que le compte
   * était fermé.
   * Le dossier change alors d'empreinte : l'IA le relit et le met à jour (« réglé », prochaine étape…).
   *
   * @param {Map<string, Object>} byOrganisation Dossiers en cours (modifiés sur place).
   * @param {Set<string>} knownThreadIds Fils déjà rattachés (libellé), jamais ajoutés deux fois.
   */
  const linkProofMails = (byOrganisation, knownThreadIds) => {
    let bank = null;
    const bankMails = () => {
      if (bank) return bank;
      try {
        const threads = GmailApp.search(BANK_PROOF_QUERY, 0, 15);
        bank = GmailApp.getMessagesForThreads(threads).map((msgs, i) => ({
          thread: threads[i],
          msgs,
          text: plainText(msgs.map((m) => `${m.getSubject()} ${m.getPlainBody().slice(0, 1500)}`).join(' '))
        }));
      } catch (error) {
        console.warn(`Dossiers urgents : mails de banque illisibles — ${error.message}`);
        bank = [];
      }
      return bank;
    };
    byOrganisation.forEach((entry) => {
      let linked = 0;
      // Repère fixe : date du dernier mail rangé par le libellé (avant tout rattachement).
      const labelledAt = entry.lastDate ? entry.lastDate.getTime() : Date.now();
      const add = (thread, msgs, max) => {
        if (linked >= (max || LINK_MAX_PER_FILE) || knownThreadIds.has(thread.getId())) return;
        knownThreadIds.add(thread.getId());
        msgs.forEach((m) => entry.messages.push(m));
        entry.count += 1;
        entry.linkedProofs = (entry.linkedProofs || 0) + 1;
        linked++;
        const d = thread.getLastMessageDate();
        if (d && (!entry.lastDate || d.getTime() > entry.lastDate.getTime())) {
          // « Détails du dernier mail » doit ouvrir ce mail-là, pas l'ancienne relance.
          entry.lastDate = d;
          entry.threadId = thread.getId();
          entry.subject = Utils.sanitizeText(thread.getFirstMessageSubject() || entry.subject);
        }
      };
      if (/\./.test(entry.key) && !WEBMAIL_DOMAINS.test(entry.key)) {
        try {
          const closures = GmailApp.search(`from:${entry.key} newer_than:${CLOSURE_WINDOW_DAYS}d subject:${CLOSURE_QUERY}`, 0, 6)
            .filter((t) => !knownThreadIds.has(t.getId()) && CLOSURE_SUBJECT.test(plainText(t.getFirstMessageSubject())))
            .slice(0, CLOSURE_MAX_PER_FILE);
          if (closures.length > 0) GmailApp.getMessagesForThreads(closures).forEach((msgs, i) => add(closures[i], msgs, CLOSURE_MAX_PER_FILE));
        } catch (error) {
          console.warn(`Dossiers urgents : recherche d'une clôture de ${entry.key} impossible — ${error.message}`);
        }
        linked = 0; // les mails de clôture ne prennent pas la place des preuves de paiement
        try {
          // Une preuve reste valable tant qu'aucun mail plus récent n'est rangé dans le dossier.
          const days = Math.min(CLOSURE_WINDOW_DAYS, Math.max(21, Math.ceil((Date.now() - labelledAt) / 86400000) + 1));
          const threads = GmailApp.search(`from:${entry.key} newer_than:${days}d`, 0, 15)
            .filter((t) => !knownThreadIds.has(t.getId()) && PROOF_PATTERN.test(t.getFirstMessageSubject() || ''));
          if (threads.length > 0) GmailApp.getMessagesForThreads(threads).forEach((msgs, i) => add(threads[i], msgs));
        } catch (error) {
          console.warn(`Dossiers urgents : recherche des confirmations de ${entry.key} impossible — ${error.message}`);
        }
      }
      const names = nameTokens(entry);
      if (names.length === 0) return;
      bankMails().forEach((b) => {
        if (names.some((n) => new RegExp(`(^|[^a-z0-9])${n}([^a-z0-9]|$)`).test(b.text))) add(b.thread, b.msgs);
      });
    });
  };

  /** Nouveaux mails de l'organisme rangés hors du libellé « Urgent » : les plus récents seulement. */
  const FOLLOWING_MAX_PER_FILE = 4;
  /** Courrier qui fait avancer un dossier. Tri fait par la recherche Gmail : ouvrir chaque mail prenait plus de 2 minutes. */
  const SERIOUS_QUERY = '{régularisation régulariser régularisez "mise en demeure" "travail dissimulé" "travail illégal" pénalité pénalités majoration majorations sanction sanctions poursuites contentieux saisie huissier "commissaire de justice" "à votre demande"}';
  /** Mails automatiques sans rapport avec le fond du dossier. */
  const ROUTINE_SUBJECT = /mot de passe|webinaire|newsletter|lettre d.info|adresse e-?mail|code de (?:verification|securite|connexion)/;
  /** Autres organismes citant le même numéro de dossier (ex. le créancier qui écrit à l'huissier). */
  const SAME_REFERENCE_MAX = 2;
  /** Accusation ou sommation : à traiter avant tout le reste. */
  const GRAVE_QUERY = '{"travail dissimulé" "travail illégal" "mise en demeure"}';
  const GRAVE_WINDOW_DAYS = 60;

  /**
   * Numéros de dossier ou de compte écrits dans les 2 mails les plus récents (10 chiffres ou plus, zéros de tête ignorés).
   * Exclus : SIREN (9) et SIRET (14), communs à toutes les affaires de l'utilisateur, et les téléphones.
   */
  const fileReferences = (messages) => {
    const found = new Set();
    const latest = messages.slice().sort((a, b) => b.getDate().getTime() - a.getDate().getTime()).slice(0, 2); // ouvrir un mail est lent
    latest.forEach((m) => {
      let body = '';
      try {
        body = m.getPlainBody() || '';
      } catch {}
      (`${m.getSubject() || ''} ${body}`.match(/(?<![\d+./])\d{10,20}(?![\d/])/g) || []).forEach((raw) => {
        if (/^0[1-9]\d{8}$/.test(raw)) return; // téléphone
        const n = raw.replace(/^0+/, '');
        if (n.length >= 10 && n.length !== 14) found.add(n);
      });
    });
    return [...found].slice(-3);
  };

  /**
   * Rattache aux dossiers les courriers importants arrivés APRÈS le dernier mail rangé, même hors libellé :
   * 1) mails du même organisme (demande de régularisation, réponse à votre demande…) ;
   * 2) mails d'un autre organisme qui citent le même numéro de dossier.
   * Sans eux, un courrier de contrôle rangé ailleurs restait invisible dans le dossier de l'organisme.
   *
   * @param {Map<string, Object>} byOrganisation Dossiers en cours (modifiés sur place).
   * @param {Set<string>} knownThreadIds Fils déjà rattachés à un dossier.
   * @param {Array<string>} own Adresses de l'utilisateur.
   */
  const linkFollowingMails = (byOrganisation, knownThreadIds, own) => {
    byOrganisation.forEach((entry) => {
      const since = entry.lastDate.getTime();
      const days = Math.min(CLOSURE_WINDOW_DAYS, Math.ceil((Date.now() - since) / 86400000) + 1);
      const select = (threads, accept, max) => {
        const fresh = threads.filter((t) => t.getLastMessageDate().getTime() > since && !ROUTINE_SUBJECT.test(plainText(t.getFirstMessageSubject())));
        if (fresh.length === 0) return [];
        return GmailApp.getMessagesForThreads(fresh).map((msgs, i) => ({ thread: fresh[i], msgs })).filter((x) => !accept || accept(x.msgs)).slice(0, max);
      };
      // Numéros lus avant tout ajout : ceux des mails rangés dans « Urgent » seulement.
      const external = entry.messages.filter((m) => !own.includes(senderAddress(m.getFrom())));
      const references = fileReferences(external);
      // Service public ou messagerie personnelle : seulement les adresses exactes du dossier (un même domaine y sert
      // à des bureaux, et à des affaires, différents).
      const shared = !/\./.test(entry.key) || /(?:^|\.)gouv\.fr$/.test(entry.key) || WEBMAIL_DOMAINS.test(entry.key);
      const senders = shared ? [...new Set(external.map((m) => senderAddress(m.getFrom())).filter(Boolean))].slice(0, 5) : [entry.key];
      if (senders.length > 0) {
        const from = senders.length === 1 ? `from:${senders[0]}` : `from:(${senders.join(' OR ')})`;
        try {
          const threads = GmailApp.search(`${from} newer_than:${days}d ${SERIOUS_QUERY}`, 0, 10).filter((t) => !knownThreadIds.has(t.getId()));
          select(threads, null, FOLLOWING_MAX_PER_FILE).forEach(({ thread, msgs }) => {
            knownThreadIds.add(thread.getId());
            msgs.forEach((m) => entry.messages.push(m));
            entry.count += 1;
            if (thread.isUnread()) entry.unread += 1;
            const d = thread.getLastMessageDate();
            if (d.getTime() > entry.lastDate.getTime()) {
              entry.lastDate = d;
              entry.threadId = thread.getId();
              entry.subject = Utils.sanitizeText(thread.getFirstMessageSubject() || entry.subject);
            }
          });
          const grave = GmailApp.search(`${from} newer_than:${GRAVE_WINDOW_DAYS}d ${GRAVE_QUERY}`, 0, 1);
          if (grave.length > 0) entry.graveMail = GmailApp.getMessagesForThreads(grave)[0].filter((m) => !own.includes(senderAddress(m.getFrom()))).pop() || null;
        } catch (error) {
          console.warn(`Dossiers urgents : nouveaux mails de ${entry.key} illisibles — ${error.message}`);
        }
      }
      if (references.length === 0) return;
      try {
        const threads = GmailApp.search(`newer_than:${days}d -from:me {${references.map((r) => `"${r}"`).join(' ')}}`, 0, 10);
        const fromOthers = (msgs) => msgs.every((m) => {
          const a = senderAddress(m.getFrom());
          return !own.includes(a) && organisationOf(a) !== entry.key;
        });
        // Contexte seulement : « dernier mail » et le nombre de mails restent ceux de l'organisme du dossier.
        select(threads, fromOthers, SAME_REFERENCE_MAX).forEach(({ msgs }) => msgs.forEach((m) => entry.messages.push(m)));
      } catch (error) {
        console.warn(`Dossiers urgents : recherche par numéro de dossier (${entry.key}) impossible — ${error.message}`);
      }
    });
  };

  /**
   * Courrier grave récent resté sans réponse de votre part. Contrôle fait par le programme, sans l'IA.
   * @returns {{time: number, date: string, sender: string, subject: string}|null}
   */
  const describeGraveMail = (m, chronological, own) => {
    if (!m) return null;
    const time = m.getDate().getTime();
    if (chronological.some((x) => x.getDate().getTime() > time && own.includes(senderAddress(x.getFrom())))) return null; // vous avez écrit depuis
    return {
      time,
      date: Utilities.formatDate(m.getDate(), Config.DEFAULTS.TIMEZONE, 'dd/MM/yyyy'),
      sender: Utils.cleanSenderName(m.getFrom()),
      subject: Utils.sanitizeText(m.getSubject() || '')
    };
  };

  /** Mails envoyés rattachés à un dossier : les plus récents seulement. */
  const SENT_MAX_PER_FILE = 3;
  const NO_HUMAN_ADDRESS = /no-?reply|ne-?pas-?repondre|donotreply|notification|mailer-daemon/i;

  /**
   * Rattache aux dossiers les mails que VOUS avez envoyés à l'organisme dans une nouvelle conversation.
   * Sans eux, l'assistant pouvait préparer un brouillon contraire à ce que vous veniez d'écrire.
   *
   * Organisme privé : tout son domaine. Service public ou messagerie personnelle : seulement les adresses
   * exactes déjà présentes dans le dossier (un même domaine y sert à des bureaux, et à des affaires, différents).
   *
   * @param {Map<string, Object>} byOrganisation Dossiers en cours (modifiés sur place).
   * @param {Set<string>} knownThreadIds Fils déjà rattachés.
   * @param {Array<string>} own Adresses de l'utilisateur.
   */
  const linkSentMails = (byOrganisation, knownThreadIds, own) => {
    byOrganisation.forEach((entry) => {
      try {
        const shared = !/\./.test(entry.key) || /(?:^|\.)gouv\.fr$/.test(entry.key) || WEBMAIL_DOMAINS.test(entry.key);
        const senders = entry.messages.map((m) => senderAddress(m.getFrom())).filter((a) => a && !own.includes(a) && !NO_HUMAN_ADDRESS.test(a));
        const targets = shared ? [...new Set(senders)].slice(0, 5) : [entry.key];
        if (targets.length === 0) return;
        const first = Math.min(...entry.messages.map((m) => m.getDate().getTime()));
        const days = Math.min(CLOSURE_WINDOW_DAYS, Math.ceil((Date.now() - first) / 86400000) + 1);
        const recipients = targets.map((t) => `to:${t} cc:${t}`).join(' ');
        // « Envoyés » de Gmail, ou copie cachée (Cci) d'un mail envoyé depuis un autre de vos comptes (Outlook).
        const fromOwn = own.map((a) => `from:${a}`).join(' ');
        const threads = GmailApp.search(`{in:sent ${fromOwn}} newer_than:${days}d {${recipients}}`, 0, 10).filter((t) => !knownThreadIds.has(t.getId()));
        if (threads.length === 0) return;
        const seen = new Set();
        let linked = 0;
        GmailApp.getMessagesForThreads(threads).forEach((all, i) => {
          if (linked >= SENT_MAX_PER_FILE) return;
          const msgs = all.filter((m) => !m.isDraft());
          if (msgs.length === 0) return;
          // Le même mail envoyé deux fois ne compte qu'une fois.
          const last = msgs[msgs.length - 1];
          const signature = plainText(`${last.getSubject()}|${last.getPlainBody()}`).replace(/\s+/g, ' ');
          knownThreadIds.add(threads[i].getId());
          if (seen.has(signature)) return;
          seen.add(signature);
          msgs.forEach((m) => entry.messages.push(m));
          linked++;
          // « Dernier mail » reste celui de l'organisme : il ne change que s'il vous a répondu dans ce fil.
          const reply = msgs.slice().reverse().find((m) => !own.includes(senderAddress(m.getFrom())));
          if (reply && reply.getDate().getTime() > entry.lastDate.getTime()) {
            entry.lastDate = reply.getDate();
            entry.threadId = threads[i].getId();
            entry.subject = Utils.sanitizeText(reply.getSubject() || entry.subject);
          }
        });
      } catch (error) {
        console.warn(`Dossiers urgents : mails envoyés à ${entry.key} illisibles — ${error.message}`);
      }
    });
  };

  /**
   * Votre dernier mail dans un dossier.
   * @param {Array<GoogleAppsScript.Gmail.GmailMessage>} chronological Du plus ancien au plus récent.
   * @param {Array<string>} own
   * @returns {{time: number, date: string, subject: string, isLast: boolean, text: function(): string}|null}
   */
  const findLastSent = (chronological, own) => {
    for (let i = chronological.length - 1; i >= 0; i--) {
      const m = chronological[i];
      if (!own.includes(senderAddress(m.getFrom()))) continue;
      return {
        time: m.getDate().getTime(),
        date: Utilities.formatDate(m.getDate(), Config.DEFAULTS.TIMEZONE, 'dd/MM/yyyy'),
        subject: Utils.sanitizeText(m.getSubject() || ''),
        isLast: i === chronological.length - 1,
        text: () => {
          try {
            return m.getPlainBody() || '';
          } catch {
            return '';
          }
        }
      };
    }
    return null;
  };

  /**
   * Fin de compte, de contrat ou d'abonnement confirmée par l'organisme et jamais suivie d'une relance.
   * Contrôle fait par le programme lui-même : il ne dépend pas de l'IA.
   *
   * @param {Array<GoogleAppsScript.Gmail.GmailMessage>} chronological Du plus ancien au plus récent.
   * @param {Array<string>} own Adresses de l'utilisateur.
   * @returns {{date: string, subject: string, openClaim: boolean, thirdParty: {date: string, subject: string}|null}|null}
   *   openClaim : une somme avait été réclamée avant, et aucun mail ne la dit payée ou annulée.
   *   thirdParty : saisie signalée dans ce dossier pour le compte d'un autre organisme.
   */
  const findConfirmedClosure = (chronological, own) => {
    for (let i = chronological.length - 1; i >= 0; i--) {
      const m = chronological[i];
      if (own.includes(senderAddress(m.getFrom()))) continue;
      const subject = plainText(m.getSubject());
      const closed = CLOSURE_CONFIRMED.test(subject) && !CLOSURE_NOT_YET.test(subject);
      if (!closed) {
        if (CLAIM_PATTERN.test(subject)) return null; // relance plus récente que la clôture
        continue;
      }
      let body = '';
      try {
        body = plainText(m.getPlainBody()).replace(/\s+/g, ' ');
      } catch {}
      if (CLAIM_PATTERN.test(body)) return null;
      const view = (msg) => ({
        date: Utilities.formatDate(msg.getDate(), Config.DEFAULTS.TIMEZONE, 'dd/MM/yyyy'),
        subject: Utils.sanitizeText(msg.getSubject() || '')
      });
      let openClaim = false;
      let thirdParty = null;
      for (const before of chronological.slice(0, i)) {
        if (own.includes(senderAddress(before.getFrom()))) continue;
        const s = plainText(before.getSubject());
        if (THIRD_PARTY_CLAIM.test(s)) thirdParty = view(before);
        else if (CLAIM_PATTERN.test(s)) openClaim = true;
        else if (/paiement (?:bien )?(?:recu|confirme)|\bsoldee?\b|dette annulee|regularisation confirmee/.test(s)) openClaim = false;
      }
      return Object.assign(view(m), { openClaim, thirdParty });
    }
    return null;
  };

  /**
   * Dossiers urgents en cours : fils rangés sous le libellé Config.DEFAULTS.URGENT_LABEL,
   * regroupés par organisme (huissier, Qonto, Urssaf, impôts…), du plus récent au plus ancien.
   * Lecture seule, non bloquant.
   *
   * @returns {{label: string, total: number, files: Array<Object>, extraCount: number}|null}
   */
  const getUrgentFiles = () => {
    const startedAt = Date.now();
    const labelName = Config.DEFAULTS.URGENT_LABEL;
    try {
      const label = GmailApp.getUserLabelByName(labelName);
      if (!label) {
        console.log(`Dossiers urgents : libellé « ${labelName} » introuvable.`);
        return null;
      }
      const threads = label.getThreads(0, 40) || [];
      if (threads.length === 0) return { label: labelName, total: 0, files: [], extraCount: 0 };

      const own = Config.KNOWN_ACCOUNTS.map((a) => a.email.toLowerCase());
      const allMessages = GmailApp.getMessagesForThreads(threads);
      const byOrganisation = new Map();
      threads.forEach((thread, i) => {
        const messages = allMessages[i] || [];
        if (messages.length === 0) return;
        // Expéditeur = dernier message reçu d'un tiers (pas une de vos réponses).
        const external = messages.slice().reverse().find((m) => !own.includes(senderAddress(m.getFrom()))) || messages[messages.length - 1];
        const address = senderAddress(external.getFrom());
        const key = organisationOf(address) || Utils.cleanSenderName(external.getFrom()).toLowerCase();
        const lastDate = thread.getLastMessageDate();
        const entry = byOrganisation.get(key) || { key, sender: '', count: 0, unread: 0, lastDate: null, subject: '', threadId: '', messages: [] };
        entry.count += 1;
        messages.forEach((m) => entry.messages.push(m));
        // Votre copie Cci non lue ne compte pas comme un nouveau mail de l'organisme.
        if (thread.isUnread() && messages.some((m) => m.isUnread() && !isCopyOfOwnMail(m, own))) entry.unread += 1;
        if (!entry.lastDate || lastDate.getTime() > entry.lastDate.getTime()) {
          entry.lastDate = lastDate;
          entry.sender = Utils.cleanSenderName(external.getFrom()) || key;
          entry.subject = Utils.sanitizeText(thread.getFirstMessageSubject() || '(Sans objet)');
          entry.threadId = thread.getId();
        }
        byOrganisation.set(key, entry);
      });

      // Preuves arrivées hors libellé (paiement reçu, confirmation, virement bancaire).
      const knownThreadIds = new Set(threads.map((t) => t.getId()));
      // Nouveaux courriers importants du même organisme, rangés ailleurs que dans « Urgent ».
      linkFollowingMails(byOrganisation, knownThreadIds, own);
      linkProofMails(byOrganisation, knownThreadIds);
      // Mails que vous avez envoyés dans une nouvelle conversation.
      linkSentMails(byOrganisation, knownThreadIds, own);

      // Ancienneté en jours calendaires (fuseau du script) : « aujourd'hui », « hier », « il y a N jours ».
      const tz = Config.DEFAULTS.TIMEZONE;
      const today = Utils.dayNumber(new Date());
      const ageLabel = (d) => {
        const days = Math.max(0, today - Utils.dayNumber(d));
        return days === 0 ? 'aujourd’hui' : days === 1 ? 'hier' : `il y a ${days} jours`;
      };
      const max = Config.DEFAULTS.MAX_URGENT_FILES;
      const sorted = [...byOrganisation.values()].sort((a, b) => b.lastDate.getTime() - a.lastDate.getTime());
      const files = sorted.slice(0, max).map((e) => {
        const chronological = e.messages.sort((a, b) => a.getDate().getTime() - b.getDate().getTime());
        const newest = chronological[chronological.length - 1];
        return {
          key: e.key,
          sender: e.sender,
          count: e.count,
          unread: e.unread,
          subject: e.subject,
          linkedProofs: e.linkedProofs || 0,
          closure: findConfirmedClosure(chronological, own),
          lastSent: findLastSent(chronological, own),
          grave: describeGraveMail(e.graveMail, chronological, own),
          lastDate: e.lastDate,
          lastDateFormatted: Utilities.formatDate(e.lastDate, tz, 'dd/MM/yyyy'),
          ageLabel: ageLabel(e.lastDate),
          webUrl: Utils.buildEmailDetailsUrl(e.threadId),
          // Empreinte : change dès qu'un nouveau mail arrive dans le dossier (sert à la mémoire d'un jour sur l'autre).
          fingerprint: newest ? `${newest.getId()}|${chronological.length}` : '',
          // Lu seulement si le dossier doit être (ré)analysé : évite de relire mails et PDF chaque matin.
          loadContext: () => buildUrgentContext(chronological, own)
        };
      });
      console.log(`Dossiers urgents : ${threads.length} fil(s), ${sorted.length} organisme(s), lus en ${Math.round((Date.now() - startedAt) / 1000)} s.`);
      return { label: labelName, total: threads.length, files, extraCount: Math.max(0, sorted.length - max) };
    } catch (error) {
      console.warn(`Dossiers urgents illisibles : ${error.message}`);
      return null;
    }
  };

  /**
   * Clé de regroupement d'une campagne (même expéditeur + début d'objet identique).
   * @param {Object} item
   * @returns {string}
   */
  const buildDedupKey = (item) => {
    const senderKey = item.senderName.toLowerCase().replace(/[^a-z0-9]/g, '');
    const domain = Utils.extractSenderDomain(item.from);
    const promo = PROMO_GROUPS.find((p) => domain.includes(p) || senderKey.includes(p));
    if (promo) return `promo::${promo}`;
    // Alertes emploi : plusieurs alertes ont le même objet (« 1 nouvelle offre d'emploi trouvée ») mais pas les mêmes
    // offres. Elles ne sont regroupées que si leur texte est identique ; les offres en double sont triées plus loin.
    if (EmailClassifier.isJobPlatform(item)) {
      let text = '';
      try {
        text = item.msgObj.getPlainBody() || '';
      } catch {}
      return `${senderKey}::${Utils.normalizeSubject(item.subject)}::${text.replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').slice(0, 1500)}`;
    }
    return `${senderKey}::${Utils.normalizeSubject(item.subject).split(' ').slice(0, 5).join(' ')}`;
  };

  /**
   * Copie d'un mail que vous avez envoyé à quelqu'un d'autre (vous en Cci, par exemple depuis Outlook) :
   * envoyée par l'un de vos comptes, et aucun de vos comptes n'est en destinataire visible.
   * Ce n'est pas un e-mail à traiter ; il sert seulement à savoir que vous avez répondu.
   *
   * @param {GoogleAppsScript.Gmail.GmailMessage} msg
   * @param {Array<string>} own Adresses de l'utilisateur.
   * @returns {boolean}
   */
  const isCopyOfOwnMail = (msg, own) => {
    try {
      if (!own.includes(senderAddress(msg.getFrom()))) return false;
      const visible = `${msg.getTo() || ''} ${msg.getCc() || ''}`.toLowerCase();
      return visible.includes('@') && !own.some((a) => visible.includes(a));
    } catch {
      return false;
    }
  };

  /**
   * Récupère, déduplique et nettoie les e-mails non lus de la boîte de réception depuis un instant donné.
   * Les notifications d'agenda sont exclues (déjà couvertes par la section planning).
   *
   * @param {number} afterTimestampSec - Début de la période (secondes UNIX).
   * @returns {Array<Object>} E-mails structurés et dédupliqués (le plus récent d'abord).
   */
  const fetchUnreadEmails = (afterTimestampSec) => {
    const own = Config.KNOWN_ACCOUNTS.map((a) => a.email.toLowerCase());
    // Les briefings précédents (envoyés à soi-même) ne sont jamais résumés comme des e-mails à traiter.
    const query = `is:unread in:inbox -in:spam -in:trash -from:calendar-notification@google.com -subject:"agenda quotidien" -subject:"Mon Briefing Quotidien" after:${Math.floor(afterTimestampSec)}`;
    console.log(`Recherche Gmail : ${query}`);

    const threads = GmailApp.search(query, 0, Config.DEFAULTS.MAX_THREADS) || [];
    console.log(`${threads.length} fil(s) trouvé(s).`);
    if (threads.length === 0) return [];

    // 1. Extraction groupée (un seul appel pour tous les fils)
    const threadsMessages = GmailApp.getMessagesForThreads(threads);
    const rawMessages = [];
    const seenMessageIds = new Set();

    threads.forEach((thread, t) => {
      const threadId = thread.getId();
      for (const msg of threadsMessages[t] || []) {
        if (!msg.isUnread()) continue;
        const msgDate = msg.getDate();
        const timestampSec = Math.floor(msgDate.getTime() / 1000);
        const msgId = msg.getId();
        if (timestampSec < afterTimestampSec || seenMessageIds.has(msgId)) continue;

        const fromRaw = msg.getFrom() || '';
        const subjectRaw = msg.getSubject() || '(Sans objet)';
        if (fromRaw.includes('calendar-notification@google.com') || OWN_REPORT_SUBJECT.test(subjectRaw)) continue;
        if (POSITION_SUBJECT.test(subjectRaw)) continue; // réglage de la ville météo, pas un e-mail à résumer
        if (FOLLOW_UP_SUBJECT.test(subjectRaw)) continue; // note de suivi d'un dossier, pas un e-mail à résumer
        if (INSTRUCTION_SUBJECT.test(subjectRaw)) continue; // consigne pour l'assistant, pas un e-mail à résumer
        if (isCopyOfOwnMail(msg, own)) continue; // copie Cci de votre propre réponse, pas un e-mail à résumer

        seenMessageIds.add(msgId);
        rawMessages.push({
          id: msgId,
          threadId,
          from: fromRaw,
          senderName: Utils.cleanSenderName(fromRaw),
          subject: Utils.sanitizeText(subjectRaw),
          timestampSec,
          timeFormatted: Utils.formatTime(msgDate),
          dateFormatted: Utils.formatDateFrench(msgDate),
          webUrl: Utils.buildEmailDetailsUrl(threadId),
          msgObj: msg
        });
      }
    });

    // 2. Du plus récent au plus ancien : la version la plus récente d'une campagne est conservée
    rawMessages.sort((a, b) => b.timestampSec - a.timestampSec);

    // 3. Déduplication pré-IA (avant les appels coûteux de lecture du corps).
    //    Le compteur « (N messages) » ne compte que des messages réellement différents :
    //    deux copies du même e-mail (transfert Outlook configuré en double) ne comptent qu'une fois.
    const deduplicated = [];
    const indexByKey = new Map();
    for (const item of rawMessages) {
      const key = buildDedupKey(item);
      const subjectKey = Utils.normalizeSubject(item.subject);
      if (indexByKey.has(key)) {
        const existing = deduplicated[indexByKey.get(key)];
        existing.distinctSubjects.add(subjectKey);
        existing.duplicateCount = existing.distinctSubjects.size;
        existing.senderDisplayName = existing.duplicateCount > 1
          ? `${existing.senderName} (${existing.duplicateCount} messages)`
          : existing.senderName;
      } else {
        item.distinctSubjects = new Set([subjectKey]);
        item.duplicateCount = 1;
        item.senderDisplayName = item.senderName;
        indexByKey.set(key, deduplicated.length);
        deduplicated.push(item);
      }
    }

    // 4. Corps, compte de destination, lien de désinscription et liens d'offres (messages conservés uniquement)
    for (const item of deduplicated) {
      const msg = item.msgObj;
      const jobPlatform = EmailClassifier.isJobPlatform(item);
      let plainBody = '';
      try {
        plainBody = msg.getPlainBody() || '';
      } catch {}
      let rawHtml = '';
      if (plainBody.trim().length < 25 || jobPlatform) {
        try {
          rawHtml = msg.getBody() || '';
        } catch {}
      }
      item.body = Utils.cleanEmailBody(plainBody.trim().length >= 25 ? plainBody : '', rawHtml);
      item.account = detectAccount(msg);
      item.senderEmail = senderAddress(item.from);
      item.jobLinks = jobPlatform ? extractJobLinks(rawHtml) : [];
      delete item.distinctSubjects;
      delete item.msgObj;
    }

    console.log(`${rawMessages.length} message(s) non lu(s) -> ${deduplicated.length} après déduplication.`);
    return deduplicated;
  };

  return {
    fetchUnreadEmails,
    findDeclaredPosition,
    findFollowUpNotes,
    findInstructions,
    getUrgentFiles,
    senderAddress,
    organisationOf,
    extractJobLinks,
    OWN_REPORT_SUBJECT,
    // exposés pour les tests locaux
    _linkProofMails: linkProofMails,
    _findConfirmedClosure: findConfirmedClosure,
    _nameTokens: nameTokens
  };
})();
