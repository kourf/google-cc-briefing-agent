/**
 * Google CC Briefing Agent
 * EveningDebriefService.js — Débriefing du soir et rappel la veille d'une échéance
 * (demandes de l'utilisateur du 04/12/2026).
 *
 * - Débriefing (chaque soir vers 21h) : ce qui est arrivé depuis le briefing du matin, les dossiers
 *   qui ont bougé, les échéances proches, les candidatures, et la préparation des rendez-vous de demain.
 * - Rappel d'échéance (entre 12h et 20h, la veille) : un court e-mail quand un dossier urgent a une
 *   date limite demain (le vendredi : aussi celles du week-end et du lundi). Un seul rappel par échéance.
 * Ces e-mails sont envoyés uniquement à l'utilisateur lui-même.
 *
 * @author Kouroufia
 * @version 1.0.0
 */

const EveningDebriefService = (() => {
  const ALERTS_KEY = 'DEADLINE_ALERTS_SENT';
  const tz = () => Config.DEFAULTS.TIMEZONE;
  const esc = (s) => Utils.escapeHtml(String(s == null ? '' : s));
  const md = (s) => Utils.stripMarkdown(String(s || ''));

  const hourNow = () => parseInt(Utilities.formatDate(new Date(), tz(), 'H'), 10);
  const weekdayNow = () => parseInt(Utilities.formatDate(new Date(), tz(), 'u'), 10); // 1 = lundi … 5 = vendredi

  // ---------------------------------------------------------------------------
  // Petits outils de mise en page (mêmes couleurs que le briefing du matin)
  // ---------------------------------------------------------------------------

  const section = (title, innerHtml, color) =>
    `<div style="margin-bottom:18px;"><div style="font-size:15px;font-weight:700;color:${color || '#111827'};margin-bottom:6px;">${esc(title)}</div>${innerHtml}</div>`;
  const list = (items) =>
    `<ul style="margin:0;padding-left:18px;">${items.map((i) => `<li style="font-size:12.5px;line-height:1.5;color:#374151;margin-bottom:4px;">${i}</li>`).join('')}</ul>`;
  const link = (url, label) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" style="color:#1D4ED8;text-decoration:none;">${esc(label)}</a>`;
  const page = (title, subtitle, body) =>
    `<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;padding:20px;color:#111827;">` +
    `<div style="font-size:20px;font-weight:800;color:#111827;">${esc(title)}</div>` +
    `<div style="font-size:13px;color:#6B7280;margin:2px 0 16px 0;">${esc(subtitle)}</div>${body}` +
    `<div style="font-size:11px;color:#9CA3AF;margin-top:20px;border-top:1px solid #E5E7EB;padding-top:10px;">Mon Débriefing du soir • envoyé automatiquement par votre assistant. Le briefing complet arrive demain à 06:00.</div></div>`;

  // ---------------------------------------------------------------------------
  // Rappel la veille d'une échéance
  // ---------------------------------------------------------------------------

  /** Échéances concernées par un rappel aujourd'hui : demain ; le vendredi, jusqu'au lundi. */
  const isEve = (deadline) => {
    if (!deadline) return false;
    if (deadline.days === 1) return true;
    return weekdayNow() === 5 && deadline.days >= 1 && deadline.days <= 3;
  };

  /**
   * Envoie le rappel des échéances de demain (une seule fois par échéance, entre 12h et 20h).
   * @param {Object} [urgentFiles] - Résultat de UrgentFilesService.enrich (relu sinon).
   * @returns {number} Nombre de rappels envoyés.
   */
  const sendDeadlineAlerts = (urgentFiles) => {
    const hour = hourNow();
    if (hour < Config.DEFAULTS.DEADLINE_ALERT_FROM_HOUR || hour > Config.DEFAULTS.DEADLINE_ALERT_TO_HOUR) return 0;
    const data = urgentFiles || UrgentFilesService.enrich(GmailService.getUrgentFiles());
    const due = ((data && data.files) || []).filter((f) => f.level !== 'regle' && isEve(f.deadline));
    if (due.length === 0) return 0;

    const props = PropertiesService.getScriptProperties();
    let sent = {};
    try {
      sent = JSON.parse(props.getProperty(ALERTS_KEY) || '{}');
    } catch {}
    const fresh = due.filter((f) => !sent[`${f.key}|${f.deadline.formatted}`]);
    if (fresh.length === 0) return 0;

    const when = (f) => (f.deadline.days === 1 ? 'demain' : f.deadline.label);
    const subject = fresh.length === 1
      ? `Rappel : échéance ${when(fresh[0])} — ${fresh[0].sender}`
      : `Rappel : ${fresh.length} échéances à venir — ${fresh.map((f) => f.sender).join(', ')}`;
    const blocks = fresh.map((f) => {
      const hp = f.help || {};
      const contact = (hp.contacts || []).find((c) => c.telephone) || (hp.official ? { nom: hp.official.name, telephone: hp.official.phone, horaires: hp.official.hours } : null);
      const lines = [
        `<strong>À faire :</strong> ${esc(f.prochaineAction || 'voir le dossier')}${f.montant ? ` (reste dû : <strong>${esc(f.montant)}</strong>)` : ''}`,
        contact ? `<strong>Qui appeler :</strong> ${esc(contact.nom)} — ${esc(contact.telephone)}${contact.horaires ? ` (${esc(contact.horaires)})` : ''}` : '',
        hp.draft ? `<strong>Mail prêt</strong> dans vos Brouillons Gmail : « ${esc(hp.draft.subject)} ». Relisez-le, puis envoyez-le vous-même.` : '',
        link(f.webUrl, 'Ouvrir le dossier')
      ].filter(Boolean);
      return `<div style="margin-bottom:12px;padding:10px 12px;border:1px solid #FCA5A5;border-left:4px solid #B91C1C;border-radius:6px;">` +
        `<div style="font-size:13.5px;font-weight:700;color:#991B1B;margin-bottom:4px;">${esc(f.sender)} — avant le ${esc(f.deadline.formatted)} (${esc(f.deadline.label)})</div>` +
        `<div style="font-size:12.5px;line-height:1.6;color:#374151;">${lines.join('<br>')}</div></div>`;
    });
    const text = fresh
      .map((f) => `• ${f.sender} — avant le ${f.deadline.formatted} (${f.deadline.label}) : ${f.prochaineAction || 'voir le dossier'}${f.montant ? ` (reste dû : ${f.montant})` : ''} — ${f.webUrl}`)
      .join('\n');

    GmailApp.sendEmail(Config.getRecipientEmail(), subject, `RAPPEL D’ÉCHÉANCE\n\n${text}\n\nCe rappel n’est envoyé qu’une fois par échéance.`, {
      htmlBody: page('Rappel d’échéance', 'Un dossier urgent arrive à sa date limite.', blocks.join('') +
        '<div style="font-size:11.5px;color:#6B7280;">Ce rappel n’est envoyé qu’une fois par échéance. Déjà fait ? Envoyez-vous un mail « Suivi : nom du dossier » pour le dire à votre assistant.</div>'),
      name: 'Mon Briefing Quotidien'
    });
    const now = Date.now();
    fresh.forEach((f) => (sent[`${f.key}|${f.deadline.formatted}`] = now));
    Object.keys(sent).forEach((k) => {
      if (now - sent[k] > 15 * 86400000) delete sent[k];
    });
    props.setProperty(ALERTS_KEY, JSON.stringify(sent));
    console.log(`Rappel d’échéance envoyé : ${fresh.map((f) => f.sender).join(', ')}.`);
    return fresh.length;
  };

  // ---------------------------------------------------------------------------
  // Débriefing du soir
  // ---------------------------------------------------------------------------

  /** Début de la journée analysée : l'envoi du briefing du matin (sinon 06:00 aujourd'hui). */
  const morningStartSec = () => {
    const [y, m, d] = Utilities.formatDate(new Date(), tz(), 'yyyy-MM-dd').split('-').map(Number);
    let sixAm = Math.floor(new Date(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T06:00:00${Utilities.formatDate(new Date(), tz(), 'XXX')}`).getTime() / 1000);
    // Lancé entre minuit et 6h (essai tardif) : la « journée » est celle d'hier.
    if (sixAm > Date.now() / 1000) sixAm -= 86400;
    const lastRun = parseInt(PropertiesService.getScriptProperties().getProperty(Config.KEYS.LAST_BRIEFING_RUN_TIME), 10);
    return lastRun && lastRun > sixAm - 3600 ? lastRun : sixAm;
  };

  /**
   * Construit et envoie le débriefing du soir.
   * N'envoie rien s'il n'y a ni action, ni échéance, ni rendez-vous, ni nouvelle de candidature,
   * sauf avec { force: true } (essai manuel).
   * @param {{force?: boolean}} [options]
   * @returns {{subject: string, skipped?: boolean}}
   */
  const sendEveningDebrief = (options) => {
    const now = new Date();
    const sinceSec = morningStartSec();
    const html = [];
    const text = [];

    // 1. Ce qui est arrivé depuis ce matin
    let organized = { urgentItems: [], jobOffers: { items: [] }, sortedInfoGroups: [], lowPriority: { total: 0 } };
    let mailCount = 0;
    try {
      const enriched = GeminiService.analyzeEmails(GmailService.fetchUnreadEmails(sinceSec));
      mailCount = enriched.length;
      organized = BriefingService.organizeEmails(enriched);
    } catch (e) {
      console.warn(`Débriefing : mails illisibles — ${e.message}`);
    }
    const since = Utilities.formatDate(new Date(sinceSec * 1000), tz(), "HH'h'mm");
    const mailItems = organized.urgentItems.map((it) =>
      `<strong>${esc(md(it.actionTitle))}</strong>${it.deadline ? ` <span style="color:#B91C1C;">(${esc(it.deadline)})</span>` : ''} — ${esc(md(it.summary))} ${link(it.webUrl, 'voir')}`
    );
    const groups = organized.sortedInfoGroups.map((g) => `${esc(g.name)} : ${g.items.length}`);
    if (organized.jobOffers.items.length > 0) groups.unshift(`Offres d’emploi : ${organized.jobOffers.items.length}`);
    html.push(section(
      `Depuis ce matin (${since}) : ${mailCount} mail${mailCount > 1 ? 's' : ''} non lu${mailCount > 1 ? 's' : ''}`,
      (mailItems.length > 0 ? `<div style="font-size:12.5px;color:#991B1B;font-weight:700;margin-bottom:4px;">À faire</div>${list(mailItems)}` : '<div style="font-size:12.5px;color:#374151;">Aucune nouvelle action demandée dans vos mails.</div>') +
        (groups.length > 0 ? `<div style="font-size:12px;color:#6B7280;margin-top:6px;">Le reste : ${groups.join(' • ')}${organized.lowPriority.total > 0 ? ` • ${organized.lowPriority.total} notification(s) sans importance` : ''}. Le détail sera dans le briefing de demain matin.</div>` : '')
    ));
    text.push(`=== DEPUIS CE MATIN (${since}) : ${mailCount} MAIL(S) NON LU(S) ===`);
    organized.urgentItems.forEach((it) => text.push(`• ${md(it.actionTitle)}${it.deadline ? ` (${it.deadline})` : ''} : ${md(it.summary)} — ${it.webUrl}`));
    if (organized.urgentItems.length === 0) text.push('Aucune nouvelle action demandée dans vos mails.');
    text.push('');

    // 2. Dossiers : ce qui a bougé, échéances des 3 prochains jours
    let urgentFiles = null;
    try {
      urgentFiles = UrgentFilesService.enrich(GmailService.getUrgentFiles());
    } catch (e) {
      console.warn(`Débriefing : dossiers illisibles — ${e.message}`);
    }
    const files = ((urgentFiles && urgentFiles.files) || []).filter((f) => f.level !== 'regle');
    const moved = files.filter((f) => f.isNew && (f.changement || f.etat));
    const soon = files.filter((f) => f.deadline && f.deadline.days <= 3);
    if (moved.length > 0 || soon.length > 0) {
      const items = [
        ...soon.map((f) => `<strong style="color:${f.deadline.days <= 1 ? '#B91C1C' : '#B45309'};">${esc(f.deadline.label)} (${esc(f.deadline.formatted)})</strong> — ${esc(f.sender)} : ${esc(f.prochaineAction || 'à faire avancer')}${f.montant ? ` (${esc(f.montant)})` : ''} ${link(f.webUrl, 'dossier')}`),
        ...moved.filter((f) => !soon.includes(f)).map((f) => `<strong>${esc(f.sender)}</strong> a bougé : ${esc(f.changement || f.etat)} ${link(f.webUrl, 'dossier')}`)
      ];
      html.push(section('Vos dossiers', list(items), '#991B1B'));
      text.push('=== VOS DOSSIERS ===');
      soon.forEach((f) => text.push(`• ${f.deadline.label} (${f.deadline.formatted}) — ${f.sender} : ${f.prochaineAction || 'à faire avancer'}`));
      moved.filter((f) => !soon.includes(f)).forEach((f) => text.push(`• ${f.sender} a bougé : ${f.changement || f.etat}`));
      text.push('');
    }

    // 3 bis. Objectif de la semaine (routine du 21/12/2026) : au moins 4 Suisse + 2 France, idéal 6 + 4, du lundi au vendredi.
    let goal = null;
    const isWorkDay = CandidaturesSheetService.isWorkDay(now); // routine lancée, ni samedi ni dimanche
    if (isWorkDay) {
      try {
        JobApplicationsService.refresh(); // candidatures envoyées aujourd'hui depuis Gmail
        CandidaturesSheetService.sync(); // … ajoutées au tableau
      } catch (e) {
        console.warn(`Débriefing : mise à jour des candidatures impossible — ${e.message}`);
      }
      try {
        goal = CandidaturesSheetService.todayProgress();
      } catch (e) {
        console.warn(`Débriefing : objectif du jour illisible — ${e.message}`);
      }
    }
    if (goal) {
      const w = goal.week;
      const done = w.missingSuisse === 0 && w.missingFrance === 0;
      const missing = [w.missingSuisse > 0 ? `${w.missingSuisse} en Suisse` : '', w.missingFrance > 0 ? `${w.missingFrance} en France` : ''].filter(Boolean).join(' et ');
      const later = goal.daysLeft > 0 ? `il reste ${goal.daysLeft} jour${goal.daysLeft > 1 ? 's' : ''} cette semaine` : 'c’était le dernier jour de la semaine';
      const verdict = done
        ? (w.idealLeft === 0 ? 'Idéal de la semaine atteint, bravo.' : `Minimum de la semaine tenu, bravo. Pour l’idéal, il en manque ${w.idealLeft}.`)
        : `Pour le minimum de la semaine, il manque ${missing} (${later}).`;
      const week = `Aujourd’hui : ${goal.total} envoyée${goal.total > 1 ? 's' : ''}.`;
      html.push(section(
        'Objectif candidatures de la semaine',
        `<div style="font-size:14px;font-weight:700;color:${done ? '#166534' : '#B45309'};">${esc(CandidaturesSheetService.progressText(w))}</div>` +
          `<div style="font-size:12.5px;color:#374151;margin-top:4px;">${esc(verdict)} ${esc(week)}</div>` +
          (goal.items.length > 0 ? list(goal.items.map((it) => `${esc(it.label)} <span style="color:#6B7280;">(${it.country === 'autre' ? 'pays à préciser' : it.country === 'suisse' ? 'Suisse' : 'France'})</span>`)) : '') +
          `<div style="font-size:12px;color:#6B7280;margin-top:4px;">Compté depuis votre tableau de suivi (lignes datées de cette semaine, statut « Postulé » ou plus). La liste montre celles d’aujourd’hui.</div>`,
        done ? '#166534' : '#B45309'
      ));
      text.push('=== OBJECTIF CANDIDATURES DE LA SEMAINE ===', CandidaturesSheetService.progressText(w), `${verdict} ${week}`);
      goal.items.forEach((it) => text.push(`• ${it.label}`));
      text.push('');
    }

    // 3. Candidatures
    let applications = null;
    try {
      applications = JobApplicationsService.forBriefing();
    } catch (e) {
      console.warn(`Débriefing : candidatures illisibles — ${e.message}`);
    }
    if (applications && (applications.newAnswers.length > 0 || applications.toRelance.length > 0)) {
      const items = [
        ...applications.newAnswers.map((a) => `<strong>${esc(a.statusLabel)}</strong> — ${esc(a.company)} (« ${esc(a.subject)} ») ${link(a.url, 'voir')}`),
        ...applications.toRelance.map((a) => `<strong style="color:#B45309;">À relancer</strong> — ${esc(a.company)} : envoyée il y a ${a.days} jours.${a.hasDraft ? ' Mail de relance prêt dans vos Brouillons Gmail.' : ''}`)
      ];
      html.push(section('Vos candidatures', list(items)));
      text.push(...BriefingService.renderApplicationsText(applications));
    }

    // 3 bis. Tableau des candidatures : offres entrées aujourd'hui (information seulement, aucun « Go » demandé pendant la pause).
    let addedOffers = 0;
    const board = CandidaturesSheetService.forBriefing();
    if (board && board.proposalsCount > 0) {
      const added = board.added && board.added.day === Utilities.formatDate(now, tz(), 'yyyy-MM-dd') ? board.added : { count: 0, best: [] };
      addedOffers = added.count;
      const headline = `${added.count > 0 ? `${added.count} offre${added.count > 1 ? 's' : ''} ajoutée${added.count > 1 ? 's' : ''} aujourd’hui` : 'Aucune nouvelle offre aujourd’hui'} • ${board.proposalsCount} gardée${board.proposalsCount > 1 ? 's' : ''} dans ton tableau`;
      const note = (o) => `${String(o.score).replace('.', ',')}/10`;
      html.push(section(
        'Offres d’emploi (ton tableau)',
        `<div style="font-size:12.5px;color:#374151;">${esc(headline)}.${board.paused ? ' Routine en pause : rien à faire.' : ''} ${link(board.url, 'Ouvrir mon tableau')}</div>` +
          (added.best.length > 0 ? list(added.best.map((o) => `<strong>${esc(note(o))}</strong> — ${/^https?:/.test(o.url) ? link(o.url, o.label) : esc(o.label)}${o.city ? ` <span style="color:#6B7280;">(${esc(o.city)})</span>` : ''}`)) : ''),
        '#854D0E'
      ));
      text.push('=== OFFRES D’EMPLOI (TON TABLEAU) ===', `${headline}.${board.paused ? ' Routine en pause : rien à faire.' : ''}`);
      added.best.forEach((o) => text.push(`• ${note(o)} — ${o.label}${o.city ? ` (${o.city})` : ''}`));
      text.push(`Ouvrir le tableau : ${board.url}`, '');
    }

    // 3 ter. Ta journée (suivi) : tâches cochées aujourd'hui + invitation à répondre en une ligne.
    let doneToday = [];
    try {
      const start = new Date(Utilities.formatDate(now, tz(), "yyyy-MM-dd'T'00:00:00XXX"));
      doneToday = TasksRefonteService.completedBetween(start, now);
    } catch (e) {
      console.warn(`Débriefing : tâches terminées illisibles — ${e.message}`);
    }
    html.push(section(
      'Ta journée (suivi)',
      (doneToday.length > 0
        ? `<div style="font-size:12.5px;color:#374151;margin-bottom:4px;">Tâches cochées aujourd’hui : <strong>${doneToday.length}</strong></div>${list(doneToday.slice(0, 8).map(esc))}`
        : '<div style="font-size:12.5px;color:#374151;">Aucune tâche cochée dans Google Tasks aujourd’hui.</div>') +
        '<div style="font-size:12.5px;color:#115E59;margin-top:6px;"><strong>Réponds à ce mail en une ligne</strong> pour dire ce que tu as fait (exemple : « sport ok, DSCG 1 h, 2 candidatures »). C’est noté demain matin dans ton suivi.</div>' +
        `<div style="font-size:11.5px;color:#6B7280;margin-top:4px;">Autre moyen : dis à Gemini « Ajoute une tâche : Fait sport 30 min ».${SuiviService.url() ? ` ${link(SuiviService.url(), 'Ouvrir mon suivi')}` : ''}</div>`,
      '#115E59'
    ));
    text.push('=== TA JOURNÉE (SUIVI) ===');
    text.push(doneToday.length > 0 ? `Tâches cochées aujourd’hui : ${doneToday.length} — ${doneToday.slice(0, 8).join(' ; ')}` : 'Aucune tâche cochée dans Google Tasks aujourd’hui.');
    text.push('Réponds à ce mail en une ligne pour dire ce que tu as fait (exemple : « sport ok, DSCG 1 h, 2 candidatures »). C’est noté demain matin dans ton suivi.', '');

    // 4. Demain : rendez-vous et préparation
    let special = [];
    let tomorrowRoutine = 0;
    let tomorrowChanges = [];
    try {
      const view = BriefingService.summarizeAgenda(CalendarService.getAgenda());
      special = view.tomorrowSpecial; // vrais rendez-vous de demain (journée type exclue)
      tomorrowRoutine = view.tomorrowRoutineCount;
      tomorrowChanges = view.tomorrowChanges || [];
    } catch (e) {
      console.warn(`Débriefing : agenda illisible — ${e.message}`);
    }
    const events = special.map((e) =>
      `<strong>${esc(e.isAllDay ? 'Toute la journée' : e.startFormatted)}</strong> — ${esc(e.title)}${e.location ? ` <span style="color:#6B7280;">(${esc(e.location)})</span>` : ''}${e.conferenceLink ? ` ${link(e.conferenceLink, 'visio')}` : ''}`
    );
    const deadlinesTomorrow = files.filter((f) => f.deadline && f.deadline.days === 1);
    let prep = [];
    try {
      prep = MeetingPrepService.prepare(special);
    } catch (e) {
      console.warn(`Débriefing : préparation impossible — ${e.message}`);
    }
    const prepHtml = prep.map((p) =>
      `<div style="font-size:12.5px;color:#111827;margin:6px 0 2px 0;"><strong>À préparer pour ${esc(p.time)} — ${esc(p.title)}</strong></div>` +
      list(p.mails.map((m) => `Mail du ${esc(m.day)} de ${esc(m.from)} : ${link(m.url, `« ${m.subject} »`)}${m.attachments.length > 0 ? `<br><span style="color:#166534;">Document(s) : ${esc(m.attachments.join(', '))}</span>` : ''}`))
    ).join('');
    html.push(section(
      'Demain',
      (events.length > 0 ? list(events) : `<div style="font-size:12.5px;color:#374151;">Pas de rendez-vous particulier${tomorrowRoutine > 0 ? ` (journée type : ${tomorrowRoutine} créneaux)` : ''}.</div>`) +
        (deadlinesTomorrow.length > 0 ? `<div style="font-size:12.5px;color:#B91C1C;margin-top:6px;"><strong>Date limite demain :</strong> ${deadlinesTomorrow.map((f) => esc(f.sender)).join(', ')}.</div>` : '') +
        prepHtml +
        (tomorrowChanges.length > 0
          ? '<div style="font-size:12.5px;color:#9A3412;margin-top:8px;"><strong>Journée de demain réorganisée</strong></div>' +
            list(tomorrowChanges.map((c) => `<strong>${esc(c.rdv)}</strong>${c.travel ? ' (trajet compris)' : ''} remplace : ${c.skipped.map((s) => `${esc(s.title)} (${esc(s.time)})${s.moveTo ? ` &rarr; ${esc(s.moveTo)}` : ' &rarr; à reporter'}`).join(' ; ')}`)) +
            '<div style="font-size:11px;color:#9CA3AF;">Simple proposition : votre agenda n’a pas été modifié.</div>'
          : ''),
      '#166534'
    ));
    text.push('=== DEMAIN ===');
    special.forEach((e) => text.push(`• ${e.isAllDay ? 'Toute la journée' : e.startFormatted} — ${e.title}${e.location ? ` (${e.location})` : ''}`));
    if (special.length === 0) text.push('Pas de rendez-vous particulier.');
    if (deadlinesTomorrow.length > 0) text.push(`Date limite demain : ${deadlinesTomorrow.map((f) => f.sender).join(', ')}.`);
    text.push(...BriefingService.renderDayChangesText(tomorrowChanges, 'Journée de demain réorganisée'));
    text.push(...BriefingService.renderMeetingPrepText(prep, 'À PRÉPARER POUR DEMAIN'));

    const dateTitle = Utils.formatDateFrench(now);
    const todo = organized.urgentItems.length + deadlinesTomorrow.length;

    // Anti-pollution : pas de mail le soir s'il n'y a rien d'utile à dire (sauf essai manuel).
    // L'objectif du jour compte comme une nouvelle les jours ouvrés (c'est le rappel demandé).
    const hasNews = todo > 0 || soon.length > 0 || moved.length > 0 || special.length > 0 || Boolean(goal) || addedOffers > 0 ||
      Boolean(applications && (applications.newAnswers.length > 0 || applications.toRelance.length > 0));
    if (!hasNews && !(options && options.force)) {
      console.log(`Débriefing du soir non envoyé : rien de nouveau à signaler (${mailCount} mail(s) sans action, aucun rendez-vous demain).`);
      return { subject: '', skipped: true };
    }
    const subject = `${todo > 0 ? `(${todo} point${todo > 1 ? 's' : ''} à voir) ` : ''}Mon Débriefing du soir • ${dateTitle}`;
    GmailApp.sendEmail(Config.getRecipientEmail(), subject, [`MON DÉBRIEFING DU SOIR`, dateTitle, '', ...text, 'Le briefing complet arrive demain à 06:00.'].join('\n'), {
      htmlBody: page('Mon Débriefing du soir', `Bonsoir ${Config.DEFAULTS.RECIPIENT_NAME}, voici le point de votre journée • ${dateTitle}`, html.join('')),
      name: 'Mon Débriefing du soir'
    });
    ReportLabelsService.runSafely();
    console.log(`Débriefing du soir envoyé : ${mailCount} mail(s), ${organized.urgentItems.length} action(s), ${special.length} rendez-vous demain.`);
    return { subject };
  };

  return {
    sendDeadlineAlerts,
    sendEveningDebrief
  };
})();
