/** Actualités : rubriques oubliées redemandées une fois, aucun sujet en double avec HugoDécrypte. Lancer : npm test */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const store = { GEMINI_API_KEY: 'cle-de-test-locale' };
const answers = [];
const prompts = [];
const context = vm.createContext({
  console: { log() {}, warn() {}, error() {} },
  Utilities: { sleep() {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => store[k] || null, setProperty: (k, v) => { store[k] = v; } }) },
  UrlFetchApp: { fetch: (u, o) => { prompts.push(o.payload); return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answers.shift()) }] } }] }) }; } }
});
['Config', 'Utils', 'NewsService', 'GeminiService'].forEach((f) => vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', `${f}.js`), 'utf8'), context, { filename: f }));
const run = (code) => vm.runInContext(code, context);
const names = [...run('Config.NEWS_CATEGORIES')].map((c) => c.name);
const [politics, , social, , , legal, , sport] = names;
const told = 'Une patiente souffrant d’un cancer du pancréas a déposé plainte contre la ministre de la Santé Stéphanie Rist';
answers.push(
  { segments: [{ timestamp: '01:00', category: legal, headline: 'Plainte contre la ministre de la Santé', summary: 'Valérie Paecht, une patiente atteinte d’un cancer du pancréas, a déposé plainte contre Stéphanie Rist (la ministre de la Santé).' }], categories: [{ categoryName: politics, ref: 'A1', headline: 'Vote du budget', summary: 'Résumé.' }] },
  { segments: [{ timestamp: '02:00', category: social, headline: 'Grève', summary: 'Résumé de la grève.' }], categories: [{ categoryName: sport, ref: 'A2', headline: 'Match gagné', summary: 'Résumé du match.' }] }
);
context.data = {
  rawContext: 'x', refs: {},
  hugoEpisode: { available: true, title: 'T', url: 'https://youtu.be/x', segments: [{ timestamp: '01:00', title: 'Plainte' }, { timestamp: '02:00', title: 'Grève' }] },
  fallbackCategories: [{ name: sport, items: [{ headline: 'Titre brut', summary: 'Brut' }] }, { name: legal, items: [{ headline: told, summary: 'Brut' }] }]
};
const digest = run('GeminiService.generateNewsDigest(data)');
assert.strictEqual(prompts.length, 2, 'un seul second passage');
assert(prompts[1].includes('SECOND PASSAGE') && prompts[1].includes('[02:00]') && !prompts[1].includes('[01:00]'));
assert.deepStrictEqual([...digest.categories].map((c) => c.name), [politics, sport], 'le doublon « justice » a disparu');
assert.strictEqual(digest.categories[1].items[0].headline, 'Match gagné');
assert.strictEqual([...digest.hugoEdition.categories].some((c) => c.name === 'Sujets de l’édition'), false);
assert.strictEqual(run('NewsService').isToldIn('Le PSG gagne à Lyon', told), false);
console.log('OK : actualités complètes et sans doublon.');
