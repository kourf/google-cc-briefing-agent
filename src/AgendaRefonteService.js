/**
 * AgendaRefonteService — retouches de la semaine type validées par l'utilisateur le 06/12/2026 :
 *  1. « Emploi Suisse (3 candidatures minimum) » devient « Emploi : 3 candidatures Suisse + 3 France » ;
 *  2. 5 minutes de pause entre deux blocs collés (la fin du premier bloc avance de 5 min).
 * Le dimanche n'est pas allégé (choix de l'utilisateur). Rien n'est supprimé.
 * Chaque série n'est raccourcie qu'une seule fois (mémorisé dans les propriétés du script).
 */
const AgendaRefonteService = (() => {
  const OLD_EMPLOI = /Emploi Suisse \(3 candidatures/i;
  const NEW_EMPLOI = '🟢 Emploi : 3 candidatures Suisse + 3 France';
  const DONE_KEY = 'AGENDA_PAUSES_DONE';
  const PAUSE_MIN = 5;

  const apply = (dryRun) => {
    const tag = dryRun ? '[ESSAI] ' : '';
    const tz = Config.DEFAULTS.TIMEZONE;
    const cal = CalendarApp.getDefaultCalendar();
    const calId = cal.getId();
    const from = new Date(); from.setDate(from.getDate() + 1); from.setHours(0, 0, 0, 0);
    const to = new Date(from.getTime() + 7 * 86400000);
    const events = cal.getEvents(from, to).filter((e) => !e.isAllDayEvent());
    console.log(`=== ${dryRun ? 'Plan agenda (mode essai, rien n’est modifié)' : 'Retouches de l’agenda'} ===`);

    // 1. Renommer le bloc Emploi (toute la série).
    const renamed = {};
    events.filter((e) => OLD_EMPLOI.test(e.getTitle())).forEach((e) => {
      const id = e.getId();
      if (renamed[id]) return;
      renamed[id] = true;
      console.log(`${tag}Renommer la série « ${e.getTitle()} » en « ${NEW_EMPLOI} »`);
      if (!dryRun) e.getEventSeries().setTitle(NEW_EMPLOI);
    });

    // 2. Pauses de 5 min : un bloc répétitif suivi immédiatement d'un autre bloc.
    const done = JSON.parse(PropertiesService.getScriptProperties().getProperty(DONE_KEY) || '[]');
    const targets = {};
    const byDay = {};
    events.forEach((e) => {
      const day = Utilities.formatDate(e.getStartTime(), tz, 'yyyy-MM-dd');
      (byDay[day] = byDay[day] || []).push(e);
    });
    Object.keys(byDay).forEach((day) => {
      const list = byDay[day].sort((a, b) => a.getStartTime() - b.getStartTime());
      for (let i = 0; i < list.length - 1; i++) {
        const a = list[i];
        const b = list[i + 1];
        const minutes = (a.getEndTime() - a.getStartTime()) / 60000;
        if (a.isRecurringEvent() && a.getEndTime().getTime() === b.getStartTime().getTime() && minutes > 15) {
          targets[a.getId()] = targets[a.getId()] || { title: a.getTitle(), next: b.getTitle(), end: Utilities.formatDate(a.getEndTime(), tz, 'HH:mm') };
        }
      }
    });
    let changed = 0;
    Object.keys(targets).forEach((iCalUID) => {
      const t = targets[iCalUID];
      if (done.includes(iCalUID)) { console.log(`Déjà fait : ${t.title}`); return; }
      const masters = (Calendar.Events.list(calId, { iCalUID }).items || []).filter((m) => m.recurrence);
      if (masters.length === 0) { console.warn(`Série introuvable : ${t.title}`); return; }
      masters.forEach((m) => {
        const newEnd = new Date(new Date(m.end.dateTime).getTime() - PAUSE_MIN * 60000);
        console.log(`${tag}Pause de ${PAUSE_MIN} min : « ${t.title} » finit à ${Utilities.formatDate(newEnd, tz, 'HH:mm')} au lieu de ${t.end} (avant « ${t.next} »)`);
        if (!dryRun) {
          Calendar.Events.patch({ end: { dateTime: newEnd.toISOString(), timeZone: m.end.timeZone || tz } }, calId, m.id);
          changed++;
        }
      });
      if (!dryRun) done.push(iCalUID);
    });
    if (!dryRun) PropertiesService.getScriptProperties().setProperty(DONE_KEY, JSON.stringify(done));
    console.log(`=== ${dryRun ? 'Fin du plan' : `Terminé : ${Object.keys(renamed).length} série(s) renommée(s), ${changed} série(s) avec une pause. Rien n’a été supprimé.`} ===`);
  };

  /** Affiche les 7 prochains jours de l'agenda principal, heure par heure. Lecture seule. */
  const showWeek = () => {
    const tz = Config.DEFAULTS.TIMEZONE;
    const cal = CalendarApp.getDefaultCalendar();
    const from = new Date(); from.setDate(from.getDate() + 1); from.setHours(0, 0, 0, 0);
    const to = new Date(from.getTime() + 7 * 86400000);
    let day = '';
    cal.getEvents(from, to).forEach((e) => {
      const d = Utilities.formatDate(e.getStartTime(), tz, 'EEEE dd/MM');
      if (d !== day) { day = d; console.log(`--- ${d} ---`); }
      const time = e.isAllDayEvent() ? 'journée' : `${Utilities.formatDate(e.getStartTime(), tz, 'HH:mm')}-${Utilities.formatDate(e.getEndTime(), tz, 'HH:mm')}`;
      const desc = String(e.getDescription() || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      console.log(`${time} | ${e.getTitle()}${e.isRecurringEvent() ? '' : ' (ponctuel)'}${desc ? ` | ${desc}` : ''}`);
    });
  };

  return { apply, showWeek };
})();
