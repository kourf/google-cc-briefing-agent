/** Révisions du jour affichées sous le bon bloc de l'agenda. Lancer : npm test */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const day = new Date();
const key = (d) => d.toISOString().slice(0, 10);
const values = [
  ['Fait', 'Date', 'Matière', 'À faire', 'Cartes à revoir', 'Anglais', 'Hard & Soft Skills', 'Finances personnelles'],
  [false, new Date(day.getTime() - 86400000), 'Finance', 'hier', '', '', '', ''],
  [false, day, 'MCG + MSI', 'MCG fiche 1 | MSI fiche 1', 'MCG 2', 'Banking', '', 'Leçon 1']
];
let id = 'x';
const context = vm.createContext({
  console, Date,
  Config: { DEFAULTS: { TIMEZONE: 'Europe/Paris' } },
  Utilities: { formatDate: (d) => key(d) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => id }) },
  SpreadsheetApp: { openById: () => ({ getSheetByName: () => ({ getDataRange: () => ({ getValues: () => values }) }) }) }
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'RevisionService.js'), 'utf8'), context);
const S = vm.runInContext('RevisionService', context);
const titles = ['DSCG MCG & MSI', "Finance d'Entreprise", 'Anglais (flashcards)', 'Hard & Soft Skills', 'Sport', 'Finances Personnelles (x)'];
const out = S.decorate(titles.map((title) => ({ title })));
assert.deepStrictEqual(out.map((e) => [...e.study]), [['MCG fiche 1 | MSI fiche 1', 'Cartes à revoir : MCG 2'], [], ['Banking'], [], [], ['Leçon 1']]);
assert.ok(S.linkFor('Hard & Soft Skills').endsWith('/d/x/edit'));
assert.strictEqual(S.linkFor('Sport'), '');
id = '';
assert.strictEqual(S.decorate([{ title: 'DSCG MCG & MSI' }])[0].study, undefined);
console.log('OK : révisions du jour.');
