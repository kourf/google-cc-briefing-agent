/**
 * Google CC Briefing Agent
 * CalendarService.js — Agenda du jour et du lendemain (Google Calendar principal),
 * extraction des liens de visioconférence et mise en forme des événements.
 *
 * @author Kouroufia
 * @version 3.0.0
 */

const CalendarService = (() => {
  /** Motifs des liens de visioconférence reconnus (ordre de priorité). */
  const CONFERENCE_PATTERNS = Object.freeze([
    /https:\/\/meet\.google\.com\/[a-z0-9-]+/i,
    /https:\/\/(?:[a-z0-9-]+\.)?zoom\.us\/(?:j|my|w)\/[^\s"<>]+/i,
    /https:\/\/teams\.microsoft\.com\/(?:l\/meetup-join|meet)\/[^\s"<>]+/i,
    /https:\/\/teams\.live\.com\/meet\/[^\s"<>]+/i
  ]);

  /**
   * Clé de rapprochement entre un événement CalendarApp et un événement de l'API avancée :
   * iCalUID (identique pour toutes les occurrences d'une série) + instant de début.
   */
  const nativeKey = (iCalUID, startMs) => `${iCalUID}|${startMs}`;

  /** Longueur maximale de la description d'un créneau affichée dans le planning. */
  const MAX_DESCRIPTION_LENGTH = 160;

  /**
   * Liens de visioconférence natifs (Google Meet ajouté via le bouton de l'agenda, ou tout
   * outil intégré via conferenceData), lus en UN seul appel au service avancé Calendar.
   * Ces liens ne figurent ni dans le lieu ni dans la description : CalendarApp ne les voit pas.
   * Non bloquant : en cas d'indisponibilité du service, retour d'une table vide.
   *
   * @param {Date} timeMin - Début de la fenêtre.
   * @param {Date} timeMax - Fin de la fenêtre.
   * @returns {Map<string, string>} clé (iCalUID|début, puis iCalUID seul) -> lien.
   */
  const fetchNativeConferenceLinks = (timeMin, timeMax) => {
    const links = new Map();
    if (typeof Calendar === 'undefined' || !Calendar.Events) return links;
    try {
      const response = Calendar.Events.list('primary', {
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        singleEvents: true,
        maxResults: 250,
        fields: 'items(iCalUID,start,hangoutLink,conferenceData/entryPoints(entryPointType,uri))'
      });
      for (const item of (response && response.items) || []) {
        const video = ((item.conferenceData && item.conferenceData.entryPoints) || []).find(
          (ep) => ep.entryPointType === 'video' && ep.uri
        );
        const link = item.hangoutLink || (video && video.uri);
        if (!link || !item.iCalUID) continue;
        const start = item.start && (item.start.dateTime || item.start.date);
        if (start) links.set(nativeKey(item.iCalUID, new Date(start).getTime()), link);
        if (!links.has(item.iCalUID)) links.set(item.iCalUID, link);
      }
    } catch (error) {
      console.warn(`Liens de visioconférence natifs indisponibles : ${error.message}`);
    }
    return links;
  };

  /**
   * Lien de visioconférence natif d'un événement (occurrence exacte, sinon série).
   * @param {GoogleAppsScript.Calendar.CalendarEvent} event
   * @param {Map<string, string>} nativeLinks
   * @returns {string|null}
   */
  const findNativeLink = (event, nativeLinks) => {
    if (!nativeLinks || nativeLinks.size === 0) return null;
    let id = '';
    try {
      id = event.getId();
    } catch {
      return null;
    }
    return nativeLinks.get(nativeKey(id, event.getStartTime().getTime())) || nativeLinks.get(id) || null;
  };

  /**
   * Premier lien de visioconférence trouvé dans le lieu ou la description.
   * @param {GoogleAppsScript.Calendar.CalendarEvent} event
   * @returns {string|null}
   */
  const extractConferenceLink = (event) => {
    const text = `${event.getLocation() || ''} ${event.getDescription() || ''}`;
    for (const pattern of CONFERENCE_PATTERNS) {
      const m = text.match(pattern);
      if (m) return m[0].replace(/[).,;]+$/, '');
    }
    return null;
  };

  /**
   * Transforme un CalendarEvent en objet de présentation.
   * Priorité au lien natif (Meet / conferenceData), puis au lien trouvé dans le lieu ou la description.
   * @param {GoogleAppsScript.Calendar.CalendarEvent} event
   * @param {Map<string, string>} nativeLinks
   * @returns {Object}
   */
  const formatEvent = (event, nativeLinks) => {
    const isAllDay = event.isAllDayEvent();
    const startTime = event.getStartTime();
    const endTime = event.getEndTime();
    const diffMinutes = Math.round((endTime.getTime() - startTime.getTime()) / 60000);
    const conferenceLink = findNativeLink(event, nativeLinks) || extractConferenceLink(event);
    const location = Utils.sanitizeText(event.getLocation() || '');
    let description = '';
    try {
      description = Utils.sanitizeText(Utils.stripMarkup(event.getDescription() || ''))
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    } catch {}
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      description = `${description.slice(0, MAX_DESCRIPTION_LENGTH).replace(/\s+\S*$/, '')}…`;
    }
    let isRecurring = false;
    try {
      isRecurring = event.isRecurringEvent();
    } catch {}
    // Invités (hors vos propres adresses) : servent à retrouver les mails liés au rendez-vous.
    let guests = [];
    try {
      const own = Config.KNOWN_ACCOUNTS.map((a) => a.email.toLowerCase());
      guests = event
        .getGuestList()
        .map((g) => String(g.getEmail() || '').toLowerCase())
        .filter((e) => e && !own.includes(e) && !/calendar\.google\.com|resource\./.test(e))
        .slice(0, 5);
    } catch {}

    return {
      title: Utils.sanitizeText(event.getTitle()) || '(Sans titre)',
      isAllDay,
      isRecurring,
      startTime,
      endTime,
      startFormatted: isAllDay ? '' : Utils.formatTime(startTime),
      endFormatted: isAllDay ? '' : Utils.formatTime(endTime),
      timeFormatted: isAllDay ? 'Toute la journée' : `${Utils.formatTime(startTime)} - ${Utils.formatTime(endTime)}`,
      durationFormatted: isAllDay ? '' : Utils.formatDuration(diffMinutes),
      location,
      description,
      isPhysical: Boolean(location && !conferenceLink && !/https?:\/\//i.test(location)),
      conferenceLink,
      guests,
      calendarUrl: Utils.buildCalendarUrl(startTime)
    };
  };

  /**
   * Événements d'un jour, triés (journées entières d'abord, puis par heure).
   * @param {GoogleAppsScript.Calendar.Calendar} cal
   * @param {Date} day
   * @param {Map<string, string>} nativeLinks
   * @returns {Array<Object>}
   */
  const getEventsForDay = (cal, day, nativeLinks) =>
    cal
      .getEventsForDay(day)
      .map((event) => formatEvent(event, nativeLinks))
      .sort((a, b) => (a.isAllDay === b.isAllDay ? a.startTime.getTime() - b.startTime.getTime() : a.isAllDay ? -1 : 1));

  /** Signature d'un créneau habituel : même intitulé à la même heure. */
  const slotKey = (e) => `${e.title.toLowerCase()}|${e.startFormatted}`;

  /**
   * Marque les créneaux de la « journée type » : événements récurrents, ou présents
   * à l'identique (même intitulé, même heure) la veille ou le lendemain.
   * @param {Array<Object>} events - Événements du jour concerné.
   * @param {Array<Array<Object>>} neighbours - Événements des jours voisins.
   */
  const markRoutine = (events, neighbours) => {
    const known = new Set(neighbours.flat().map(slotKey));
    events.forEach((e) => {
      e.isRoutine = Boolean(e.isRecurring || known.has(slotKey(e))) && !e.conferenceLink;
    });
  };

  /**
   * Agenda d'aujourd'hui et de demain (fuseau du script : Europe/Paris),
   * avec repérage des créneaux habituels (journée type).
   * @returns {{todayEvents: Array<Object>, tomorrowEvents: Array<Object>}}
   */
  const getAgenda = () => {
    const cal = CalendarApp.getDefaultCalendar();
    if (!cal) {
      console.warn('Agenda principal inaccessible.');
      return { todayEvents: [], tomorrowEvents: [] };
    }
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12, 0, 0);
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12, 0, 0);

    // Fenêtre large (veille 00h -> surlendemain 00h) : couvre les événements à cheval sur minuit.
    const windowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 0);
    const windowEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2, 0, 0, 0);
    const nativeLinks = fetchNativeConferenceLinks(windowStart, windowEnd);

    const yesterdayEvents = getEventsForDay(cal, yesterday, nativeLinks);
    const todayEvents = getEventsForDay(cal, now, nativeLinks);
    const tomorrowEvents = getEventsForDay(cal, tomorrow, nativeLinks);
    markRoutine(todayEvents, [yesterdayEvents, tomorrowEvents]);
    markRoutine(tomorrowEvents, [todayEvents]);

    const routineCount = todayEvents.filter((e) => e.isRoutine).length;
    console.log(`Agenda : ${todayEvents.length} événement(s) aujourd'hui (dont ${routineCount} habituels), ${tomorrowEvents.length} demain.`);
    return { todayEvents, tomorrowEvents };
  };

  /**
   * Rendez-vous d'une période (semaine à venir), journée type exclue : les créneaux récurrents
   * (ou portant le même intitulé qu'un créneau récurrent) sont seulement comptés.
   *
   * @param {Date} start
   * @param {Date} end
   * @returns {{events: Array<Object>, routineCount: number}}
   */
  const getUpcomingEvents = (start, end) => {
    const cal = CalendarApp.getDefaultCalendar();
    if (!cal) return { events: [], routineCount: 0 };
    const nativeLinks = fetchNativeConferenceLinks(start, end);
    const all = cal
      .getEvents(start, end)
      .map((event) => formatEvent(event, nativeLinks))
      .sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
    // Journée type : créneaux récurrents, ou même intitulé présent au moins 3 jours différents.
    const routineTitles = new Set(all.filter((e) => e.isRecurring).map((e) => e.title.toLowerCase()));
    const daysByTitle = new Map();
    const tz = Config.DEFAULTS.TIMEZONE;
    all.forEach((e) => {
      const key = e.title.toLowerCase();
      if (!daysByTitle.has(key)) daysByTitle.set(key, new Set());
      daysByTitle.get(key).add(Utilities.formatDate(e.startTime, tz, 'yyyy-MM-dd'));
    });
    daysByTitle.forEach((days, title) => {
      if (days.size >= 3) routineTitles.add(title);
    });
    const events = all.filter((e) => !e.isRecurring && !routineTitles.has(e.title.toLowerCase()));
    console.log(`Semaine à venir : ${events.length} rendez-vous, ${all.length - events.length} créneaux habituels.`);
    return { events, routineCount: all.length - events.length };
  };

  return {
    getAgenda,
    getUpcomingEvents
  };
})();
