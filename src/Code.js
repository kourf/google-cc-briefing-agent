/**
 * Google CC Briefing Agent
 * Code.js — Points d'entrée officiels (visibles dans l'éditeur Apps Script) :
 *   1. runDailyBriefing        : exécution automatique de production à 06:00:00 pile.
 *   2. runBriefingNow          : envoi immédiat sur demande (dernières 24 h).
 *   3. watchdogSafetyCheck     : filet de sécurité quotidien vers 06h30.
 *   4. reparerEtActiverBriefing: réparation et réactivation complète en un clic.
 *   5. diagnostiquerBriefing   : diagnostic de santé avec rapport par e-mail.
 *
 * @author Kouroufia
 * @version 3.0.0
 */

/**
 * Ronde de contrôle de l'Agent de Contrôle & Bon Fonctionnement (jamais bloquante).
 */
function runPreflightChecks_() {
  try {
    DevOpsAgentService.resetSession();
    DevOpsAgentService.inspectAndSelfHeal();
  } catch (error) {
    console.warn(`Contrôle préalable : ${error.message}`);
  }
}

/**
 * Chaîne complète : e-mails -> agenda -> analyse IA -> assemblage et envoi.
 * @param {number} sinceSec - Début de la période analysée (secondes UNIX).
 * @param {Object} [options]
 * @param {string|null} [options.weeklyMode] - Force la rubrique hebdomadaire (« friday », « sunday ») pour un essai.
 * @returns {Object} Résultat de BriefingService.buildAndSendBriefing.
 */
function executeBriefingPipeline_(sinceSec, options) {
  console.log(`Période analysée depuis : ${new Date(sinceSec * 1000).toISOString()}`);

  const rawEmails = GmailService.fetchUnreadEmails(sinceSec);

  // Créneau « Candidatures » (2 h, routine lancée seulement) posé avant de lire l'agenda, pour qu'il apparaisse dans le planning.
  try {
    ApplyBlockService.planToday();
  } catch (error) {
    console.warn(`Créneau Candidatures : ${Utils.redactSensitive(error.message)}`);
  }

  let agenda = { todayEvents: [], tomorrowEvents: [] };
  try {
    agenda = CalendarService.getAgenda();
  } catch (error) {
    console.warn(`Agenda : ${error.message}`);
    DevOpsAgentService.recordIncident({
      component: 'Agenda',
      severity: 'WARNING',
      resolved: true,
      message: 'Votre agenda n’a pas pu être lu ce matin.',
      solution: 'Le briefing est envoyé sans la section planning ; elle reviendra automatiquement demain.'
    });
  }

  const enrichedEmails = GeminiService.analyzeEmails(rawEmails);
  const params = { emails: enrichedEmails, agenda, recipientEmail: Config.getRecipientEmail() };
  if (options && options.weeklyMode !== undefined) params.weeklyMode = options.weeklyMode;
  return BriefingService.buildAndSendBriefing(params);
}

/**
 * Analyse IA des « Dossiers urgents » (mails + PDF joints) et mise à jour de leur mémoire.
 * Tourne à part du briefing : même si l'IA est lente, l'envoi de 06:00 n'est jamais retardé,
 * il relit simplement la dernière analyse enregistrée. N'envoie aucun e-mail.
 * @returns {number} Nombre de dossiers suivis.
 */
function preparerDossiersUrgents() {
  console.log('=== Préparation des dossiers urgents ===');
  TriggerService.ensureFollowUpTriggers(); // installe les tâches du 04/12/2026 sans action de votre part
  const result = UrgentFilesService.enrich(GmailService.getUrgentFiles(), { analyze: true });
  const count = result && result.files ? result.files.length : 0;
  console.log(`=== ${count} dossier(s) urgent(s) à jour ===`);
  return count;
}

