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
