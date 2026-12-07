/**
 * TasksRefonteService — réorganisation de Google Tasks validée par l'utilisateur le 06/12/2026,
 * puis tri quotidien de la boîte d'arrivée « Mes tâches ».
 *
 * Règles : ne jamais supprimer. On renomme, on crée, on déplace. Une liste vidée est renommée
 * « ARCHIVE - … » ; c'est l'utilisateur qui décidera un jour de l'effacer.
 * plan(true) = mode essai : affiche ce qui serait fait sans rien toucher.
 */
const TasksRefonteService = (() => {
  const L = {
    EMPLOI: 'EMPLOI',
    ADMIN: 'ADMINISTRATIF',
    FORMATION: 'FORMATION',
    PROJETS: 'PROJETS IA & PRO',
    MAISON: 'MAISON',
    COURSES: 'COURSES',
    PERSO: 'PERSO'
  };
  /** Listes existantes simplement renommées (on garde tout leur historique). */
  const RENAMES = {
    'Administratif': L.ADMIN,
    'IA (Intelligence Artificielle)': L.PROJETS,
    'Nouvelle appartement': L.MAISON,
    'Course': L.COURSES,
    'Personnel': L.PERSO,
    'Préparation vacances': 'LISTE - VALISE VACANCES',
    'Journée séduction': 'LISTE - RECETTES'
  };
  /** Listes fusionnées entièrement dans une autre, puis renommées « ARCHIVE - … ». */
  const MERGES = {
    'Professionnel': L.PROJETS,
    'Appartement': L.MAISON,
    'Evreux': L.MAISON,
    'Sante & Sport': L.PERSO
  };
  const CREATES = [L.EMPLOI, L.FORMATION];

  /** Règles de tri par mots-clés, testées dans cet ordre. */
  const RULES = [
    { list: L.EMPLOI, re: /reconna[iî]t|reconnaissance|candidature|entretien|\bcv\b|lettre de motiv|recrut|emploi|\bjob|suisse|int[ée]rim/i },
    { list: L.FORMATION, re: /\bd?scg\b|dscg|power ?bi|formation|excel|\bcours\b|ifrs|anglais/i },
    { list: L.ADMIN, re: /carte grise|assurance|qonto|urs?saf|imp[oô]t|banque|amende|mutuelle|\bcaf\b|logement|gardien|saiem|adresse|huissier|revolut|\bpea\b|fortuneo|gros+es+e|d[ée]marche|\brib\b|france travail|pr[ée]fecture|titre de s[ée]jour|permis|facture/i },
    { list: L.COURSES, re: /^courses?\b|supermarch|carrefour|lidl|leclerc|auchan|intermarch/i }
  ];
  const classify = (title) => {
    const rule = RULES.find((r) => r.re.test(String(title || '')));
    return rule ? rule.list : null;
  };

  const getLists = () => Tasks.Tasklists.list({ maxResults: 100 }).items || [];
  const listTasks = (listId) => {
    const items = []; let pageToken;
    do {
      const page = Tasks.Tasks.list(listId, { maxResults: 100, showCompleted: false, showHidden: false, pageToken });
      (page.items || []).forEach((t) => { if (t.status !== 'completed') items.push(t); });
      pageToken = page.nextPageToken;
    } while (pageToken);
    return items;
  };

  /** Déplace une tâche (et ses sous-tâches) vers une autre liste. */
  const moveTask = (fromId, task, toId, children) => {
    Tasks.Tasks.move(fromId, task.id, { destinationTasklist: toId });
    // Si Google a laissé les sous-tâches derrière, on les rattache au parent dans la nouvelle liste.
    const left = listTasks(fromId).filter((t) => t.parent === task.id);
    left.forEach((sub) => Tasks.Tasks.move(fromId, sub.id, { destinationTasklist: toId, parent: task.id }));
    return 1 + (children || 0);
  };

  /** Nouvelle échéance pour les tâches en retard : jours ouvrés à venir (sauf jeudi), 3 par jour. */
  const nextDueDates = (count) => {
    const tz = Config.DEFAULTS.TIMEZONE;
    const dates = [];
    const day = new Date();
    while (dates.length < count) {
      day.setDate(day.getDate() + 1);
      const weekday = Number(Utilities.formatDate(day, tz, 'u')); // 1 = lundi … 7 = dimanche
      if (weekday === 4) continue; // jeudi : jour off
      const iso = `${Utilities.formatDate(day, tz, 'yyyy-MM-dd')}T00:00:00.000Z`;
      for (let k = 0; k < 3 && dates.length < count; k++) dates.push(iso);
    }
    return dates;
  };

  /**
   * Exécute (ou simule) la réorganisation complète.
   * @param {boolean} dryRun - true : n'affiche que le plan.
   */
  const plan = (dryRun) => {
    const tag = dryRun ? '[ESSAI] ' : '';
    console.log(`=== ${dryRun ? 'Plan (mode essai, rien n’est modifié)' : 'Réorganisation de Google Tasks'} ===`);
    let lists = getLists();
    const byTitle = () => { const m = {}; lists.forEach((l) => { m[l.title] = l; }); return m; };
    let map = byTitle();
    const idFor = (title) => (map[title] ? map[title].id : `(nouvelle liste ${title})`);

    // 1. Renommer.
    Object.keys(RENAMES).forEach((oldTitle) => {
      const newTitle = RENAMES[oldTitle];
      if (map[oldTitle] && !map[newTitle]) {
        console.log(`${tag}Renommer « ${oldTitle} » en « ${newTitle} »`);
        if (!dryRun) Tasks.Tasklists.patch({ title: newTitle }, map[oldTitle].id);
      }
    });
    // 2. Créer.
    CREATES.forEach((title) => {
      if (!map[title]) {
        console.log(`${tag}Créer la liste « ${title} »`);
        if (!dryRun) Tasks.Tasklists.insert({ title });
      }
    });
    if (!dryRun) { lists = getLists(); map = byTitle(); }
    const resolve = (title) => {
      if (map[title]) return map[title];
      const old = Object.keys(RENAMES).find((k) => RENAMES[k] === title);
      return old && map[old] ? map[old] : null;
    };

    let moved = 0;
    // 3. Fusionner des listes entières.
    Object.keys(MERGES).forEach((source) => {
      const from = map[source];
      if (!from) return;
      const target = MERGES[source];
      const tasks = listTasks(from.id);
      const tops = tasks.filter((t) => !t.parent && t.title);
      tops.forEach((t) => {
        const kids = tasks.filter((c) => c.parent === t.id).length;
        console.log(`${tag}« ${source} » -> ${target} : ${t.title}${kids ? ` (+${kids} sous-tâche(s))` : ''}`);
        if (!dryRun) moved += moveTask(from.id, t, (resolve(target) || {}).id || idFor(target), kids);
      });
      console.log(`${tag}Renommer « ${source} » en « ARCHIVE - ${source} »`);
      if (!dryRun) Tasks.Tasklists.patch({ title: `ARCHIVE - ${source}` }, from.id);
    });

    // 4. Trier par mots-clés : « Mes tâches » (tout est rangé, le reste va dans PERSO),
    //    puis Personnel et Administratif (seulement ce qui est clairement ailleurs).
    const inbox = lists.find((l) => l.title === 'Mes tâches') || lists[0];
    const sorts = [
      { list: inbox, fallback: L.PERSO },
      { list: resolve(L.PERSO), fallback: null },
      { list: resolve(L.ADMIN), fallback: null }
    ];
    sorts.forEach(({ list, fallback }) => {
      if (!list) return;
      const tasks = listTasks(list.id);
      tasks.filter((t) => !t.parent && t.title).forEach((t) => {
        let target = classify(t.title) || fallback;
        const here = Object.keys(RENAMES).find((k) => k === list.title) ? RENAMES[list.title] : list.title;
        if (!target || target === here) return;
        const kids = tasks.filter((c) => c.parent === t.id).length;
        console.log(`${tag}« ${list.title} » -> ${target} : ${t.title}${kids ? ` (+${kids} sous-tâche(s))` : ''}`);
        if (!dryRun) moved += moveTask(list.id, t, (resolve(target) || {}).id, kids);
      });
    });

    // 5. Nouvelles échéances pour les tâches en retard.
    if (!dryRun) { lists = getLists(); map = byTitle(); }
    const now = new Date();
    const overdue = [];
    lists.forEach((l) => listTasks(l.id).forEach((t) => {
      if (t.due && new Date(t.due) < new Date(now.getTime() - 86400000)) overdue.push({ list: l, task: t });
    }));
    const dates = nextDueDates(overdue.length);
    overdue.forEach(({ list, task }, i) => {
      console.log(`${tag}Nouvelle échéance ${dates[i].slice(0, 10)} (était ${task.due.slice(0, 10)}) : ${task.title} [${list.title}]`);
      if (!dryRun) Tasks.Tasks.patch({ due: dates[i] }, list.id, task.id);
    });

    console.log(`=== ${dryRun ? 'Fin du plan' : `Terminé : ${moved} tâche(s) déplacée(s), ${overdue.length} échéance(s) replanifiée(s). Rien n’a été supprimé.`} ===`);
  };

  /**
   * Tri quotidien de « Mes tâches » : seules les tâches clairement reconnues sont rangées.
   * Ne fait rien tant que la réorganisation n'a pas eu lieu (listes cibles absentes).
   * @returns {number} Nombre de tâches rangées.
   */
  const sortInbox = () => {
    const lists = getLists();
    const map = {}; lists.forEach((l) => { map[l.title] = l; });
    if (!map[L.EMPLOI] || !map[L.ADMIN] || !map[L.FORMATION] || !map[L.COURSES]) return 0;
    const inbox = map['Mes tâches'] || lists[0];
    const tasks = listTasks(inbox.id);
    let count = 0;
    tasks.filter((t) => !t.parent && t.title && !isDoneNote(t, INBOX_TITLE)).forEach((t) => {
      const target = classify(t.title);
      if (!target || !map[target]) return;
      const kids = tasks.filter((c) => c.parent === t.id).length;
      count += moveTask(inbox.id, t, map[target].id, kids) > 0 ? 1 : 0;
      console.log(`Tâche rangée : « ${t.title} » -> ${target}`);
    });
    return count;
  };

  /** Listes ignorées par le briefing et le suivi : archives et listes-mémos (valise, recettes). */
  const SKIP_LIST = /^(ARCHIVE|LISTE) - /i;
  /** Tâche « Fait … » : l'utilisateur dit au secrétaire ce qu'il a fait (via Gemini ou Google Tasks). */
  const DONE_RE = /^\s*fait\b\s*[:\-–]?\s*/i;
  const INBOX_TITLE = 'Mes tâches';
  /** Une note « Fait … » n'est jamais confondue avec une vraie tâche : elle est dans « Mes tâches » (là où
   *  Gemini range ce qu'on lui dicte), sans date d'échéance, et créée ou modifiée depuis moins de 3 jours. */
  const NOTE_MAX_AGE_MS = 3 * 86400000;
  const isDoneNote = (t, listTitle) => Boolean(t && t.title) && DONE_RE.test(t.title) && listTitle === INBOX_TITLE &&
    !t.due && Date.now() - new Date(t.updated).getTime() < NOTE_MAX_AGE_MS;
  const activeLists = () => getLists().filter((l) => !SKIP_LIST.test(l.title));

  /**
   * Tâches à faire aujourd'hui et en retard, d'après leur date d'échéance (toutes les listes actives).
   * @returns {{today: Array, overdue: Array, todayCount: number, overdueCount: number, undated: number, url: string}}
   */
  const forBriefing = () => {
    const tz = Config.DEFAULTS.TIMEZONE;
    const today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
    const dueToday = [];
    const overdue = [];
    let undated = 0;
    activeLists().forEach((l) => listTasks(l.id).forEach((t) => {
      if (!t.title || isDoneNote(t, l.title)) return;
      if (!t.due) { undated++; return; }
      const day = String(t.due).slice(0, 10); // l'échéance Google Tasks est une date (sans heure)
      const item = { title: t.title, list: l.title, dueLabel: `${day.slice(8, 10)}/${day.slice(5, 7)}`, day };
      if (day < today) overdue.push(item);
      else if (day === today) dueToday.push(item);
    }));
    overdue.sort((a, b) => (a.day < b.day ? -1 : 1));
    dueToday.sort((a, b) => (a.list < b.list ? -1 : 1));
    console.log(`Tâches du jour : ${dueToday.length} aujourd'hui, ${overdue.length} en retard, ${undated} sans date.`);
    return { today: dueToday.slice(0, 15), overdue: overdue.slice(0, 10), todayCount: dueToday.length, overdueCount: overdue.length, undated, url: 'https://tasks.google.com/' };
  };

  /**
   * Titres des tâches cochées « terminée » entre deux instants (hors tâches « Fait … »).
   * @param {Date} from
   * @param {Date} to
   * @returns {Array<string>}
   */
  const completedBetween = (from, to) => {
    const titles = [];
    activeLists().forEach((l) => {
      let pageToken;
      do {
        const page = Tasks.Tasks.list(l.id, { maxResults: 100, showCompleted: true, showHidden: true, completedMin: from.toISOString(), completedMax: to.toISOString(), pageToken });
        (page.items || []).forEach((t) => {
          // Les notes « Fait … » cochées par le secrétaire ne comptent pas comme des tâches terminées.
          if (t.status === 'completed' && t.title && !(l.title === INBOX_TITLE && DONE_RE.test(t.title))) titles.push(t.title);
        });
        pageToken = page.nextPageToken;
      } while (pageToken);
    });
    return titles;
  };

  /**
   * Relève les tâches « Fait … » encore ouvertes datées de `isoDay` ou avant (une tâche créée avant 4 h
   * du matin compte pour la veille), puis les coche « terminée » pour vider la liste. Rien n'est supprimé.
   * @param {string} isoDay - « yyyy-MM-dd ».
   * @returns {Array<{day: string, text: string}>}
   */
  const takeDoneNotes = (isoDay) => {
    const tz = Config.DEFAULTS.TIMEZONE;
    const notes = [];
    const inbox = activeLists().find((l) => l.title === INBOX_TITLE);
    if (!inbox) return notes;
    listTasks(inbox.id).forEach((t) => {
      if (!isDoneNote(t, inbox.title)) return;
      const day = Utilities.formatDate(new Date(new Date(t.updated).getTime() - 4 * 3600000), tz, 'yyyy-MM-dd');
      if (day > isoDay) return; // pour le jour suivant
      const text = t.title.replace(DONE_RE, '').trim() + (t.notes ? ` (${String(t.notes).trim().slice(0, 120)})` : '');
      if (text) notes.push({ day, text });
      Tasks.Tasks.patch({ status: 'completed' }, inbox.id, t.id);
    });
    return notes;
  };

  return { plan, sortInbox, classify, forBriefing, completedBetween, takeDoneNotes, DONE_RE };
})();
