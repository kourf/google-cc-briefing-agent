/** Tri des mails France Travail et mode pause de la routine emploi. Lancer : npm test */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
const context = vm.createContext({ console: { log() {}, warn() {}, error() {} } });
['Config', 'Utils', 'EmailClassifier', 'BriefingService'].forEach((f) => vm.runInContext(src(`${f}.js`), context));
const C = vm.runInContext('EmailClassifier', context);
const J = vm.runInContext('Config.EMAIL_CATEGORY', context);
const ft = (subject) => ({ from: 'France Travail <a@francetravail.fr>', senderName: 'France Travail', subject });
assert.strictEqual(C.resolveCategory(ft('Vous avez reçu 10 nouvelles offres'), J.ADMIN), J.JOBS);
assert(C.isJobPlatform(ft('Vous avez reçu 1 nouvelle offre')));
assert.strictEqual(C.resolveCategory(ft('Vous avez reçu un courrier Relevé de situation'), J.ADMIN), J.ADMIN);
assert(!C.isJobPlatform({ from: 'Uber <a@uber.com>', subject: 'Nouvelle offre pour vous' }));
assert(/cs\.paused\) \{ \?>Offres gardées/.test(src('Template.html')));
console.log('OK : tri France Travail et mode pause.');

// Pendant la pause, une offre « Proposée » n'expire pas avec le temps ; après la reprise, les 14 jours repartent de zéro.
const sheetCtx = (routineStart) => {
  const c = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    Session: { getScriptTimeZone: () => 'Europe/Paris' },
    Utilities: { formatDate: (d, z, f) => (f === 'yyyy-MM-dd' ? d.toISOString().slice(0, 10) : f === 'u' ? String(d.getUTCDay() || 7) : f === 'yyyy' ? String(d.getUTCFullYear()) : d.toISOString().slice(8, 10) + '/' + d.toISOString().slice(5, 7)) }
  });
  vm.runInContext(src('Config.js').replace(/routineStart: '[^']*'/, `routineStart: '${routineStart}'`), c);
  vm.runInContext(src('Utils.js'), c);
  vm.runInContext(src('CandidaturesSheetService.js'), c);
  return vm.runInContext('CandidaturesSheetService', c);
};
const DAY = 86400000;
const iso = (n) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
const dm = (n) => `${iso(n).slice(8, 10)}/${iso(n).slice(5, 7)}`;
const runTidy = (start, age) => {
  const svc = sheetCtx(start);
  const { COL, STATUS } = svc.sheetTools;
  const r = new Array(20).fill('');
  r[COL.STATUS] = STATUS.PROPOSED;
  r[COL.NOTES] = `Proposée le ${dm(age)}`;
  svc._tidy({ getRange: () => ({ setValue() {} }) }, [{ line: 2, r }]);
  return r[COL.STATUS] === STATUS.EXPIRED;
};
assert.strictEqual(runTidy('', 20), false, 'pause : rien n’expire');
assert.strictEqual(runTidy(iso(5), 20), false, 'reprise récente : les 14 jours repartent');
assert.strictEqual(runTidy(iso(30), 20), true, 'routine lancée : expiration normale');
console.log('OK : aucune offre perdue pendant la pause.');
