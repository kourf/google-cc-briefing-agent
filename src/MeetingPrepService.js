/**
 * Google CC Briefing Agent
 * MeetingPrepService.js — « Préparer vos rendez-vous » (demande de l'utilisateur du 04/12/2026).
 *
 * Pour chaque vrai rendez-vous (hors journée type) du jour (briefing) ou du lendemain (débriefing),
 * retrouve dans Gmail les derniers mails liés (invités du rendez-vous, ou mots distinctifs de son
 * intitulé) et les pièces jointes à avoir sous la main. Lecture seule, sans IA, jamais bloquant.
 *
 * @author Kouroufia
 * @version 1.0.0
 */

const MeetingPrepService = (() => {
  const MAX_EVENTS = 3;
  const MAILS_PER_EVENT = 3;
  const LOOKBACK_DAYS = 90;
  /** Mots trop courants pour retrouver un mail précis. */
  const GENERIC_WORDS = new Set([
    'rendez', 'vous', 'reunion', 'appel', 'call', 'meeting', 'entretien', 'point', 'visio', 'avec', 'pour', 'chez',
    'dans', 'cours', 'session', 'rappel', 'tache', 'faire', 'semaine', 'matin', 'soir', 'midi', 'apres', 'journee',
    'telephone', 'teams', 'zoom', 'google', 'meet', 'presentiel', 'distanciel', 'suivi', 'bilan', 'premier', 'premiere'
  ]);

  const plain = (text) =>
    String(text || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '');

  /** Deux mots les plus distinctifs de l'intitulé (au moins 4 lettres, hors mots courants). */
  const keywordsOf = (title) =>
    [...new Set(plain(title).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !/^\d+$/.test(w) && !GENERIC_WORDS.has(w)))]
      .sort((a, b) => b.length - a.length)
      .slice(0, 2);

  /**
   * Mails liés à un rendez-vous.
   * @param {Object} event - Événement formaté par CalendarService.
   * @returns {Array<{subject: string, from: string, day: string, url: string, attachments: Array<string>}>}
   */
  const relatedMails = (event) => {
    const clauses = [];
    (event.guests || []).forEach((g) => clauses.push(`from:${g}`, `to:${g}`));
    const words = keywordsOf(event.title);
    if (words.length > 0) clauses.push(`(${words.map((w) => `"${w}"`).join(' ')})`);
    if (clauses.length === 0) return [];
    const query = `(${clauses.join(' OR ')}) newer_than:${LOOKBACK_DAYS}d -in:trash -in:spam -subject:"Mon Briefing Quotidien" -subject:"Mon Débriefing du soir"`;
    const threads = GmailApp.search(query, 0, MAILS_PER_EVENT) || [];
    return threads.map((thread) => {
      const messages = thread.getMessages();
      const last = messages[messages.length - 1];
      const attachments = [];
      for (const msg of messages.slice(-3)) {
        try {
          msg.getAttachments({ includeInlineImages: false }).forEach((a) => attachments.push(Utils.sanitizeText(a.getName())));
        } catch {}
      }
      return {
        subject: Utils.sanitizeText(thread.getFirstMessageSubject() || '(Sans objet)').slice(0, 90),
        from: Utils.sanitizeText(String(last.getFrom() || '').replace(/<[^>]*>/, '').replace(/"/g, '')).trim(),
        day: Utilities.formatDate(last.getDate(), Config.DEFAULTS.TIMEZONE, 'dd/MM'),
        url: Utils.buildGmailUrl(thread.getId()),
        attachments: [...new Set(attachments)].slice(0, 3)
      };
    });
  };

  /**
   * Fiches de préparation des vrais rendez-vous d'une journée (au plus 3).
   * @param {Array<Object>} events - Événements de la journée (avec isRoutine).
   * @returns {Array<Object>} { title, time, location, isPhysical, conferenceLink, description, mails }
   */
  const prepare = (events) => {
    const out = [];
    for (const event of (events || []).filter((e) => !e.isRoutine).slice(0, MAX_EVENTS)) {
      if (!Utils.hasTimeFor(90000)) break; // quelques secondes par rendez-vous ; l'envoi reste prioritaire
      try {
        const mails = relatedMails(event);
        if (mails.length === 0) continue;
        out.push({
          title: event.title,
          time: event.isAllDay ? 'Toute la journée' : event.startFormatted,
          location: event.location,
          isPhysical: event.isPhysical,
          conferenceLink: event.conferenceLink || '',
          description: event.description || '',
          mails
        });
      } catch (error) {
        console.warn(`Préparation du rendez-vous « ${event.title} » : ${error.message}`);
      }
    }
    if (out.length > 0) console.log(`Préparation des rendez-vous : ${out.length} fiche(s).`);
    return out;
  };

  return {
    prepare
  };
})();