/**
 * Suivis automatiques (toutes les 2 heures, hors briefing) : résumé des nouvelles vidéos des chaînes
 * suivies, mise à jour des candidatures (brouillons de relance), rappel la veille d'une échéance,
 * archivage des promotions de plus de 7 jours (jamais supprimées).
 * Chaque partie est indépendante : si l'une échoue, les autres tournent quand même.
 */
function preparerSuivisAutomatiques() {
  console.log('=== Suivis automatiques ===');
  const step = (label, fn) => {
    try {
      fn();
    } catch (error) {
      console.warn(`${label} : ${Utils.redactSensitive(error.message)}`);
    }
  };
  step('Rappel d’échéance', () => EveningDebriefService.sendDeadlineAlerts());
  step('Candidatures', () => JobApplicationsService.refresh());
  step('Rangement des mails de l’assistant', () => ReportLabelsService.run());
  step('Tableau des candidatures', () => CandidaturesSheetService.sync());
  step('Alertes emploi (toutes, même lues ou en Spam)', () => JobAlertsService.collect());
  step('Offres proposées et lettres', () => OfferMatchService.run());
  step('Personnage du jour', () => HistoryService.prepare());
  step('Vidéos suivies', () => VideoDigestService.prepare());
  step('Anciennes promotions (archivage)', () => PromoDigestService.archiveOld());
  console.log('=== Suivis automatiques terminés ===');
}

/**
 * Range tout de suite les briefings, débriefings et alertes (anciens compris) sous « 0. Mon assistant ».
 * Pose seulement des étiquettes : n'envoie, n'archive et ne supprime rien.
 */
function rangerMailsAssistant() {
  return ReportLabelsService.run({ all: true });
}

/**
 * Lance tout de suite l'analyse des offres en attente (note sur 10) et la préparation des lettres
 * pour les lignes marquées « Go » dans le tableau. N'envoie rien : les lettres vont dans les brouillons.
 */
function preparerOffresEtLettres() {
  console.log('=== Offres proposées et lettres de motivation ===');
  try {
    // À la main : plusieurs passages de suite tant qu'il reste des alertes et du temps (2 h entre deux passages automatiques).
    for (let pass = 0; pass < 4; pass++) {
      const alerts = JobAlertsService.collect();
      console.log(JSON.stringify(OfferMatchService.run()));
      if ((alerts.waiting === 0 && OfferMatchService.waitingCount() === 0) || !Utils.hasTimeFor(150000)) break;
    }
  } catch (error) {
    console.error(`Offres proposées : ${Utils.redactSensitive(error.stack || error.message)}`);
  }
}

/**
 * Phase 2 : à lancer une fois depuis l'éditeur pour donner les nouvelles autorisations
 * (Google Tasks, écriture dans l'agenda, rangement de Gmail, Google Drive).
 * Ne modifie rien : lit seulement, puis dit quelles autorisations sont actives.
 */
