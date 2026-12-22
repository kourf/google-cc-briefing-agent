/**
 * @fileoverview Ramasseur d'alertes emploi : aucune offre reçue par mail ne doit être perdue.
 *
 * Le briefing ne lit que les mails NON LUS de la boîte de réception, et seulement leur début.
 * Trois sortes d'offres passaient donc à la trappe (constat du 22/12/2026) :
 *  - les alertes déjà ouvertes par l'utilisateur ;
 *  - les alertes tombées dans les Spams (HelloWork) ;
 *  - la fin des longues alertes (10 offres dans un mail, 2 ou 3 lues).
 *
 * Toutes les 2 heures, ce service lit en entier les alertes des sites et agences connus, puis confie les offres
 * à OfferMatchService.remember() (villes visées, doublons, note sur 10, tableau). Lecture seule :
 * aucun mail n'est modifié, déplacé, marqué comme lu ni supprimé.
 */

/* global Utils, GmailApp, GmailService, GeminiService, OfferMatchService, PropertiesService */

const JobAlertsService = (() => {
  const DONE_KEY = 'JOB_ALERTS_DONE';
  const MAX_DONE = 350; // 17 caractères par mail : loin des 9 Ko d'une propriété
  const WINDOW_DAYS = 3;
  const MAX_THREADS = 80;
  const MAILS_PER_BATCH = 4;
  const BATCHES_PER_RUN = 3;
  const MAX_MAIL_CHARS = 7000;
  const MAX_LINKS = 40;
  /** Au-delà, les offres déjà gardées sont d'abord notées (le reste attend le passage suivant). */
  const MAX_WAITING = 10;

  /** Sites d'emploi et agences reconnus (domaine de l'expéditeur). */
  const DOMAINS = [
    'jobup.ch', 'jobs.ch', 'jobscout24.ch', 'linkedin.com', 'indeed.com', 'meteojob.com', 'hellowork.com', 'francetravail.fr',
    'pole-emploi.fr', 'apec.fr', 'cadremploi.fr', 'welcometothejungle.com', 'jobteaser.com',
    'michaelpage.fr', 'michaelpage.ch', 'michaelpage.com', 'pagepersonnel.fr', 'pagepersonnel.ch',
    'adecco.fr', 'adecco.ch', 'adecco.com', 'randstad.fr', 'randstad.ch', 'randstad.com', 'manpower.fr', 'manpower.ch',
    'experis.fr', 'experis.ch', 'expectra.fr', 'synergie.fr', 'synergie-suisse.ch', 'groupe-crit.com', 'proman-emploi.fr', 'temporis.fr',
    'robertwalters.fr', 'robertwalters.ch', 'robertwalters.com', 'roberthalf.fr', 'roberthalf.ch', 'roberthalf.com', 'hays.fr', 'hays.ch',
    'hays.com', 'lhh.com', 'fedfinance.fr', 'multi.ch', 'interiman.ch', 'careerplus.ch', 'kellyservices.ch', 'cpfsa.ch'
  ];
  /** Mails de service de ces sites : jamais des offres. */
  const NOT_ALERT = /mot de passe|password|adresse e-?mail|confirm(?:ez|ation)|vérifi(?:ez|cation)|v[ée]rification|code de|relevé de situation|vous avez reçu un courrier|votre candidature|candidature envoyée|webinaire/i;

  const props = () => PropertiesService.getScriptProperties();
  const readDone = () => {
    try {
      return JSON.parse(props().getProperty(DONE_KEY) || '[]') || [];
    } catch {
      return [];
    }
  };

  /** Domaine reconnu de l'expéditeur (« alerts.hellowork.com » -> « hellowork.com »), sinon vide. */
  const knownDomain = (address) => {
    const host = String(address || '').toLowerCase().split('@')[1] || '';
    return DOMAINS.find((d) => host === d || host.endsWith(`.${d}`)) || '';
  };

  /** LinkedIn envoie surtout des nouvelles du réseau : seules ses adresses « job… » envoient des offres. */
  const isAlertSender = (address) => {
    const domain = knownDomain(address);
    if (!domain) return false;
    return domain !== 'linkedin.com' || /^job/i.test(address);
  };

  /** Mail des Spams : accepté seulement si la signature du site (DKIM) prouve qu'il vient bien de lui. */
  const isSigned = (msg, domain) => {
    try {
      const results = String(msg.getHeader('Authentication-Results') || '').toLowerCase();
      const escaped = domain.replace(/[.-]/g, '\\$&');
      return new RegExp(`dkim=pass[^;]*header\\.[id]=@?(?:[a-z0-9.-]+\\.)?${escaped}(?![a-z0-9.-])`).test(results);
    } catch {
      return false;
    }
  };

  /** Alertes récentes pas encore ramassées, de la plus récente à la plus ancienne. */
  const pendingMails = (done) => {
    const query = `in:anywhere -in:trash -in:sent -in:drafts newer_than:${WINDOW_DAYS}d from:(${DOMAINS.join(' OR ')})`;
    const threads = GmailApp.search(query, 0, MAX_THREADS) || [];
    if (threads.length === 0) return [];
    const limit = Date.now() - WINDOW_DAYS * 86400000;
    const mails = [];
    GmailApp.getMessagesForThreads(threads).forEach((messages, t) => {
      (messages || []).forEach((msg) => {
        const id = msg.getId();
        if (done.has(id) || msg.getDate().getTime() < limit) return;
        const address = GmailService.senderAddress(msg.getFrom());
        if (!isAlertSender(address) || NOT_ALERT.test(msg.getSubject() || '')) return;
        mails.push({ id, msg, address, domain: knownDomain(address), thread: threads[t], at: msg.getDate().getTime() });
      });
    });
    return mails.sort((a, b) => b.at - a.at);
  };

  /** Contenu utile d'une alerte : texte entier et liens des offres. */
  const readMail = (mail) => {
    const html = mail.msg.getBody() || '';
    const text = Utils.stripMarkup(html.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<(br|\/p|\/td|\/tr|\/li|\/div|\/h\d)\b[^>]*>/gi, '\n'))
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/[ \t\u00A0\u200B-\u200F\u034F\uFEFF]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .trim();
    return {
      sender: mail.domain,
      subject: Utils.sanitizeText(mail.msg.getSubject() || ''),
      text: text.slice(0, MAX_MAIL_CHARS),
      links: GmailService.extractJobLinks(html, MAX_LINKS),
      detailsUrl: Utils.buildEmailDetailsUrl(mail.thread.getId())
    };
  };

  /**
   * Un passage : lit les alertes pas encore ramassées et garde les offres des villes visées.
   * @returns {{mails: number, offers: number, added: number, waiting: number}}
   */
  const collect = () => {
    const done = readDone();
    const pending = pendingMails(new Set(done));
    const stats = { mails: 0, offers: 0, added: 0, waiting: pending.length };
    const bySite = {};

    for (let b = 0; b < BATCHES_PER_RUN && pending.length > 0; b++) {
      if (OfferMatchService.waitingCount() > MAX_WAITING || !Utils.hasTimeFor(90000)) break;
      const batch = [];
      while (batch.length < MAILS_PER_BATCH && pending.length > 0) {
        const mail = pending.shift();
        if (mail.thread.isInSpam() && !isSigned(mail.msg, mail.domain)) {
          console.warn(`Alerte ignorée (Spams, signature de ${mail.domain} absente) : ${mail.msg.getSubject()}`);
          done.push(mail.id);
          continue;
        }
        batch.push(Object.assign(mail, { content: readMail(mail) }));
      }
      if (batch.length === 0) break;
      const found = GeminiService.extractAlertOffers(batch.map((m) => m.content));
      if (found === null) {
        console.warn('Alertes emploi : IA indisponible, nouvel essai au prochain passage.');
        break;
      }
      batch.forEach((m, i) => {
        const offers = found.filter((o) => o.mail === i + 1);
        bySite[m.domain] = (bySite[m.domain] || 0) + offers.length;
        done.push(m.id);
      });
      stats.mails += batch.length;
      stats.offers += found.length;
      stats.added += OfferMatchService.remember(found);
      props().setProperty(DONE_KEY, JSON.stringify(done.slice(-MAX_DONE)));
    }
    stats.waiting = pending.length;
    const detail = Object.keys(bySite).map((d) => `${d} ${bySite[d]}`).join(', ');
    console.log(`Alertes emploi : ${stats.mails} mail(s) lu(s) en entier, ${stats.offers} offre(s) (${detail || 'aucune'}), ${stats.added} nouvelle(s) dans tes villes, ${stats.waiting} mail(s) en attente.`);
    return stats;
  };

  return { collect, _knownDomain: knownDomain, _isAlertSender: isAlertSender, _isSigned: isSigned };
})();
