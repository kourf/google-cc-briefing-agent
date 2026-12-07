/**
 * SuiviService — le carnet de suivi quotidien du secrétaire (demande de l'utilisateur du 07/12/2026).
 *
 * Chaque matin (briefing de 06:00), la journée d'hier est notée dans un tableau Google Sheets
 * « Suivi quotidien — mon secrétaire » (une ligne par jour) :
 *  - les candidatures envoyées (Suisse / France), lues dans le tableau des candidatures ;
 *  - les tâches cochées « terminée » dans Google Tasks ;
 *  - ce que l'utilisateur dit avoir fait, par 2 moyens au choix :
 *      1. une tâche « Fait … » (créée à la main ou en disant à Gemini « Ajoute une tâche : Fait sport ») ;
 *      2. une réponse au mail « Mon Débriefing du soir ».
 * La colonne « Note perso » est libre : le secrétaire ne l'écrase jamais.
 * Le bilan du vendredi additionne la semaine. Rien n'est jamais supprimé.
 * L'identifiant du tableau est gardé dans la propriété privée SUIVI_SHEET_ID (le dépôt est public).
 */
const SuiviService = (() => {
  const SHEET_KEY = 'SUIVI_SHEET_ID';
  const TITLE = 'Suivi quotidien — mon secrétaire';
  const TAB = 'Journal';
  const HEADERS = ['Date', 'Jour', 'Candidatures Suisse', 'Candidatures France', 'Tâches terminées', 'Détail des tâches terminées', 'Ce que j’ai dit avoir fait', 'Note perso'];
  const COL = { DATE: 0, DAY: 1, CH: 2, FR: 3, TASKS: 4, TASKS_DETAIL: 5, SAID: 6, NOTE: 7 };
  const DAY_NAMES = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
  const SAID_SEPARATOR = ' | ';

  const tz = () => Config.DEFAULTS.TIMEZONE;
  const iso = (d) => Utilities.formatDate(d, tz(), 'yyyy-MM-dd');
  const dayName = (isoDay) => DAY_NAMES[Number(Utilities.formatDate(new Date(`${isoDay}T12:00:00`), tz(), 'u'))];
  const shortDate = (isoDay) => `${isoDay.slice(8, 10)}/${isoDay.slice(5, 7)}`;
  /** Début et fin d'un jour (heure de Paris). */
  const bounds = (isoDay) => {
    const start = new Date(Utilities.formatDate(new Date(`${isoDay}T12:00:00`), tz(), "yyyy-MM-dd'T'00:00:00XXX"));
    return { start, end: new Date(start.getTime() + 86400000) };
  };

  /** Range le tableau dans le dossier « 05 PERSO & FAMILLE » s'il existe (sinon il reste à la racine du Drive). */
  const moveToPersoFolder = (fileId) => {
    try {
      const folders = DriveApp.searchFolders("title contains 'PERSO' and trashed = false");
      while (folders.hasNext()) {
        const folder = folders.next();
        if (/^05\b/.test(folder.getName())) {
          DriveApp.getFileById(fileId).moveTo(folder);
          return folder.getName();
        }
      }
    } catch (e) {
      console.warn(`Suivi : tableau laissé à la racine du Drive — ${e.message}`);
    }
    return '';
  };

  /** Ouvre le tableau de suivi, ou le crée la première fois. */
  const open = () => {
    const props = PropertiesService.getScriptProperties();
    const id = props.getProperty(SHEET_KEY);
    if (id) {
      try {
        const ss = SpreadsheetApp.openById(id);
        return ss.getSheetByName(TAB) || ss.getSheets()[0];
      } catch (e) {
        console.warn(`Suivi : tableau introuvable, création d'un nouveau — ${e.message}`);
      }
    }
    const ss = SpreadsheetApp.create(TITLE);
    const sheet = ss.getSheets()[0];
    sheet.setName(TAB);
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold').setBackground('#EDE9FE').setWrap(true);
    sheet.setFrozenRows(1);
    sheet.getRange('A:A').setNumberFormat('@'); // la date reste un texte « 2026-12-07 »
    [100, 85, 95, 95, 85, 320, 360, 220].forEach((w, i) => sheet.setColumnWidth(i + 1, w));
    props.setProperty(SHEET_KEY, ss.getId());
    const folder = moveToPersoFolder(ss.getId());
    console.log(`Suivi : tableau créé${folder ? ` dans « ${folder} »` : ''}.`);
    return sheet;
  };

  const url = () => {
    const id = PropertiesService.getScriptProperties().getProperty(SHEET_KEY);
    return id ? `https://docs.google.com/spreadsheets/d/${id}/edit` : '';
  };

  /** Texte d'une réponse au débriefing, sans la partie citée (« Le … a écrit : », « > … »). */
  const cleanReply = (body) => {
    const kept = [];
    for (const raw of String(body || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (/^>/.test(line) || /^(le|on)\s.+(a écrit|wrote)\s*:?$/i.test(line) || /^le\s.+\d{4}.+\d{1,2}[:h]\d{2}/i.test(line) ||
        /^-{2,}/.test(line) || /^envoy[ée] (de|depuis) mon/i.test(line)) break;
      if (line) kept.push(line);
    }
    return kept.join(' ').slice(0, 400);
  };

  /** Vrai pour une réponse écrite par l'utilisateur (pas un second briefing rangé dans la même conversation). */
  const myReply = (m, me) => (!me || String(m.getFrom()).toLowerCase().indexOf(me) >= 0) && /^\s*(re|ré|réf|aw)\s*:/i.test(m.getSubject() || '');

  /** Réponses de l'utilisateur au débriefing envoyé le jour `isoDay`. */
  const debriefReplies = (isoDay) => {
    const me = String(Config.getRecipientEmail() || '').toLowerCase();
    const out = [];
    GmailApp.search('subject:"Débriefing du soir" newer_than:5d', 0, 10).forEach((thread) => {
      const messages = thread.getMessages();
      if (messages.length < 2 || iso(messages[0].getDate()) !== isoDay) return;
      messages.slice(1).forEach((m) => {
        if (!myReply(m, me)) return;
        const text = cleanReply(m.getPlainBody());
        if (text) out.push(text);
      });
    });
    return out;
  };

  /** Une journée de suivi va de 04h00 à 04h00 le lendemain (une réponse à 1h du matin compte pour la veille). */
  const DAY_SHIFT_MS = 4 * 3600000;
  const HIER_RE = /^\s*hier\b\s*[,:\-–]?\s*/i;

  /**
   * Réponses de l'utilisateur au briefing du matin, écrites pendant la journée `isoDay` (04h → 04h).
   * Une réponse qui commence par « hier » parle de la veille : elle est notée avec sa date.
   */
  const briefingReplies = (isoDay) => {
    const me = String(Config.getRecipientEmail() || '').toLowerCase();
    const { start, end } = bounds(isoDay);
    const from = start.getTime() + DAY_SHIFT_MS;
    const to = end.getTime() + DAY_SHIFT_MS;
    const veille = shortDate(iso(new Date(start.getTime() - 12 * 3600000)));
    const out = [];
    GmailApp.search('subject:"Mon Briefing Quotidien" newer_than:4d', 0, 10).forEach((thread) => {
      thread.getMessages().slice(1).forEach((m) => {
        const t = m.getDate().getTime();
        if (t < from || t >= to || !myReply(m, me)) return;
        const text = cleanReply(m.getPlainBody());
        if (!text) return;
        out.push(HIER_RE.test(text) ? `${text.replace(HIER_RE, '')} (le ${veille})` : text);
      });
    });
    return out;
  };

  /** Réunit tout ce que le secrétaire sait de la journée `isoDay`. */
  const collect = (isoDay) => {
    const { start, end } = bounds(isoDay);
    const day = { isoDay, suisse: 0, france: 0, tasks: [], said: [] };
    try {
      const c = CandidaturesSheetService.dayCounts(start);
      if (c) { day.suisse = c.suisse; day.france = c.france; }
    } catch (e) {
      console.warn(`Suivi : candidatures illisibles — ${e.message}`);
    }
    try {
      day.tasks = TasksRefonteService.completedBetween(start, end);
    } catch (e) {
      console.warn(`Suivi : tâches terminées illisibles — ${e.message}`);
    }
    try {
      // Une note plus ancienne (matin sans briefing) est gardée, avec sa date.
      day.said.push(...TasksRefonteService.takeDoneNotes(isoDay).map((n) => (n.day === isoDay ? n.text : `${n.text} (le ${shortDate(n.day)})`)));
    } catch (e) {
      console.warn(`Suivi : tâches « Fait » illisibles — ${e.message}`);
    }
    try {
      day.said.push(...debriefReplies(isoDay));
    } catch (e) {
      console.warn(`Suivi : réponses au débriefing illisibles — ${e.message}`);
    }
    try {
      day.said.push(...briefingReplies(isoDay));
    } catch (e) {
      console.warn(`Suivi : réponses au briefing illisibles — ${e.message}`);
    }
    return day;
  };

  /**
   * Écrit (ou complète) la ligne du jour. Ce qui était déjà noté dans « Ce que j'ai dit avoir fait »
   * est gardé, et la « Note perso » n'est jamais touchée.
   */
  const write = (sheet, day) => {
    const last = sheet.getLastRow();
    const dates = last >= 2 ? sheet.getRange(2, 1, last - 1, 1).getDisplayValues().map((r) => String(r[0]).trim()) : [];
    const index = dates.indexOf(day.isoDay);
    let said = day.said;
    if (index >= 0) {
      const before = String(sheet.getRange(index + 2, COL.SAID + 1).getValue() || '').split(SAID_SEPARATOR).map((s) => s.trim()).filter(Boolean);
      said = [...before, ...day.said.filter((s) => !before.includes(s))];
    }
    const row = [day.isoDay, dayName(day.isoDay), day.suisse, day.france, day.tasks.length, day.tasks.join(' ; '), said.join(SAID_SEPARATOR)];
    if (index >= 0) sheet.getRange(index + 2, 1, 1, row.length).setValues([row]);
    else sheet.getRange(last + 1, 1, 1, row.length).setValues([row]);
    day.said = said;
    return day;
  };

  /**
   * Note la journée d'hier (appelé par le briefing de 06:00) et renvoie le résumé à afficher.
   * @returns {Object} {label, isDayOff, suisse, france, tasksCount, tasks, said, url}
   */
  const recordYesterday = () => {
    const isoDay = iso(new Date(Date.now() - 86400000));
    const sheet = open();
    const day = write(sheet, collect(isoDay));
    const isDayOff = Number(Utilities.formatDate(new Date(`${isoDay}T12:00:00`), tz(), 'u')) === 4; // jeudi
    console.log(`Suivi de ${isoDay} : ${day.suisse} CH, ${day.france} FR, ${day.tasks.length} tâche(s), ${day.said.length} note(s).`);
    return {
      label: `${dayName(isoDay)} ${shortDate(isoDay)}`,
      isDayOff,
      suisse: day.suisse,
      france: day.france,
      tasksCount: day.tasks.length,
      tasks: day.tasks.slice(0, 6),
      said: day.said.slice(0, 6),
      url: url()
    };
  };

  /**
   * Total des jours notés entre deux dates incluses (pour le bilan du vendredi).
   * @param {string} fromIso
   * @param {string} toIso
   * @returns {{days: number, suisse: number, france: number, tasks: number, saidDays: number, url: string}|null}
   */
  const summary = (fromIso, toIso) => {
    if (!PropertiesService.getScriptProperties().getProperty(SHEET_KEY)) return null;
    const sheet = open();
    const last = sheet.getLastRow();
    if (last < 2) return null;
    const rows = sheet.getRange(2, 1, last - 1, HEADERS.length).getDisplayValues()
      .filter((r) => r[COL.DATE] >= fromIso && r[COL.DATE] <= toIso);
    if (rows.length === 0) return null;
    const sum = (col) => rows.reduce((n, r) => n + (Number(r[col]) || 0), 0);
    return {
      days: rows.length,
      suisse: sum(COL.CH),
      france: sum(COL.FR),
      tasks: sum(COL.TASKS),
      saidDays: rows.filter((r) => String(r[COL.SAID]).trim()).length,
      url: url()
    };
  };

  /** Comment dire au secrétaire ce qu'on a fait (texte commun au briefing et au débriefing). */
  const HOW_TO = 'Pour noter ce que tu as fait : réponds en une ligne à ce briefing ou au débriefing du soir (commence par « hier » si tu parles de la veille), ou dis à Gemini « Ajoute une tâche : Fait sport 30 min ». Une tâche finie dans Google Tasks ? Coche-la, elle est comptée toute seule.';

  return { open, recordYesterday, summary, url, HOW_TO, _cleanReply: cleanReply };
})();