function activerPhase2() {
  // Redemande à Google toutes les autorisations du manifeste qui manquent (fenêtre « Autorisation nécessaire »).
  ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, [
    'https://www.googleapis.com/auth/tasks',
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/drive'
  ]);
  console.log('=== Phase 2 : vérification des nouvelles autorisations ===');
  const check = (label, fn) => {
    try {
      console.log(`OK  ${label} : ${fn()}`);
    } catch (error) {
      console.error(`NON ${label} : ${Utils.redactSensitive(error.message)}`);
    }
  };
  check('Google Tasks', () => {
    const lists = (Tasks.Tasklists.list({ maxResults: 100 }).items || []).map((l) => l.title);
    return `${lists.length} liste(s) : ${lists.join(', ') || 'aucune'}`;
  });
  check('Google Agenda', () => `agenda principal « ${CalendarApp.getDefaultCalendar().getName()} » accessible`);
  check('Gmail (rangement)', () => `${GmailApp.getUserLabels().length} libellé(s) visibles`);
  check('Google Drive', () => `dossier racine « ${DriveApp.getRootFolder().getName()} » accessible`);
  check('Autorisations accordées', () => {
    const info = JSON.parse(UrlFetchApp.fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${ScriptApp.getOAuthToken()}`).getContentText());
    const granted = String(info.scope || '').split(' ');
    const wanted = { tasks: 'Tasks', calendar: 'Agenda (écriture)', 'gmail.modify': 'Gmail (rangement)', drive: 'Drive' };
    return Object.keys(wanted).map((k) => `${wanted[k]} ${granted.includes(`https://www.googleapis.com/auth/${k}`) ? 'oui' : 'NON'}`).join(' • ');
  });
}

/**
 * Inventaire des newsletters (lecture seule) : qui t'écrit, combien de fois, combien restent non lus.
 * Ne se désabonne de rien et ne supprime rien. Le résultat s'affiche dans le journal d'exécution.
 */
function listerNewsletters() {
  return NewsletterAuditService.logReport(NewsletterAuditService.scan(60));
}

/**
 * État des lieux avant la refonte (lecture seule) : Google Tasks, Google Agenda et Google Drive.
 * Ne crée, ne déplace, ne renomme et ne supprime rien.
 */
function diagnostiquerRefonte() {
  RefonteDiagnosticService.run();
}

/** Se désabonne des newsletters choisies par l'utilisateur (06/12/2026 : SOS Accessoire seulement). */
function desabonnerNewslettersChoisies() {
  ['newsletter@sos-accessoire.com'].forEach((sender) => {
    const result = NewsletterAuditService.unsubscribe(sender);
    console.log(`${result.ok ? 'OK ' : 'NON'} ${sender} : ${result.detail}`);
  });
}

/** Refonte de Google Tasks — mode essai : montre le plan sans rien modifier. */
function essaiRefonteTasks() {
  TasksRefonteService.plan(true);
}

/** Refonte de Google Tasks validée le 06/12/2026 : renomme, crée, déplace. Ne supprime rien. */
function appliquerRefonteTasks() {
  TasksRefonteService.plan(false);
}

/** Liens du Doc programme dans les blocs de l'agenda — mode essai : montre ce qui changerait. */
function essaiLiensAgenda() {
  AgendaLinksService.sync(true);
}

/**
 * Recopie tout de suite les liens du Doc programme dans les blocs de l'agenda.
 * (Se fait aussi tout seul chaque matin avec le briefing.) Ne supprime aucun événement.
 */
function mettreAJourLiensAgenda() {
  AgendaLinksService.sync(false);
}

/** Semaine type actuelle de l'agenda principal (7 prochains jours). Lecture seule. */
function voirSemaineAgenda() {
  AgendaRefonteService.showWeek();
}

/** Retouches de l'agenda — mode essai : montre le plan sans rien modifier. */
function essaiRefonteAgenda() {
  AgendaRefonteService.apply(true);
}

/** Retouches de l'agenda validées le 06/12/2026 : bloc Emploi renommé, pauses de 5 min. Ne supprime rien. */
function appliquerRefonteAgenda() {
  AgendaRefonteService.apply(false);
}

/** Plan de rangement de Google Drive (proposition seulement, rien n'est déplacé). */
function planRefonteDrive() {
  DriveRefonteService.plan();
}

/** Lit les scans et documents « sans titre » de Drive et propose un nom pour chacun (rien n'est modifié). */
function proposerNomsDrive() {
  DriveRefonteService.proposeNames();
  DriveRefonteService.plan();
}

/** Lit les fichiers de formation de Drive et propose une matière pour chacun (rien n'est modifié). */
function analyserFormationDrive() {
  DriveRefonteService.analyseFormation();
  DriveRefonteService.plan();
}

/** Rangement réel de Drive, après accord de l'utilisateur. Journal d'annulation dans 99 ARCHIVES. Ne supprime rien. */
function appliquerRefonteDrive() {
  DriveRefonteService.apply();
}

/**
 * Débriefing du soir (chaque jour vers 21h) : ce qui a bougé dans la journée et ce qu'il faut
 * préparer pour demain. Peut aussi être lancé à la main pour un essai.
 */
function envoyerDebriefingDuSoir() {
  console.log('=== Débriefing du soir ===');
  try {
    const result = EveningDebriefService.sendEveningDebrief();
    console.log(result.skipped ? '=== Rien de nouveau ce soir : pas de mail ===' : `=== Débriefing envoyé : ${result.subject} ===`);
  } catch (error) {
    console.error(`Débriefing du soir : ${Utils.redactSensitive(error.stack || error.message)}`);
  }
}

/**
 * Tableau Google Sheets des candidatures : crée l'onglet propre « Candidatures » (l'onglet d'origine
 * reste intact), puis le complète avec les candidatures repérées dans Gmail. À lancer une fois.
 */
function mettreAuPropreSuiviCandidatures() {
  const result = CandidaturesSheetService.mettreAuPropre();
  console.log(result.message);
  JobApplicationsService.refresh();
  CandidaturesSheetService.sync();
}

/** Répare le tableau des candidatures (formules, hauteur des lignes, colonnes décalées). Sans suppression. */
function reparerTableauCandidatures() {
  JobApplicationsService.refresh();
  console.log(CandidaturesSheetService.reparer());
  CandidaturesSheetService.sync();
}

/** Essai manuel : envoie le débriefing tout de suite, même s'il n'y a rien de nouveau. */
function testerDebriefingDuSoir() {
  console.log('=== Essai du débriefing du soir ===');
  try {
    const result = EveningDebriefService.sendEveningDebrief({ force: true });
    console.log(`=== Débriefing d'essai envoyé : ${result.subject} ===`);
  } catch (error) {
    console.error(`Essai du débriefing : ${Utils.redactSensitive(error.stack || error.message)}`);
  }
}

/**
 * Installe les nouveautés du 04/12/2026 (suivis toutes les 2 h + débriefing de 21h) et lance
 * tout de suite une première préparation. Facultatif : elles s'installent aussi seules sous 2 heures.
 */
function installerNouveautes() {
  console.log(TriggerService.ensureFollowUpTriggers() ? 'Suivis automatiques et débriefing du soir : actifs.' : 'Installation impossible.');
  preparerSuivisAutomatiques();
}

/**
 * Affiche dans le journal ce que l'assistant a retenu pour chaque dossier urgent
 * (contacts, étapes, brouillon). Lecture seule : n'envoie et ne modifie rien.
 */
function voirDossiersUrgents() {
  const props = PropertiesService.getScriptProperties().getProperties();
  Object.keys(props)
    .filter((k) => k.indexOf('URGENT_FILE::') === 0)
    .forEach((k) => {
      try {
        const c = JSON.parse(props[k]);
        const a = c.analysis || {};
        console.log(
          [
            `=== ${k.replace('URGENT_FILE::', '')} (version ${c.version}, niveau ${a.niveau}) ===`,
            `Où on en est : ${a.etat || '-'} (montant : ${a.montant || '-'})`,
            `À faire : ${a.prochaineAction || '-'}`,
            `Contacts : ${JSON.stringify(a.contacts || [])}`,
            `Références : ${a.references || '-'}`,
            `Étapes : ${(a.etapes || []).join(' | ') || '-'}`,
            `À préparer : ${(a.aPreparer || []).join(' | ') || '-'}`,
            `Brouillon créé : ${c.draft ? `« ${c.draft.subject} » à ${c.draft.to || '(à choisir)'}` : 'non'}`,
            `Brouillon en attente : ${c.pendingDraft ? `« ${c.pendingDraft.objet} » à ${c.pendingDraft.destinataire || '(à choisir)'}\n${c.pendingDraft.corps}\nAjouts : ${(c.pendingDraft.pointsAjoutes || []).join(' | ')}` : 'non'}`
          ].join('\n')
        );
      } catch (error) {
        console.warn(`${k} illisible : ${error.message}`);
      }
    });
}

/**
 * Installe l'analyse automatique des dossiers urgents toutes les 2 heures (une seule fois),
 * puis lance une première analyse. N'envoie aucun e-mail.
 * @returns {boolean}
 */
function installerAnalyseDossiers() {
  const ok = TriggerService.ensureUrgentFilesTrigger();
  console.log(ok ? 'Analyse automatique des dossiers urgents : active (toutes les 2 heures).' : 'Installation impossible.');
  if (ok) preparerDossiersUrgents();
  return ok;
}

/**
 * Essai de la rubrique du vendredi (« Bilan de la semaine ») un autre jour.
 * Même fonctionnement que runBriefingNow, sans toucher au suivi de production.
 * @returns {Object}
 */
function testerBilanVendredi() {
  console.log('=== Essai : bilan du vendredi ===');
  runPreflightChecks_();
  return executeBriefingPipeline_(Math.floor(Date.now() / 1000) - Config.getTestLookbackHours() * 3600, { weeklyMode: 'friday' });
}

/**
 * Essai de la rubrique du dimanche (« Votre semaine à venir ») un autre jour.
 * Même fonctionnement que runBriefingNow, sans toucher au suivi de production.
 * @returns {Object}
 */
function testerSemaineDimanche() {
  console.log('=== Essai : semaine à venir du dimanche ===');
  runPreflightChecks_();
  return executeBriefingPipeline_(Math.floor(Date.now() / 1000) - Config.getTestLookbackHours() * 3600, { weeklyMode: 'sunday' });
}

/**
 * 1. EXÉCUTION AUTOMATIQUE DE PRODUCTION (06:00:00 PILE)
 * Analyse les nouveaux e-mails, l'agenda, la météo et les actualités, envoie le briefing,
 * puis se reprogramme pour le lendemain à 06:00:00 (même en cas d'erreur).
 */
function runDailyBriefing() {
  console.log('=== Briefing quotidien (production 06:00) ===');
  runPreflightChecks_();

  let lockAcquired = false;
  try {
    lockAcquired = StateService.acquireLock();
    if (!lockAcquired) {
      console.warn('Exécution annulée : une autre exécution est déjà en cours.');
      return;
    }
    if (!Config.isWeekendEnabled() && TriggerService.isWeekendNow()) {
      console.log('Briefing non envoyé aujourd’hui (week-end désactivé).');
      return;
    }
    if (StateService.hasRunToday()) {
      console.log('Le briefing a déjà été envoyé aujourd’hui.');
      return;
    }

    // Google coupe toute exécution à 6 minutes : le réveil de demain et le remplaçant sont donc posés AVANT.
    const attempt = StateService.beginAttempt();
    TriggerService.setupDailyTrigger();
    if (attempt <= 3) TriggerService.scheduleRescueTrigger();
    else TriggerService.cancelRescueTrigger();
    GeminiService.setRescueLevel(attempt);
    if (attempt > 1) console.warn(`Tentative n°${attempt} du jour : la précédente n'a pas abouti.`);

    const runStartSec = Math.floor(Date.now() / 1000);
    const result = executeBriefingPipeline_(StateService.initCheckpointIfMissing());
    StateService.recordSuccessfulRun(runStartSec);
    TriggerService.cancelRescueTrigger();
    console.log('=== Briefing quotidien envoyé avec succès ===', result.stats);
  } catch (error) {
    console.error(`Erreur critique du briefing : ${Utils.redactSensitive(error.stack || error.message)}`);
  } finally {
    if (lockAcquired) StateService.releaseLock();
    // Reprogrammation systématique : la chaîne quotidienne ne s'interrompt jamais.
    try {
      TriggerService.setupDailyTrigger();
    } catch (triggerError) {
      console.error(`Reprogrammation impossible : ${triggerError.message}`);
    }
  }
}

/**
 * Remplaçant automatique : 8 minutes après le début d'un briefing coupé par Google, recommence autrement
 * (autre modèle d'IA, puis actualités simplifiées). Ne fait rien si le briefing est déjà parti.
 */
function rattraperBriefing() {
  TriggerService.cancelRescueTrigger();
  if (StateService.hasRunToday()) return;
  runDailyBriefing();
}

/**
 * 2. ENVOI IMMÉDIAT DU BRIEFING (SUR DEMANDE)
 * Analyse les e-mails non lus des dernières TEST_LOOKBACK_HOURS heures (24 h par défaut)
 * sans modifier le checkpoint de production.
 * @returns {Object} Résultat de l'envoi.
 */
function runBriefingNow() {
  console.log('=== Envoi immédiat du briefing ===');
  runPreflightChecks_();
  const sinceSec = Math.floor(Date.now() / 1000) - Config.getTestLookbackHours() * 3600;
  try {
    const result = executeBriefingPipeline_(sinceSec);
    console.log(`=== Briefing envoyé à ${result.recipient} ===`, result.stats);
    return result;
  } catch (error) {
    console.error(`Erreur lors de l’envoi immédiat : ${Utils.redactSensitive(error.stack || error.message)}`);
    throw error;
  }
}

/**
 * 3. FILET DE SÉCURITÉ AUTOMATIQUE (WATCHDOG VERS 06:30)
 * Si le briefing de 06:00 n'est pas parti (panne Google, déclencheur perdu), il est envoyé
 * immédiatement ; dans tous les cas, le déclencheur du lendemain est vérifié.
 */
function watchdogSafetyCheck() {
  console.log('=== Watchdog de sécurité (vers 06h30) ===');
  if (StateService.hasRunToday()) {
    console.log('Briefing déjà envoyé aujourd’hui. Vérification du déclencheur de demain.');
    TriggerService.setupDailyTrigger();
    return;
  }
  console.warn('Aucun briefing envoyé ce matin : rattrapage immédiat.');
  runDailyBriefing();
}

/**
 * 4. RÉPARATION ET RÉACTIVATION COMPLÈTE EN 1 CLIC
 * - Recalibre le checkpoint sur les dernières 24 h.
 * - Réinstalle le déclencheur exact de 06:00:00 et le watchdog de 06h30.
 * - Envoie immédiatement un briefing pour confirmer la réception.
 * @returns {Object} Résultat de l'envoi.
 */
function reparerEtActiverBriefing() {
  console.log('=== Réparation et réactivation complète ===');
  StateService.resetCheckpointTo(Math.floor(Date.now() / 1000) - 24 * 3600);
  TriggerService.setupAllTriggers();
  console.log('Checkpoint recalibré et déclencheurs réinstallés. Envoi de confirmation...');
  const result = runBriefingNow();
  console.log('=== Système réparé et opérationnel ===');
  return result;
}

/**
 * 5. DIAGNOSTIC COMPLET DU SYSTÈME
 * Teste chaque composant, réinstalle les déclencheurs, envoie un rapport par e-mail,
 * puis envoie le vrai briefing.
 * @returns {string} Rapport texte.
 */
function diagnostiquerBriefing() {
  console.log('=== Diagnostic complet ===');
  const report = [];
  const logStep = (status, title, details) => {
    const line = `[${status}] ${title} : ${details}`;
    console.log(line);
    report.push({ status, line });
  };
  const check = (title, fn) => {
    try {
      fn();
    } catch (e) {
      logStep('ERREUR', title, Utils.redactSensitive(e.message));
    }
  };

  check('Service de résumé (Gemini)', () => {
    const ping = GeminiService.pingPrimaryModel();
    logStep(ping.ok ? 'OK' : 'ERREUR', 'Service de résumé (Gemini)', `${ping.detail} Modèle : ${ping.model}.`);
  });

  check('Gmail', () => {
    const unread = GmailApp.search('is:unread in:inbox', 0, 10);
    logStep('OK', 'Gmail', `${unread.length} fil(s) non lu(s) détecté(s) (échantillon de 10).`);
  });

  check('Google Agenda', () => {
    const agenda = CalendarService.getAgenda();
    logStep('OK', 'Google Agenda', `${agenda.todayEvents.length} événement(s) aujourd’hui, ${agenda.tomorrowEvents.length} demain.`);
  });

  check('Météo', () => {
    const weather = WeatherService.getWeatherReport([]);
    logStep(weather ? 'OK' : 'ATTENTION', 'Météo', weather ? `Données reçues pour ${weather.city}.` : 'Service indisponible (section omise).');
  });

  check('HugoDécrypte (YouTube)', () => {
    const yt = NewsService.checkHugoFeeds();
    const sources = `API YouTube ${yt.api ? 'OK' : 'indisponible'}, page Vidéos ${yt.page}, flux RSS ${yt.rss}`;
    logStep(
      yt.latestTitle ? 'OK' : 'ATTENTION',
      'HugoDécrypte (YouTube)',
      yt.latestTitle
        ? `Dernière vidéo longue : « ${yt.latestTitle} » (${yt.latestUrl}) — ${sources}.`
        : `Chaîne YouTube injoignable — ${sources}.`
    );
  });

  check('Déclencheurs', () => {
    const before = TriggerService.getTriggersSummary().length;
    TriggerService.setupAllTriggers();
    const after = TriggerService.getTriggersSummary().map((t) => t.handler);
    const next = Utilities.formatDate(TriggerService.calculateNextTargetDate(), Config.DEFAULTS.TIMEZONE, 'dd/MM/yyyy à HH:mm:ss');
    logStep('OK', 'Déclencheurs', `${before} avant, ${after.length} après réinstallation [${after.join(', ')}]. Prochain envoi : ${next}.`);
  });

  const recipient = Config.getRecipientEmail();
  check('Envoi du rapport', () => {
    const colors = { OK: '#047857', ATTENTION: '#B45309', ERREUR: '#B91C1C' };
    const items = report
      .map((r) => `<li style="margin-bottom:8px;color:${colors[r.status] || '#111827'};">${Utils.escapeHtml(r.line)}</li>`)
      .join('');
    const html = `<div style="font-family:sans-serif;padding:20px;">
      <h2 style="color:#111827;">Rapport de diagnostic du Briefing Quotidien</h2>
      <p>État de vos services au ${Utilities.formatDate(new Date(), Config.DEFAULTS.TIMEZONE, 'dd/MM/yyyy à HH:mm')} :</p>
      <ul>${items}</ul>
      <hr style="margin:20px 0;border:0;border-top:1px solid #E5E7EB;">
      <p style="color:#047857;font-weight:bold;">Déclencheurs de 06:00:00 et watchdog de 06h30 réinstallés.</p>
    </div>`;
    GmailApp.sendEmail(recipient, '[Diagnostic] Statut de votre Briefing Quotidien', report.map((r) => r.line).join('\n'), {
      htmlBody: html,
      name: 'Diagnostic Briefing Quotidien'
    });
    logStep('OK', 'Envoi du rapport', `Envoyé à ${recipient}.`);
  });

  check('Briefing quotidien', () => {
    runBriefingNow();
    logStep('OK', 'Briefing quotidien', 'Briefing assemblé et envoyé.');
  });

  console.log('=== Fin du diagnostic ===');
  return report.map((r) => r.line).join('\n');
}

/**
 * Écrit (ou réécrit) l'onglet « Comment ça marche » du tableau des candidatures : la légende
 * des statuts, des couleurs et des colonnes. Ne touche à aucun autre onglet.
 */
function ecrireLegendeTableau() {
  console.log(CandidaturesGuideService.write());
}
