/** Liens des offres dans les mails d'alerte : Indeed (/dl), compteurs de clics HelloWork et Michael Page. Lancer : npm test */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const store = {};
const hops = {
  'https://emails.hellowork.com/clic/aaa/1': 'https://emails.hellowork.com/clic/bbb/2',
  'https://emails.hellowork.com/clic/bbb/2': 'https://www.hellowork.com/fr-fr/emplois/12345678.html?utm_source=x',
  'https://click.em.page.com/?qs=1': 'https://www.michaelpage.ch/fr/job-detail/fiscaliste/ref/jn-122026-1?utm=1'
};
const context = vm.createContext({
  console: { log() {}, warn() {}, error() {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => store[k] || null, setProperty: (k, v) => { store[k] = v; } }) },
  Utilities: { base64Encode: String, computeDigest: (a, t) => t, DigestAlgorithm: { MD5: 1 } },
  UrlFetchApp: {
    fetch: (u) => ({ getHeaders: () => ({ Location: hops[u] || '' }) }),
    fetchAll: (l) => l.map((r) => ({ getHeaders: () => ({ Location: hops[r.url] || '' }) }))
  }
});
['Config', 'Utils', 'OfferDedup', 'GmailService', 'OfferMatchService'].forEach((f) => vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', `${f}.js`), 'utf8'), context));
const run = (code) => vm.runInContext(code, context);
const links = run('GmailService').extractJobLinks(
  '<a href="https://fr.indeed.com/rc/clk/dl?jk=0123456789abcdef&amp;from=ja">Assistant comptable H/F</a>' +
  '<a href="https://click.em.page.com/?qs=1">Fiscaliste personnes physiques</a><a href="https://click.em.page.com/?qs=9">View Job</a>' +
  '<a href="https://click.em.page.com/?qs=2">Comptable en régie</a><a href="https://emails.hellowork.com/clic/zzz">Voir l’offre</a>');
assert.deepStrictEqual([...links].map((l) => l.url), ['https://fr.indeed.com/viewjob?jk=0123456789abcdef', 'https://click.em.page.com/?qs=1', 'https://click.em.page.com/?qs=2']);
assert.strictEqual(run('Utils').isClickTracker('https://click.em.page.com.evil.io/?qs=1'), false);
const n = run('OfferMatchService').remember([
  { title: 'Comptable H/F', company: 'A', location: 'Annemasse', url: 'https://emails.hellowork.com/clic/aaa/1', mailUrl: 'M1' },
  { title: 'Fiscaliste', company: 'B', location: 'Genève', url: 'https://click.em.page.com/?qs=1', mailUrl: 'M2' },
  { title: 'Trésorier', company: 'C', location: 'Lausanne', url: 'https://click.em.page.com/?qs=404', emailUrl: 'M3' }
]);
assert.strictEqual(n, 3);
assert.deepStrictEqual(JSON.parse(store[Object.keys(store).find((k) => /INBOX/.test(k))]).map((o) => o.url),
  ['https://www.hellowork.com/fr-fr/emplois/12345678.html', 'https://www.michaelpage.ch/fr/job-detail/fiscaliste/ref/jn-122026-1', 'M3']);
console.log('OK : liens des offres.');
