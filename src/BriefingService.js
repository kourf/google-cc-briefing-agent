/**
 * Google CC Briefing Agent
 * BriefingService.js — Assemblage du briefing : actions prioritaires, récapitulatif catégorisé,
 * agenda (aujourd'hui + demain), météo, actualités, rapport de l'Agent de Contrôle, rendu et envoi.
 *
 * @author Kouroufia
 * @version 3.0.0
 */

const BriefingService = (() => {
  /**
   * Badge de provenance affiché uniquement pour les comptes secondaires (Pro, Ancien Perso).
   * @param {Object} email
   * @returns {Object|null}
   */
  const accountBadge = (email) => {
    const acc = email.account;
    if (!acc || acc.type === 'main') return null;
    return { label: acc.label, bg: acc.badgeBg, color: acc.badgeColor, border: acc.badgeBorder };
  };

  /**
   * Score de pertinence d'une offre par rapport au profil recherché (métier + Suisse).
   * @param {Object} offer
   * @returns {{score: number, matchesProfile: boolean}}
   */
  const scoreJobOffer = (offer) => {
    const profile = Config.JOB_PROFILE;
    const text = `${offer.title} ${offer.company} ${offer.location}`;
    const jobMatch = Utils.containsKeyword(text, profile.keywords);
    const swissMatch = Utils.containsKeyword(text, profile.swissLocations) || /\.ch(?:\/|$)/i.test(String(offer.url).split('?')[0]);
    return { score: (jobMatch ? 2 : 0) + (swissMatch ? 2 : 0), matchesProfile: jobMatch && swissMatch };
  };

  /**
   * Offres d'emploi d'un e-mail : extraites par l'IA (avec liens directs),
   * sinon liens d'offres détectés dans l'e-mail.
   * @param {Object} email
   * @returns {Array<Object>}
   */
  const offersFromEmail = (email) => {
    if (email.jobOffers && email.jobOffers.length > 0) return email.jobOffers;
    return (email.jobLinks || []).map((l) => ({ title: Utils.sanitizeText(l.text), company: '', location: '', url: l.url }));
  };

  /**
   * Extrait du mail d'alerte autour d'une offre (sert quand la page de l'offre est illisible).
   * @param {string} body Texte du mail.
   * @param {string} title Intitulé de l'offre.
   * @returns {string}
   */
  const offerContext = (body, title) => {
    const text = String(body || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const words = String(title || '').toLowerCase().split(/[^a-zà-ÿ0-9]+/).filter((w) => w.length >= 5);
    const lower = text.toLowerCase();
    const at = words.map((w) => lower.indexOf(w)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
    const start = at === undefined ? 0 : Math.max(0, at - 60);
    return text.slice(start, start + 400);
  };

  /**
   * Offres du jour dédupliquées, triées par pertinence (comptabilité / finance en Suisse d'abord).
   * @param {Array<Object>} rawOffers
   * @returns {{items: Array<Object>, extraCount: number}}
   */
  const rankJobOffers = (rawOffers) => {
    // La même offre reçue par plusieurs sites d'emploi n'est affichée qu'une fois.
    const unique = OfferDedup.unique(rawOffers);
    const ranked = unique
      .map((o, idx) => Object.assign({}, o, scoreJobOffer(o), { order: idx }))
      .sort((a, b) => b.score - a.score || a.order - b.order);
    const max = Config.JOB_PROFILE.maxOffers;
    return { items: ranked.slice(0, max), extraCount: Math.max(0, ranked.length - max) };
  };

  /**
   * Répartit les e-mails enrichis : actions prioritaires, offres d'emploi du jour,
   * groupes d'information (ordre canonique) et notifications sans importance regroupées.
   *
   * @param {Array<Object>} emails
   * @returns {{urgentItems: Array<Object>, jobOffers: Object, sortedInfoGroups: Array<Object>, lowPriority: Object}}
   */
  const organizeEmails = (emails) => {
    const urgentItems = [];
    const seenUrgent = new Set();
    const grouped = {};
    const seenGrouped = new Set();
    const rawOffers = [];
    const jobEmails = [];
    const lowPriorityBySender = new Map();

    for (const email of emails) {
      const sender = Utils.sanitizeText(email.senderDisplayName || email.senderName);
      const subject = Utils.sanitizeText(email.subject);
      const webUrl = email.webUrl || Utils.buildEmailDetailsUrl(email.threadId);

      // 1. Alertes Google liées à votre propre assistant : simple information, jamais une action.
      if (EmailClassifier.isOwnAssistantAlert(email)) {
        const ownKey = `own-assistant::${sender.toLowerCase()}`;
        if (seenGrouped.has(ownKey)) continue;
        seenGrouped.add(ownKey);
        (grouped[Config.EMAIL_CATEGORY.SECURITY] = grouped[Config.EMAIL_CATEGORY.SECURITY] || []).push({
          sender,
          summary: 'Alerte liée à **votre propre assistant** (autorisation accordée à Google CC Briefing Agent) : rien à faire si c’est bien vous qui l’avez autorisé.',
          account: accountBadge(email),
          webUrl
        });
        continue;
      }

      // Demande d'avis ou sondage (« Évaluation de vos achats ») : jamais une action, une simple notification.
      if (EmailClassifier.isSurveyRequest(email) && !email.deadline) {
        const name = Utils.sanitizeText(email.senderName);
        const entry = lowPriorityBySender.get(name) || { name, count: 0, webUrl };
        entry.count += email.duplicateCount || 1;
        lowPriorityBySender.set(name, entry);
        continue;
      }

      if (email.actionRequired && email.actionTitle) {
        const key = Utils.normalizeSubject(email.actionTitle) || Utils.normalizeSubject(subject);
        if (seenUrgent.has(key)) continue;
        seenUrgent.add(key);
        // Numéro à appeler : affiché seulement s'il est réellement écrit dans le mail.
        const phoneOk = email.contactPhone && Utils.phoneInText(email.contactPhone, `${subject} ${email.body || ''}`) && Utils.telHref(email.contactPhone);
        urgentItems.push({
          contact: phoneOk ? { phone: email.contactPhone, tel: Utils.telHref(email.contactPhone), hours: email.contactHours || '' } : null,
          timeEstimate: `${email.estimatedMinutes || 5} min`,
          actionTitle: Utils.sanitizeText(email.actionTitle),
          summary: Utils.sanitizeText(email.summary),
          deadline: email.deadline ? Utils.sanitizeText(email.deadline) : null,
          account: accountBadge(email),
          webUrl
        });
        continue;
      }

      const category = EmailClassifier.resolveCategory(email);

      // 2. Emploi : une seule section en tête. Les offres y sont listées une par une ; les autres
      //    e-mails emploi (newsletters, alertes sans offre lisible) y figurent aussi, jamais en double plus bas.
      if (category === Config.EMAIL_CATEGORY.JOBS || EmailClassifier.isJobPlatform(email)) {
        const offers = offersFromEmail(email);
        if (offers.length > 0) {
          offers.forEach((o) => {
            const url = String(o.url || '');
            const isDirect = /^https?:\/\//i.test(url) && url !== email.webUrl && !/(?:mail|accounts|script)\.google\.com/i.test(url);
            rawOffers.push(Object.assign({}, o, {
              source: email.senderName,
              account: accountBadge(email),
              directUrl: isDirect ? url : '',
              emailUrl: webUrl,
              context: offerContext(email.body, o.title)
            }));
          });
          continue;
        }
        if (category === Config.EMAIL_CATEGORY.JOBS) {
          const jobKey = `${sender.toLowerCase()}::${Utils.normalizeSubject(subject)}`;
          if (seenGrouped.has(jobKey)) continue;
          seenGrouped.add(jobKey);
          jobEmails.push({ sender, summary: Utils.sanitizeText(email.summary), account: accountBadge(email), webUrl });
          continue;
        }
      }

      // 3. Notifications sans importance : une seule ligne compacte par expéditeur.
      if (Config.LOW_PRIORITY_EMAIL_CATEGORIES.includes(category)) {
        const name = Utils.sanitizeText(email.senderName);
        const entry = lowPriorityBySender.get(name) || { name, count: 0, webUrl };
        entry.count += email.duplicateCount || 1;
        lowPriorityBySender.set(name, entry);
        continue;
      }

      const key = `${sender.toLowerCase()}::${Utils.normalizeSubject(subject)}`;
      if (seenGrouped.has(key)) continue;
      seenGrouped.add(key);
      (grouped[category] = grouped[category] || []).push({
        sender,
        summary: Utils.sanitizeText(email.summary),
        account: accountBadge(email),
        webUrl
      });
    }

    const sortedInfoGroups = Config.EMAIL_CATEGORIES
      .filter((c) => grouped[c.name] && grouped[c.name].length > 0)
      .map((c) => ({ name: c.name, items: grouped[c.name] }));

    const lowSenders = [...lowPriorityBySender.values()].sort((a, b) => b.count - a.count);
    // Les offres des villes visées sont gardées pour être notées sur 10 (OfferMatchService).
    try {
      OfferMatchService.remember(rawOffers);
    } catch (error) {
      console.warn(`Offres proposées : mémorisation impossible — ${error.message}`);
    }
    return {
      urgentItems,
      jobOffers: Object.assign(rankJobOffers(rawOffers), { otherEmails: jobEmails }),
      sortedInfoGroups,
      lowPriority: { total: lowSenders.reduce((n, s) => n + s.count, 0), senders: lowSenders }
    };
  };

  /**
   * Section météo (jamais bloquante).
   * @param {Array<Object>} todayEvents
   * @returns {Object|null}
   */
  const buildWeather = (todayEvents) => {
    if (!Config.DEFAULTS.WEATHER_ENABLED) return null;
    try {
      const weather = WeatherService.buildWeatherSection(todayEvents);
      if (weather) {
        DevOpsAgentService.recordCheck(`la météo ${Utils.withDe(weather.city)}`, 30);
        return weather;
      }
      DevOpsAgentService.recordIncident({
        component: 'Météo',
        severity: 'INFO',
        resolved: true,
        message: 'Le service météo n’a pas répondu ce matin.',
        solution: 'La section météo est simplement omise aujourd’hui, le reste du briefing est complet.'
      });
    } catch (e) {
      console.warn(`Météo : ${e.message}`);
    }
    return null;
  };

  /**
   * Section actualités (jamais bloquante).
   * @returns {Object|null}
   */
  const buildNews = () => {
    if (!Config.DEFAULTS.NEWS_ENABLED) return null;
    try {
      console.log('Collecte des actualités (HugoDécrypte + Google Actualités)...');
      const newsData = NewsService.fetchDailyNewsData();
      const digest = GeminiService.generateNewsDigest(newsData);
      if (digest) {
        DevOpsAgentService.recordCheck('les actualités du jour', 40);
        // Sujets présentés aujourd'hui : les briefings des jours suivants en proposeront d'autres.
        const shown = [];
        ((digest.hugoEdition && digest.hugoEdition.categories) || []).forEach((c) => c.items.forEach((it) => shown.push(it.headline)));
        (digest.categories || []).forEach((c) => (c.items || []).forEach((it) => shown.push(it.headline)));
        NewsService.rememberTopics(shown);
        if (digest.hugoEdition && !digest.hugoEdition.available) {
          DevOpsAgentService.recordIncident({
            component: 'Actualités du jour',
            severity: 'INFO',
            resolved: true,
            message: 'La vidéo HugoDécrypte n’a pas pu être récupérée : YouTube n’a pas répondu malgré plusieurs tentatives.',
            solution: 'Le complément Google Actualités reste complet ; la vidéo sera de nouveau analysée au prochain briefing.'
          });
        }
      }
      return digest;
    } catch (e) {
      console.warn(`Actualités : ${e.message}`);
      DevOpsAgentService.recordIncident({
        component: 'Actualités du jour',
        severity: 'INFO',
        resolved: true,
        message: 'Les sources d’actualités n’ont pas répondu ce matin.',
        solution: 'La section actualités est omise aujourd’hui, le reste du briefing est complet.'
      });
      return null;
    }
  };

  /** En dessous de ce nombre de créneaux habituels, l'agenda est affiché en entier. */
  const MIN_ROUTINE_TO_COMPACT = 3;

  /** Marge de trajet avant et après un rendez-vous sur place (minutes). */
  const TRAVEL_BUFFER_MIN = 45;
  /** Les créneaux déplacés sont proposés avant cette heure. */
  const DAY_END_HOUR = 21;

  /**
   * Journée réorganisée : quand un vrai rendez-vous tombe sur des créneaux de la journée type,
   * liste les créneaux qui sautent et propose pour chacun le premier trou libre plus tard dans la journée.
   * Simple proposition : l'agenda n'est jamais modifié.
   * @param {Array<Object>} events Événements d'une journée (isRoutine, startTime, endTime).
   * @returns {Array<{rdv: string, travel: boolean, skipped: Array<{title: string, time: string, moveTo: string}>}>}
   */
  const planDayChanges = (events) => {
    const timed = (events || []).filter((e) => !e.isAllDay && e.startTime && e.endTime);
    const routine = timed.filter((e) => e.isRoutine);
    const special = timed.filter((e) => !e.isRoutine);
    if (routine.length === 0 || special.length === 0) return [];
    const MIN = 60000;
    const QUARTER = 15 * MIN;
    // Plages occupées : rendez-vous (avec trajet s'ils sont sur place) + créneaux habituels conservés.
    const blocked = special.map((e) => {
      const pad = e.isPhysical ? TRAVEL_BUFFER_MIN * MIN : 0;
      return { e, from: e.startTime.getTime() - pad, to: e.endTime.getTime() + pad };
    });
    const skippedSet = new Set();
    const changes = blocked
      .map((b) => {
        const hit = routine.filter((r) => r.startTime.getTime() < b.to && r.endTime.getTime() > b.from);
        hit.forEach((r) => skippedSet.add(r));
        return { b, hit };
      })
      .filter((c) => c.hit.length > 0);
    if (changes.length === 0) return [];

    const busy = [
      ...blocked.map((b) => [b.from, b.to]),
      ...routine.filter((r) => !skippedSet.has(r)).map((r) => [r.startTime.getTime(), r.endTime.getTime()])
    ];
    const dayEnd = (d) => {
      const end = new Date(d.getTime());
      end.setHours(DAY_END_HOUR, 0, 0, 0);
      return end.getTime();
    };
    const findGap = (after, minutes, limit) => {
      const need = minutes * MIN;
      let t = Math.ceil(after / QUARTER) * QUARTER;
      while (t + need <= limit) {
        const clash = busy.find(([f, to]) => f < t + need && to > t);
        if (!clash) return t;
        t = Math.ceil(clash[1] / QUARTER) * QUARTER;
      }
      return null;
    };
    return changes.map(({ b, hit }) => ({
      rdv: `${b.e.title} (${b.e.startFormatted} - ${b.e.endFormatted})`,
      travel: Boolean(b.e.isPhysical),
      skipped: hit.map((r) => {
        const minutes = Math.max(15, Math.round((r.endTime.getTime() - r.startTime.getTime()) / MIN));
        const slot = findGap(b.to, minutes, dayEnd(r.startTime));
        if (slot !== null) busy.push([slot, slot + minutes * MIN]);
        return {
          title: r.title,
          time: `${r.startFormatted} - ${r.endFormatted}`,
          moveTo: slot !== null ? `${Utils.formatTime(new Date(slot))} - ${Utils.formatTime(new Date(slot + minutes * MIN))}` : ''
        };
      })
    }));
  };

  /**
   * Agenda du jour détaillé créneau par créneau (journée type comprise). Les rendez-vous
   * inhabituels sont mis en avant ; pour demain, seuls les rendez-vous inhabituels sont listés.
   *
   * @param {Object} agenda - { todayEvents, tomorrowEvents } (événements marqués isRoutine).
   * @returns {Object}
   */
  const summarizeAgenda = (agenda) => {
    const split = (events) => {
      const routine = events.filter((e) => e.isRoutine);
      if (routine.length < MIN_ROUTINE_TO_COMPACT) return { special: events, routine: [] };
      return { special: events.filter((e) => !e.isRoutine), routine };
    };
    const today = split(agenda.todayEvents || []);
    const tomorrow = split(agenda.tomorrowEvents || []);
    const timed = today.routine.filter((e) => !e.isAllDay);
    const max = Config.DEFAULTS.MAX_TOMORROW_EVENTS;
    const routineMode = today.routine.length > 0;
    return {
      // Tous les créneaux du jour, dans l'ordre ; « highlight » = rendez-vous en dehors de la journée type.
      todayAll: (agenda.todayEvents || []).map((e) =>
        Object.assign({}, e, { highlight: routineMode && !e.isRoutine, strong: !routineMode || !e.isRoutine })
      ),
      todaySpecialCount: today.special.length,
      routine: routineMode
        ? {
            count: today.routine.length,
            start: timed.length ? timed[0].startFormatted : '',
            end: timed.length ? timed[timed.length - 1].endFormatted : ''
          }
        : null,
      tomorrowSpecial: tomorrow.special.slice(0, max),
      tomorrowExtraCount: Math.max(0, tomorrow.special.length - max),
      tomorrowRoutineCount: tomorrow.routine.length,
      todayChanges: planDayChanges(agenda.todayEvents),
      tomorrowChanges: planDayChanges(agenda.tomorrowEvents)
    };
  };

  /**
   * Exécute une étape facultative sans jamais bloquer le briefing.
   * @param {string} label
   * @param {Function} fn
   * @param {*} fallback
   * @returns {*}
   */
  const safely = (label, fn, fallback) => {
    try {
      const value = fn();
      return value === undefined || value === null ? fallback : value;
    } catch (e) {
      console.warn(`${label} : ${e.message}`);
      return fallback;
    }
  };

  /**
   * « L'essentiel en 30 secondes » : 5 lignes au plus, construites sans IA à partir du reste du
   * briefing (donc toujours cohérentes avec lui).
   * @returns {Array<string>}
   */
  const buildEssentials = ({ urgentItems, urgentFiles, agendaView, applications, videos }) => {
    const lines = [];
    const md = Utils.stripMarkdown;
    if (urgentItems.length > 0) {
      const first = urgentItems[0];
      const more = urgentItems.length > 1 ? `${urgentItems.length} actions dans vos mails, dont : ` : 'Une action dans vos mails : ';
      lines.push(`${more}${md(first.actionTitle)}${first.deadline ? ` (${first.deadline})` : ''}.`);
    } else {
      lines.push('Aucune action urgente dans vos nouveaux mails.');
    }
    const files = ((urgentFiles && urgentFiles.files) || []).filter((f) => f.level !== 'regle');
    const due = files.filter((f) => f.deadline && f.deadline.days <= 7);
    if (due.length > 0) {
      const f = due[0];
      lines.push(`Dossier ${f.sender} : ${f.prochaineAction || 'à faire avancer'} — avant le ${f.deadline.formatted} (${f.deadline.label}).`);
    } else if (urgentFiles && urgentFiles.urgentCount > 0) {
      lines.push(`${urgentFiles.urgentCount} dossier${urgentFiles.urgentCount > 1 ? 's' : ''} urgent${urgentFiles.urgentCount > 1 ? 's' : ''} à faire avancer (voir plus bas).`);
    }
    const rdv = (agendaView.todayAll || []).filter((e) => e.strong);
    if (rdv.length > 0) {
      const e = rdv[0];
      const others = rdv.length > 1 ? ` (et ${rdv.length - 1} autre${rdv.length > 2 ? 's' : ''})` : '';
      lines.push(`Aujourd’hui : ${e.isAllDay ? 'toute la journée' : e.startFormatted} — ${e.title}${others}.`);
    } else {
      lines.push('Pas de rendez-vous particulier aujourd’hui.');
    }
    if (applications && applications.newAnswers.length > 0) {
      const a = applications.newAnswers[0];
      lines.push(`Candidature ${a.company} : ${a.statusLabel.toLowerCase()}.`);
    } else if (applications && applications.toRelance.length > 0) {
      const n = applications.toRelance.length;
      lines.push(`${n} candidature${n > 1 ? 's' : ''} à relancer (mail prêt dans vos Brouillons).`);
    }
    const names = [];
    (videos || []).forEach((g) => g.entries.forEach((e) => names.push(e.name)));
    if (names.length > 0) lines.push(`Nouvelle${names.length > 1 ? 's' : ''} vidéo${names.length > 1 ? 's' : ''} résumée${names.length > 1 ? 's' : ''} : ${names.join(', ')}.`);
    return lines.slice(0, 5);
  };

  /**
   * Construit, rend et envoie le briefing.
   *
   * @param {Object} params
   * @param {Array<Object>} params.emails - E-mails enrichis.
   * @param {Object} params.agenda - { todayEvents, tomorrowEvents }.
   * @param {string} [params.recipientEmail] - Destinataire.
   * @returns {{success: boolean, recipient: string, subject: string, stats: Object}}
   */
  const buildAndSendBriefing = (params) => {
    const emails = params.emails || [];
    const agenda = params.agenda || { todayEvents: [], tomorrowEvents: [] };
    const todayEvents = agenda.todayEvents || [];
    const recipientEmail = params.recipientEmail || Config.getRecipientEmail();
    const recipientName = Config.DEFAULTS.RECIPIENT_NAME;
    const now = new Date();
    const dateTitle = Utils.formatDateFrench(now);

    const { urgentItems, jobOffers, sortedInfoGroups, lowPriority } = organizeEmails(emails);
    const agendaView = summarizeAgenda(agenda);
    let urgentFiles = null;
    try {
      urgentFiles = UrgentFilesService.enrich(GmailService.getUrgentFiles());
      if (urgentFiles && urgentFiles.files.length > 0) {
        DevOpsAgentService.recordCheck(`vos dossiers urgents (${urgentFiles.files.length} suivis)`, 15);
      }
    } catch (e) {
      console.warn(`Dossiers urgents : ${e.message}`);
    }

    // Suivi d'hier : avant le bilan du vendredi (qui l'additionne) et avant le tri des tâches
    // (il relève d'abord les tâches « Fait … »).
    const suivi = safely('Suivi quotidien', () => SuiviService.recordYesterday(), null);

    // Journal du jour, puis rendez-vous hebdomadaire (vendredi : bilan ; dimanche : semaine à venir).
    WeeklyReviewService.record({ totalEmails: emails.length, urgentItems, jobOffers, urgentFiles });
    const weeklyMode = params.weeklyMode !== undefined ? params.weeklyMode : WeeklyReviewService.modeFor(now);
    const weeklyReview = WeeklyReviewService.build({ mode: weeklyMode, urgentFiles });
    const stats = {
      totalEmails: emails.length,
      urgentCount: urgentItems.length,
      todayEventsCount: todayEvents.length
    };

    DevOpsAgentService.recordCheck(`vos e-mails (${stats.totalEmails} analysé${stats.totalEmails > 1 ? 's' : ''})`, 10);
    DevOpsAgentService.recordCheck(
      `votre agenda (${stats.todayEventsCount} créneau${stats.todayEventsCount > 1 ? 'x' : ''} aujourd’hui)`,
      20
    );

    // Nouveautés du 04/12/2026 : rendez-vous préparés, candidatures, vidéos suivies, consignes (jamais bloquants).
    const meetingPrep = safely('Préparation des rendez-vous', () => MeetingPrepService.prepare(todayEvents), []);
    const applications = safely('Candidatures', () => JobApplicationsService.forBriefing(), null);
    const candidaturesSheet = safely('Tableau des candidatures', () => CandidaturesSheetService.forBriefing(), null);
    if (candidaturesSheet) candidaturesSheet.applyBlock = safely('Créneau Candidatures', () => ApplyBlockService.todayLabel(), '');
    const videos = safely('Vidéos suivies', () => VideoDigestService.forBriefing({ markShown: true }), []);
    const instructions = safely('Consignes', () => GmailService.findInstructions().map((c) => c.title), []);
    const history = safely('Personnage du jour', () => HistoryService.forBriefing(), null);
    const geminiTips = safely('Astuces Gemini', () => GeminiTipsService.listForDay(), []);
    const promoOffers = safely('Offres des enseignes', () => PromoDigestService.forBriefing(), []);
    // L'archivage tourne à part (toutes les 2 heures) pour garder le briefing rapide : ici, on lit seulement le total.
    const promoArchived = safely('Anciennes promotions archivées', () => PromoDigestService.archivedLast24h(), 0);
    safely('Tri de la boîte d’arrivée des tâches', () => TasksRefonteService.sortInbox(), null);
    const todayTasks = safely('Tâches du jour', () => TasksRefonteService.forBriefing(), null);
    safely('Liens du programme dans l’agenda', () => AgendaLinksService.sync(false), 0);

    const weather = buildWeather(todayEvents);
    const newsDigest = buildNews();
    const essentials = buildEssentials({ urgentItems, urgentFiles, agendaView, applications, videos });

    let devOpsReport = null;
    try {
      devOpsReport = DevOpsAgentService.generateEngineerReport();
    } catch (e) {
      console.warn(`Rapport de l’Agent de Contrôle : ${e.message}`);
    }

    const templateData = {
      dateTitle,
      greeting: Utils.getTemporalGreeting(now, recipientName),
      signoff: Utils.getTemporalSignoff(now),
      recipientEmail,
      // Lien du mode d'emploi (propriété privée GUIDE_URL, jamais dans le code).
      guideUrl: String(PropertiesService.getScriptProperties().getProperty('GUIDE_URL') || '').trim(),
      stats,
      urgentItems,
      urgentFiles,
      weeklyReview,
      jobOffers,
      sortedInfoGroups,
      lowPriority,
      todayEvents: safely('Révisions du jour', () => RevisionService.decorate(agendaView.todayAll), agendaView.todayAll),
      todaySpecialCount: agendaView.todaySpecialCount,
      calendarUrl: Utils.buildCalendarUrl(now),
      routine: agendaView.routine,
      dayChanges: agendaView.todayChanges,
      tomorrowEvents: agendaView.tomorrowSpecial,
      tomorrowExtraCount: agendaView.tomorrowExtraCount,
      tomorrowRoutineCount: agendaView.tomorrowRoutineCount,
      hasZeroEmails: stats.totalEmails === 0,
      isCalm: stats.totalEmails === 0 && stats.todayEventsCount === 0,
      weatherAdviceHtml: weather ? weather.html : null,
      weatherAdviceText: weather ? weather.text : null,
      weatherLocationNote: weather ? weather.locationNote : null,
      newsDigest,
      devOpsReport,
      essentials,
      meetingPrep,
      applications,
      candidaturesSheet,
      videos,
      instructions,
      history,
      geminiTips,
      promoOffers,
      promoArchived,
      suivi,
      suiviHowTo: SuiviService.HOW_TO,
      todayTasks
    };

    const plural = stats.urgentCount > 1 ? 's' : '';
    const weeklyPrefix = weeklyReview ? `${weeklyReview.title} • ` : '';
    const emailSubject = stats.urgentCount > 0
      ? `(${stats.urgentCount} action${plural} requise${plural}) ${weeklyPrefix}Mon Briefing Quotidien • ${dateTitle}`
      : `${weeklyPrefix}Mon Briefing Quotidien • ${dateTitle}`;

    const htmlBody = renderTemplate(templateData);
    const plainTextBody = renderPlainText(templateData);

    console.log(`Envoi du briefing à ${recipientEmail} — ${stats.totalEmails} e-mail(s), ${stats.urgentCount} action(s), ${Math.round(Utils.elapsedMs() / 1000)} s écoulées.`);
    GmailApp.sendEmail(recipientEmail, emailSubject, plainTextBody, {
      htmlBody,
      name: 'Mon Briefing Quotidien'
    });
    ReportLabelsService.runSafely();

    return { success: true, recipient: recipientEmail, subject: emailSubject, stats };
  };

  /**
   * Rendu HTML via Template.html.
   * @param {Object} data
   * @returns {string}
   */
  const renderTemplate = (data) => {
    const template = HtmlService.createTemplateFromFile('Template');
    template.data = data;
    template.Utils = Utils;
    return template.evaluate().getContent();
  };

  /**
   * Candidatures (texte brut) : réponses récentes, entretiens et relances à faire.
   * @param {Object|null} ja
   * @returns {Array<string>}
   */
  const renderApplicationsText = (ja) => {
    if (!ja || (ja.newAnswers.length === 0 && ja.toRelance.length === 0 && ja.interviews.length === 0)) return [];
    const out = ['=== SUIVI DE VOS CANDIDATURES ==='];
    out.push(`${ja.total} candidature(s) repérée(s) sur 60 jours${ja.swissCount > 0 ? ` (dont ${ja.swissCount} en Suisse)` : ''} : ${ja.waiting} en attente, ${ja.interviews.length} entretien(s), ${ja.refusals} réponse(s) négative(s).`);
    ja.newAnswers.forEach((a) => out.push(`• ${a.statusLabel} — ${a.company} (« ${a.subject} »), le ${a.answeredDay} — ${a.url}`));
    ja.toRelance.forEach((a) =>
      out.push(`• À relancer — ${a.company}${a.swiss ? ' (Suisse)' : ''} : « ${a.subject} », envoyée il y a ${a.days} jours sans réponse.${a.hasDraft ? ' Mail de relance prêt dans vos Brouillons Gmail : relisez-le, puis envoyez-le vous-même.' : ''}`)
    );
    out.push('');
    return out;
  };

  /**
   * Tableau Google Sheets des candidatures (texte brut).
   * @param {Object|null} cs
   * @returns {Array<string>}
   */
  const renderCandidaturesSheetText = (cs) => {
    if (!cs || (cs.toApplyCount === 0 && cs.toFollowUpCount === 0 && cs.interviews.length === 0 && !cs.yesterday && !cs.todayGoal && !cs.proposalsCount && !(cs.letters && cs.letters.length))) return [];
    const out = ['=== VOTRE TABLEAU DE CANDIDATURES ==='];
    if (cs.week) {
      const wdone = cs.week.missingSuisse === 0 && cs.week.missingFrance === 0;
      out.push(`Cette semaine (lundi à hier) : Suisse ${cs.week.suisse}/${cs.week.target.suisse} • France ${cs.week.france}/${cs.week.target.france} (minimum)${wdone ? ' — tenu' : ` — il te manque ${cs.week.missingSuisse + cs.week.missingFrance}`}.`);
    }
    if (cs.yesterday) out.push(`Envoyées ${cs.yesterday.label} : ${cs.yesterday.total} (Suisse ${cs.yesterday.suisse} • France ${cs.yesterday.france}).`);
    if (cs.todayGoal) out.push(cs.todayGoal);
    if (cs.applyBlock) out.push(`Ton créneau Candidatures : ${cs.applyBlock}.`);
    out.push(`${cs.total} ligne(s) : ${cs.toApplyCount} offre(s) à postuler, ${cs.toFollowUpCount} candidature(s) sans réponse depuis ${Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS} jours ou plus.`);
    if (cs.proposalsCount > 0) {
      out.push(cs.paused ? `Offres gardées pour toi (${cs.proposalsCount}) — rien à faire pendant la pause :` : `Offres que je vous propose (${cs.proposalsCount}) — mettez « Go » dans le tableau pour que je prépare la lettre :`);
      cs.proposals.forEach((p) => out.push(`• ${String(p.score).replace('.', ',')}/10 — ${p.label}${p.city ? ` (${p.city})` : ''}${p.warning ? ` — ${p.warning}` : ''}${p.url ? ` — ${p.url}` : ''}`));
    }
    if (cs.letters && cs.letters.length > 0) out.push(`Lettres prêtes dans vos brouillons Gmail : ${cs.letters.join(' ; ')}.`);
    if (cs.cvTips && cs.cvTips.length > 0) {
      out.push('Ton CV pour ces offres (conseils, tu gardes la main) :');
      cs.cvTips.forEach((c) => out.push(`• ${c.label} : ${c.tips}`));
    }
    (cs.interviewPreps || []).forEach((p) => {
      out.push(`FICHE ENTRETIEN — ${p.label}${p.url ? ` — ${p.url}` : ''}`);
      if (p.entreprise) out.push(p.entreprise);
      out.push('Questions probables :', ...p.questions.map((q, i) => `  ${i + 1}. ${q}`));
      if (p.aMettreEnAvant.length > 0) out.push(`À mettre en avant : ${p.aMettreEnAvant.join(' ; ')}`);
      if (p.aPreparer.length > 0) out.push(`Points faibles à préparer : ${p.aPreparer.join(' ; ')}`);
      if (!p.fullyRead) out.push('L’offre n’a pas pu être lue en entier : relis-la avant l’entretien.');
    });
    cs.interviews.forEach((l) => out.push(`• Entretien : ${l}`));
    cs.toFollowUp.forEach((f) => out.push(`• À relancer : ${f.label} (${f.days} jours sans nouvelle${f.relanced ? ', déjà relancée une fois' : ''})${f.draftReady ? ' — relance prête dans tes brouillons Gmail' : ''}`));
    cs.toApply.forEach((l) => out.push(`• À postuler : ${l}`));
    out.push(`Ouvrir le tableau : ${cs.url}`, '');
    return out;
  };

  /**
   * Journée réorganisée (texte brut).
   * @param {Array<Object>} changes Résultat de planDayChanges.
   * @param {string} title
   * @returns {Array<string>}
   */
  const renderDayChangesText = (changes, title) => {
    if (!changes || changes.length === 0) return [];
    const out = [`${title} :`];
    changes.forEach((c) => {
      out.push(`• ${c.rdv}${c.travel ? ' (trajet compris)' : ''} remplace :`);
      c.skipped.forEach((s) => out.push(`  - ${s.title} (${s.time})${s.moveTo ? ` -> à décaler vers ${s.moveTo}` : ' -> pas de créneau libre ce jour-là, à reporter'}`));
    });
    out.push('(Simple proposition : votre agenda n’a pas été modifié.)');
    return out;
  };

  /**
   * Préparation des rendez-vous (texte brut).
   * @param {Array<Object>} prep
   * @param {string} title
   * @returns {Array<string>}
   */
  const renderMeetingPrepText = (prep, title) => {
    if (!prep || prep.length === 0) return [];
    const out = [`=== ${title} ===`];
    for (const p of prep) {
      out.push(`• ${p.time} — ${p.title}${p.location ? ` (${p.location})` : ''}`);
      for (const m of p.mails) {
        out.push(`  - Mail du ${m.day} de ${m.from} : « ${m.subject} » — ${m.url}`);
        if (m.attachments.length > 0) out.push(`    Document(s) à avoir sous la main : ${m.attachments.join(', ')}`);
      }
    }
    out.push('');
    return out;
  };

  /**
   * Version texte brut de l'e-mail (clients sans HTML).
   * @param {Object} data
   * @returns {string}
   */
  const renderPlainText = (data) => {
    const md = Utils.stripMarkdown;
    const badge = (item) => (item.account ? ` [${item.account.label}]` : '');
    const lines = ['MON BRIEFING QUOTIDIEN', data.dateTitle, data.greeting, ''];

    if (data.essentials && data.essentials.length > 0) {
      lines.push('=== L’ESSENTIEL EN 30 SECONDES ===');
      data.essentials.forEach((l) => lines.push(`• ${l}`));
      lines.push('');
    }

    if (data.hasZeroEmails) {
      lines.push('Aucun nouvel e-mail non lu dans votre boîte de réception.', '');
    }

    if (data.urgentItems.length > 0) {
      lines.push('=== ACTIONS PRIORITAIRES ===');
      for (const item of data.urgentItems) {
        let line = `• [${item.timeEstimate}] ${item.actionTitle}${badge(item)}`;
        if (item.deadline) line += ` (${item.deadline})`;
        if (item.contact) line += ` — à appeler : ${item.contact.phone}${item.contact.hours ? ` (${item.contact.hours})` : ''}`;
        if (item.summary) line += ` : ${md(item.summary)}`;
        lines.push(`${line} — ${item.webUrl}`);
      }
      lines.push('');
    }

    if (data.weeklyReview) {
      const w = data.weeklyReview;
      lines.push(`=== ${w.title.toUpperCase()} ===`, w.intro, w.period);
      if (w.kind === 'friday') {
        if (w.journalNote) lines.push(w.journalNote);
        lines.push(`Cette semaine : ${w.emails} e-mail(s) analysé(s), ${w.actionsCount} action(s) demandée(s), ${w.offers} offre(s) d’emploi reçue(s).`);
        if (w.candidatures) lines.push(`Candidatures envoyées (lundi à hier) : Suisse ${w.candidatures.suisse}/${w.candidatures.target.suisse} • France ${w.candidatures.france}/${w.candidatures.target.france}.`);
        if (w.movedFiles.length > 0) {
          lines.push('Dossiers qui ont bougé :');
          w.movedFiles.forEach((f) => lines.push(`  - [${f.levelLabel}] ${f.sender} : ${f.etat}`));
        }
        if (w.actions.length > 0) {
          lines.push('Actions demandées cette semaine :');
          w.actions.forEach((a) => lines.push(`  - ${a.title}${a.deadline ? ` (${a.deadline})` : ''}`));
        }
        if (w.bestOffers.length > 0) {
          lines.push('Meilleures offres de la semaine :');
          w.bestOffers.forEach((o) => lines.push(`  - ${o.title}${o.company ? ` — ${o.company}` : ''}${o.url ? ` — ${o.url}` : ''}`));
        }
      } else {
        if (w.days.length === 0) lines.push('Aucun rendez-vous en dehors de votre journée type.');
        w.days.forEach((d) => {
          lines.push(`${d.label} :`);
          d.events.forEach((ev) => lines.push(`  - ${ev.time} : ${ev.title}${ev.location ? ` (${ev.location})` : ''}`));
        });
        if (w.toPush.length > 0) {
          lines.push('Dossiers à faire avancer :');
          w.toPush.forEach((f) => lines.push(`  - ${f.sender} : ${f.action}`));
        }
      }
      if (w.deadlines.length > 0) {
        lines.push(w.kind === 'friday' ? 'À ne pas oublier :' : 'Échéances de la semaine :');
        w.deadlines.forEach((d) => lines.push(`  - ${d.date} (${d.label}) — ${d.sender} : ${d.action}${d.montant ? ` (${d.montant})` : ''}`));
      }
      lines.push('');
    }

    if (data.urgentFiles && data.urgentFiles.files.length > 0) {
      lines.push('=== DOSSIERS URGENTS EN COURS ===');
      if (data.urgentFiles.newCount > 0) lines.push(`${data.urgentFiles.newCount} dossier(s) ont bougé depuis le dernier briefing.`);
      lines.push(`${data.urgentFiles.total} mail(s) rangé(s) dans « ${data.urgentFiles.label} ». Un dossier réglé disparaît d’ici tout seul au bout d’une semaine.`);
      lines.push('Des nouvelles d’un dossier ? Envoyez-vous un e-mail avec pour objet « Suivi : Huissier » (ou Qonto, Urssaf, Impôts…) et racontez ce que vous avez fait.');
      for (const n of data.urgentFiles.unmatchedNotes || []) {
        lines.push(`Votre note « Suivi : ${n.dossier} » du ${n.day} ne correspond à aucun dossier : renvoyez-la avec le nom de l’organisme dans l’objet.`);
      }
      for (const f of data.urgentFiles.files) {
        const unread = f.unread > 0 ? `, ${f.unread} non lu(s)` : '';
        lines.push(`• [${f.levelLabel.toUpperCase()}]${f.isNew ? ' [NOUVEAU]' : ''} ${f.sender} — ${f.count} mail(s)${unread}, dernier ${f.ageLabel} (${f.lastDateFormatted})`);
        if (f.lastNote) {
          lines.push(`  Votre note du ${f.lastNote.day} : « ${f.lastNote.text} » — ${f.lastNote.taken ? 'prise en compte.' : 'sera prise en compte à la prochaine analyse (toutes les 2 heures).'}`);
        }
        if (f.lastSent) lines.push(`  Votre mail envoyé le ${f.lastSent.date} : « ${f.lastSent.subject} » — ${f.lastSent.taken ? 'pris en compte.' : 'sera pris en compte à la prochaine analyse (toutes les 2 heures).'}`);
        if (f.changement) lines.push(`  Ce qui a changé : ${f.changement}`);
        if (f.warning) lines.push(`  À vérifier : ${f.warning}`);
        if (f.uselessDraft) lines.push(`  N’envoyez pas l’ancien brouillon « ${f.uselessDraft} » : il n’est plus utile.`);
        if (f.etat) lines.push(`  Où on en est : ${f.etat}${f.montant ? ` (reste dû : ${f.montant})` : ''}`);
        else lines.push(`  « ${f.subject} »`);
        if (f.prochaineAction) {
          const due = f.deadline ? ` — avant le ${f.deadline.formatted} (${f.deadline.label})` : '';
          lines.push(`  À faire : ${f.prochaineAction}${due}`);
        }
        const hp = f.help;
        if (hp) {
          lines.push('  Comment faire :');
          hp.etapes.forEach((s, n) => lines.push(`    ${n + 1}. ${s}`));
          for (const c of hp.contacts) {
            const bits = [
              c.telephone ? `tél. ${c.telephone}${c.horaires ? ` (${c.horaires})` : ''}` : '',
              c.email ? `e-mail ${c.email}` : '',
              c.adresse ? `adresse ${c.adresse}` : '',
              c.site ? `site ${c.site}` : ''
            ].filter(Boolean);
            lines.push(`    - ${c.nom}${c.role ? ` (${c.role})` : ''} : ${bits.join(' ; ')} [relevé dans les courriers du dossier]`);
          }
          if (hp.official) {
            const o = hp.official;
            lines.push(`    - ${o.name} : tél. ${o.phone}${o.phoneNote ? ` (${o.phoneNote})` : ''}, ${o.hours}${o.email ? ` ; e-mail ${o.email}` : ''}${o.online ? ` ; en ligne : ${o.online}` : ''} [source : ${o.source}]`);
          }
          if (hp.references) lines.push(`    À rappeler : ${hp.references}`);
          const prepare = hp.aPreparer.length > 0 ? hp.aPreparer.join(' ; ') : (hp.official && hp.official.prepare) || '';
          if (prepare) lines.push(`    À avoir sous la main : ${prepare}`);
          if (hp.draft) {
            lines.push(`    Mail prêt dans vos Brouillons Gmail : « ${hp.draft.subject} »${hp.draft.to ? `, à ${hp.draft.to}` : ' (destinataire à ajouter)'}. Relisez-le puis envoyez-le vous-même.`);
            if (hp.draft.pointsAjoutes.length > 0) lines.push(`    J’y ai ajouté : ${hp.draft.pointsAjoutes.join(' ; ')}.`);
          }
        }
        lines.push(`  Détails : ${f.webUrl}`);
      }
      if ((data.urgentFiles.settledNames || []).length > 0) lines.push(`Déjà réglé, rien à faire : ${data.urgentFiles.settledNames.join(', ')}.`);
      if (data.urgentFiles.extraCount > 0) lines.push(`• et ${data.urgentFiles.extraCount} autre(s) dossier(s)`);
      lines.push('');
    }

    if (data.jobOffers.items.length > 0 || data.jobOffers.otherEmails.length > 0) {
      lines.push('=== OFFRES D’EMPLOI DU JOUR ===');
      for (const o of data.jobOffers.items) {
        const where = o.location ? ` (${o.location})` : '';
        const match = o.matchesProfile ? ' [correspond à votre recherche]' : '';
        lines.push(`• ${o.title}${o.company ? ` — ${o.company}` : ''}${where}${match} — via ${o.source}`);
        if (o.directUrl) lines.push(`  Voir l’offre : ${o.directUrl}`);
        lines.push(`  Voir l’e-mail : ${o.emailUrl}`);
      }
      if (data.jobOffers.extraCount > 0) lines.push(`• et ${data.jobOffers.extraCount} autre(s) offre(s) dans vos alertes emploi`);
      if (data.jobOffers.otherEmails.length > 0) {
        lines.push('Autres e-mails liés à l’emploi :');
        for (const it of data.jobOffers.otherEmails) {
          lines.push(`  - ${it.sender}${badge(it)} : ${md(it.summary)} — ${it.webUrl}`);
        }
      }
      lines.push('');
    }

    lines.push(...renderApplicationsText(data.applications));
    lines.push(...renderCandidaturesSheetText(data.candidaturesSheet));

    if (data.sortedInfoGroups.length > 0 || data.lowPriority.total > 0) {
      lines.push('=== POUR INFORMATION (RÉCAPITULATIF DES E-MAILS REÇUS NON LUS) ===');
      for (const group of data.sortedInfoGroups) {
        lines.push(`• ${group.name} :`);
        for (const it of group.items) {
          lines.push(`  - ${it.sender}${badge(it)} : ${md(it.summary)} — ${it.webUrl}`);
        }
      }
      if (data.lowPriority.total > 0) {
        const senders = data.lowPriority.senders.map((s) => (s.count > 1 ? `${s.name} (${s.count})` : s.name)).join(', ');
        lines.push(`• ${data.lowPriority.total} notification(s) sans importance : ${senders}.`);
      }
      lines.push('');
    }

    lines.push('=== AU PLANNING DU JOUR ===');
    if (data.routine) {
      const span = data.routine.start ? ` de ${data.routine.start} à ${data.routine.end}` : '';
      const special = data.todaySpecialCount > 0
        ? `${data.todaySpecialCount} rendez-vous en dehors de votre journée type (marqués « RDV »).`
        : 'Aucun rendez-vous en dehors de votre journée type.';
      lines.push(`Journée type : ${data.routine.count} créneaux${span}. ${special}`);
    }
    lines.push(...renderDayChangesText(data.dayChanges, 'Journée réorganisée'));
    if (data.todayEvents.length === 0) lines.push('Aucun rendez-vous programmé aujourd’hui.');
    for (const ev of data.todayEvents) {
      const duration = ev.durationFormatted ? ` (${ev.durationFormatted})` : '';
      lines.push(`• ${ev.timeFormatted} : ${ev.highlight ? '[RDV] ' : ''}${ev.title}${duration}`);
      for (const line of ev.study || []) lines.push(`  → ${line}`);
      if (ev.description) lines.push(`  ${ev.description}`);
      if (ev.location) lines.push(`  Lieu : ${ev.location}`);
      if (ev.conferenceLink) lines.push(`  Visioconférence : ${ev.conferenceLink}`);
    }
    if (data.todayEvents.length > 0) lines.push(`Agenda du jour : ${data.calendarUrl}`);
    if (data.tomorrowEvents.length > 0) {
      lines.push('À anticiper demain :');
      for (const ev of data.tomorrowEvents) {
        lines.push(`  - ${ev.timeFormatted} : ${ev.title}`);
      }
      if (data.tomorrowExtraCount > 0) lines.push(`  - et ${data.tomorrowExtraCount} autre(s) rendez-vous`);
    } else if (data.tomorrowRoutineCount > 0) {
      lines.push('À anticiper demain : rien de particulier, journée type habituelle.');
    }
    lines.push('');
    const tt = data.todayTasks;
    if (tt && (tt.todayCount > 0 || tt.overdueCount > 0)) {
      lines.push(`=== TES TÂCHES DU JOUR (${tt.todayCount}${tt.overdueCount > 0 ? `, ${tt.overdueCount} EN RETARD` : ''}) ===`);
      tt.today.forEach((t) => lines.push(`- ${t.title} (${t.list})`));
      tt.overdue.forEach((t) => lines.push(`- En retard : ${t.title} (prévu le ${t.dueLabel}, ${t.list})`));
      if (tt.overdueCount > tt.overdue.length) lines.push(`- et ${tt.overdueCount - tt.overdue.length} autre(s) en retard dans Google Tasks.`);
      lines.push(`Une tâche finie ? Coche-la dans Google Tasks : ${tt.url}`, '');
    }
    const sv = data.suivi;
    if (sv) {
      lines.push(`=== TON SUIVI : ${sv.label.toUpperCase()}${sv.isDayOff ? ' (JOUR OFF)' : ''} ===`);
      lines.push(`Candidatures : Suisse ${sv.suisse} • France ${sv.france} • Tâches terminées : ${sv.tasksCount}`);
      if (sv.tasks.length > 0) lines.push(`Terminé : ${sv.tasks.join(' ; ')}`);
      if (sv.said.length > 0) lines.push(`Tu as dit : ${sv.said.join(' ; ')}`);
      lines.push(data.suiviHowTo, sv.url ? `Mon suivi : ${sv.url}` : '', '');
    }
    lines.push(...renderMeetingPrepText(data.meetingPrep, 'PRÉPARER VOS RENDEZ-VOUS'));

    if (data.weatherAdviceText) {
      lines.push('=== MÉTÉO & CONSEIL VESTIMENTAIRE ===', data.weatherAdviceText);
      if (data.weatherLocationNote) lines.push(data.weatherLocationNote);
      lines.push('');
    }

    if (data.newsDigest) {
      const he = data.newsDigest.hugoEdition;
      if (he) {
        lines.push('=== LES ACTUS DU JOUR — SYNTHÈSE HUGODÉCRYPTE ===');
        if (he.available) {
          lines.push(`Analyse de la dernière vidéo (${he.publishedDate}) : « ${he.videoTitle} » — ${he.videoUrl}`);
          for (const cat of he.categories || []) {
            lines.push(`• ${cat.name} :`);
            for (const item of cat.items) {
              lines.push(`  - [${item.timestamp}] ${md(item.headline)}${item.summary ? ` : ${md(item.summary)}` : ''}`);
            }
          }
        } else {
          lines.push('La dernière vidéo HugoDécrypte n’a pas pu être analysée ce matin : YouTube n’a pas répondu malgré plusieurs tentatives.');
        }
        lines.push('');
      }
      if (data.newsDigest.categories && data.newsDigest.categories.length > 0) {
        lines.push('=== COMPLÉMENT D’ACTUALITÉS ISSU DE GOOGLE ACTUALITÉS ===');
        for (const cat of data.newsDigest.categories) {
          lines.push(`• ${cat.name} :`);
          for (const item of cat.items || []) {
            lines.push(`  - ${md(item.headline)} : ${md(item.summary)}${item.url ? ` (${item.source || 'article'} : ${item.url})` : ''}`);
          }
        }
        lines.push('');
      }
    }

    if (data.videos && data.videos.length > 0) {
      lines.push('=== VIDÉOS SUIVIES ===', 'Les nouvelles vidéos de vos chaînes, résumées. Les avis sont ceux de leurs auteurs.');
      for (const g of data.videos) {
        lines.push(`• ${g.rubric} :`);
        for (const v of g.entries) {
          const a = v.analysis;
          lines.push(`  ${v.name} — ${v.items.map((it) => `« ${it.title} » (${it.publishedLabel}, ${it.durationLabel}) ${it.url}`).join(' ; ')}`);
          lines.push(`  ${a.sujet}`);
          a.idees.forEach((idee) => lines.push(`    - ${idee}`));
          if (a.chiffres.length > 0) lines.push(`  Chiffres cités : ${a.chiffres.join(' ; ')}`);
          if (a.aRetenir) lines.push(`  À retenir : ${a.aRetenir}`);
          if (v.mode !== 'video') lines.push('  (Résumé fait d’après le titre et la description : la vidéo n’a pas encore pu être analysée.)');
          if (g.isFinance || a.conseilFinancier) lines.push('  (Résumé des propos de l’auteur, pas un conseil d’investissement.)');
        }
      }
      lines.push('');
    }

    if (data.history && data.history.fiche) {
      const h = data.history;
      lines.push(`=== LE PERSONNAGE DU JOUR : ${h.name.toUpperCase()} ===`);
      [h.fiche.quiEtaitCe, h.fiche.sonHistoire].filter(Boolean).forEach((t) => lines.push(t));
      if (h.fiche.leSaviezVous) lines.push(`Le saviez-vous ? ${h.fiche.leSaviezVous}`);
      if (h.fiche.pourquoiImportant) lines.push(`Pourquoi c’est important : ${h.fiche.pourquoiImportant}`);
      lines.push(`Source : Wikipédia (${h.wikiUrl}). Pour aller plus loin sur Quelle Histoire : ${h.quelleHistoireUrl}`, '');
    }

    if (data.geminiTips && data.geminiTips.length > 0) {
      lines.push(`=== LES ${data.geminiTips.length} ASTUCES GEMINI DU JOUR ===`);
      data.geminiTips.forEach((t, i) => {
        lines.push(`${i + 1}. ${t.titre} (astuce ${t.numero}/${t.total})`, t.quoi, `Comment faire : ${t.comment}`, `À essayer : « ${t.exemple} »`, '');
      });
    }

    if (data.promoOffers && data.promoOffers.length > 0) {
      lines.push(`=== LES OFFRES DE TES ENSEIGNES (${data.promoOffers.length}) ===`);
      data.promoOffers.forEach((o) => lines.push(`- ${o.enseigne} : ${o.offre}${o.dateFin ? ` (fin : ${o.dateFin})` : ''}`));
      if (!(data.promoArchived > 0)) lines.push('');
    }
    if (data.promoArchived > 0) {
      lines.push(`Boîte allégée : ${data.promoArchived} promotion(s) de plus de 7 jours rangée(s) dans « Tous les messages » (rien n’est supprimé).`);
      lines.push('');
    }

    if (data.instructions && data.instructions.length > 0) {
      lines.push(`Vos consignes actives (${data.instructions.length}) : ${data.instructions.join(' ; ')}. Pour en annuler une, supprimez le mail « Consigne : … » correspondant.`, '');
    }

    if (data.isCalm) {
      lines.push('Tout est calme aujourd’hui. Aucun e-mail prioritaire ni rendez-vous à signaler.', '');
    }

    if (data.devOpsReport) {
      const rep = data.devOpsReport;
      lines.push(`=== ${rep.employeeName.toUpperCase()} ===`);
      lines.push(`${rep.statusPill} — ${rep.shiftHours}`);
      lines.push(rep.engineerNote);
      for (const inc of rep.hasIncidents ? rep.incidents : []) {
        lines.push(`• [${inc.component}] ${inc.message} -> ${inc.solution}`);
      }
      lines.push('');
    }

    lines.push(data.signoff, `Mon Briefing Quotidien • ${data.recipientEmail}`);
    if (data.guideUrl) lines.push(`Mode d’emploi de ton assistant : ${data.guideUrl}`);
    return lines.join('\n');
  };

  return {
    buildAndSendBriefing,
    organizeEmails,
    summarizeAgenda,
    planDayChanges,
    renderDayChangesText,
    renderApplicationsText,
    renderMeetingPrepText
  };
})();
