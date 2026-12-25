/**
 * RevisionService — affiche sous chaque bloc d'étude du jour ce qu'il faut réviser.
 *
 * Le planning est une feuille Google privée de l'utilisateur (onglet « Planning », une ligne par jour).
 * Son identifiant est dans la propriété privée REVISION_SHEET_ID (le dépôt est public).
 * Lecture seule : ni la feuille ni l'agenda ne sont modifiés.
 */
const RevisionService = (() => {
  const TAB = 'Planning';

  /** Bloc de l'agenda (titre) -> colonnes du planning à afficher. */
  const RULES = [
    { block: /MCG.*MSI/i, subject: /MCG/i, columns: ['À faire', 'Cartes à revoir'] },
    { block: /Finance d['’]entreprise/i, subject: /Finance/i, columns: ['À faire', 'Cartes à revoir'] },
    { block: /Finances personnelles/i, columns: ['Finances personnelles'] },
    { block: /Anglais/i, columns: ['Anglais'] },
    { block: /Hard & Soft/i, columns: ['Hard & Soft Skills'] }
  ];

  /**
   * Ligne du planning pour une date.
   * @param {Array<Array>} values - Tableau complet, en-têtes compris.
   * @param {string} dayKey - Date « yyyy-MM-dd ».
   * @param {function(*): string} toKey - Transforme la cellule « Date » en « yyyy-MM-dd ».
   * @returns {Object|null} { 'À faire': …, … }
   */
  const rowFor = (values, dayKey, toKey) => {
    const headers = (values[0] || []).map((h) => String(h).trim());
    const dateCol = headers.indexOf('Date');
    if (dateCol < 0) return null;
    const row = values.slice(1).find((r) => toKey(r[dateCol]) === dayKey);
    if (!row) return null;
    const out = {};
    headers.forEach((h, i) => { out[h] = String(row[i] === null || row[i] === undefined ? '' : row[i]).trim(); });
    return out;
  };

  /** Lignes à afficher sous un bloc de l'agenda ([] si rien n'est prévu). */
  const linesFor = (title, row) => {
    const rule = row && RULES.find((r) => r.block.test(String(title || '')));
    if (!rule) return [];
    if (rule.subject && !rule.subject.test(row['Matière'] || '')) return [];
    return rule.columns
      .filter((c) => row[c])
      .map((c) => (c === 'Cartes à revoir' ? `Cartes à revoir : ${row[c]}` : row[c]));
  };

  /**
   * Ajoute « study » (lignes de révision) aux créneaux du jour.
   * @param {Array<Object>} events
   * @returns {Array<Object>} Les mêmes créneaux, complétés.
   */
  const decorate = (events) => {
    const id = String(PropertiesService.getScriptProperties().getProperty('REVISION_SHEET_ID') || '').trim();
    if (!id || !(events || []).some((e) => RULES.some((r) => r.block.test(e.title)))) return events;
    const sheet = SpreadsheetApp.openById(id).getSheetByName(TAB);
    if (!sheet) throw new Error(`onglet « ${TAB} » introuvable dans le planning de révision`);
    const tz = Config.DEFAULTS.TIMEZONE;
    const toKey = (v) => (v instanceof Date ? Utilities.formatDate(v, tz, 'yyyy-MM-dd') : String(v));
    const row = rowFor(sheet.getDataRange().getValues(), Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd'), toKey);
    if (!row) return events;
    return events.map((e) => Object.assign({}, e, { study: linesFor(e.title, row) }));
  };

  /** Lien du planning, à recopier chaque matin dans les blocs d'étude de l'agenda ('' sinon). */
  const linkFor = (title) => {
    const id = String(PropertiesService.getScriptProperties().getProperty('REVISION_SHEET_ID') || '').trim();
    if (!id || !RULES.some((r) => r.block.test(String(title || '')))) return '';
    return `• Planning de révision : https://docs.google.com/spreadsheets/d/${id}/edit`;
  };

  return { decorate, linkFor, _rowFor: rowFor, _linesFor: linesFor };
})();
