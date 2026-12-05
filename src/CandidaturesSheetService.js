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
    'Prochaine étape', 'Ma note (1-5)', 'Infos entreprise', 'Notes', 'Détail de l’offre', 'Origine', 'Mail (Gmail)'
  ]);
  /** Index (0-based) des colonnes. */
  const COL = Object.freeze({
    NUM: 0, DATE: 1, COMPANY: 2, JOB: 3, CITY: 4, CONTRACT: 5, LINK: 6, CONTACT: 7, CONTACT_MAIL: 8,
    STATUS: 9, LAST_NEWS: 10, DAYS: 11, RELANCE: 12, NEXT: 13, NOTE: 14, INFOS: 15, NOTES: 16, DETAIL: 17,
    ORIGIN: 18, MAIL: 19
  });
  const WIDTHS = [40, 95, 170, 260, 130, 140, 200, 120, 180, 110, 110, 90, 110, 220, 70, 240, 260, 260, 110, 110];

  const STATUS = Object.freeze({
    TODO: 'À postuler', SENT: 'Postulé', RELANCED: 'Relancé', ANSWER: 'Réponse reçue',
    INTERVIEW: 'Entretien', OFFER: 'Offre reçue', REFUSED: 'Refus', DROPPED: 'Sans suite'
  });
  const STATUS_LIST = Object.values(STATUS);
  /** Ordre de progression : un statut ne recule jamais. Refus et Sans suite sont définitifs. */
  const RANK = { 'À postuler': 0, 'Postulé': 1, 'Relancé': 2, 'Réponse reçue': 3, 'Entretien': 4, 'Offre reçue': 5, 'Refus': 9, 'Sans suite': 9 };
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

  const sameCompany = (a, b) => {
    const x = simplify(a);
    const y = simplify(b);
    if (!x || !y) return false;
    if (x === y || x.includes(y) || y.includes(x)) return true;
    const wordsX = x.split(' ').filter((w) => w.length >= 4);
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
    let contract = String(row.contract || '').trim();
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
    if (status !== STATUS.TODO && /^envoi de la candidature/i.test(next)) next = 'Attendre la réponse ; relancer si rien après 7 jours';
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

    const all = sheet.getRange(2, 1, lastRow - 1, HEADERS.length);
    const rule = (formula, bg, color) => {
      const b = SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(formula).setBackground(bg).setRanges([all]);
      if (color) b.setFontColor(color);
      return b.build();
    };
    sheet.setConditionalFormatRules([
      rule(`=OR($J2="${STATUS.REFUSED}",$J2="${STATUS.DROPPED}")`, '#F3F4F6', '#6B7280'),
      rule(`=OR($J2="${STATUS.INTERVIEW}",$J2="${STATUS.OFFER}")`, '#DCFCE7'),
      rule(`=AND(OR($J2="${STATUS.SENT}",$J2="${STATUS.RELANCED}"),$L2>=${Config.DEFAULTS.JOB_APPLICATION_RELANCE_DAYS})`, '#FFEDD5'),
      rule(`=$J2="${STATUS.ANSWER}"`, '#DBEAFE'),
      rule(`=$J2="${STATUS.TODO}"`, '#EFF6FF')
    ]);

    if (sheet.getFilter()) sheet.getFilter().remove();
    sheet.getRange(1, 1, Math.max(rowCount + 1, 2), HEADERS.length).createFilter();
  };

  /** Écrit les formules des colonnes calculées sur les lignes données. */
  const writeFormulas = (sheet, firstRow, count) => {
    if (count <= 0) return;
    const rows = [];
    for (let r = firstRow; r < firstRow + count; r++) rows.push(formulasFor(r));
    sheet.getRange(firstRow, COL.DAYS + 1, count, 2).setFormulas(rows);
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
    const source = book.getSheetByName(Config.CANDIDATURES_SHEET.sourceTab) || book.getSheets()[0];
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

    const sheet = book.insertSheet(TAB, 0);
    formatSheet(sheet, rows.length);
    if (rows.length > 0) {
      sheet.getRange(2, 1, rows.length, HEADERS.length).setValues(rows);
      writeFormulas(sheet, 2, rows.length);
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
      .trim() || 'Candidature (voir le mail)';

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
      const byMail = rows.find((x) => String(x.r[COL.MAIL]).includes(app.id));
      const byName = byMail || rows.find((x) => {
        if (String(x.r[COL.MAIL]).trim()) return false;
        if (!sameCompany(x.r[COL.COMPANY], app.company) && !sameCompany(x.r[COL.CONTACT_MAIL], app.to || app.from)) return false;
        const d = toDate(x.r[COL.DATE]);
        return !d || Math.abs(d.getTime() - app.sentAt) <= 21 * DAY_MS;
      });
      if (byName) {
        const current = String(byName.r[COL.STATUS] || '').trim();
        const changes = [];
        if (!String(byName.r[COL.MAIL]).trim()) changes.push([COL.MAIL, app.url]);
        if ((RANK[status] || 0) > (RANK[current] || 0) && (RANK[current] || 0) < 9) changes.push([COL.STATUS, status]);
        const last = toDate(byName.r[COL.LAST_NEWS]);
        if (app.answeredAt && (!last || app.answeredAt > last.getTime() + DAY_MS)) changes.push([COL.LAST_NEWS, new Date(app.answeredAt)]);
        changes.forEach(([c, v]) => sheet.getRange(byName.line, c + 1).setValue(v));
        if (changes.some(([c]) => c !== COL.MAIL)) updated++;
        continue;
      }
      const out = new Array(HEADERS.length).fill('');
      out[COL.NUM] = nextNum++;
      out[COL.DATE] = new Date(app.sentAt);
      out[COL.COMPANY] = app.company;
      out[COL.JOB] = jobFromSubject(app.subject);
      out[COL.CONTACT_MAIL] = app.to || app.from || '';
      out[COL.STATUS] = status;
      out[COL.LAST_NEWS] = app.answeredAt ? new Date(app.answeredAt) : '';
      out[COL.NEXT] = status === STATUS.INTERVIEW ? 'Préparer l’entretien' : status === STATUS.SENT ? 'Attendre la réponse ; relancer si rien après 7 jours' : '';
      out[COL.NOTES] = `Ajoutée automatiquement depuis Gmail (${app.via === 'site' ? 'accusé de réception d’un site d’emploi' : 'mail envoyé'}). Supprimez la ligne si ce n’est pas une candidature.`;
      out[COL.ORIGIN] = app.via === 'site' ? 'Site d’emploi (auto)' : 'Gmail (auto)';
      out[COL.MAIL] = app.url;
      toAppend.push(out);
    }

    if (toAppend.length > 0) {
      const first = Math.max(sheet.getLastRow(), 1) + 1;
      sheet.getRange(first, 1, toAppend.length, HEADERS.length).setValues(toAppend);
      writeFormulas(sheet, first, toAppend.length);
      added = toAppend.length;
      if (sheet.getFilter()) {
        sheet.getFilter().remove();
        sheet.getRange(1, 1, first + toAppend.length - 1, HEADERS.length).createFilter();
      }
    }
    SpreadsheetApp.flush();
    saveView(sheet);
    console.log(`Suivi des candidatures : ${added} ajoutée(s) depuis Gmail, ${updated} statut(s) mis à jour.`);
    return { added, updated };
  };

  /** Enregistre les chiffres du tableau pour le briefing (lecture rapide à 06:00). */
  const saveView = (sheet) => {
    const lastRow = sheet.getLastRow();
    const data = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues() : [];
    const now = Date.now();
    const lines = data.filter((r) => String(r[COL.COMPANY]).trim() || String(r[COL.JOB]).trim());
    const label = (r) => `${String(r[COL.COMPANY]).trim()}${String(r[COL.JOB]).trim() ? ` — ${String(r[COL.JOB]).trim().slice(0, 60)}` : ''}`;
    const toFollowUp = lines
      .filter((r) => [STATUS.SENT, STATUS.RELANCED].includes(String(r[COL.STATUS]).trim()))
      .map((r) => {
        const ref = toDate(r[COL.LAST_NEWS]) || toDate(r[COL.DATE]);
        return { label: label(r), days: ref ? Math.floor((now - ref.getTime()) / DAY_MS) : null, relanced: String(r[COL.STATUS]).trim() === STATUS.RELANCED };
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
    sync,
    forBriefing,
    // exposés pour les tests locaux
    _cleanRow: cleanRow,
    _toDate: toDate,
    _sameCompany: sameCompany,
    _jobFromSubject: jobFromSubject
  };
})();
