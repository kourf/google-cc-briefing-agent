/**
 * Google CC Briefing Agent
 * ReportLabelsService.js — Range les mails de l'assistant sous « 0. Mon assistant » dans Gmail
 * (demande de l'utilisateur du 16/12/2026).
 *
 * Trois sous-libellés : briefing du matin, débriefing du soir, alertes (rappels d'échéance, offres à saisir).
 * Un libellé est une étiquette : les mails restent dans la boîte de réception, rien n'est archivé ni supprimé.
 * Jamais bloquant : l'envoi des mails ne dépend pas de ce rangement.
 *
 * @author Kouroufia
 * @version 1.0.0
 */

const ReportLabelsService = (() => {
  const ROOT = '0. Mon assistant';
  /** Posée quand tous les anciens mails ont été rangés. */
  const BACKFILL_KEY = 'REPORT_LABELS_BACKFILL_DONE';
  const PAGE = 100;
  const MAX_BACKFILL = 1000;

  /** search : recherche Gmail large ; subject : contrôle exact de l'objet. */
  const KINDS = Object.freeze([
    { label: 'Briefing du matin', search: 'subject:"Mon Briefing Quotidien"', subject: /Mon Briefing Quotidien\s*•/i },
    { label: 'Débriefing du soir', search: 'subject:"Mon Débriefing du soir"', subject: /Mon Débriefing du soir\s*•/i },
    { label: 'Alertes', search: '(subject:"Rappel" OR subject:"Offre à saisir")', subject: /^\s*(?:Rappel\s*:\s*(?:échéance|\d+ échéances)|Offre à saisir\s*:)/i }
  ]);

  /** Libellé existant, ou créé (le parent d'abord, pour qu'il apparaisse bien en arborescence). */
  const ensureLabel = (name) => GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);

  /**
   * Range les mails de l'assistant. Sans danger si on le relance : poser deux fois la même étiquette ne change rien.
   * @param {{all?: boolean}} [options] all = tous les anciens mails ;
   *   recentOnly = seulement les 3 derniers jours, même si les anciens ne sont pas encore rangés.
   * @returns {Object<string, number>} Nombre de conversations rangées par sous-libellé.
   */
  const run = (options) => {
    const props = PropertiesService.getScriptProperties();
    const recentOnly = Boolean(options && options.recentOnly);
    const all = !recentOnly && (Boolean(options && options.all) || props.getProperty(BACKFILL_KEY) !== '1');
    const own = Config.KNOWN_ACCOUNTS.map((a) => a.email.toLowerCase());
    const counts = {};
    ensureLabel(ROOT);
    KINDS.forEach((kind) => {
      const label = ensureLabel(`${ROOT}/${kind.label}`);
      counts[kind.label] = 0;
      for (let start = 0; start < (all ? MAX_BACKFILL : PAGE); start += PAGE) {
        const threads = GmailApp.search(`from:me ${kind.search}${all ? '' : ' newer_than:3d'} -in:trash -in:spam`, start, PAGE);
        if (threads.length === 0) break;
        const first = GmailApp.getMessagesForThreads(threads).map((msgs) => msgs[0]);
        const mine = threads.filter((t, i) =>
          first[i] && kind.subject.test(first[i].getSubject() || '') && own.includes(GmailService.senderAddress(first[i].getFrom())));
        if (mine.length > 0) label.addToThreads(mine);
        counts[kind.label] += mine.length;
        if (threads.length < PAGE) break;
      }
    });
    if (all) props.setProperty(BACKFILL_KEY, '1');
    console.log(`Rangement « ${ROOT} » : ${Object.keys(counts).map((k) => `${k} ${counts[k]}`).join(', ')}.`);
    return counts;
  };

  /** À appeler juste après un envoi : une erreur ici ne doit jamais faire échouer le mail déjà parti. */
  const runSafely = () => {
    if (Utils.elapsedMs() > 240000) return; // proche de la limite de 6 minutes : le suivi de 2 h s'en chargera
    try {
      Utilities.sleep(3000); // laisse Gmail enregistrer le mail qui vient de partir
      run({ recentOnly: true });
    } catch (error) {
      console.warn(`Rangement des mails de l'assistant remis à plus tard — ${error.message}`);
    }
  };

  return { run, runSafely };
})();
