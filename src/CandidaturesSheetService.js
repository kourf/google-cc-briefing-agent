/**
 * Google CC Briefing Agent
 * CandidaturesSheetService.js — Tableau Google Sheets de suivi des candidatures (demande du 05/12/2026).
 *
 * 1. mettreAuPropre() (une seule fois, à la main) : crée un onglet propre « Candidatures » à partir de
 *    l'onglet d'origine, qui reste intact (rien n'est effacé). Colonnes réparées, dates au format
 *    jj/mm/aaaa, statut en liste déroulante, couleurs automatiques, jours sans réponse calculés.
 * 2. sync() (toutes les 2 heures) : ajoute les candidatures repérées dans Gmail qui manquent au tableau
 *    et fait avancer les statuts (réponse, entretien, refus). Ne descend jamais un statut et ne supprime
 *    jamais de ligne : vos saisies manuelles sont respectées.
 * 3. forBriefing() : chiffres du tableau pour le briefing (à postuler, à relancer).
 *
 * @author Kouroufia
 * @version 1.0.0
 */

const CandidaturesSheetService = (() => {
  const TAB = 'Candidatures';
  const VIEW_KEY = 'CANDIDATURES_SHEET_VIEW';
  const DAY_MS = 86400000;

  const HEADERS = Object.freeze([
    'N°', 'Date d’envoi', 'Entreprise', 'Poste', 'Ville', 'Contrat', 'Lien de l’offre', 'Contact',
    'E-mail / LinkedIn du contact', 'Statut', 'Dernière nouvelle', 'Jours sans réponse', 'Relance conseillée le',
    'Prochaine étape', 'Ma note (1-5)', 'Infos entreprise', 'Notes', 'Détail de l’offre', 'Origine', 'Mail (Gmail)',
    'Note IA /10', 'Analyse IA (atouts, manques, pièges)', 'Mon CV adapté'
  ]);
  /** Index (0-based) des colonnes. */
  const COL = Object.freeze({
    NUM: 0, DATE: 1, COMPANY: 2, JOB: 3, CITY: 4, CONTRACT: 5, LINK: 6, CONTACT: 7, CONTACT_MAIL: 8,
    STATUS: 9, LAST_NEWS: 10, DAYS: 11, RELANCE: 12, NEXT: 13, NOTE: 14, INFOS: 15, NOTES: 16, DETAIL: 17,
    ORIGIN: 18, MAIL: 19, SCORE: 20, ANALYSIS: 21, CV: 22
  });
  const WIDTHS = [40, 95, 170, 260, 130, 140, 200, 120, 180, 110, 110, 90, 110, 220, 70, 240, 260, 260, 110, 110, 80, 360, 330];

  const STATUS = Object.freeze({
    PROPOSED: 'Proposée', GO: 'Go', LETTER: 'Lettre prête',
    TODO: 'À postuler', SENT: 'Postulé', RELANCED: 'Relancé', ANSWER: 'Réponse reçue',
    INTERVIEW: 'Entretien', OFFER: 'Offre reçue', REFUSED: 'Refus', DROPPED: 'Sans suite',
    EXPIRED: 'Expirée' // offre proposée restée sans « Go » (ménage automatique)
  });
  const STATUS_LIST = Object.values(STATUS);
  /** Ordre de progression : un statut ne recule jamais. Refus et Sans suite sont définitifs. */
  const RANK = { 'Proposée': 0, 'Go': 0, 'Lettre prête': 0, 'À postuler': 0, 'Postulé': 1, 'Relancé': 2, 'Réponse reçue': 3, 'Entretien': 4, 'Offre reçue': 5, 'Refus': 9, 'Sans suite': 9, 'Expirée': 0 };
  const FROM_MAIL_STATUS = { envoyee: STATUS.SENT, reponse: STATUS.ANSWER, entretien: STATUS.INTERVIEW, refus: STATUS.REFUSED };

  const tz = () => Config.DEFAULTS.TIMEZONE;
  const sheetId = () => Config.CANDIDATURES_SHEET.id;
  const sheetUrl = () => `https://docs.google.com/spreadsheets/d/${sheetId()}/edit`;

  /** Nom simplifié pour comparer deux entreprises (« Forvis Mazars in Switzerland » ≈ « mazars.ch »). */
  const simplify = (text) =>
    String(text || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/@/g, ' ')
      .replace(/\.(ch|fr|com|net|org|io|de|eu)\b/g, ' ')
      .replace(/\b(sa|sarl|sas|ag|gmbh|ltd|group|groupe|in switzerland|suisse|switzerland|france|hr|jobs?|careers?|recrutement|recruiting|no-?reply)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  /** Entreprise pas encore connue : ne doit jamais servir à rapprocher deux candidatures. */
  const UNKNOWN_COMPANY = /non indiqu|non spécifi|non précis|à préciser|a preciser|anonyme|confidenti/i;
  /** Même intitulé de poste (accents, ponctuation et casse ignorés). */
  const sameJobTitle = (a, b) => {
    const x = simplify(a);
    return x.length >= 6 && x === simplify(b) && !/voir le mail/i.test(String(a));
  };

  const sameCompany = (a, b) => {
    if (UNKNOWN_COMPANY.test(String(a)) || UNKNOWN_COMPANY.test(String(b))) return false;
    const x = simplify(a);
    const y = simplify(b);
    if (!x || !y) return false;
    if (x === y) return true;
    // Un nom court (« EY ») doit être un mot entier : « Berney » n'est pas « EY ».
    const holds = (big, small) => (small.length >= 4 && !OfferDedup.isCommonWord(small) ? big.includes(small) : ` ${big} `.includes(` ${small} `) && !OfferDedup.isCommonWord(small));
    if (holds(x, y) || holds(y, x)) return true;
    const wordsX = x.split(' ').filter((w) => w.length >= 4 && !OfferDedup.isCommonWord(w));
    return wordsX.some((w) => y.split(' ').includes(w));
  };

  /** « 19/09 », « 20/05/2026 » ou une vraie date -> Date (année en cours, ou précédente si la date serait future). */
  const toDate = (value) => {
    if (value instanceof Date && !isNaN(value.getTime())) return value;
    const m = String(value || '').trim().match(/^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2,4}))?$/);
    if (!m) return null;
    const now = new Date();
    let year = m[3] ? Number(m[3].length === 2 ? `20${m[3]}` : m[3]) : now.getFullYear();
    let date = new Date(year, Number(m[2]) - 1, Number(m[1]), 12);
    if (!m[3] && date.getTime() > now.getTime() + DAY_MS) date = new Date(year - 1, Number(m[2]) - 1, Number(m[1]), 12);
    return isNaN(date.getTime()) ? null : date;
  };

  const CONTRACT_WORDS = /%|cdd|cdi|stage|temps|tempor|int[ée]rim|freelance|alternance|apprenti|mission|fixed|permanent/i;

  /**
   * Répare une ligne de l'onglet d'origine : texte coupé à la virgule et déversé dans les colonnes
   * voisines (« Groupe international d'audit » | « de fiscalité et de conseil… » | « 100% »).
   * @param {Object} row Valeurs brutes par nom de colonne.
   * @returns {Array} Ligne au format HEADERS.
   */
  const cleanRow = (row, index) => {
    let infos = String(row.infos || '').trim();
    let note = String(row.note || '').trim();
    // « 100% » est stocké par Google comme le nombre 1 : on le réécrit en pourcentage.
    let contract = typeof row.contract === 'number' && row.contract > 0 && row.contract <= 1
      ? `${Math.round(row.contract * 100)}%`
      : String(row.contract || '').trim();
    const extraNotes = [];
    if (note && !/^[1-5]([.,]\d)?$/.test(note)) {
      if (/reference code|référence|ps\s*:/i.test(note)) {
        extraNotes.push(note.replace(/\s*\n+\s*/g, ' — '));
      } else {
        infos = [infos, note].filter(Boolean).join(', ');
        if (contract && !CONTRACT_WORDS.test(contract)) {
          infos = `${infos}, ${contract}`;
          contract = '';
        }
      }
      note = '';
    }
    const date = toDate(row.date);
    let status = STATUS_LIST.find((s) => s.toLowerCase() === String(row.status || '').trim().toLowerCase()) || '';
    if (!status) status = date ? STATUS.SENT : STATUS.TODO;
    let next = String(row.next || '').trim();
    if (status !== STATUS.TODO && /^envoi de la candidature/i.test(next)) next = `Attendre la réponse ; relancer si rien après ${Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS} jours`;
    if (!next && status === STATUS.TODO) next = 'Envoyer la candidature';
    const notes = [String(row.notes || '').trim(), ...extraNotes].filter(Boolean).join('\n');
    const out = new Array(HEADERS.length).fill('');
    out[COL.NUM] = index;
    out[COL.DATE] = date || '';
    out[COL.COMPANY] = String(row.company || '').trim();
    out[COL.JOB] = String(row.job || '').trim();
    out[COL.CITY] = String(row.city || '').trim();
    out[COL.CONTRACT] = contract;
    out[COL.LINK] = String(row.link || '').trim();
    out[COL.CONTACT] = String(row.contact || '').trim();
    out[COL.CONTACT_MAIL] = String(row.contactMail || '').trim();
    out[COL.STATUS] = status;
    out[COL.LAST_NEWS] = toDate(row.relance) || '';
    out[COL.NEXT] = next;
    out[COL.NOTE] = note ? Number(note.replace(',', '.')) : '';
    out[COL.INFOS] = infos;
    out[COL.NOTES] = notes;
    out[COL.DETAIL] = String(row.detail || '').trim();
    out[COL.ORIGIN] = 'Saisie manuelle';
    return out;
  };

  /** Colonnes reconnues dans l'onglet d'origine (en-têtes tels que vous les aviez écrits). */
  const SOURCE_HEADERS = {
    num: /^n°$/i, company: /^entreprise$/i, city: /^ville/i, job: /^titre du poste|^poste$/i, infos: /^infos entreprise/i,
    note: /^ma note/i, contract: /^type de contrat|^contrat$/i, link: /^lien/i, contact: /^nom du contact/i,
    contactMail: /^email|^e-mail/i, date: /^date d.envoi/i, status: /^statut/i, relance: /^date de relance/i,
    next: /^prochaine/i, notes: /^notes/i, detail: /^d[ée]tail/i
  };

  /** Formules de la ligne r (1-based) : jours sans réponse et date de relance conseillée. */
  const formulasFor = (r) => [
    `=IF(AND(B${r}<>"",OR(J${r}="${STATUS.SENT}",J${r}="${STATUS.RELANCED}")),TODAY()-IF(K${r}<>"",K${r},B${r}),"")`,
    `=IF(AND(B${r}<>"",J${r}="${STATUS.SENT}"),B${r}+${Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS},"")`
  ];

  /**
   * Couleurs automatiques. Formules sans virgule ni point-virgule (« * » au lieu de ET) pour
   * fonctionner quelle que soit la langue du tableau.
   */
  const applyColorRules = (sheet, lastRow) => {
    const all = sheet.getRange(2, 1, Math.max(lastRow, 200) - 1, HEADERS.length);
    const rule = (formula, bg, color) => {
      const b = SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(formula).setBackground(bg).setRanges([all]);
      if (color) b.setFontColor(color);
      return b.build();
    };
    const days = Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS;
    sheet.setConditionalFormatRules([
      rule(`=$J2="${STATUS.REFUSED}"`, '#F3F4F6', '#6B7280'),
      rule(`=$J2="${STATUS.DROPPED}"`, '#F3F4F6', '#6B7280'),
      rule(`=$J2="${STATUS.EXPIRED}"`, '#F3F4F6', '#6B7280'),
      rule(`=$J2="${STATUS.INTERVIEW}"`, '#DCFCE7'),
      rule(`=$J2="${STATUS.OFFER}"`, '#DCFCE7'),
      rule(`=($J2="${STATUS.SENT}")*(N($L2)>=${days})`, '#FFEDD5'),
      rule(`=($J2="${STATUS.RELANCED}")*(N($L2)>=${days})`, '#FFEDD5'),
      rule(`=$J2="${STATUS.ANSWER}"`, '#DBEAFE'),
      rule(`=$J2="${STATUS.TODO}"`, '#EFF6FF'),
      rule(`=$J2="${STATUS.PROPOSED}"`, '#FEF9C3'),
      rule(`=$J2="${STATUS.GO}"`, '#E0E7FF'),
      rule(`=$J2="${STATUS.LETTER}"`, '#E0E7FF')
    ]);
  };

  /** Mise en forme complète de l'onglet propre (idempotente). */
  const formatSheet = (sheet, rowCount) => {
    const lastRow = Math.max(rowCount + 1, 200);
    if (sheet.getMaxRows() < lastRow) sheet.insertRowsAfter(sheet.getMaxRows(), lastRow - sheet.getMaxRows());
    const header = sheet.getRange(1, 1, 1, HEADERS.length);
    header.setValues([HEADERS]).setFontWeight('bold').setFontColor('#FFFFFF').setBackground('#1F3A5F')
      .setVerticalAlignment('middle').setWrap(true);
    sheet.setRowHeight(1, 36);
    sheet.setFrozenRows(1);
    sheet.setFrozenColumns(3);
    WIDTHS.forEach((w, i) => sheet.setColumnWidth(i + 1, w));

    const body = sheet.getRange(2, 1, lastRow - 1, HEADERS.length);
    body.setVerticalAlignment('top').setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP).setFontSize(10);
    sheet.getRange(2, COL.DATE + 1, lastRow - 1, 1).setNumberFormat('dd/MM/yyyy');
    sheet.getRange(2, COL.LAST_NEWS + 1, lastRow - 1, 1).setNumberFormat('dd/MM/yyyy');
    sheet.getRange(2, COL.RELANCE + 1, lastRow - 1, 1).setNumberFormat('dd/MM/yyyy');
    sheet.getRange(2, COL.DAYS + 1, lastRow - 1, 1).setNumberFormat('0').setHorizontalAlignment('center');
    sheet.getRange(2, COL.NUM + 1, lastRow - 1, 1).setHorizontalAlignment('center');
    sheet.getRange(2, COL.NOTE + 1, lastRow - 1, 1).setHorizontalAlignment('center');
    sheet.getRange(2, COL.MAIL + 1, lastRow - 1, 1).setFontColor('#6B7280');

    sheet.getRange(2, COL.STATUS + 1, lastRow - 1, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(STATUS_LIST, true).setAllowInvalid(false).build()
    );
    sheet.getRange(2, COL.NOTE + 1, lastRow - 1, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireNumberBetween(1, 5).setAllowInvalid(false)
        .setHelpText('Votre intérêt pour ce poste, de 1 (faible) à 5 (très fort).').build()
    );

    applyColorRules(sheet, lastRow);

    if (sheet.getFilter()) sheet.getFilter().remove();
    sheet.getRange(1, 1, Math.max(rowCount + 1, 2), HEADERS.length).createFilter();
  };

  /**
   * Met à niveau un onglet créé avant l'arrivée des offres proposées : ajoute les colonnes
   * « Note IA /10 » et « Analyse IA » et les nouveaux statuts (Proposée, Go, Lettre prête).
   * Ne touche à aucune donnée existante. Idempotent.
   */
  const ensureColumns = (sheet) => {
    if (sheet.getMaxColumns() < HEADERS.length) sheet.insertColumnsAfter(sheet.getMaxColumns(), HEADERS.length - sheet.getMaxColumns());
    // Colonne « Mon CV adapté » (demande du 11/12/2026) : ajoutée en dernier, sans toucher aux autres.
    if (String(sheet.getRange(1, COL.CV + 1).getValue()).trim() !== HEADERS[COL.CV]) {
      sheet.getRange(1, COL.CV + 1).setValue(HEADERS[COL.CV])
        .setFontWeight('bold').setFontColor('#FFFFFF').setBackground('#1F3A5F').setVerticalAlignment('middle').setWrap(true);
      sheet.setColumnWidth(COL.CV + 1, WIDTHS[COL.CV]);
      sheet.getRange(2, COL.CV + 1, Math.max(sheet.getMaxRows() - 1, 1), 1)
        .setVerticalAlignment('top').setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP).setFontSize(10);
      if (sheet.getFilter()) {
        sheet.getFilter().remove();
        sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 2), HEADERS.length).createFilter();
      }
      console.log('Tableau des candidatures : colonne « Mon CV adapté » ajoutée.');
    }
    const current = sheet.getRange(1, COL.SCORE + 1, 1, 2).getValues()[0];
    if (String(current[0]).trim() === HEADERS[COL.SCORE] && String(current[1]).trim() === HEADERS[COL.ANALYSIS]) return false;
    const rows = Math.max(sheet.getMaxRows() - 1, 1);
    sheet.getRange(1, COL.SCORE + 1, 1, 2).setValues([[HEADERS[COL.SCORE], HEADERS[COL.ANALYSIS]]])
      .setFontWeight('bold').setFontColor('#FFFFFF').setBackground('#1F3A5F').setVerticalAlignment('middle').setWrap(true);
    sheet.setColumnWidth(COL.SCORE + 1, WIDTHS[COL.SCORE]);
    sheet.setColumnWidth(COL.ANALYSIS + 1, WIDTHS[COL.ANALYSIS]);
    sheet.getRange(2, COL.SCORE + 1, rows, 1).setNumberFormat('0.0').setHorizontalAlignment('center').setFontWeight('bold');
    sheet.getRange(2, COL.SCORE + 1, rows, 2).setVerticalAlignment('top').setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP).setFontSize(10);
    sheet.getRange(2, COL.STATUS + 1, rows, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(STATUS_LIST, true).setAllowInvalid(false)
        .setHelpText('« Go » : je prépare la lettre de motivation dans vos brouillons Gmail (rien n’est envoyé).').build()
    );
    applyColorRules(sheet, rows + 1);
    if (sheet.getFilter()) {
      sheet.getFilter().remove();
      sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 2), HEADERS.length).createFilter();
    }
    console.log('Tableau des candidatures : colonnes « Note IA /10 » et « Analyse IA » ajoutées, statuts Proposée / Go / Lettre prête disponibles.');
    return true;
  };

  /**
   * Écrit les formules des colonnes calculées sur les lignes données. Selon la langue du tableau,
   * Google attend « , » ou « ; » entre les arguments : on essaie l'un, puis l'autre si erreur.
   */
  const writeFormulas = (sheet, firstRow, count) => {
    if (count <= 0) return;
    const build = (sep) => {
      const rows = [];
      for (let r = firstRow; r < firstRow + count; r++) rows.push(formulasFor(r).map((f) => (sep === ',' ? f : f.replace(/,/g, sep))));
      return rows;
    };
    const range = sheet.getRange(firstRow, COL.DAYS + 1, count, 2);
    range.setFormulas(build(','));
    SpreadsheetApp.flush();
    if (/^#(ERROR|ERREUR)/i.test(String(sheet.getRange(firstRow, COL.RELANCE + 1).getDisplayValue()))) {
      range.setFormulas(build(';'));
    }
  };

  /** Hauteur de ligne fixe (les longs textes restent coupés, le tableau reste lisible). */
  const fixRowHeights = (sheet, firstRow, count) => {
    if (count > 0) sheet.setRowHeightsForced(firstRow, count, 21);
  };

  /** Lit et nettoie les lignes de l'onglet d'origine (sans le modifier). */
  const readSourceRows = (book) => {
    const source = book.getSheetByName(Config.CANDIDATURES_SHEET.sourceTab) || book.getSheets().find((s) => s.getName() !== TAB);
    const values = source.getDataRange().getValues();
    const headerIndex = values.findIndex((r) => r.some((c) => /^entreprise$/i.test(String(c).trim())));
    if (headerIndex < 0) throw new Error(`en-tête « Entreprise » introuvable dans l’onglet « ${source.getName()} »`);
    const header = values[headerIndex].map((c) => String(c).trim());
    const colOf = {};
    Object.keys(SOURCE_HEADERS).forEach((k) => {
      colOf[k] = header.findIndex((h) => SOURCE_HEADERS[k].test(h));
    });
    const rows = [];
    for (const r of values.slice(headerIndex + 1)) {
      const raw = {};
      Object.keys(colOf).forEach((k) => {
        raw[k] = colOf[k] >= 0 ? r[colOf[k]] : '';
      });
      if (!String(raw.company || '').trim() && !String(raw.job || '').trim()) continue;
      rows.push(cleanRow(raw, rows.length + 1));
    }
    return { source, rows };
  };

  /**
   * Répare l'onglet « Candidatures » déjà créé : formules, hauteur des lignes, et colonnes
   * « Contrat » / « Infos entreprise » des lignes saisies à la main (recalculées depuis l'onglet
   * d'origine). Ne supprime aucune ligne et ne touche pas aux autres colonnes.
   * @returns {string}
   */
  const reparer = () => {
    const book = SpreadsheetApp.openById(sheetId());
    const sheet = book.getSheetByName(TAB);
    if (!sheet) return `Pas d’onglet « ${TAB} » : lancez d’abord mettreAuPropreSuiviCandidatures.`;
    ensureColumns(sheet);
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return 'Tableau vide : rien à réparer.';
    let data = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
    const { rows: clean } = readSourceRows(book);
    let fixed = 0;

    // Lignes ajoutées automatiquement : retire celles que la détection (améliorée) ne reconnaît plus
    // comme candidatures, fusionne les doublons d'une ligne saisie à la main, corrige l'employeur.
    let removed = 0;
    let apps = [];
    try {
      apps = JSON.parse(PropertiesService.getScriptProperties().getProperty('JOB_APPLICATIONS') || '{}').applications || [];
    } catch {
      apps = [];
    }
    for (let i = data.length - 1; i >= 0; i--) {
      const r = data[i];
      if (!/\(auto\)/.test(String(r[COL.ORIGIN]))) continue;
      const app = apps.find((a) => String(r[COL.MAIL]).includes(a.id));
      const manual = app && data.find((m, j) => j !== i && String(m[COL.ORIGIN]).trim() === 'Saisie manuelle' && !String(m[COL.MAIL]).trim() &&
        sameCompany(m[COL.COMPANY], app.company) && (!toDate(m[COL.DATE]) || Math.abs(toDate(m[COL.DATE]).getTime() - app.sentAt) <= 21 * DAY_MS));
      if (manual) sheet.getRange(data.indexOf(manual) + 2, COL.MAIL + 1).setValue(app.url);
      // Une ligne qui n'est plus dans la mémoire Gmail (limitée aux 20 dernières) est gardée telle quelle.
      if (!app) continue;
      if (manual) {
        sheet.deleteRow(i + 2);
        removed++;
        continue;
      }
      if (app.company && String(r[COL.COMPANY]).trim() !== app.company) sheet.getRange(i + 2, COL.COMPANY + 1).setValue(app.company);
      const job = app.job || jobFromSubject(app.subject);
      if (job && String(r[COL.JOB]).trim() !== job) sheet.getRange(i + 2, COL.JOB + 1).setValue(job);
    }
    if (removed > 0) {
      SpreadsheetApp.flush();
      data = sheet.getRange(2, 1, Math.max(sheet.getLastRow() - 1, 1), HEADERS.length).getValues();
    }
    data.forEach((r, i) => {
      if (String(r[COL.ORIGIN]).trim() !== 'Saisie manuelle') return;
      const ref = clean.find((c) => c[COL.NUM] === Number(r[COL.NUM]) && c[COL.COMPANY] === String(r[COL.COMPANY]).trim());
      if (!ref) return;
      const contractNow = typeof r[COL.CONTRACT] === 'number' && r[COL.CONTRACT] > 0 && r[COL.CONTRACT] <= 1 ? `${Math.round(r[COL.CONTRACT] * 100)}%` : String(r[COL.CONTRACT]);
      if (ref[COL.CONTRACT] !== contractNow || ref[COL.INFOS] !== String(r[COL.INFOS])) {
        sheet.getRange(i + 2, COL.CONTRACT + 1).setValue(ref[COL.CONTRACT]);
        sheet.getRange(i + 2, COL.INFOS + 1).setValue(ref[COL.INFOS]);
        fixed++;
      }
    });
    const rowsNow = Math.max(sheet.getLastRow() - 1, 0);
    writeFormulas(sheet, 2, rowsNow);
    fixRowHeights(sheet, 2, rowsNow);
    applyColorRules(sheet, rowsNow + 1);
    SpreadsheetApp.flush();
    saveView(sheet);
    const message = `Tableau réparé : ${rowsNow} ligne(s), ${fixed} ligne(s) corrigée(s) (contrat / infos entreprise), ${removed} ligne(s) automatique(s) retirée(s) (pas une candidature, ou doublon d’une ligne saisie à la main).`;
    console.log(message);
    return message;
  };

  /**
   * Crée l'onglet propre « Candidatures » à partir de l'onglet d'origine (laissé intact).
   * @returns {{created: boolean, rows: number, message: string}}
   */
  const mettreAuPropre = () => {
    const book = SpreadsheetApp.openById(sheetId());
    if (book.getSheetByName(TAB)) {
      return { created: false, rows: 0, message: `L’onglet « ${TAB} » existe déjà : rien n’a été modifié.` };
    }
    const { source, rows } = readSourceRows(book);

    const sheet = book.insertSheet(TAB, 0);
    formatSheet(sheet, rows.length);
    if (rows.length > 0) {
      sheet.getRange(2, 1, rows.length, HEADERS.length).setValues(rows);
      writeFormulas(sheet, 2, rows.length);
      fixRowHeights(sheet, 2, rows.length);
    }
    book.setActiveSheet(sheet);
    SpreadsheetApp.flush();
    console.log(`Suivi des candidatures : onglet « ${TAB} » créé avec ${rows.length} ligne(s). L’onglet « ${source.getName()} » est conservé tel quel.`);
    return { created: true, rows: rows.length, message: `Onglet « ${TAB} » créé (${rows.length} candidatures).` };
  };

  /** Intitulé du poste à partir de l'objet du mail (« Candidature – Comptable H/F » -> « Comptable H/F »). */
  const jobFromSubject = (subject) =>
    String(subject || '')
      .replace(/^(?:\s*(?:re|tr|fwd?|aw|wg)\s*:\s*)+/i, '')
      .replace(/\[[^\]]*\]\s*/g, '')
      .replace(/^(?:votre\s+)?(?:candidature|application|bewerbung)(?:\s+(?:spontanée|pour le poste( de)?|au poste( de)?|pour|for|als))?\s*[:–—-]?\s*/i, '')
      .replace(/^(?:confirmation de candidature|accusé de réception)\s*[:–—-]?\s*/i, '')
      .replace(/^.*?\bpour (?:le|l['’]) ?(?:poste|offre)(?: de| d['’]|\s*:)?\s*/i, '')
      .replace(/^.*?\bvia\s+[\w.]+\s*:\s*/i, '')
      .replace(/^[«"“\s]+|[»"”\s]+$/g, '')
      .trim() || 'Candidature (voir le mail)';

  /**
   * Colonne « Mon CV adapté » : recopie la liste des CV fabriqués sur le PC (fichier CvAdaptes.js,
   * généré par cv-prive/generer-cv.js, envoyé par clasp mais jamais sur GitHub car il est privé).
   * Repère la ligne par son N° et vérifie que l'entreprise ou le poste correspond. N'écrit que si le texte change.
   * @returns {number} Nombre de cellules mises à jour.
   */
  const syncCvs = (sheet) => {
    const list = typeof CV_ADAPTES !== 'undefined' && Array.isArray(CV_ADAPTES) ? CV_ADAPTES : [];
    if (list.length === 0 || sheet.getLastRow() < 2) return 0;
    const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.length).getValues();
    let written = 0;
    list.forEach((cv) => {
      const i = data.findIndex((r) => Number(r[COL.NUM]) === Number(cv.numero));
      if (i < 0) return;
      const r = data[i];
      const sameRow = sameCompany(r[COL.COMPANY], cv.entreprise) || sameJobTitle(r[COL.JOB], cv.poste) || UNKNOWN_COMPANY.test(String(r[COL.COMPANY]));
      if (!sameRow) {
        console.warn(`CV adapté n°${cv.numero} : la ligne ne correspond plus (${r[COL.COMPANY]}), rien écrit.`);
        return;
      }
      const text = `Prêt le ${cv.date} : ${cv.fichier} — dossier « ${cv.dossier} » (PC : cv-prive > sortie)`;
      if (String(r[COL.CV]).trim() === text) return;
      sheet.getRange(i + 2, COL.CV + 1).setValue(text);
      written++;
    });
    if (written) console.log(`Tableau des candidatures : ${written} CV adapté(s) noté(s) dans la colonne « Mon CV adapté ».`);
    return written;
  };

  /** Offre déjà proposée dans le tableau (même entreprise, même poste) et pas encore reliée à un mail. */
  const findProposedTwin = (rows, autoRow, app) => {
    const offer = { title: app.job || jobFromSubject(app.subject), company: app.company, location: '', url: '' };
    return rows.find((x) => x !== autoRow && !String(x.r[COL.MAIL]).trim() && !toDate(x.r[COL.DATE]) &&
      !/Doublon de la n°/.test(String(x.r[COL.NOTES])) &&
      [STATUS.PROPOSED, STATUS.GO, STATUS.LETTER, STATUS.TODO, STATUS.EXPIRED].includes(String(x.r[COL.STATUS]).trim()) &&
      OfferDedup.compare({ title: x.r[COL.JOB], company: x.r[COL.COMPANY], location: '', url: '' }, offer) === 'same') || null;
  };

  /** Reporte la candidature (statut, dates, mail) sur la ligne de l'offre ; la ligne en double est gardée, en « Expirée ». */
  const mergeInto = (sheet, from, to) => {
    const write = (x, c, v) => {
      sheet.getRange(x.line, c + 1).setValue(v);
      x.r[c] = v;
    };
    [COL.STATUS, COL.DATE, COL.LAST_NEWS, COL.NEXT, COL.MAIL].forEach((c) => write(to, c, from.r[c]));
    const stamp = Utilities.formatDate(new Date(), tz(), 'dd/MM');
    const join = (x, text) => [String(x.r[COL.NOTES]).trim(), text].filter(Boolean).join('\n');
    write(to, COL.NOTES, join(to, `Candidature retrouvée dans Gmail le ${stamp} (ligne n°${from.r[COL.NUM]} regroupée ici).`));
    write(from, COL.NOTES, join(from, `Doublon de la n°${to.r[COL.NUM]}, regroupé le ${stamp} : le suivi continue sur la n°${to.r[COL.NUM]}.`));
    write(from, COL.STATUS, STATUS.EXPIRED);
    write(from, COL.DATE, '');
    write(from, COL.NEXT, '');
    write(from, COL.MAIL, '');
    console.log(`Doublon regroupé : n°${from.r[COL.NUM]} -> n°${to.r[COL.NUM]} (${String(to.r[COL.COMPANY]).trim()}).`);
  };

  /**
   * Quand le délai de relance change (7 -> 10 jours le 21/12/2026) : formules « Relance conseillée le »
   * et couleur orange réécrites une seule fois sur tout le tableau, et l'ancien texte « après 7 jours » mis à jour.
   */
  const RELANCE_DAYS_KEY = 'SHEET_RELANCE_DAYS';
  const refreshRelanceDelay = (sheet) => {
    const days = String(Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS);
    const props = PropertiesService.getScriptProperties();
    if (props.getProperty(RELANCE_DAYS_KEY) === days) return;
    const rows = Math.max(sheet.getLastRow() - 1, 0);
    if (rows > 0) {
      writeFormulas(sheet, 2, rows);
      const next = sheet.getRange(2, COL.NEXT + 1, rows, 1);
      const values = next.getValues();
      let changed = 0;
      values.forEach((v) => {
        const text = String(v[0]);
        if (/relancer si rien après \d+ jours/.test(text) && !text.includes(`après ${days} jours`)) {
          v[0] = text.replace(/relancer si rien après \d+ jours/, `relancer si rien après ${days} jours`);
          changed++;
        }
      });
      if (changed > 0) next.setValues(values);
    }
    applyColorRules(sheet, rows + 1);
    props.setProperty(RELANCE_DAYS_KEY, days);
    console.log(`Délai de relance passé à ${days} jours sur tout le tableau (${rows} ligne(s)).`);
  };

  /**
   * Ajoute au tableau les candidatures repérées dans Gmail et fait avancer les statuts.
   * Sans onglet « Candidatures » (pas encore mis au propre), ne fait rien.
   * @returns {{added: number, updated: number}|null}
   */
  const sync = () => {
    const book = SpreadsheetApp.openById(sheetId());
    const sheet = book.getSheetByName(TAB);
    if (!sheet) {
      console.log('Suivi des candidatures : onglet « Candidatures » pas encore créé (lancez mettreAuPropreSuiviCandidatures).');
      return null;
    }
    ensureColumns(sheet);
    try {
      refreshRelanceDelay(sheet);
    } catch (error) {
      console.warn(`Délai de relance : ${error.message}`);
    }
    try {
      CandidaturesGuideService.ensure(); // onglet « Comment ça marche » réécrit quand la légende change
    } catch (error) {
      console.warn(`Légende du tableau : ${error.message}`);
    }
    try {
      syncCvs(sheet);
    } catch (error) {
      console.warn(`Colonne « Mon CV adapté » : ${error.message}`);
    }
    let memory = {};
    try {
      memory = JSON.parse(PropertiesService.getScriptProperties().getProperty('JOB_APPLICATIONS') || '{}');
    } catch {
      memory = {};
    }
    const apps = memory.applications || [];
    const lastRow = sheet.getLastRow();
    const data = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues() : [];
    const rows = data.map((r, i) => ({ r, line: i + 2 })).filter((x) => String(x.r[COL.COMPANY]).trim() || String(x.r[COL.JOB]).trim());
    let added = 0;
    let updated = 0;
    const toAppend = [];
    let nextNum = rows.reduce((m, x) => Math.max(m, Number(x.r[COL.NUM]) || 0), 0) + 1;

    for (const app of apps) {
      const status = app.relancedAt && app.status === 'envoyee' ? STATUS.RELANCED : FROM_MAIL_STATUS[app.status] || STATUS.SENT;
      let byMail = rows.find((x) => String(x.r[COL.MAIL]).includes(app.id));
      // Ligne ajoutée depuis Gmail alors que l'offre était déjà dans le tableau : une seule ligne est gardée.
      const twin = byMail && /\(auto\)/.test(String(byMail.r[COL.ORIGIN])) ? findProposedTwin(rows, byMail, app) : null;
      if (twin) {
        mergeInto(sheet, byMail, twin);
        byMail = twin;
        updated++;
      }
      const candidates = byMail ? [] : rows.filter((x) => {
        if (String(x.r[COL.MAIL]).trim() || /Doublon de la n°/.test(String(x.r[COL.NOTES]))) return false;
        // Même intitulé mais deux entreprises connues et différentes : ce n'est pas la même candidature.
        const bothKnown = !OfferDedup.isUnknownCompany(x.r[COL.COMPANY]) && !OfferDedup.isUnknownCompany(app.company);
        if (bothKnown && !sameCompany(x.r[COL.COMPANY], app.company) && !sameCompany(x.r[COL.CONTACT_MAIL], app.to || app.from)) return false;
        if (!sameCompany(x.r[COL.COMPANY], app.company) && !sameCompany(x.r[COL.CONTACT_MAIL], app.to || app.from) && !sameJobTitle(x.r[COL.JOB], app.job)) return false;
        const d = toDate(x.r[COL.DATE]);
        return !d || Math.abs(d.getTime() - app.sentAt) <= 21 * DAY_MS;
      });
      // Plusieurs candidatures chez la même entreprise : d'abord le même poste, puis la lettre préparée par l'assistant.
      const byName = byMail ||
        candidates.find((x) => sameJobTitle(x.r[COL.JOB], app.job)) ||
        candidates.find((x) => [STATUS.GO, STATUS.LETTER].indexOf(String(x.r[COL.STATUS]).trim()) >= 0) ||
        candidates[0];
      if (byName) {
        const current = String(byName.r[COL.STATUS] || '').trim();
        const changes = [];
        if (!String(byName.r[COL.MAIL]).trim()) changes.push([COL.MAIL, app.url]);
        // Une réponse arrivée après le passage automatique en « Sans suite » remet la candidature à jour.
        const lateAnswer = current === STATUS.DROPPED && (RANK[status] || 0) >= RANK[STATUS.ANSWER];
        if (lateAnswer || ((RANK[status] || 0) > (RANK[current] || 0) && (RANK[current] || 0) < 9)) {
          changes.push([COL.STATUS, status]);
          // La « Prochaine étape » suit le nouveau statut (un refus n'attend plus de réponse).
          const nextFor = status === STATUS.INTERVIEW ? 'Préparer l’entretien' : status === STATUS.REFUSED || status === STATUS.DROPPED ? '' : null;
          if (nextFor !== null && String(byName.r[COL.NEXT]).trim() !== nextFor) changes.push([COL.NEXT, nextFor]);
        }
        // Offre proposée puis envoyée : la date d'envoi compte pour l'objectif du jour.
        if (!toDate(byName.r[COL.DATE]) && (RANK[status] || 0) >= 1) changes.push([COL.DATE, new Date(app.sentAt)]);
        const last = toDate(byName.r[COL.LAST_NEWS]);
        if (app.answeredAt && (!last || app.answeredAt > last.getTime() + DAY_MS)) changes.push([COL.LAST_NEWS, new Date(app.answeredAt)]);
        changes.forEach(([c, v]) => {
          sheet.getRange(byName.line, c + 1).setValue(v);
          byName.r[c] = v; // le ménage qui suit voit la ligne à jour
        });
        if (changes.some(([c]) => c !== COL.MAIL)) updated++;
        continue;
      }
      const out = new Array(HEADERS.length).fill('');
      out[COL.NUM] = nextNum++;
      out[COL.DATE] = new Date(app.sentAt);
      out[COL.COMPANY] = app.company;
      out[COL.JOB] = app.job || jobFromSubject(app.subject);
      out[COL.CONTACT_MAIL] = app.to || app.from || '';
      out[COL.STATUS] = status;
      out[COL.LAST_NEWS] = app.answeredAt ? new Date(app.answeredAt) : '';
      out[COL.NEXT] = status === STATUS.INTERVIEW ? 'Préparer l’entretien' : status === STATUS.SENT ? `Attendre la réponse ; relancer si rien après ${Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS} jours` : '';
      out[COL.NOTES] = `Ajoutée automatiquement depuis Gmail (${app.via === 'site' ? `accusé de réception${app.platform ? ` de ${app.platform}` : ' d’un site d’emploi'}` : 'mail envoyé'}). Supprimez la ligne si ce n’est pas une candidature.`;
      out[COL.ORIGIN] = app.via === 'site' ? 'Site d’emploi (auto)' : 'Gmail (auto)';
      out[COL.MAIL] = app.url;
      toAppend.push(out);
    }

    if (toAppend.length > 0) {
      const first = Math.max(sheet.getLastRow(), 1) + 1;
      sheet.getRange(first, 1, toAppend.length, HEADERS.length).setValues(toAppend);
      writeFormulas(sheet, first, toAppend.length);
      fixRowHeights(sheet, first, toAppend.length);
      added = toAppend.length;
      if (sheet.getFilter()) {
        sheet.getFilter().remove();
        sheet.getRange(1, 1, first + toAppend.length - 1, HEADERS.length).createFilter();
      }
    }
    SpreadsheetApp.flush();
    let tidied = null;
    let relances = null;
    try {
      ensureStatusList(sheet);
      tidied = tidy(sheet, rows);
      relances = prepareRelances(sheet, rows, apps);
    } catch (error) {
      console.warn(`Suivi des candidatures : ménage ou relances interrompus — ${error.message}`);
    }
    SpreadsheetApp.flush();
    saveView(sheet);
    console.log(`Suivi des candidatures : ${added} ajoutée(s) depuis Gmail, ${updated} statut(s) mis à jour.`);
    return { added, updated, tidied, relances };
  };

  // ---------------------------------------------------------------------------
  // Ménage automatique et relances (règles du 08/12/2026)
  // ---------------------------------------------------------------------------

  const AUTO_DROP_DAYS = 60;
  const PROPOSAL_EXPIRY_DAYS = 14;
  const RELANCE_KEY = 'SHEET_RELANCES';
  const RELANCE_MAX_DAYS = 45;
  const RELANCES_PER_RUN = 3;
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
  /** Adresses automatiques (sites d'emploi, « ne pas répondre ») : une relance n'y serait jamais lue. */
  const ROBOT_MAIL = /no-?reply|ne-?pas-?repondre|do-?not-?reply|notification|mailer|indeedapply|@(?:[a-z0-9-]+\.)*(?:jobup|indeed|linkedin|meteojob|jobs|jobteaser|welcometothejungle|hellowork|apec|francetravail|monster|jobscout24)\./i;

  /** Le menu « Statut » connaît-il tous les statuts (ex. « Expirée ») ? Sinon on le met à jour, avec les couleurs. */
  const ensureStatusList = (sheet) => {
    const rule = sheet.getRange(2, COL.STATUS + 1).getDataValidation();
    const values = rule ? rule.getCriteriaValues()[0] || [] : [];
    if (STATUS_LIST.every((s) => values.indexOf(s) >= 0)) return;
    const rows = Math.max(sheet.getMaxRows() - 1, 1);
    sheet.getRange(2, COL.STATUS + 1, rows, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(STATUS_LIST, true).setAllowInvalid(false)
        .setHelpText('« Go » : je prépare la lettre de motivation dans vos brouillons Gmail (rien n’est envoyé).').build()
    );
    applyColorRules(sheet, rows + 1);
    console.log('Tableau des candidatures : statut « Expirée » ajouté au menu.');
  };

  /**
   * Ménage automatique :
   * - « Postulé » ou « Relancé » sans aucune nouvelle depuis 60 jours -> « Sans suite » ;
   * - « Proposée » sans « Go » depuis 14 jours -> « Expirée » (jamais pendant la pause de la routine emploi).
   * Une note explique chaque changement. Une réponse qui arrive plus tard remet la candidature à jour toute seule.
   */
  const tidy = (sheet, rows) => {
    const now = Date.now();
    const stamp = Utilities.formatDate(new Date(now), tz(), 'dd/MM');
    let dropped = 0;
    let expired = 0;
    for (const x of rows) {
      const status = String(x.r[COL.STATUS]).trim();
      const notes = String(x.r[COL.NOTES]).trim();
      let next = '';
      let note = '';
      if (status === STATUS.SENT || status === STATUS.RELANCED) {
        const ref = toDate(x.r[COL.LAST_NEWS]) || toDate(x.r[COL.DATE]);
        if (!ref || now - ref.getTime() < AUTO_DROP_DAYS * DAY_MS) continue;
        next = STATUS.DROPPED;
        note = `Passée en « Sans suite » le ${stamp} : ${AUTO_DROP_DAYS} jours sans nouvelles. Si l’entreprise répond, le statut se met à jour tout seul.`;
        dropped++;
      } else if (status === STATUS.PROPOSED) {
        const m = notes.match(/Proposée le (\d{1,2}\/\d{1,2})/);
        const ref = m ? toDate(m[1]) : null;
        // Routine en pause : une offre n'expire que si le site la retire (OfferMatchService.checkProposals).
        // Au redémarrage, les 14 jours repartent du premier jour de la routine.
        if (!ref || !isRoutineOn(new Date(now))) continue;
        const from = Math.max(ref.getTime(), new Date(`${String(Config.JOB_TARGETS.routineStart).trim()}T00:00:00`).getTime() || 0);
        if (now - from < PROPOSAL_EXPIRY_DAYS * DAY_MS) continue;
        next = STATUS.EXPIRED;
        note = `Passée en « Expirée » le ${stamp} : pas de « Go » en ${PROPOSAL_EXPIRY_DAYS} jours. Remettez « Go » si l’offre est encore en ligne.`;
        expired++;
      } else {
        continue;
      }
      sheet.getRange(x.line, COL.STATUS + 1).setValue(next);
      sheet.getRange(x.line, COL.NEXT + 1).setValue('');
      sheet.getRange(x.line, COL.NOTES + 1).setValue(notes ? `${notes}\n${note}` : note);
      x.r[COL.STATUS] = next;
      x.r[COL.NEXT] = '';
    }
    if (dropped + expired > 0) console.log(`Ménage du tableau : ${dropped} candidature(s) en « Sans suite », ${expired} offre(s) en « Expirée ».`);
    return { dropped, expired };
  };

  /**
   * Relance prête dans les brouillons pour les candidatures du tableau qui ont un e-mail de contact
   * (celles envoyées depuis Gmail ont déjà la leur, préparée par JobApplicationsService).
   * Entre JOB_APPLICATION_RELANCE_DAYS (10) et 45 jours sans nouvelles, une seule relance par candidature. Rien n'est jamais envoyé.
   * Brouillon envoyé par l'utilisateur -> statut « Relancé » ; brouillon supprimé -> pas de nouvelle relance.
   */
  const prepareRelances = (sheet, rows, apps) => {
    const props = PropertiesService.getScriptProperties();
    let memo = {};
    try {
      memo = JSON.parse(props.getProperty(RELANCE_KEY) || '{}') || {};
    } catch {
      memo = {};
    }
    const now = Date.now();
    const relanceDays = Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS;
    const signature = String(props.getProperty('CANDIDATE_NAME') || Config.DEFAULTS.RECIPIENT_NAME).trim();
    let created = 0;
    let sent = 0;
    for (const x of rows) {
      const r = x.r;
      const key = `${r[COL.NUM]}|${simplify(r[COL.COMPANY])}`;
      const rec = memo[key];
      if (rec) {
        if (rec.done) continue;
        let still = false;
        try {
          still = Boolean(GmailApp.getDraft(rec.draftId));
        } catch {
          still = false;
        }
        if (still) continue;
        rec.done = true;
        const after = Utilities.formatDate(new Date(rec.at - DAY_MS), tz(), 'yyyy/MM/dd');
        const wasSent = (GmailApp.search(`in:sent to:(${rec.to}) after:${after}`, 0, 1) || []).length > 0;
        if (wasSent && String(r[COL.STATUS]).trim() === STATUS.SENT) {
          sheet.getRange(x.line, COL.STATUS + 1).setValue(STATUS.RELANCED);
          sheet.getRange(x.line, COL.NEXT + 1).setValue('Attendre la réponse (relance envoyée)');
          r[COL.STATUS] = STATUS.RELANCED;
          sent++;
        }
        continue;
      }
      if (created >= RELANCES_PER_RUN || String(r[COL.STATUS]).trim() !== STATUS.SENT) continue;
      if (/Gmail \(auto\)/.test(String(r[COL.ORIGIN]))) continue;
      const to = String(r[COL.CONTACT_MAIL]).trim();
      const sentAt = toDate(r[COL.DATE]);
      if (!EMAIL_RE.test(to) || ROBOT_MAIL.test(to) || !sentAt || toDate(r[COL.LAST_NEWS])) continue;
      const age = now - sentAt.getTime();
      if (age < relanceDays * DAY_MS || age > RELANCE_MAX_DAYS * DAY_MS) continue;
      const link = String(r[COL.MAIL]);
      if ((apps || []).some((a) => a.id && link.includes(a.id) && a.via !== 'site')) continue; // relance déjà gérée côté Gmail
      const job = String(r[COL.JOB]).trim() || 'proposé';
      const contact = String(r[COL.CONTACT]).trim();
      const subject = `Relance — candidature ${job}`.slice(0, 120);
      const body = [
        contact ? `À l’attention de ${contact.replace(/\s*\((.+)\)$/, ', $1')}` : '',
        'Madame, Monsieur,',
        '',
        `Je me permets de revenir vers vous au sujet de ma candidature au poste « ${job} », envoyée le ${Utilities.formatDate(sentAt, tz(), 'dd/MM/yyyy')}.`,
        '',
        'Ce poste m’intéresse toujours beaucoup. Je reste disponible pour un échange ou un entretien, à votre convenance, et je peux vous transmettre tout document complémentaire.',
        '',
        'Je vous remercie par avance pour votre retour.',
        '',
        'Cordialement,',
        signature
      ].join('\n').replace(/^\n+/, '').replace(/^(À l’attention[^\n]*)\n/, '$1\n\n');
      try {
        const draft = GmailApp.createDraft(to, subject, body);
        memo[key] = { draftId: draft.getId(), at: now, to };
        sheet.getRange(x.line, COL.NEXT + 1).setValue(`Relance prête dans Gmail > Brouillons (« ${subject} ») : relisez-la et envoyez-la.`);
        r[COL.NEXT] = `Relance prête dans Gmail > Brouillons`;
        created++;
        console.log(`Relance préparée dans vos brouillons : ${String(r[COL.COMPANY]).trim()} — ${job}.`);
      } catch (error) {
        console.warn(`Relance impossible (${String(r[COL.COMPANY]).trim()}) — ${error.message}`);
      }
    }
    const kept = Object.entries(memo).sort((a, b) => b[1].at - a[1].at).slice(0, 60);
    try {
      props.setProperty(RELANCE_KEY, JSON.stringify(Object.fromEntries(kept)));
    } catch (error) {
      console.warn(`Relances : mémoire non enregistrée — ${error.message}`);
    }
    return { created, sent };
  };

  // ---------------------------------------------------------------------------
  // Objectif de la semaine (21/12/2026) : au moins 4 Suisse + 2 France, idéal 6 + 4, du lundi au vendredi
  // ---------------------------------------------------------------------------

  /** Statuts qui prouvent que la candidature est partie. */
  const SENT_STATUSES = new Set([STATUS.SENT, STATUS.RELANCED, STATUS.ANSWER, STATUS.INTERVIEW, STATUS.OFFER, STATUS.REFUSED, STATUS.DROPPED]);
  const plain = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasWord = (text, words) => words.some((w) => new RegExp(`(^|[^a-z])${escapeRe(plain(w))}([^a-z]|$)`).test(text));

  /**
   * Devine le pays d'une candidature : d'abord la colonne Ville, puis les autres colonnes (domaine .ch / .fr).
   * @param {Array} r Ligne du tableau.
   * @returns {'suisse'|'france'|'autre'}
   */
  const countryOf = (r) => {
    const T = Config.JOB_TARGETS;
    const swiss = [...T.swissCities, ...T.swissWords];
    const french = [...T.frenchCities, ...T.frenchWords];
    const city = plain(r[COL.CITY]);
    if (city) {
      if (hasWord(city, french)) return 'france'; // « Annemasse (près de Genève) » reste en France
      if (hasWord(city, swiss)) return 'suisse';
    }
    const rest = plain([r[COL.COMPANY], r[COL.JOB], r[COL.CONTACT_MAIL], r[COL.INFOS], r[COL.DETAIL]].join(' '));
    if (hasWord(rest, swiss) || /\.ch([^a-z]|$)/.test(rest)) return 'suisse';
    if (hasWord(rest, french.filter((w) => w !== 'Bonne')) || /\.fr([^a-z]|$)/.test(rest)) return 'france';
    return 'autre';
  };

  /** Début du jour (minuit, heure de Paris) d'une date, en millisecondes. */
  const dayStart = (d) => new Date(Utilities.formatDate(d, tz(), "yyyy-MM-dd'T'00:00:00XXX")).getTime();

  /**
   * Compte les candidatures envoyées entre deux instants, par pays.
   * @returns {{suisse: number, france: number, autre: number, total: number, items: Array<{label: string, country: string}>}}
   */
  const countSent = (lines, fromMs, toMs) => {
    const out = { suisse: 0, france: 0, autre: 0, total: 0, items: [] };
    lines.forEach((r) => {
      if (!SENT_STATUSES.has(String(r[COL.STATUS]).trim())) return;
      const d = toDate(r[COL.DATE]);
      if (!d || d.getTime() < fromMs || d.getTime() >= toMs) return;
      const country = countryOf(r);
      out[country]++;
      out.total++;
      out.items.push({ label: `${String(r[COL.COMPANY]).trim()}${String(r[COL.JOB]).trim() ? ` — ${String(r[COL.JOB]).trim().slice(0, 50)}` : ''}`, country });
    });
    return out;
  };

  /** Routine emploi lancée à cette date (vide = en pause pendant que l'utilisateur organise ses autres plans). */
  const isRoutineOn = (d) => {
    const start = String(Config.JOB_TARGETS.routineStart || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(start) && Utilities.formatDate(d || new Date(), tz(), 'yyyy-MM-dd') >= start;
  };
  /** Jour avec objectif de candidatures : routine lancée, et ni samedi ni dimanche. */
  const isWorkDay = (d) => isRoutineOn(d) && !Config.JOB_TARGETS.offDays.includes(Number(Utilities.formatDate(d, tz(), 'u')));
  /** Nombre de jours avec objectif entre deux instants (début inclus, fin exclue). */
  const workDaysBetween = (fromMs, toMs) => {
    let n = 0;
    for (let t = fromMs + DAY_MS / 2; t < toMs; t += DAY_MS) if (isWorkDay(new Date(t))) n++;
    return n;
  };
  const DAY_NAMES = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

  /**
   * Ajoute l'objectif de la semaine (minimum et idéal) et ce qu'il manque pour le minimum.
   * Une candidature en France en plus ne remplace pas une candidature en Suisse (la Suisse d'abord).
   */
  const withTarget = (counts) => {
    const W = Config.JOB_TARGETS.weekly;
    const target = { suisse: W.min.suisse, france: W.min.france };
    const ideal = { suisse: W.ideal.suisse, france: W.ideal.france };
    return Object.assign(counts, {
      target,
      ideal,
      missingSuisse: Math.max(0, target.suisse - counts.suisse),
      missingFrance: Math.max(0, target.france - counts.france),
      idealLeft: Math.max(0, ideal.suisse - counts.suisse) + Math.max(0, ideal.france - counts.france)
    });
  };

  /** Jours avec objectif qui restent dans la semaine, aujourd'hui compris. */
  const workDaysLeft = (now) => {
    const start = dayStart(now);
    const nextMonday = mondayStart(new Date(now.getTime() + 7 * DAY_MS));
    return workDaysBetween(start, nextMonday);
  };

  /** Phrase « objectif de la semaine » du matin : ce qu'il reste et combien viser aujourd'hui. */
  const weekGoalText = (week, daysLeft) => {
    const W = Config.JOB_TARGETS.weekly;
    const head = `Objectif de la semaine : au moins ${W.min.suisse} en Suisse et ${W.min.france} en France (idéal : ${W.ideal.suisse} + ${W.ideal.france}).`;
    if (!week) return `${head} Aujourd’hui, vise environ ${Math.ceil((W.ideal.suisse + W.ideal.france) / Math.max(1, daysLeft))} candidatures, la Suisse d’abord.`;
    if (week.missingSuisse === 0 && week.missingFrance === 0 && week.idealLeft === 0) return `${head} Idéal déjà atteint cette semaine : bravo, tu peux souffler.`;
    const left = week.missingSuisse + week.missingFrance > 0
      ? `Il te reste ${[week.missingSuisse > 0 ? `${week.missingSuisse} en Suisse` : '', week.missingFrance > 0 ? `${week.missingFrance} en France` : ''].filter(Boolean).join(' et ')} pour le minimum.`
      : 'Minimum déjà tenu.';
    const today = Math.ceil(Math.max(week.missingSuisse + week.missingFrance, week.idealLeft) / Math.max(1, daysLeft));
    return `${head} ${left} Aujourd’hui, vise environ ${today} candidature${today > 1 ? 's' : ''}${week.missingSuisse > 0 || week.idealLeft > 0 ? ', la Suisse d’abord' : ''}.`;
  };

  /** Lundi 00:00 (heure de Paris) de la semaine d'une date. */
  const mondayStart = (d) => {
    const weekday = Number(Utilities.formatDate(d, tz(), 'u')); // 1 = lundi
    return dayStart(new Date(d.getTime() - (weekday - 1) * DAY_MS));
  };

  /** Lignes utiles (non vides) du tableau. */
  const readLines = (sheet) => {
    const lastRow = sheet.getLastRow();
    const data = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues() : [];
    return data.filter((r) => String(r[COL.COMPANY]).trim() || String(r[COL.JOB]).trim());
  };

  /**
   * Candidatures du jour et objectif de la semaine (lundi à ce soir), lus directement dans le tableau
   * (pour le débriefing du soir).
   * @returns {Object|null} {suisse, france, autre, total, items, isWorkDay, daysLeft, week: {…, target, ideal, missingSuisse, missingFrance, idealLeft}}
   */
  const todayProgress = () => {
    const sheet = SpreadsheetApp.openById(sheetId()).getSheetByName(TAB);
    if (!sheet) return null;
    const lines = readLines(sheet);
    const now = new Date();
    const start = dayStart(now);
    const today = countSent(lines, start, start + DAY_MS);
    today.week = withTarget(countSent(lines, mondayStart(now), start + DAY_MS));
    delete today.week.items;
    today.isWorkDay = isWorkDay(now);
    today.daysLeft = Math.max(0, workDaysLeft(now) - 1); // jours avec objectif après aujourd'hui
    return today;
  };

  /**
   * Candidatures envoyées un jour donné (pour le suivi quotidien).
   * @param {Date} date - n'importe quel instant du jour voulu.
   * @returns {{suisse: number, france: number, autre: number, total: number}|null}
   */
  const dayCounts = (date) => {
    const sheet = SpreadsheetApp.openById(sheetId()).getSheetByName(TAB);
    if (!sheet) return null;
    const start = dayStart(date);
    const c = countSent(readLines(sheet), start, start + DAY_MS);
    return { suisse: c.suisse, france: c.france, autre: c.autre, total: c.total };
  };

  /** Une ligne lisible : « Suisse 2/4 • France 1/2 (minimum de la semaine ; idéal 6 + 4) ». */
  const progressText = (p) =>
    `Suisse ${p.suisse}/${p.target.suisse} • France ${p.france}/${p.target.france} (minimum de la semaine${p.ideal ? ` ; idéal ${p.ideal.suisse} + ${p.ideal.france}` : ''})${p.autre > 0 ? ` • ${p.autre} sans ville reconnue (remplissez la colonne Ville)` : ''}`;

  /** Enregistre les chiffres du tableau pour le briefing (lecture rapide à 06:00). */
  const saveView = (sheet) => {
    const now = Date.now();
    const lines = readLines(sheet);
    const label = (r) => `${String(r[COL.COMPANY]).trim()}${String(r[COL.JOB]).trim() ? ` — ${String(r[COL.JOB]).trim().slice(0, 60)}` : ''}`;
    const toFollowUp = lines
      .filter((r) => [STATUS.SENT, STATUS.RELANCED].includes(String(r[COL.STATUS]).trim()))
      .map((r) => {
        const ref = toDate(r[COL.LAST_NEWS]) || toDate(r[COL.DATE]);
        return {
          label: label(r),
          days: ref ? Math.floor((now - ref.getTime()) / DAY_MS) : null,
          relanced: String(r[COL.STATUS]).trim() === STATUS.RELANCED,
          draftReady: /^Relance prête dans Gmail/.test(String(r[COL.NEXT]))
        };
      })
      .filter((x) => x.days !== null && x.days >= Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS && x.days <= 60)
      .sort((a, b) => a.days - b.days);
    const view = {
      updatedAt: now,
      total: lines.length,
      toApply: lines.filter((r) => String(r[COL.STATUS]).trim() === STATUS.TODO).map(label).slice(0, 5),
      toApplyCount: lines.filter((r) => String(r[COL.STATUS]).trim() === STATUS.TODO).length,
      interviews: lines.filter((r) => String(r[COL.STATUS]).trim() === STATUS.INTERVIEW).map(label).slice(0, 5),
      toFollowUp: toFollowUp.slice(0, 5),
      toFollowUpCount: toFollowUp.length
    };
    // Offres proposées par l'assistant (à valider avec « Go ») et lettres prêtes dans les brouillons.
    const proposals = lines
      .filter((r) => String(r[COL.STATUS]).trim() === STATUS.PROPOSED)
      .map((r) => {
        const reading = (String(r[COL.ANALYSIS]).match(/Lecture de la fiche : (complète|partielle|NON lue)/) || [])[1] || '';
        return {
          label: label(r), city: String(r[COL.CITY]).trim(), score: Number(r[COL.SCORE]) || 0, url: String(r[COL.LINK]).trim(),
          // Priorité basse (brevet, 3-4 ans, anglais courant…) : proposée après les autres (OfferMatchService).
          low: /Priorité : basse|Filtre : à écarter/.test(String(r[COL.ANALYSIS])),
          // Signalé dans le briefing quand l'analyse ne repose pas sur la fiche entière.
          warning: reading === 'partielle' ? 'fiche lue en partie' : reading === 'NON lue' ? 'fiche non lue, vérifiez la page' : ''
        };
      })
      .sort((a, b) => (a.low === b.low ? b.score - a.score : a.low ? 1 : -1));
    view.proposals = proposals.slice(0, 6);
    view.proposalsCount = proposals.length;
    // Offres entrées dans le tableau aujourd'hui (débriefing du soir), les mieux notées d'abord.
    const stamp = Utilities.formatDate(new Date(now), tz(), 'dd/MM');
    const isNew = (r) => new RegExp(`Proposée le ${stamp}(?!\\d)`).test(String(r[COL.NOTES]));
    view.added = {
      day: Utilities.formatDate(new Date(now), tz(), 'yyyy-MM-dd'),
      count: lines.filter(isNew).length,
      best: lines
        .filter((r) => isNew(r) && String(r[COL.STATUS]).trim() === STATUS.PROPOSED)
        .map((r) => ({ label: label(r), city: String(r[COL.CITY]).trim(), score: Number(String(r[COL.SCORE]).replace(',', '.')) || 0, url: String(r[COL.LINK]).trim() }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 3)
    };
    view.letters = lines.filter((r) => String(r[COL.STATUS]).trim() === STATUS.LETTER).map(label).slice(0, 5);
    // Conseils pour adapter le CV (écrits par OfferMatchService dans la colonne « Analyse IA »).
    view.cvTips = lines
      .filter((r) => [STATUS.GO, STATUS.LETTER, STATUS.TODO].includes(String(r[COL.STATUS]).trim()))
      .map((r) => {
        const m = String(r[COL.ANALYSIS]).match(/CV à adapter : ([^|]+)/);
        return m ? { label: label(r), tips: m[1].trim().slice(0, 700) } : null;
      })
      .filter(Boolean)
      .slice(0, 3);
    // Fiches entretien (préparées par OfferMatchService pour les lignes « Entretien »).
    view.interviewPreps = lines
      .filter((r) => String(r[COL.STATUS]).trim() === STATUS.INTERVIEW)
      .map((r) => {
        const prep = typeof OfferMatchService !== 'undefined' && OfferMatchService.interviewPrepFor ? OfferMatchService.interviewPrepFor(r) : null;
        if (!prep) return null;
        const short = (list) => (list || []).map((s) => String(s).slice(0, 220));
        return {
          label: label(r),
          url: String(r[COL.LINK]).trim(),
          entreprise: String(prep.entreprise || '').slice(0, 300),
          questions: short(prep.questions),
          aMettreEnAvant: short(prep.aMettreEnAvant),
          aPreparer: short(prep.aPreparer),
          fullyRead: prep.reading === 'complète'
        };
      })
      .filter(Boolean)
      .slice(0, 2);
    // Objectif de la semaine (routine du 21/12/2026) : hier, la semaine en cours et ce qu'il reste à faire.
    const today = dayStart(new Date(now));
    if (!isRoutineOn(new Date(now))) {
      view.paused = true;
      // Pause : le briefing informe seulement, il ne demande ni « Go », ni relance, ni candidature.
      view.toApply = [];
      view.toFollowUp = [];
      view.letters = [];
      view.cvTips = [];
      view.todayGoal = 'Routine emploi en pause pendant que tu organises tes autres plans : pas d’objectif ni de créneau pour l’instant. Les offres continuent d’arriver dans ton tableau.';
    } else {
      // Dernier jour avec objectif : hier, ou vendredi quand on est lundi.
      let lastDay = new Date(today - DAY_MS / 2);
      let back = 1;
      while (!isWorkDay(lastDay) && back < 4) {
        lastDay = new Date(lastDay.getTime() - DAY_MS);
        back++;
      }
      if (isWorkDay(lastDay)) {
        const start = dayStart(lastDay);
        view.yesterday = countSent(lines, start, start + DAY_MS);
        view.yesterday.label = back === 1 ? 'hier' : DAY_NAMES[Number(Utilities.formatDate(lastDay, tz(), 'u'))];
        delete view.yesterday.items;
      }
      // Semaine : du lundi à hier inclus (le briefing part à 06:00, la journée n'a pas commencé).
      const elapsed = workDaysBetween(mondayStart(new Date(now)), today);
      if (elapsed > 0) {
        view.week = withTarget(countSent(lines, mondayStart(new Date(now)), today));
        view.week.days = elapsed;
        delete view.week.items;
      }
      view.todayGoal = isWorkDay(new Date(now))
        ? weekGoalText(view.week || null, workDaysLeft(new Date(now)))
        : 'Aujourd’hui, c’est le week-end : pas d’objectif de candidatures.';
    }
    try {
      PropertiesService.getScriptProperties().setProperty(VIEW_KEY, JSON.stringify(view));
    } catch (error) {
      console.warn(`Suivi des candidatures : mémoire non enregistrée — ${error.message}`);
    }
    return view;
  };

  /**
   * Chiffres du tableau pour le briefing (dernière synchronisation, moins de 3 jours).
   * @returns {Object|null}
   */
  const forBriefing = () => {
    try {
      const view = JSON.parse(PropertiesService.getScriptProperties().getProperty(VIEW_KEY) || 'null');
      if (!view || Date.now() - view.updatedAt > 3 * DAY_MS) return null;
      return Object.assign({ url: sheetUrl() }, view);
    } catch {
      return null;
    }
  };

  return {
    mettreAuPropre,
    jobFromSubject,
    reparer,
    sync,
    forBriefing,
    todayProgress,
    dayCounts,
    progressText,
    isWorkDay,
    isRoutineOn,
    /** Outils partagés avec OfferMatchService (offres proposées, lettres). */
    sheetTools: Object.freeze({
      open: () => SpreadsheetApp.openById(sheetId()).getSheetByName(TAB),
      url: sheetUrl,
      HEADERS, COL, STATUS, ensureColumns, writeFormulas, fixRowHeights, saveView, sameCompany, simplify, toDate, UNKNOWN_COMPANY
    }),
    // exposés pour les tests locaux
    _countryOf: countryOf,
    _withTarget: withTarget,
    _weekGoalText: weekGoalText,
    _workDaysLeft: workDaysLeft,
    _tidy: tidy,
    _prepareRelances: prepareRelances,
    _countSent: countSent,
    _cleanRow: cleanRow,
    _toDate: toDate,
    _sameCompany: sameCompany,
    _jobFromSubject: jobFromSubject
  };
})();
