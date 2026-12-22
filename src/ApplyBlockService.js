/**
 * @fileoverview Créneau « Candidatures » de 2 heures posé chaque matin dans l'agenda (bloc de temps).
 *
 * - Routine du 21/12/2026 : du lundi au vendredi, 2 heures à partir de 8h (Config.JOB_TARGETS.blockHour / blockMinutes),
 *   seulement quand la routine emploi est lancée (Config.JOB_TARGETS.routineStart).
 * - Préparé par le briefing de 06:00, seulement un jour avec objectif et seulement s'il y a quelque chose à faire
 *   (lettre prête, offre proposée, relance prête, offre à postuler).
 * - Si l'agenda a déjà un bloc « Emploi » ou « Candidatures » ce jour-là, rien n'est créé : la liste du jour est
 *   écrite dans sa description (entre deux repères, le reste de la description est gardé).
 * - Sinon : premier créneau libre de 2 heures à partir de 8h (propriété APPLY_BLOCK_HOUR pour changer l'heure), jusqu'à 12h,
 *   puis de 14h à 18h.
 * - Un seul créneau par jour : s'il est déplacé ou supprimé, il n'est pas remis le même jour.
 * - Propriété APPLY_BLOCK = « off » : plus aucun créneau.
 */

const ApplyBlockService = (() => {
  const KEY = 'APPLY_BLOCK_TODAY';
  // Fonctions (et non constantes) : Config est chargé après ce fichier par Apps Script.
  const blockMinutes = () => Number(Config.JOB_TARGETS.blockMinutes) || 120;
  const blockTitle = () => {
    const m = blockMinutes();
    return `Candidatures (${m % 60 === 0 ? `${m / 60} h` : `${m} min`})`;
  };
  /** Anciens titres du créneau (pour le reconnaître s'il existe déjà). */
  const OLD_TITLES = /^Candidatures \((30 min|\d+ h)\)$/;
  const MARK = 'Créneau ajouté par ton assistant';
  /** Bloc emploi déjà prévu dans l'agenda (« Emploi : candidatures… »). */
  const JOB_BLOCK = /\b(emploi|candidatures?)\b/i;
  const LIST_START = '--- À faire aujourd’hui (liste de ton assistant) ---';
  const LIST_END = '--- fin de la liste ---';

  /** Description avec la liste du jour, sans toucher au reste (l'ancienne liste est remplacée). */
  const withTodo = (description, todo, url) => {
    const kept = String(description || '')
      .replace(/(?:\n|<br\s*\/?>)*--- À faire aujourd’hui[\s\S]*?--- fin de la liste ---/g, '')
      .trim();
    const list = [LIST_START, ...todo.map((t) => `- ${t}`), url ? `Ton tableau : ${url}` : '', LIST_END].filter(Boolean).join('\n');
    return kept ? `${kept}\n\n${list}` : list;
  };
  /** Nom court d'un bloc (« 🟢 Emploi : 3 candidatures » -> « Emploi »). */
  const shortTitle = (title) => String(title || '').replace(/^[^\p{L}\d]+/u, '').split(/\s*[:(—-]\s*/)[0].trim().slice(0, 40);

  const props = () => PropertiesService.getScriptProperties();
  const tz = () => Config.DEFAULTS.TIMEZONE;
  const dayOf = (d) => Utilities.formatDate(d, tz(), 'yyyy-MM-dd');
  const hourText = (d) => Utilities.formatDate(d, tz(), "H'h'mm");

  /** Ce qu'il y a à faire, d'après les chiffres du tableau (vide = pas de créneau). */
  const todoLines = (view) => {
    if (!view) return [];
    const out = [];
    const letters = (view.letters || []).length;
    if (letters > 0) out.push(`Relire et envoyer ${letters} lettre${letters > 1 ? 's' : ''} prête${letters > 1 ? 's' : ''} (Gmail > Brouillons) : ${view.letters.join(' ; ')}.`);
    if ((view.cvTips || []).length > 0) out.push('Adapter ton CV : les conseils sont dans ton briefing et dans le tableau (colonne « Analyse IA »).');
    const relances = (view.toFollowUp || []).filter((f) => f.draftReady).length;
    if (relances > 0) out.push(`Envoyer ${relances} relance${relances > 1 ? 's' : ''} prête${relances > 1 ? 's' : ''} (Gmail > Brouillons).`);
    if (view.proposalsCount > 0) out.push(`Choisir parmi ${view.proposalsCount} offre${view.proposalsCount > 1 ? 's' : ''} proposée${view.proposalsCount > 1 ? 's' : ''} : mets « Go » dans le tableau sur celles qui te plaisent.`);
    if (view.toApplyCount > 0) out.push(view.toApplyCount > 1 ? `Postuler aux ${view.toApplyCount} offres marquées « À postuler ».` : 'Postuler à l’offre marquée « À postuler ».');
    return out;
  };

  /**
   * Premier créneau libre (durée du créneau, 2 h) aujourd'hui, ou null.
   * @param {Array<{start: number, end: number}>} busy Événements de la journée (ms), hors journée entière.
   * @param {Date} now
   * @param {number} firstHour
   * @returns {Date|null}
   */
  const freeSlot = (busy, now, firstHour) => {
    const windows = [[firstHour, 12], [14, 18]];
    for (const [from, to] of windows) {
      for (let min = from * 60; min + blockMinutes() <= to * 60; min += 30) {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Math.floor(min / 60), min % 60);
        const end = start.getTime() + blockMinutes() * 60000;
        if (start.getTime() < now.getTime() + 5 * 60000) continue;
        if (busy.some((b) => b.start < end && b.end > start.getTime())) continue;
        return start;
      }
    }
    return null;
  };

  /**
   * Pose le créneau du jour (appelé par le briefing de 06:00, jamais bloquant).
   * @returns {{label: string, created: boolean}|null}
   */
  const planToday = () => {
    if (String(props().getProperty('APPLY_BLOCK') || '').trim().toLowerCase() === 'off') return null;
    const now = new Date();
    const today = dayOf(now);
    const saved = JSON.parse(props().getProperty(KEY) || 'null');
    if (saved && saved.day === today) return { label: saved.label, created: false };
    if (!CandidaturesSheetService.isWorkDay(now)) return null;
    const view = CandidaturesSheetService.forBriefing();
    const todo = todoLines(view);
    if (todo.length === 0) return null;

    const cal = CalendarApp.getDefaultCalendar();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const events = cal.getEvents(dayStart, new Date(dayStart.getTime() + 86400000));
    const remember = (label, attached) => {
      props().setProperty(KEY, JSON.stringify({ day: today, label }));
      return { label, created: !attached, attached };
    };
    // 1. Un bloc emploi existe déjà : on y écrit la liste du jour au lieu d'ajouter un créneau.
    const block = events.find((e) => !e.isAllDayEvent() && (e.getTitle() === blockTitle() || OLD_TITLES.test(e.getTitle()) || JOB_BLOCK.test(e.getTitle())));
    if (block) {
      block.setDescription(withTodo(block.getDescription(), todo, view && view.url));
      const label = `${hourText(block.getStartTime())}–${hourText(block.getEndTime())}, ton bloc « ${shortTitle(block.getTitle())} » : la liste du jour est dans sa description`;
      console.log(`Liste du jour écrite dans le bloc emploi de l'agenda (${label}).`);
      return remember(label, true);
    }
    const busy = events
      .filter((e) => !e.isAllDayEvent())
      .map((e) => ({ start: e.getStartTime().getTime(), end: e.getEndTime().getTime() }));
    const firstHour = Math.min(11, Math.max(6, Number(props().getProperty('APPLY_BLOCK_HOUR')) || Number(Config.JOB_TARGETS.blockHour) || 8));
    const start = freeSlot(busy, now, firstHour);
    if (!start) return null;
    const end = new Date(start.getTime() + blockMinutes() * 60000);
    const description = [
      `Pendant ces ${blockMinutes() % 60 === 0 ? `${blockMinutes() / 60} heures` : `${blockMinutes()} minutes`}, tu ne fais que ça (la Suisse d’abord) :`,
      ...todo.map((t) => `- ${t}`),
      '',
      view && view.url ? `Ton tableau : ${view.url}` : '',
      '',
      `${MARK}. Tu peux le déplacer ou le supprimer : il ne sera pas remis aujourd'hui.`
    ].join('\n');
    cal.createEvent(blockTitle(), start, end, { description });
    const label = `${hourText(start)}–${hourText(end)}, ajouté dans ton agenda`;
    console.log(`Créneau Candidatures posé dans l'agenda : ${label}.`);
    return remember(label, false);
  };

  /** Heure du créneau d'aujourd'hui (« 9h00–9h30 »), ou chaîne vide. */
  const todayLabel = () => {
    try {
      const saved = JSON.parse(props().getProperty(KEY) || 'null');
      return saved && saved.day === dayOf(new Date()) ? saved.label : '';
    } catch {
      return '';
    }
  };

  return {
    planToday,
    todayLabel,
    // exposés pour les tests locaux
    _freeSlot: freeSlot,
    _todoLines: todoLines,
    _withTodo: withTodo,
    _shortTitle: shortTitle
  };
})();
