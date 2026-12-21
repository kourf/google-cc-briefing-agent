/**
 * Google CC Briefing Agent
 * JobApplicationsService.js — Suivi des candidatures (demande de l'utilisateur du 04/12/2026).
 *
 * Repère dans Gmail (60 derniers jours) :
 *   - les candidatures envoyées par mail depuis l'un des comptes de l'utilisateur ;
 *   - les accusés de réception des sites d'emploi (« Votre candidature a bien été reçue ») ;
 *   - les réponses : refus, demande d'entretien, autre réponse.
 * Après JOB_APPLICATION_RELANCE_DAYS jours (10 depuis le 22/12/2026) sans réponse à une candidature envoyée par mail, un mail de relance est préparé
 * dans les Brouillons Gmail (jamais envoyé : l'utilisateur le relit et l'envoie lui-même).
 * Tourne dans preparerSuivisAutomatiques (toutes les 2 heures) ; le briefing relit la mémoire.
 *
 * @author Kouroufia
 * @version 1.0.0
 */

const JobApplicationsService = (() => {
  const MEMORY_KEY = 'JOB_APPLICATIONS';
  const LOOKBACK_DAYS = 60;
  const MAX_RECORDS = 20;
  /** Au-delà, une relance n'a plus de sens : la candidature est considérée comme sans suite. */
  const RELANCE_MAX_DAYS = 45;
  const MAX_DRAFTS_PER_RUN = 3;
  const DAY_MS = 86400000;

  const REFUSAL = /malheureusement|nous regrettons|avons le regret|pas (?:été )?retenue?|ne (?:pas )?(?:pouvons|pourrons) (?:pas )?donner suite|ne pas donner suite|autre candidat|profil ne correspond|unfortunately|not been successful|not to proceed|other candidates|leider|absage/i;
  const INTERVIEW = /entretien|interview|vous rencontrer|échange téléphonique|vos disponibilités|prendre rendez-vous|vorstellungsgespr/i;
  const CONFIRMATION = /(?:candidature|application|bewerbung)[^.]{0,60}(?:reçue|envoyée|transmise|enregistrée|received|submitted|eingegangen)|merci (?:pour|de) votre candidature|thank you for (?:your )?(?:application|applying)|vielen dank für ihre bewerbung/i;
  const GENERIC_DOMAINS = /^(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|orange|free|wanadoo|sfr|laposte|bluewin|gmx|proton|protonmail)\./i;
  /** Newsletters, publicités et rappels des sites d'emploi : jamais une candidature ni une réponse. */
  const MARKETING = /newsletter|actus\b|webinar|webinaire|inscrivez[- ]vous|derni[èe]re chance|conseils?\b|astuces|signaux|d[ée]couvrez|offres? (?:similaires|recommand)|alerte|pas encore envoy|n['’]oubliez pas|terminez votre candidature|finalisez|compl[ée]tez votre (?:profil|candidature)|jobs? (?:pour vous|recommand)|nouvelles offres/i;
  const MARKETING_SENDER = /actus|news|newsletter|marketing|magazine|blog|communaut|community|digest/i;
  /** Sites d'emploi : l'expéditeur n'est pas l'employeur, il faut lire le nom dans le mail. */
  const PLATFORM = /jobup|indeed|join\.com|meteojob|linkedin|hellowork|welcometothejungle|jobs\.ch|jobscout24|monster|apec|francetravail|jobteaser|glassdoor|talent\.com|workday|teamtailor|greenhouse|lever\.co|smartrecruiters|softgarden|successfactors|taleo|recruitee|flatchr|nextep|onlyfy|personio|jobsuisse/i;
  /** Employeur inconnu : un site d'emploi (jobup, Indeed…) n'a pas donné le nom de l'entreprise. */
  const UNKNOWN_EMPLOYER = 'Employeur non indiqué';
  const unknownEmployer = (platformName) => `${UNKNOWN_EMPLOYER} (via ${String(platformName || 'un site d’emploi').replace(/\s+apply$/i, '')})`;
  const isUnknownEmployer = (name) => String(name || '').startsWith(UNKNOWN_EMPLOYER);
  /** Même intitulé de poste (accents, ponctuation et casse ignorés). */
  const sameJob = (a, b) => {
    const n = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    return n(a).length >= 6 && n(a) === n(b) && !/voir le mail/i.test(a);
  };
  /** Intitulé du poste : lu dans le mail, sinon tiré de l'objet (« Candidatures via Indeed : Comptable » -> « Comptable »). */
  const titleOf = (m) => m.job || (typeof CandidaturesSheetService !== 'undefined' && CandidaturesSheetService.jobFromSubject ? CandidaturesSheetService.jobFromSubject(m.subject) : '');
  const clip = (s) => String(s || '').replace(/\s+/g, ' ').trim().replace(/[\s.,;:!-]+$/, '').slice(0, 60);

  /**
   * Employeur et poste lus dans un accusé de réception de site d'emploi
   * (« envoyée à Altineo pour le poste de Comptable », « votre candidature chez Forvis Mazars »).
   * @returns {{employer: string, job: string}}
   */
  const readEmployerAndJob = (text) => {
    const t = String(text || '').replace(/\s+/g, ' ');
    const employer =
      (t.match(/envoy[ée]e?\s+(?:à|a)\s+(.{2,50}?)\s+pour (?:le|l['’]|ce) (?:poste|offre)/i) ||
        // « Votre candidature … a été reçue par Fiduciaire Exemple SA. » (jobup)
        t.match(/candidature[^.]{0,120}\sreçue\s+par\s+(?!nous|notre|nos\s|l['’]|le\s|la\s)(.{2,60}?)(?:\s+(?:le|pour)\s|[!;,]|\.(?=\s|$)|$)/i) ||
        t.match(/candidature\s+(?:chez|auprès de|aupres de)\s+(.{2,50}?)(?:\s+(?:a bien|a été|est|pour)(?![a-zà-ÿ])|[.,!;]|$)/i) ||
        t.match(/(?:application|bewerbung)\s+(?:to|at|bei)\s+(.{2,50}?)(?:\s+(?:has|was|ist|wurde)\b|[.,!;]|$)/i) ||
        [])[1] || '';
    const job =
      (t.match(/pour (?:le|l['’]) ?(?:poste|offre)(?: de| d['’]|\s*:)?\s*[«"“]?\s*(.{3,80}?)\s*[»"”]?(?:\s+(?:a bien|chez|est|a été|auprès)(?![a-zà-ÿ])|[.!;]|$)/i) ||
        t.match(/(?:application for|candidature pour|bewerbung als)\s+(?:the\s+)?(?:position\s+(?:of\s+)?)?[«"“]?(.{3,80}?)[»"”]?(?:\s+(?:at|chez|bei|has|a bien)\b|[.!;]|$)/i) ||
        [])[1] || '';
    return { employer: clip(employer), job: clip(job) };
  };

  const own = () => Config.KNOWN_ACCOUNTS.map((a) => a.email.toLowerCase());
  const tz = () => Config.DEFAULTS.TIMEZONE;
  const day = (date) => Utilities.formatDate(date, tz(), 'dd/MM');

  const readMemory = () => {
    try {
      return JSON.parse(PropertiesService.getScriptProperties().getProperty(MEMORY_KEY) || '{}');
    } catch {
      return {};
    }
  };

  const bodyOf = (msg, max) => {
    try {
      return String(msg.getPlainBody() || '').slice(0, max || 3000);
    } catch {
      return '';
    }
  };

  const isSwiss = (text, address) =>
    /\.ch$/i.test(String(address || '').split('@')[1] || '') ||
    Config.JOB_PROFILE.swissLocations.some((loc) => String(text || '').toLowerCase().includes(loc));

  const displayName = (fromRaw) => Utils.sanitizeText(String(fromRaw || '').replace(/<[^>]*>/, '').replace(/"/g, '')).trim();

  /** Statut d'une réponse reçue. */
  const replyStatus = (text) => (REFUSAL.test(text) ? 'refus' : INTERVIEW.test(text) ? 'entretien' : 'reponse');

  /**
   * Candidatures envoyées par mail par l'utilisateur.
   * @returns {Array<Object>}
   */
  const findSentApplications = () => {
    const ownList = own();
    const threads = GmailApp.search(
      `in:sent newer_than:${LOOKBACK_DAYS}d (candidature OR postuler OR "lettre de motivation" OR bewerbung OR "job application" OR "application for")`,
      0,
      30
    ) || [];
    const list = [];
    for (const thread of threads) {
      const messages = thread.getMessages();
      const first = messages.find((m) => ownList.includes(GmailService.senderAddress(m.getFrom())));
      if (!first) continue;
      const to = String(first.getTo() || '').split(',').map(GmailService.senderAddress).find((a) => a && !ownList.includes(a));
      if (!to || /no-?reply|ne-pas-repondre/i.test(to)) continue;
      const subject = Utils.sanitizeText(first.getSubject() || '');
      const body = bodyOf(first, 1500);
      const hasAttachment = (() => {
        try {
          return first.getAttachments().length > 0;
        } catch {
          return false;
        }
      })();
      if (!/candidature|postul|bewerbung|application/i.test(subject) && !hasAttachment) continue;
      const sentAt = first.getDate();
      const replies = messages.filter((m) => m.getDate() > sentAt && !ownList.includes(GmailService.senderAddress(m.getFrom())));
      const followUps = messages.filter((m) => m !== first && m.getDate() > sentAt && ownList.includes(GmailService.senderAddress(m.getFrom())));
      list.push({
        id: thread.getId(),
        via: 'mail',
        subject: subject.slice(0, 90),
        company: GmailService.organisationOf(to),
        to,
        signature: displayName(first.getFrom()) || Config.DEFAULTS.RECIPIENT_NAME,
        sentAt: sentAt.getTime(),
        swiss: isSwiss(`${subject} ${body}`, to),
        status: replies.length > 0 ? replyStatus(replies.map((m) => bodyOf(m, 2000)).join(' ')) : 'envoyee',
        answeredAt: replies.length > 0 ? replies[replies.length - 1].getDate().getTime() : null,
        relancedAt: followUps.length > 0 ? followUps[followUps.length - 1].getDate().getTime() : null,
        url: Utils.buildGmailUrl(thread.getId())
      });
    }
    return list;
  };

  /**
   * Accusés de réception et réponses reçus (sites d'emploi et recruteurs).
   * @returns {Array<{id: string, from: string, fromName: string, subject: string, date: number, kind: string, swiss: boolean, url: string}>}
   */
  const findReceivedMessages = () => {
    const ownList = own();
    const threads = GmailApp.search(
      `newer_than:${LOOKBACK_DAYS}d -in:sent -in:spam -in:trash (subject:candidature OR subject:application OR subject:bewerbung OR "votre candidature")`,
      0,
      40
    ) || [];
    const out = [];
    for (const messages of threads.length ? GmailApp.getMessagesForThreads(threads) : []) {
      for (const msg of messages || []) {
        const from = GmailService.senderAddress(msg.getFrom());
        if (!from || ownList.includes(from)) continue;
        const subject = Utils.sanitizeText(msg.getSubject() || '');
        const fromName = displayName(msg.getFrom());
        if (MARKETING.test(subject) || MARKETING_SENDER.test(fromName)) continue; // newsletter, pub, rappel
        const body = bodyOf(msg, 2500);
        const text = `${subject} ${body}`;
        const kind = REFUSAL.test(text) ? 'refus' : CONFIRMATION.test(text) ? 'confirmation' : INTERVIEW.test(text) ? 'entretien' : '';
        if (!kind) continue;
        const read = readEmployerAndJob(text);
        const viaPlatform = PLATFORM.test(from) || PLATFORM.test(fromName);
        out.push({
          id: msg.getThread().getId(),
          from,
          // Site d'emploi (jobup, Indeed…) : l'employeur lu dans le mail, sinon « Employeur non indiqué ».
          // Logiciel de recrutement (onlyfy, Teamtailor…) : le nom affiché est souvent celui de l'employeur.
          fromName: viaPlatform ? read.employer || (PLATFORM.test(fromName) ? unknownEmployer(fromName || from) : fromName) : fromName,
          job: read.job,
          platform: viaPlatform ? fromName || from : '',
          subject: subject.slice(0, 90),
          date: msg.getDate().getTime(),
          kind,
          swiss: isSwiss(text, from),
          url: Utils.buildGmailUrl(msg.getThread().getId())
        });
      }
    }
    return out;
  };

  /** Une réponse venue d'ailleurs (autre fil) du même recruteur. */
  const findLaterReply = (app) => {
    const domain = app.to.split('@')[1] || '';
    const who = GENERIC_DOMAINS.test(domain) ? app.to : `@${domain}`;
    try {
      const after = Utilities.formatDate(new Date(app.sentAt), tz(), 'yyyy/MM/dd');
      const threads = GmailApp.search(`from:(${who}) after:${after} -in:sent`, 0, 5) || [];
      for (const thread of threads) {
        const msg = thread.getMessages().filter((m) => m.getDate().getTime() > app.sentAt).pop();
        if (msg) return { status: replyStatus(`${msg.getSubject()} ${bodyOf(msg, 2000)}`), at: msg.getDate().getTime() };
      }
    } catch (error) {
      console.warn(`Candidatures : recherche de réponse impossible (${app.company}) — ${error.message}`);
    }
    return null;
  };

  /** Texte du mail de relance (vouvoiement, neutre, sans texte à compléter). */
  const relanceBody = (app) =>
    [
      'Madame, Monsieur,',
      '',
      `Je me permets de revenir vers vous au sujet de ma candidature « ${app.subject.replace(/^(?:re|tr|fwd?)\s*:\s*/i, '')} », envoyée le ${Utilities.formatDate(new Date(app.sentAt), tz(), 'dd/MM/yyyy')}.`,
      '',
      'Ce poste m’intéresse toujours beaucoup. Je reste disponible pour un échange ou un entretien, à votre convenance, et je peux vous transmettre tout document complémentaire.',
      '',
      'Je vous remercie par avance pour votre retour.',
      '',
      'Cordialement,',
      app.signature
    ].join('\n');

  /** Le brouillon existe-t-il encore (ni envoyé, ni supprimé) ? */
  const draftStillThere = (draftId) => {
    try {
      return Boolean(GmailApp.getDraft(draftId));
    } catch {
      return false;
    }
  };

  /**
   * Met à jour le suivi des candidatures et prépare les relances. N'envoie aucun e-mail.
   * @returns {Object} Vue enregistrée.
   */
  const refresh = () => {
    const memory = readMemory();
    const previous = new Map((memory.applications || []).map((a) => [a.id, a]));
    const now = Date.now();
    const relanceAfter = Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS * DAY_MS;

    const sent = findSentApplications();
    const received = findReceivedMessages();
    let drafts = 0;

    for (const app of sent) {
      const before = previous.get(app.id) || {};
      app.draftId = before.draftId || null;
      if (app.status === 'envoyee') {
        const later = findLaterReply(app);
        if (later) Object.assign(app, { status: later.status, answeredAt: later.at });
      }
      // Relance : JOB_APPLICATION_RELANCE_DAYS jours sans réponse (et pas déjà relancée par vous), au plus 45 jours.
      const age = now - app.sentAt;
      app.toRelance = app.status === 'envoyee' && !app.relancedAt && age >= relanceAfter && age <= RELANCE_MAX_DAYS * DAY_MS;
      if (app.toRelance && app.draftId && !draftStillThere(app.draftId)) {
        app.draftId = null;
        app.draftGone = true; // envoyé ou supprimé par vous : on n'en recrée pas
      }
      app.draftGone = app.draftGone || before.draftGone || false;
      if (app.toRelance && !app.draftId && !app.draftGone && drafts < MAX_DRAFTS_PER_RUN) {
        try {
          const subject = /^re\s*:/i.test(app.subject) ? app.subject : `Re: ${app.subject}`;
          app.draftId = GmailApp.createDraft(app.to, subject, relanceBody(app)).getId();
          drafts++;
          console.log(`Candidatures : brouillon de relance préparé pour ${app.company}.`);
        } catch (error) {
          console.warn(`Candidatures : brouillon de relance impossible (${app.company}) — ${error.message}`);
        }
      }
    }

    // Candidatures passées par un site d'emploi : l'accusé de réception, puis la réponse du même expéditeur.
    const platform = [];
    received
      .sort((a, b) => a.date - b.date)
      .forEach((m) => {
        if (sent.some((s) => s.id === m.id || s.to === m.from)) return; // réponse à une candidature par mail
        // La réponse d'un employeur peut venir d'un autre site que l'accusé de réception (Indeed puis onlyfy) :
        // même intitulé de poste dans les 60 jours = même candidature.
        const existing = platform.find((p) => p.id === m.id || (m.kind !== 'confirmation' && p.status === 'envoyee' &&
          ((p.from === m.from && (!m.platform || p.company === m.fromName)) || (sameJob(titleOf(p), titleOf(m)) && m.date - p.sentAt <= 60 * DAY_MS))));
        if (existing) {
          if (m.kind !== 'confirmation') Object.assign(existing, { status: m.kind, answeredAt: m.date });
          if (isUnknownEmployer(existing.company) && m.fromName && !isUnknownEmployer(m.fromName)) existing.company = m.fromName;
          return;
        }
        platform.push({
          id: m.id,
          via: 'site',
          subject: m.subject,
          company: m.fromName || m.from,
          job: m.job || '',
          platform: m.platform || '',
          from: m.from,
          sentAt: m.date,
          swiss: m.swiss,
          status: m.kind === 'confirmation' ? 'envoyee' : m.kind,
          answeredAt: m.kind === 'confirmation' ? null : m.date,
          url: m.url
        });
      });

    const applications = sent
      .concat(platform)
      .sort((a, b) => b.sentAt - a.sentAt)
      .slice(0, MAX_RECORDS)
      .map((a) => ({
        id: a.id,
        via: a.via,
        subject: a.subject,
        company: a.company,
        job: a.job || '',
        platform: a.platform || '',
        to: a.to || '',
        from: a.from || '',
        signature: a.signature || '',
        sentAt: a.sentAt,
        swiss: a.swiss,
        status: a.status,
        answeredAt: a.answeredAt,
        relancedAt: a.relancedAt || null,
        toRelance: Boolean(a.toRelance),
        draftId: a.draftId || null,
        draftGone: Boolean(a.draftGone),
        url: a.url
      }));
    const saved = { updatedAt: now, applications };
    try {
      PropertiesService.getScriptProperties().setProperty(MEMORY_KEY, JSON.stringify(saved));
    } catch (error) {
      console.warn(`Candidatures : mémoire non enregistrée — ${error.message}`);
    }
    console.log(`Candidatures : ${applications.length} suivie(s), ${applications.filter((a) => a.toRelance).length} à relancer.`);
    return saved;
  };

  const STATUS_LABELS = Object.freeze({
    envoyee: 'En attente de réponse',
    reponse: 'Réponse reçue',
    entretien: 'Entretien proposé',
    refus: 'Réponse négative'
  });

  /**
   * Vue pour le briefing et le débriefing (lecture seule de la mémoire).
   * @returns {Object|null}
   */
  const forBriefing = () => {
    const memory = readMemory();
    const apps = memory.applications || [];
    if (apps.length === 0) return null;
    const now = Date.now();
    const view = (a) => ({
      company: a.company,
      subject: a.subject,
      via: a.via === 'site' ? 'site d’emploi' : 'mail',
      swiss: a.swiss,
      sentDay: day(new Date(a.sentAt)),
      days: Math.floor((now - a.sentAt) / DAY_MS),
      status: a.status,
      statusLabel: STATUS_LABELS[a.status] || a.status,
      answeredDay: a.answeredAt ? day(new Date(a.answeredAt)) : '',
      recentAnswer: Boolean(a.answeredAt && now - a.answeredAt < 2 * DAY_MS),
      hasDraft: Boolean(a.draftId),
      url: a.url
    });
    const all = apps.map(view);
    return {
      total: all.length,
      waiting: all.filter((a) => a.status === 'envoyee').length,
      interviews: all.filter((a) => a.status === 'entretien'),
      refusals: all.filter((a) => a.status === 'refus').length,
      newAnswers: all.filter((a) => a.recentAnswer),
      toRelance: apps.filter((a) => a.toRelance).map(view).slice(0, 5),
      swissCount: all.filter((a) => a.swiss).length,
      updatedDay: memory.updatedAt ? Utilities.formatDate(new Date(memory.updatedAt), tz(), "dd/MM 'à' HH'h'mm") : ''
    };
  };

  return {
    refresh,
    forBriefing
  };
})();
