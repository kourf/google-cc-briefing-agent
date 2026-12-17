/**
 * Google CC Briefing Agent
 * UrgentFilesService.js — Suivi vivant des « Dossiers urgents en cours ».
 *
 * Pour chaque organisme (huissier, impôts, Urssaf, banque…) du libellé « À traiter/1. Urgent » :
 * - l'IA lit les derniers mails ET les PDF joints, et dit où en est le dossier, quoi faire,
 *   avant quelle date et combien (GeminiService.analyzeUrgentFiles) ;
 * - une mémoire (propriétés du script) garde l'analyse d'un jour sur l'autre : un dossier n'est
 *   réanalysé que si un nouveau mail est arrivé, et ce qui a changé est signalé « Nouveau » ;
 * - l'alerte (Urgent / À surveiller / En attente / Réglé) se renforce quand l'échéance approche.
 * Jamais bloquant : sans IA, l'analyse de la veille ou une ligne simple est affichée.
 *
 * @author Kouroufia
 * @version 3.0.0
 */

const UrgentFilesService = (() => {
  /** Préfixe des entrées de mémoire (une propriété du script par dossier). */
  const CACHE_PREFIX = 'URGENT_FILE::';
  /** Version des consignes d'analyse : la changer force une nouvelle analyse de tous les dossiers. */
  const ANALYSIS_VERSION = 15;
  /** Un dossier reste marqué « Nouveau » pendant ce délai après l'arrivée d'un nouveau mail. */
  const NEW_BADGE_MS = 20 * 3600 * 1000;
  /** Au premier suivi (sans mémoire), un dossier est « Nouveau » si son dernier mail date de moins de 36 h. */
  const FIRST_RUN_NEW_MS = 36 * 3600 * 1000;
  /** Échéance à 7 jours ou moins : le dossier passe en « Urgent ». */
  const URGENT_DAYS = 7;
  /** Un dossier réglé reste affiché ce nombre de jours, puis il est seulement cité en une ligne. */
  const SETTLED_VISIBLE_DAYS = 7;
  /** Sans nouvelle depuis ce nombre de jours, une demande de paiement est à vérifier avant de payer. */
  const OLD_NEWS_DAYS = 45;

  /** Après un mail envoyé par vous, aucun nouveau brouillon n'est préparé pendant ce délai (on attend la réponse). */
  const WAIT_AFTER_SENT_DAYS = 7;

  /** Présentation de chaque niveau d'alerte (ordre = priorité d'affichage). */
  const LEVELS = Object.freeze({
    urgent: { label: 'Urgent', order: 0, bg: '#FEF2F2', color: '#B91C1C', border: '#FECACA' },
    a_surveiller: { label: 'À surveiller', order: 1, bg: '#FFFBEB', color: '#B45309', border: '#FDE68A' },
    en_attente: { label: 'En attente', order: 2, bg: '#EFF6FF', color: '#1D4ED8', border: '#BFDBFE' },
    regle: { label: 'Réglé', order: 3, bg: '#ECFDF5', color: '#047857', border: '#A7F3D0' }
  });

  /**
   * Lecture de la mémoire d'un dossier.
   * @param {GoogleAppsScript.Properties.Properties} props
   * @param {string} key
   * @returns {Object|null}
   */
  const readCache = (props, key) => {
    try {
      const raw = props.getProperty(CACHE_PREFIX + key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };

  /** Mots sensibles qu'une analyse ne doit pas employer s'ils ne figurent pas dans les mails eux-mêmes. */
  const SENSITIVE_WORDS = Object.freeze(
    ['bloqu[a-zà-ÿ]*', 'cl[oô]tur[a-zà-ÿ]*', 'pay[ée]e?s?', 'r[ée]gl[ée]e?s?', 'annul[a-zà-ÿ]*', 'sold[ée]e?s?'].map(
      // Mot entier (les lettres accentuées comptent comme des lettres) : « payé » ne correspond pas à « impayés ».
      (w) => new RegExp(`(?:^|[^a-zà-ÿœ])${w}(?![a-zà-ÿœ])`, 'i')
    )
  );

  /**
   * Garde-fou contre les suppositions de l'IA : retire d'un texte les phrases qui emploient un mot
   * sensible absent des mails du dossier (ex. « votre compte est bloqué » alors que rien ne le dit).
   * Si le dossier contient des PDF, leur texte n'est pas lisible ici : le contrôle est alors ignoré.
   *
   * @param {string} text - Texte produit par l'IA.
   * @param {string} sourceText - Texte des mails du dossier (en minuscules).
   * @returns {string}
   */
  const removeUnsupportedClaims = (text, sourceText) => {
    if (!text) return text;
    // Découpe en phrases sur « . ! ? » suivis d'un espace (« impots.gouv.fr » reste intact).
    const sentences = String(text).split(/(?<=[.!?])\s+/).filter(Boolean);
    const kept = sentences.filter((s) => {
      const lower = s.toLowerCase();
      return !SENSITIVE_WORDS.some((re) => re.test(lower) && !re.test(sourceText));
    });
    return kept.join(' ').replace(/\s+/g, ' ').trim();
  };

  /**
   * Garde-fou des coordonnées : un téléphone ou un e-mail proposé par l'IA n'est gardé que s'il est
   * écrit dans les mails du dossier (ou si le dossier contient des PDF, que seule l'IA sait lire).
   * Les contacts sans aucune coordonnée, ou qui répètent la fiche officielle, sont retirés.
   *
   * @param {Array<Object>} contacts
   * @param {{source: string, addresses: Array<string>, hasPdf: boolean, official: Object|null}} ctx
   * @returns {Array<Object>}
   */
  const checkContacts = (contacts, ctx) =>
    (contacts || [])
      .map((raw) => {
        // Valeurs de remplissage (« Non communiquée », « inconnu », « - ») = champ vide.
        const c = {};
        Object.keys(raw).forEach((k) => {
          const v = String(raw[k] || '').trim();
          c[k] = /^(?:non\s+communiqu[ée]e?s?|non\s+pr[ée]cis[ée]e?s?|inconnue?s?|aucune?|n\/?a|-+|\.+)$/i.test(v) ? '' : v;
        });
        // Ce qui répète la fiche officielle est retiré (elle est déjà affichée).
        if (ctx.official && ctx.official.email && c.email === ctx.official.email.toLowerCase()) c.email = '';
        return c;
      })
      .map((c) => {
        const phoneOk = c.telephone && (ctx.hasPdf ? Utils.telHref(c.telephone) !== '' : Utils.phoneInText(c.telephone, ctx.source));
        const emailValid = /^[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}$/i.test(c.email || '');
        const emailOk = emailValid && (ctx.hasPdf || ctx.addresses.includes(c.email) || ctx.source.includes(c.email));
        const samePhoneAsOfficial = ctx.official && Utils.phoneDigits(c.telephone) === Utils.phoneDigits(ctx.official.phone);
        return Object.assign({}, c, {
          telephone: phoneOk && !samePhoneAsOfficial ? c.telephone : '',
          horaires: phoneOk ? c.horaires : '',
          email: emailOk ? c.email : '',
          site: /^(?:https?:\/\/)?[\w-]+(?:\.[\w-]+)+(?:\/\S*)?$/i.test(c.site || '') ? c.site : ''
        });
      })
      // Un site seul ne suffit pas : il faut un moyen de joindre quelqu'un (téléphone, e-mail ou adresse).
      .filter((c) => c.telephone || c.email || c.adresse);

  /**
   * Destinataire du brouillon : uniquement une adresse réellement liée au dossier, sinon vide
   * (vous le choisirez vous-même, par exemple pour une messagerie sécurisée).
   */
  const checkRecipient = (address, ctx) => {
    const a = String(address || '').toLowerCase();
    if (!/^[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}$/.test(a)) return '';
    if (/(?:no-?reply|ne-?pas-?repondre|donotreply|notification)/.test(a)) return '';
    const official = ctx.official && ctx.official.email ? ctx.official.email.toLowerCase() : '';
    return ctx.addresses.includes(a) || a === official || ctx.source.includes(a) || ctx.hasPdf ? a : '';
  };

  /** Empreinte du texte d'un brouillon (espaces ignorés) : sert à savoir si vous l'avez modifié. */
  const bodyHash = (text) =>
    Utilities.base64Encode(
      Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(text || '').replace(/\s+/g, ''), Utilities.Charset.UTF_8)
    );

  /**
   * Brouillon Gmail toujours présent (ni envoyé, ni supprimé) ?
   * @param {string} id
   * @returns {GoogleAppsScript.Gmail.GmailDraft|null}
   */
  const findDraft = (id) => {
    if (!id) return null;
    try {
      return GmailApp.getDraft(id) || null;
    } catch {
      return null;
    }
  };

  /**
   * Crée (ou met à jour) le brouillon Gmail d'un dossier. Jamais envoyé automatiquement.
   * Un brouillon que vous avez modifié n'est jamais écrasé.
   *
   * @param {Object|null} previous - Brouillon déjà créé pour ce dossier ({id, hash, …}).
   * @param {{destinataire: string, objet: string, corps: string, pointsAjoutes: Array<string>}} wanted
   * @returns {{draft: Object|null, pending: Object|null}} pending = à recréer plus tard (ex. autorisation manquante).
   */
  const saveDraft = (previous, wanted) => {
    const describe = (id) => ({
      id,
      hash: bodyHash(wanted.corps),
      to: wanted.destinataire,
      subject: wanted.objet,
      pointsAjoutes: wanted.pointsAjoutes,
      savedAt: Date.now()
    });
    try {
      const existing = previous && previous.id ? findDraft(previous.id) : null;
      if (existing) {
        let untouched = false;
        try {
          untouched = bodyHash(existing.getMessage().getPlainBody()) === previous.hash;
        } catch {}
        if (!untouched) return { draft: Object.assign({}, previous, { userEdited: true }), pending: null };
        existing.update(wanted.destinataire || '', wanted.objet, wanted.corps);
        return { draft: describe(previous.id), pending: null };
      }
      const created = GmailApp.createDraft(wanted.destinataire || '', wanted.objet, wanted.corps);
      console.log(`Dossiers urgents : brouillon préparé (« ${wanted.objet} »).`);
      return { draft: describe(created.getId()), pending: null };
    } catch (error) {
      console.warn(`Dossiers urgents : brouillon non créé — ${error.message}`);
      return { draft: null, pending: wanted };
    }
  };

  /**
   * Montants mensuels écrits dans un texte : « 150 € par mois », « échelonnement mensuel de 50,00 € »…
   * @param {string} text
   * @returns {Array<number>}
   */
  const monthlyAmounts = (text) => {
    const t = plain(text).replace(/\s+/g, ' ');
    const number = '(\\d{1,3}(?: \\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)';
    const patterns = [
      new RegExp(`${number} ?(?:€|euros?)[^.;€]{0,25}?(?:par mois|/ ?mois|mensuel)`, 'g'),
      new RegExp(`(?:mensuel(?:le)?s?|mensualites?|par mois)\\b[^.;€\\d]{0,30}${number} ?(?:€|euros?)`, 'g')
    ];
    const found = patterns.flatMap((p) => [...t.matchAll(p)].map((m) => parseFloat(m[1].replace(/ /g, '').replace(',', '.'))));
    return [...new Set(found)];
  };

  /**
   * Raison de ne pas proposer un brouillon au vu de ce que vous avez déjà écrit vous-même.
   * Contrôle fait par le programme : il ne dépend pas de l'IA.
   *
   * @param {{corps: string}} letter
   * @param {{time: number, isLast: boolean, text: function(): string}|null} lastSent
   * @param {Array<{date: Date, note: string}>} notes
   * @returns {string} Vide = brouillon acceptable.
   */
  const draftConflict = (letter, lastSent, notes) => {
    const noteAfter = Boolean(lastSent) && notes.some((n) => n.date.getTime() > lastSent.time);
    if (lastSent && lastSent.isLast && !noteAfter && Date.now() - lastSent.time < WAIT_AFTER_SENT_DAYS * 24 * 3600 * 1000) {
      return 'vous venez d’écrire à cet organisme';
    }
    const yours = monthlyAmounts([lastSent ? lastSent.text() : ''].concat(notes.map((n) => n.note)).join(' . '));
    const wrong = yours.length > 0 ? monthlyAmounts(letter.corps).filter((a) => !yours.includes(a)) : [];
    return wrong.length > 0 ? `mensualité de ${wrong.join(', ')} € différente de la vôtre (${yours.join(', ')} €)` : '';
  };

  /**
   * L'action proposée demande-t-elle un paiement différent de ce que vous venez d'écrire à l'organisme ?
   * (ex. « virement de 150 € » alors que votre mail, encore sans réponse, propose 50 € par mois.)
   *
   * @param {Object|null} analysis
   * @param {{time: number, isLast: boolean, text: function(): string}|null} lastSent
   * @param {Array<{date: Date}>} notes
   * @returns {boolean}
   */
  const contradictsLastSent = (analysis, lastSent, notes) => {
    if (!analysis || analysis.niveau === 'regle' || !lastSent || !lastSent.isLast) return false;
    if (Date.now() - lastSent.time > WAIT_AFTER_SENT_DAYS * 24 * 3600 * 1000) return false;
    if (notes.some((n) => n.date.getTime() > lastSent.time)) return false;
    const amounts = (text) => [...plain(text).replace(/\s+/g, ' ').matchAll(/(\d{1,3}(?: \d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?) ?(?:€|euros?)/g)]
      .map((m) => parseFloat(m[1].replace(/ /g, '').replace(',', '.')));
    const asked = amounts([analysis.prochaineAction].concat(analysis.etapes || []).join(' . '));
    if (asked.length === 0) return false;
    const proposal = monthlyAmounts(lastSent.text());
    const written = proposal.length > 0 ? proposal : amounts(lastSent.text());
    return written.length > 0 && asked.some((a) => !written.includes(a));
  };

  /**
   * Points encore ouverts d'un dossier dont le compte est clôturé. Un compte fermé ne prouve pas que
   * l'ancienne somme est annulée, et n'efface jamais une saisie décidée par un autre organisme.
   * Une note « Suivi : … » de l'utilisateur lève le doute.
   *
   * @param {Object|null} closure - Voir GmailService (findConfirmedClosure).
   * @param {Object|null} analysis
   * @param {Array<{note: string}>} notes
   * @returns {{warning: string, action: string, askConfirmation: boolean}|null} null = rien à signaler.
   */
  const closureDoubt = (closure, analysis, notes) => {
    // « Je ne dois plus rien », « rien à payer »… écrit par l'utilisateur : la somme est levée, même si l'IA garde
    // le dossier ouvert pour une autre raison (saisie). « Pas encore confirmé » ne compte pas.
    const cleared = notes.some((n) => {
      const t = plain(n.note);
      return /(?:doi[st]|devez) (?:plus )?rien|rien (?:n.est |a )(?:plus )?(?:du|payer)|dette annulee|solde a 0/.test(t) && !/pas (?:encore )?(?:ete )?confirme/.test(t);
    });
    if (!closure) return null;
    const settled = Boolean(analysis) && analysis.niveau === 'regle';
    const claim = closure.openClaim && !cleared && !(settled && notes.length > 0);
    const third = closure.thirdParty && !notes.some((n) => /saisie|satd|imp[oô]t|dgfip/i.test(n.note)) ? closure.thirdParty : null;
    if (settled && !claim && !third) return null;
    const warnings = [];
    if (claim) warnings.push(`Compte clôturé (mail du ${closure.date}), mais aucun mail ne dit que l’ancienne somme réclamée est annulée. Ne payez rien avant d’avoir une réponse écrite.`);
    if (third) warnings.push(`« ${third.subject} » (mail du ${third.date}) concerne une dette envers un autre organisme : la clôture du compte ne l’efface pas.`);
    if (warnings.length === 0) warnings.push(`Mail du ${closure.date} : « ${closure.subject} », sans relance depuis. Ne payez rien avant d’avoir vérifié avec l’organisme.`);
    return {
      warning: warnings.join(' '),
      action: third && !claim
        ? 'Demander à l’organisme à l’origine de la saisie si elle est toujours due.'
        : `Demander une confirmation écrite que plus rien n’est dû${third ? ', et vérifier la saisie auprès de l’organisme qui l’a demandée' : ''}.`,
      askConfirmation: Boolean(claim)
    };
  };

  /** Mail demandant à l'organisme de confirmer que plus rien n'est dû (texte fixe, aucun engagement). */
  const confirmationLetter = (closure, official) => ({
    destinataire: (official && official.email) || '',
    objet: `Demande de confirmation écrite – ${closure.subject}`,
    corps: [
      'Madame, Monsieur,',
      `Votre e-mail du ${closure.date} m’informe de la clôture de mon compte (« ${closure.subject} »).`,
      'Pouvez-vous me confirmer par écrit :\n- que plus aucune somme n’est due au titre de ce compte et de son abonnement ;\n- qu’aucun dossier n’a été transmis à une agence de recouvrement ?',
      'Si une somme restait due, merci de m’en indiquer le détail par retour de mail.',
      'Je vous remercie par avance pour votre réponse.',
      `Cordialement,\n${Config.DEFAULTS.RECIPIENT_NAME}`
    ].join('\n\n'),
    pointsAjoutes: ['demande de confirmation écrite', 'question sur l’agence de recouvrement']
  });

  /**
   * Partie « Comment faire » d'un dossier, prête pour l'affichage.
   * @param {Object|null} analysis
   * @param {Object|null} official
   * @param {Object|null} draft
   * @returns {Object|null}
   */
  const buildHelp = (analysis, official, draft) => {
    // Liens prêts à l'emploi (chiffres et adresses déjà contrôlés : affichés tels quels dans le modèle).
    const mailHref = (e) => (/^[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}$/i.test(e || '') ? `mailto:${e}` : '');
    const contacts = ((analysis && analysis.contacts) || []).map((c) =>
      Object.assign({}, c, { tel: Utils.telHref(c.telephone), mail: mailHref(c.email) })
    );
    const help = {
      official: official ? Object.assign({}, official, { tel: Utils.telHref(official.phone), mail: mailHref(official.email) }) : null,
      contacts,
      references: (analysis && analysis.references) || '',
      etapes: (analysis && analysis.etapes) || [],
      aPreparer: (analysis && analysis.aPreparer) || [],
      draft: draft
        ? { to: draft.to || '', subject: draft.subject || '', pointsAjoutes: draft.pointsAjoutes || [], userEdited: Boolean(draft.userEdited) }
        : null
    };
    const empty = !help.official && contacts.length === 0 && !help.references && help.etapes.length === 0 && !help.draft;
    return empty ? null : help;
  };

  /**
   * Libellé de l'échéance par rapport à aujourd'hui.
   * @param {string} iso - AAAA-MM-JJ.
   * @returns {{formatted: string, label: string, days: number}|null}
   */
  const describeDeadline = (iso) => {
    if (!iso) return null;
    const date = new Date(`${iso}T12:00:00`);
    if (isNaN(date.getTime())) return null;
    const days = Utils.dayNumber(date) - Utils.dayNumber(new Date());
    let label;
    if (days < -1) label = `dépassée depuis ${-days} jours`;
    else if (days === -1) label = 'dépassée depuis hier';
    else if (days === 0) label = 'aujourd’hui';
    else if (days === 1) label = 'demain';
    else label = `dans ${days} jours`;
    return { formatted: Utilities.formatDate(date, Config.DEFAULTS.TIMEZONE, 'dd/MM/yyyy'), label, days };
  };

  const MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre',
    'octobre', 'novembre', 'décembre'];

  /**
   * Retire de « À faire » la date limite que le briefing affiche déjà juste à côté
   * (« au plus tard le 30/11/2026 », « avant le 30 novembre »…), pour ne pas l'écrire deux fois.
   *
   * @param {string} text - Prochaine action rédigée par l'IA.
   * @param {string} iso - Échéance AAAA-MM-JJ.
   * @returns {string}
   */
  const withoutDeadline = (text, iso) => {
    if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return text || '';
    const [y, m, d] = iso.split('-');
    const day = String(Number(d));
    const date = `(?<![\\d/])(?:${d}|${day})(?:\\s*\\/\\s*${m}(?:\\s*\\/\\s*${y})?|\\s+${MONTHS_FR[Number(m) - 1]}(?:\\s+${y})?)(?!\\d)`;
    const re = new RegExp(`[,;]?\\s*(?:au plus tard|avant|d['’]ici|jusqu['’]au|pour)?\\s*(?:le\\s+)?${date}`, 'gi');
    const out = text.replace(re, '')
      .replace(/\s+([.,;:])/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .replace(/[\s.,;:]+$/, '');
    return out.length >= 10 ? out : text;
  };

  /** Mots sans valeur pour reconnaître un dossier dans l'objet « Suivi : … ». */
  const NOTE_STOPWORDS = new Set(['dossier', 'dossiers', 'pour', 'avec', 'les', 'des', 'mon', 'mes', 'une', 'sur', 'chez', 'aupres', 'suivi']);
  /** Autres façons de nommer un organisme dans une note (« Suivi : Impôts » -> dossier des Finances publiques). */
  const NOTE_SYNONYMS = Object.freeze({
    commissaire: 'huissier',
    huissiers: 'huissier',
    impot: 'impots',
    fisc: 'impots',
    dgfip: 'impots',
    finances: 'impots',
    tresor: 'impots'
  });
  /** Une note qui ne correspond à aucun dossier est signalée pendant ce nombre de jours. */
  const UNMATCHED_NOTE_DAYS = 3;
  /** Notes transmises à l'IA par dossier (les plus récentes). */
  const NOTES_PER_FILE = 5;

  /** Minuscules sans accents. */
  const plain = (text) => String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  /**
   * Relie chaque note « Suivi : … » au dossier dont le nom ressemble le plus à son objet
   * (organisme, expéditeur, objet du mail, nom officiel).
   *
   * @param {Array<Object>} files - Dossiers de GmailService.getUrgentFiles().
   * @param {Array<{id: string, dossier: string, note: string, date: Date}>} notes
   * @returns {{byKey: Object<string, Array<Object>>, unmatched: Array<Object>}}
   */
  const attachNotes = (files, notes) => {
    const byKey = {};
    const unmatched = [];
    const haystacks = files.map((f) => {
      const official = OfficialContacts.forKey(f.key);
      return plain(`${f.key} ${f.sender} ${f.subject} ${official ? official.name : ''}`);
    });
    for (const note of notes || []) {
      const words = plain(note.dossier)
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3 && !NOTE_STOPWORDS.has(w))
        .map((w) => NOTE_SYNONYMS[w] || w);
      let best = -1;
      let bestScore = 0;
      haystacks.forEach((hay, i) => {
        const score = words.filter((w) => hay.includes(w)).length;
        if (score > bestScore) {
          best = i;
          bestScore = score;
        }
      });
      if (best < 0) unmatched.push(note);
      else (byKey[files[best].key] = byKey[files[best].key] || []).push(note);
    }
    Object.keys(byKey).forEach((k) => {
      byKey[k] = byKey[k].slice(-NOTES_PER_FILE);
    });
    return { byKey, unmatched };
  };

  /** Date courte d'une note (JJ/MM). */
  const noteDay = (date) => Utilities.formatDate(date, Config.DEFAULTS.TIMEZONE, 'dd/MM');

  /**
   * Enrichit les dossiers urgents (analyse IA + mémoire + alertes) et les trie par priorité.
   *
   * @param {{label: string, total: number, files: Array<Object>, extraCount: number}|null} urgent
   *   Résultat de GmailService.getUrgentFiles().
   * @param {Object} [options]
   * @param {boolean} [options.analyze=false] - Lance l'analyse IA des dossiers qui ont bougé. Le briefing
   *   ne l'active jamais (lecture de la mémoire seulement) : l'analyse, plus longue, tourne dans
   *   preparerDossiersUrgents() pour ne jamais retarder ni bloquer l'envoi du briefing.
   * @returns {Object|null} Même objet, dossiers enrichis et triés, prêt pour l'affichage.
   */
  const enrich = (urgent, options) => {
    const allowAnalysis = Boolean(options && options.analyze);
    if (!urgent || !urgent.files || urgent.files.length === 0) return urgent;
    const props = PropertiesService.getScriptProperties();
    const now = Date.now();

    // 0. Notes de suivi (« Suivi : Huissier ») : chacune est reliée à son dossier.
    const { byKey: notesByKey, unmatched } = attachNotes(urgent.files, GmailService.findFollowUpNotes());

    // 1. Mémoire : quels dossiers ont reçu un nouveau mail (ou une nouvelle note) depuis la dernière analyse ?
    const states = urgent.files.map((raw) => {
      const notes = notesByKey[raw.key] || [];
      // Une nouvelle note change l'empreinte du dossier : il est réanalysé comme pour un nouveau mail.
      const file = notes.length > 0
        ? Object.assign({}, raw, { fingerprint: `${raw.fingerprint}|notes:${notes.map((n) => n.id).join(',')}` })
        : raw;
      const cache = readCache(props, file.key);
      const changed = !cache || cache.fingerprint !== file.fingerprint || cache.version !== ANALYSIS_VERSION;
      return { file, cache, changed, notes };
    });

    // 2. Analyse IA, uniquement pour les dossiers qui ont bougé (un seul appel, PDF compris).
    const toAnalyze = states.filter((s) => s.changed);
    let analyses = {};
    if (allowAnalysis && toAnalyze.length > 0) {
      try {
        const dossiers = toAnalyze.map((s) => {
          const context = s.file.loadContext();
          return {
            key: s.file.key,
            organisme: s.file.sender,
            etatPrecedent: s.cache && s.cache.analysis ? s.cache.analysis.etat : '',
            messages: context.messages,
            pdfs: context.pdfs,
            addresses: context.addresses || [],
            official: OfficialContacts.forKey(s.file.key),
            notes: s.notes.map((n) => ({
              date: Utilities.formatDate(n.date, Config.DEFAULTS.TIMEZONE, 'dd/MM/yyyy'),
              note: n.note
            }))
          };
        });
        analyses = GeminiService.analyzeUrgentFiles(dossiers) || {};
        for (const d of dossiers) {
          const a = analyses[d.key];
          if (!a) continue;
          // Compte clôturé : jamais le mail de l'IA (la demande de confirmation est écrite par le programme).
          const raw = toAnalyze.find((s) => s.file.key === d.key).file;
          if (raw.closure || a.niveau === 'regle') a.brouillon = null;
          if (a.brouillon) {
            const conflict = draftConflict(a.brouillon, raw.lastSent, toAnalyze.find((s) => s.file.key === d.key).notes);
            if (conflict) {
              console.log(`Dossier ${d.key} : brouillon écarté (${conflict}).`);
              a.brouillon = null;
            }
          }
          // Vos notes de suivi comptent comme source : « virement payé » écrit dans une note est un fait.
          const source = d.messages
            .map((m) => `${m.objet} ${m.texte} ${(m.telephonesDuMail || []).join(' ')} ${(m.emailsDuMail || []).join(' ')}`)
            .concat(d.notes.map((n) => n.note))
            .join(' ')
            .toLowerCase();
          // Garde-fou des coordonnées et du destinataire (jamais un numéro ou une adresse inventés).
          const ctx = { source, addresses: d.addresses, hasPdf: d.pdfs.length > 0, official: d.official };
          a.contacts = checkContacts(a.contacts, ctx);
          if (a.brouillon) a.brouillon.destinataire = checkRecipient(a.brouillon.destinataire, ctx);
          // Garde-fou : pas d'affirmation sensible absente des mails (dossiers sans PDF uniquement).
          if (d.pdfs.length > 0) continue;
          a.etat = removeUnsupportedClaims(a.etat, source);
          a.changement = removeUnsupportedClaims(a.changement, source);
          a.prochaineAction = removeUnsupportedClaims(a.prochaineAction, source);
        }
        console.log(`Dossiers urgents : ${Object.keys(analyses).length}/${toAnalyze.length} dossier(s) réanalysé(s).`);
      } catch (error) {
        console.warn(`Dossiers urgents : analyse IA impossible — ${error.message}`);
      }
    }

    // 3. Fusion, mise à jour de la mémoire et calcul des alertes.
    const enriched = states.map(({ file, cache, notes }) => {
      const fresh = analyses[file.key] || null;
      let analysis = fresh || (cache && cache.analysis) || null;
      // Nouveau mail pas encore analysé (une simple mise à jour des consignes ne compte pas).
      // (Une note pas encore analysée est signalée à part, avec la note elle-même.)
      const mailPart = (fp) => String(fp || '').split('|notes:')[0];
      const stale = Boolean(!fresh && analysis && cache && mailPart(cache.fingerprint) !== mailPart(file.fingerprint));
      // Moment où le dernier mail du dossier a été vu pour la première fois par l'assistant :
      // - même mail que dans la mémoire : date déjà notée ;
      // - mémoire à jour mais mail différent : un nouveau mail vient d'arriver, donc maintenant ;
      // - pas de mémoire (premier suivi) ou mémoire d'une ancienne version : date du mail lui-même.
      const lastTime = file.lastDate ? file.lastDate.getTime() : 0;
      const currentMemory = Boolean(cache) && cache.version === ANALYSIS_VERSION;
      let firstSeenAt;
      if (currentMemory && cache.fingerprint === file.fingerprint && cache.firstSeenAt) firstSeenAt = cache.firstSeenAt;
      else if (currentMemory) firstSeenAt = now;
      else firstSeenAt = lastTime || now;

      // Brouillon Gmail : préparé lors d'une nouvelle analyse, ou réessayé s'il n'avait pas pu être créé.
      if (contradictsLastSent(analysis, file.lastSent, notes)) {
        const chase = Utilities.formatDate(new Date(file.lastSent.time + WAIT_AFTER_SENT_DAYS * 24 * 3600 * 1000), Config.DEFAULTS.TIMEZONE, 'dd/MM/yyyy');
        console.log(`Dossier ${file.key} : action contraire à votre mail du ${file.lastSent.date}, remplacée par « attendre la réponse ».`);
        analysis = Object.assign({}, analysis, {
          niveau: 'en_attente',
          echeance: '',
          etat: `Vous avez écrit à cet organisme le ${file.lastSent.date} (« ${file.lastSent.subject} ») et vous attendez sa réponse. Les montants plus anciens ne sont peut-être plus à jour : ne payez rien avant cette réponse.`,
          montant: '',
          changement: '',
          prochaineAction: `Attendre la réponse à votre mail du ${file.lastSent.date}. Sans réponse le ${chase}, relancez.`,
          etapes: [],
          aPreparer: []
        });
      }
      let draft = (cache && cache.draft) || null;
      let pendingDraft = (cache && cache.pendingDraft) || null;
      let draftJustSaved = false;
      // Brouillon préparé plus tôt et devenu inutile : jamais supprimé d'office, mais signalé.
      let obsoleteDraft = (cache && cache.obsoleteDraft) || null;
      const doubt = closureDoubt(file.closure, analysis, notes);
      if (fresh && doubt && doubt.askConfirmation) fresh.brouillon = confirmationLetter(file.closure, OfficialContacts.forKey(file.key));
      if (fresh) {
        pendingDraft = null;
        if (fresh.brouillon) {
          let saved = saveDraft(draft, fresh.brouillon);
          if (doubt && saved.draft && saved.draft.userEdited && saved.draft.subject !== fresh.brouillon.objet) {
            // Ancien mail que vous aviez retouché (ex. promesse de paiement) : gardé, mais remplacé par le bon.
            obsoleteDraft = { id: saved.draft.id, subject: saved.draft.subject };
            saved = saveDraft(null, fresh.brouillon);
          }
          draft = saved.draft;
          pendingDraft = saved.pending;
          draftJustSaved = Boolean(saved.draft);
        } else {
          if (draft) obsoleteDraft = { id: draft.id, subject: draft.subject };
          draft = null; // plus de mail à envoyer : l'ancien brouillon éventuel reste dans Gmail, mais n'est plus proposé
        }
      } else if (allowAnalysis && pendingDraft && cache) {
        const saved = saveDraft(draft, pendingDraft);
        draft = saved.draft || draft;
        pendingDraft = saved.pending;
        draftJustSaved = Boolean(saved.draft);
      }

      // Depuis quand le dossier est-il réglé ? (sert à ne plus l'afficher au bout d'une semaine)
      const wasSettled = Boolean(cache && cache.analysis && cache.analysis.niveau === 'regle');
      let settledAt = (wasSettled && cache.settledAt) || 0;
      if (fresh) settledAt = fresh.niveau === 'regle' ? settledAt || now : 0;

      if (fresh || draftJustSaved) {
        // La mémoire garde l'analyse sans le texte du brouillon (déjà dans Gmail), sauf s'il reste à créer.
        const stored = fresh ? Object.assign({}, fresh, { brouillon: null }) : cache.analysis;
        try {
          props.setProperty(
            CACHE_PREFIX + file.key,
            JSON.stringify({
              version: fresh ? ANALYSIS_VERSION : cache.version,
              fingerprint: fresh ? file.fingerprint : cache.fingerprint,
              firstSeenAt,
              analyzedAt: fresh ? now : cache.analyzedAt,
              analysis: stored,
              draft,
              pendingDraft,
              obsoleteDraft,
              settledAt
            })
          );
        } catch (error) {
          console.warn(`Dossiers urgents : mémoire non enregistrée pour ${file.key} — ${error.message}`);
        }
      }
      // Affiché seulement s'il est toujours dans vos Brouillons (ni envoyé, ni supprimé).
      const closedButOpen = Boolean(doubt);
      let visibleDraft = draft && (draftJustSaved || findDraft(draft.id)) ? draft : null;
      if (closedButOpen && visibleDraft && !/^Demande de confirmation écrite/.test(visibleDraft.subject)) {
        obsoleteDraft = { id: visibleDraft.id, subject: visibleDraft.subject };
        visibleDraft = null;
      }
      const uselessDraft = obsoleteDraft && (!visibleDraft || visibleDraft.id !== obsoleteDraft.id) && findDraft(obsoleteDraft.id) ? obsoleteDraft : null;

      // « Nouveau » : le dernier mail a été vu récemment (ou, au premier suivi, reçu depuis moins de 36 h).
      const isNew = now - firstSeenAt < (currentMemory ? NEW_BADGE_MS : FIRST_RUN_NEW_MS);
      const deadline = analysis && !closedButOpen ? describeDeadline(analysis.echeance) : null;
      let level = analysis ? analysis.niveau : 'a_surveiller';
      if (deadline && level !== 'regle' && deadline.days <= URGENT_DAYS) level = 'urgent';
      if (!analysis && file.unread > 0) level = 'urgent';
      // Avertissements calculés par le programme (indépendants de l'IA).
      let warning = '';
      const silentDays = file.lastDate ? Utils.dayNumber(new Date()) - Utils.dayNumber(file.lastDate) : 0;
      if (closedButOpen) {
        level = 'a_surveiller';
        warning = doubt.warning;
      } else if (level === 'urgent' && silentDays > OLD_NEWS_DAYS && notes.length === 0 && !(deadline && deadline.days >= 0)) {
        warning = `Aucune nouvelle depuis ${silentDays} jours : vérifiez que c’est toujours d’actualité avant de payer.`;
      }
      // Courrier grave sans réponse (ni mail envoyé, ni note plus récente) : toujours « Urgent », quoi qu'en dise l'IA.
      if (file.grave && !notes.some((n) => n.date.getTime() > file.grave.time)) {
        level = 'urgent';
        warning = [`Courrier sérieux de ${file.grave.sender} du ${file.grave.date} (« ${file.grave.subject} »), sans réponse trouvée dans Gmail. À traiter en premier. Déjà répondu ? Envoyez-vous une note « Suivi ».`, warning].filter(Boolean).join(' ');
      }
      const style = LEVELS[level] || LEVELS.a_surveiller;

      const view = Object.assign({}, file, {
        level,
        levelLabel: style.label,
        levelOrder: style.order,
        levelStyle: style,
        isNew,
        stale,
        warning,
        uselessDraft: uselessDraft ? uselessDraft.subject : '',
        hidden: level === 'regle' && !isNew && settledAt > 0 && now - settledAt > SETTLED_VISIBLE_DAYS * 24 * 3600 * 1000,
        etat: analysis ? analysis.etat : '',
        prochaineAction: closedButOpen ? doubt.action
          : !analysis ? ''
          : (deadline ? withoutDeadline(analysis.prochaineAction, analysis.echeance) : analysis.prochaineAction),
        montant: analysis && !closedButOpen ? analysis.montant : '',
        changement: isNew && analysis ? analysis.changement : '',
        deadline,
        lastTime,
        // Dernière note de suivi, et si l'analyse affichée en tient déjà compte.
        lastNote: notes.length > 0
          ? {
              day: noteDay(notes[notes.length - 1].date),
              text: notes[notes.length - 1].note,
              taken: Boolean(fresh) || Boolean(cache && cache.fingerprint === file.fingerprint)
            }
          : null,
        help: level === 'regle' ? null : buildHelp(closedButOpen && analysis ? Object.assign({}, analysis, { etapes: [], aPreparer: [] }) : analysis, OfficialContacts.forKey(file.key), visibleDraft)
      });
      // Votre mail est le plus récent du dossier : le briefing montre qu'il a bien été vu.
      const taken = Boolean(fresh) || Boolean(cache && cache.fingerprint === file.fingerprint);
      view.lastSent = file.lastSent && file.lastSent.isLast ? { date: file.lastSent.date, subject: file.lastSent.subject, taken } : null;
      if (view.lastSent) view.stale = false; // ce n'est pas un nouveau mail reçu
      delete view.loadContext;
      delete view.lastDate;
      return view;
    });

    // Réglés depuis plus d'une semaine : cités en une ligne, pour laisser la place aux vrais dossiers.
    const settledNames = enriched.filter((f) => f.hidden).map((f) => f.sender);
    const files = enriched.filter((f) => !f.hidden);

    // 4. Priorité : niveau d'alerte, puis échéance la plus proche, puis mail le plus récent.
    const order = (f) => (f.deadline ? f.deadline.days : 9999);
    files.sort((a, b) => a.levelOrder - b.levelOrder || order(a) - order(b) || b.lastTime - a.lastTime);

    const newCount = files.filter((f) => f.isNew).length;
    const urgentCount = files.filter((f) => f.level === 'urgent').length;
    // Notes récentes qu'aucun dossier ne reconnaît : signalées pour que vous corrigiez l'objet.
    const unmatchedNotes = unmatched
      .filter((n) => now - n.date.getTime() < UNMATCHED_NOTE_DAYS * 24 * 3600 * 1000)
      .map((n) => ({ day: noteDay(n.date), dossier: n.dossier }));
    if (unmatched.length > 0) console.log(`Notes de suivi sans dossier : ${unmatched.map((n) => n.dossier).join(', ')}`);
    return Object.assign({}, urgent, { files, newCount, urgentCount, unmatchedNotes, settledNames });
  };

  return {
    enrich
  };
})();
