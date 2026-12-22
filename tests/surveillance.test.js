/** Surveillance des offres : un site muet n'est pas « vérifié », une offre retirée (410) finit « Expirée », chacune à son tour. Lancer : npm test */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const store = {};
const codes = {};
const asked = [];
const answer = (u) => { asked.push(u); return { getResponseCode: () => codes[u] || 200, getContentText: () => '<p>Comptable</p>' }; };
const context = vm.createContext({
  console: { log() {}, warn(m) { throw new Error(m); }, error() {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => store[k] || null, setProperty: (k, v) => { store[k] = v; } }) },
  Utilities: { base64Encode: String, computeDigest: (a, t) => t.slice(-12).padStart(12, '0'), DigestAlgorithm: { MD5: 1 }, formatDate: (d) => d.toISOString().slice(0, 10), sleep() {} },
  UrlFetchApp: { fetch: answer, fetchAll: (l) => l.map((r) => answer(r.url)) }
});
['Config', 'Utils', 'OfferDedup', 'GeminiService', 'CandidaturesSheetService', 'OfferMatchService'].forEach((f) =>
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', `${f}.js`), 'utf8'), context, { filename: f }));
const run = (code) => vm.runInContext(code, context);
const T = run('CandidaturesSheetService.sheetTools');
const { COL, STATUS, HEADERS } = T;
const rows = Array.from({ length: 30 }, (_, i) => {
  const r = HEADERS.map(() => '');
  Object.assign(r, { [COL.NUM]: i + 1, [COL.COMPANY]: 'Fiduciaire Test', [COL.CITY]: 'Genève', [COL.JOB]: 'Comptable', [COL.CONTACT]: 'X', [COL.STATUS]: STATUS.PROPOSED, [COL.LINK]: `https://site.test/${String(i + 1).padStart(4, '0')}`, [COL.ANALYSIS]: 'Lecture de la fiche : complète' });
  return r;
});
context.sheet = {
  getLastRow: () => rows.length + 1,
  getRange: (line, col, n) => ({
    getValues: () => rows.slice(line - 2, line - 2 + n).map((r) => [...r]),
    setValue: (v) => { rows[line - 2][col - 1] = v; }
  })
};
run("Object.defineProperty(CandidaturesSheetService, 'sheetTools', { value: Object.assign({}, CandidaturesSheetService.sheetTools, { open: () => sheet, saveView: () => {} }) });");
codes['https://site.test/0001'] = 429; // site muet : à revoir, sans bloquer la file
codes['https://site.test/0002'] = 410; // offre retirée
const check = () => run('OfferMatchService').checkProposals();
for (let i = 0; i < 4; i++) check();
assert.strictEqual(new Set(asked).size, 30, 'toutes les offres sont vues');
assert.strictEqual(rows[1][COL.STATUS], STATUS.EXPIRED);
assert.strictEqual(rows[0][COL.STATUS], STATUS.PROPOSED);
codes['https://site.test/0001'] = 410; // le site répond enfin : fermée
check(); check();
assert.strictEqual(rows[0][COL.STATUS], STATUS.EXPIRED, 'une offre muette est bien revérifiée le jour même');
assert.strictEqual(check().checked, 0, 'le reste a déjà été vu aujourd’hui');
const closed = run('OfferMatchService')._isClosedPage;
assert.strictEqual(closed('<b>Comptable</b> <span>Annonce expirée</span> 80%'), true);
assert.strictEqual(closed('<script>{"publicationEndDate":"2020-01-31"}</script><p>Comptable</p>'), true);
assert.strictEqual(closed('<script>{"publicationEndDate":"2999-01-31"},"label.expired":"Annonce expirée "</script><p>Comptable</p>'), false);
assert.strictEqual(closed('<script>{"publicationEndDate":undefined},{"publicationEndDate":"2020-01-31"}</script><p>Comptable</p>'), false);
console.log('OK : surveillance des offres fermées.');
