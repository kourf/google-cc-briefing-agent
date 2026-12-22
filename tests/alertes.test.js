/** Ramasseur d'alertes emploi : mails lus, Spams signés, mails de service ignorés, panne de l'IA. Lancer : npm test */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const store = {};
let threads = [];
let aiDown = false;
const context = vm.createContext({
  console: { log() {}, warn() {}, error() {} },
  Date,
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => store[k] || null, setProperty: (k, v) => { store[k] = v; } }) },
  GmailApp: { search: () => threads, getMessagesForThreads: (list) => list.map((t) => t.messages) }
});
['Config', 'Utils', 'OfferDedup', 'GmailService', 'GeminiService', 'OfferMatchService', 'JobAlertsService'].forEach((f) => {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', `${f}.js`), 'utf8'), context, { filename: f });
});
const kept = [];
let seen = [];
context.received = (mails) => { seen = seen.concat(mails.map((m) => m.subject)); return aiDown ? null : mails.map((m, i) => ({ mail: i + 1, title: 'Comptable', company: 'X', location: 'Annemasse', url: m.links[0] ? m.links[0].url : m.detailsUrl })); };
context.keep = (offers) => { kept.push(...offers); return offers.length; };
vm.runInContext('GeminiService.extractAlertOffers = received; OfferMatchService.remember = keep; OfferMatchService.waitingCount = () => 0;', context);

let n = 0;
const mail = (from, subject, { spam = false, auth = '', body = '' } = {}) => {
  const id = `m${++n}`;
  const msg = { getId: () => id, getFrom: () => from, getSubject: () => subject, getDate: () => new Date(Date.now() - 3600000), getBody: () => body, getHeader: () => auth };
  return { getId: () => `t${id}`, isInSpam: () => spam, messages: [msg] };
};
const S = vm.runInContext('JobAlertsService', context);
assert(S._isAlertSender('notification@emails.hellowork.com') && S._isAlertSender('jobalerts-noreply@linkedin.com'));
assert(!S._isAlertSender('messages-noreply@linkedin.com') && !S._isAlertSender('x@fakehellowork.com') && !S._isAlertSender('x@hellowork.com.evil.io'));

threads = [
  mail('Hellowork <a@emails.hellowork.com>', 'Votre alerte Comptable', { spam: true, auth: 'mx.google.com; dkim=pass header.i=@emails.hellowork.com header.s=x; spf=softfail', body: '<style>.x{}</style><a href="https://www.hellowork.com/fr-fr/emplois/12345678.html">Comptable H/F</a>' }),
  mail('Indeed <a@indeed.com>', 'Faux Indeed', { spam: true, auth: 'mx.google.com; dkim=pass header.i=@evil.com; dkim=fail header.i=@indeed.com' }),
  mail('Indeed <a@indeed.com>', 'Faux Indeed 2', { spam: true, auth: 'mx.google.com; dkim=pass header.i=@indeed.com.evil.io' }),
  mail('jobup <a@jobup.ch>', 'Confirmation de votre adresse e-mail'),
  mail('France Travail <a@francetravail.fr>', 'Vous avez reçu 10 nouvelles offres')
];
aiDown = true;
S.collect();
assert.strictEqual(kept.length, 0);
aiDown = false;
seen = [];
S.collect();
assert.deepStrictEqual([...seen].sort(), ['Votre alerte Comptable', 'Vous avez reçu 10 nouvelles offres'].sort());
assert(kept.some((o) => /hellowork\.com\/fr-fr\/emplois\/12345678/.test(o.url)));
S.collect(); // déjà ramassées : rien de nouveau
assert.strictEqual(kept.length, 2);
console.log('OK : ramasseur d’alertes.');
