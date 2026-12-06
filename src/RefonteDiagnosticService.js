/**
 * RefonteDiagnosticService — état des lieux de Google Drive, Google Tasks et Google Agenda
 * avant la grande réorganisation.
 *
 * Lecture seule : ne crée, ne déplace, ne renomme et ne supprime rien.
 * Le résultat s'affiche dans le journal d'exécution.
 */
const RefonteDiagnosticService = (() => {
  const TIME_BUDGET_MS = 5 * 60 * 1000;
  const tz = () => Config.DEFAULTS.TIMEZONE;
  const fmt = (date, pattern) => (date ? Utilities.formatDate(date, tz(), pattern) : '?');
  const short = (text, max = 60) => {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  };
  const caseOf = (name) => {
    const letters = String(name).replace(/[^A-Za-zÀ-ÿ]/g, '');
    if (!letters) return 'neutre';
    if (letters === letters.toUpperCase()) return 'MAJUSCULES';
    if (letters === letters.toLowerCase()) return 'minuscules';
    return 'Mixte';
  };

  const drive = (startedAt) => {
    console.log('==================== GOOGLE DRIVE ====================');
    const root = DriveApp.getRootFolder();
    const folders = [];
    const it = root.getFolders();
    while (it.hasNext()) folders.push(it.next());
    folders.sort((a, b) => a.getName().localeCompare(b.getName()));
    console.log(`Dossiers à la racine : ${folders.length}`);
    folders.forEach((f, i) => {
      let files = 0; let subs = 0;
      const fi = f.getFiles(); while (fi.hasNext() && files < 500) { fi.next(); files++; }
      const si = f.getFolders(); const subNames = [];
      while (si.hasNext() && subs < 200) { const s = si.next(); subs++; if (subNames.length < 6) subNames.push(s.getName()); }
      console.log(`D${i + 1}. ${f.getName()} [${caseOf(f.getName())}] | ${subs} sous-dossier(s), ${files} fichier(s) | modifié ${fmt(f.getLastUpdated(), 'dd/MM/yyyy')}${subNames.length ? ` | sous-dossiers : ${subNames.join(', ')}${subs > subNames.length ? '…' : ''}` : ''}`);
    });

    const rootFiles = [];
    const rf = root.getFiles();
    while (rf.hasNext()) rootFiles.push(rf.next());
    console.log(`Fichiers posés en vrac à la racine : ${rootFiles.length}`);
    rootFiles.sort((a, b) => b.getLastUpdated() - a.getLastUpdated()).slice(0, 80).forEach((f, i) => {
      console.log(`F${i + 1}. ${short(f.getName(), 70)} | ${short(f.getMimeType().replace('application/vnd.google-apps.', 'google-'), 30)} | ${fmt(f.getLastUpdated(), 'dd/MM/yyyy')}`);
    });

    // Vue d'ensemble de tous les fichiers dont l'utilisateur est propriétaire.
    const all = DriveApp.searchFiles("'me' in owners and trashed = false");
    const types = {}; const names = {}; let total = 0; let stopped = false;
    while (all.hasNext()) {
      if (Date.now() - startedAt > TIME_BUDGET_MS * 0.6) { stopped = true; break; }
      const f = all.next(); total++;
      const type = f.getMimeType().replace('application/vnd.google-apps.', 'google-').split('/').pop();
      types[type] = (types[type] || 0) + 1;
      const key = f.getName().toLowerCase().trim();
      names[key] = (names[key] || 0) + 1;
    }
    console.log(`Total de fichiers à toi : ${total}${stopped ? ' (comptage arrêté, il y en a plus)' : ''}`);
    console.log(`Par type : ${Object.keys(types).sort((a, b) => types[b] - types[a]).slice(0, 12).map((t) => `${t} ${types[t]}`).join(' • ')}`);
    const dups = Object.keys(names).filter((n) => names[n] > 1).sort((a, b) => names[b] - names[a]).slice(0, 20);
    console.log(`Noms en double (même nom plusieurs fois) : ${dups.length ? dups.map((n) => `« ${short(n, 40)} » x${names[n]}`).join(' • ') : 'aucun'}`);
  };

  const tasks = () => {
    console.log('==================== GOOGLE TASKS ====================');
    const now = new Date();
    const lists = Tasks.Tasklists.list({ maxResults: 100 }).items || [];
    lists.forEach((list, i) => {
      const items = []; let pageToken;
      do {
        const page = Tasks.Tasks.list(list.id, { maxResults: 100, showCompleted: true, showHidden: true, pageToken });
        (page.items || []).forEach((t) => items.push(t));
        pageToken = page.nextPageToken;
      } while (pageToken && items.length < 1000);
      const open = items.filter((t) => t.status !== 'completed' && t.title);
      const done = items.length - open.length;
      const overdue = open.filter((t) => t.due && new Date(t.due) < now);
      const oldest = open.reduce((min, t) => (!min || t.updated < min ? t.updated : min), null);
      console.log(`L${i + 1}. ${list.title} | ${open.length} à faire, ${done} terminée(s), ${overdue.length} en retard | plus ancienne : ${oldest ? oldest.slice(0, 10) : '-'}`);
      open.slice(0, 15).forEach((t) => {
        const due = t.due ? ` (échéance ${t.due.slice(0, 10)}${new Date(t.due) < now ? ', EN RETARD' : ''})` : '';
        console.log(`    - ${short(t.title, 80)}${due}${t.parent ? ' [sous-tâche]' : ''}`);
      });
      if (open.length > 15) console.log(`    … et ${open.length - 15} autre(s)`);
    });
  };

  const calendar = () => {
    console.log('==================== GOOGLE AGENDA ====================');
    const calendars = CalendarApp.getAllCalendars();
    const from = new Date(Date.now() - 7 * 86400000);
    const to = new Date(Date.now() + 21 * 86400000);
    calendars.forEach((cal, i) => {
      let count = 0;
      try { count = cal.getEvents(from, to).length; } catch (e) { count = -1; }
      console.log(`A${i + 1}. ${cal.getName()} | ${cal.isOwnedByMe() ? 'à toi' : 'abonnement'}${cal.isHidden() ? ', masqué' : ''}${cal.isSelected() ? '' : ', non affiché'} | ${count >= 0 ? count : '?'} événement(s) entre J-7 et J+21`);
    });

    const events = [];
    calendars.filter((c) => c.isOwnedByMe()).forEach((cal) => {
      try { cal.getEvents(from, to).forEach((e) => events.push({ cal: cal.getName(), e })); } catch (err) { /* agenda illisible */ }
    });
    events.sort((a, b) => a.e.getStartTime() - b.e.getStartTime());

    const recurring = {};
    events.forEach(({ e }) => { if (e.isRecurringEvent()) recurring[e.getTitle()] = (recurring[e.getTitle()] || 0) + 1; });
    console.log(`Événements répétitifs (titre x nombre sur 4 semaines) : ${Object.keys(recurring).sort((a, b) => recurring[b] - recurring[a]).map((t) => `« ${short(t, 40)} » x${recurring[t]}`).join(' • ') || 'aucun'}`);

    let currentDay = '';
    events.forEach(({ cal, e }) => {
      const day = fmt(e.getStartTime(), 'EEE dd/MM');
      if (day !== currentDay) { currentDay = day; console.log(`--- ${day} ---`); }
      const time = e.isAllDayEvent() ? 'journée' : `${fmt(e.getStartTime(), 'HH:mm')}-${fmt(e.getEndTime(), 'HH:mm')}`;
      console.log(`  ${time} | ${short(e.getTitle(), 70)} | ${short(cal, 25)}${e.isRecurringEvent() ? ' | répétitif' : ''}`);
    });
  };

  const run = () => {
    const startedAt = Date.now();
    const step = (label, fn) => { try { fn(); } catch (error) { console.error(`${label} illisible : ${Utils.redactSensitive(error.message)}`); } };
    step('Google Tasks', tasks);
    step('Google Agenda', calendar);
    step('Google Drive', () => drive(startedAt));
    console.log(`=== Diagnostic terminé en ${Math.round((Date.now() - startedAt) / 1000)} s. Rien n'a été modifié. ===`);
  };

  return { run, caseOf };
})();
