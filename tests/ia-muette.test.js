/** Un modèle d'IA qui n'a pas répondu (exécution coupée) passe en dernier. Lancer : npm test */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const run = (inFlight) => {
  const store = { GEMINI_API_KEY: 'cle-de-test-locale', GEMINI_IN_FLIGHT: JSON.stringify(inFlight) };
  const called = [];
  const context = vm.createContext({
    console: { log() {}, warn: process.env.DEBUG ? console.log : () => {}, error() {} },
    Utilities: { sleep() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => store[k] || null, setProperty: (k, v) => { store[k] = v; } }) },
    UrlFetchApp: { fetch: (url) => { called.push(url.match(/models\/([^:]+)/)[1]); return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '[]' }] } }] }) }; } }
  });
  ['Config', 'Utils', 'GeminiService'].forEach((f) => vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', `${f}.js`), 'utf8'), context));
  vm.runInContext("GeminiService.extractAlertOffers([{ sender: 'x', subject: 'x', text: 'x', links: [], detailsUrl: 'x' }])", context);
  return { model: called[0], notes: JSON.parse(store.GEMINI_IN_FLIGHT) };
};
const normal = run({}).model;
assert.strictEqual(run({ [normal]: Date.now() - 60000 }).model, normal); // appel en cours ailleurs : normal
const silent = run({ [normal]: Date.now() - 10 * 60000 });
assert.notStrictEqual(silent.model, normal); // resté muet : un autre passe devant
assert(silent.notes[normal]); // et la note est gardée
assert.strictEqual(run({ [normal]: Date.now() - 100 * 60000 }).model, normal); // 90 minutes plus tard : nouvel essai
console.log('OK : modèle muet mis de côté.');
