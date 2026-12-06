/**
 * NewsletterAuditService — fait l'inventaire des newsletters reçues dans Gmail.
 *
 * Une newsletter se reconnaît à l'en-tête technique « List-Unsubscribe » : c'est le bouton
 * « Se désabonner » que Gmail affiche en haut du mail. Le service regroupe les mails par
 * expéditeur, compte combien en arrivent, combien restent non lus, et montre les derniers objets.
 *
 * Lecture seule : il ne se désabonne de rien, ne supprime rien, ne range rien.
 * Les liens de désabonnement ne sont jamais écrits dans le journal (ils contiennent souvent un jeton personnel).
 */
const NewsletterAuditService = (() => {
  const DEFAULT_DAYS = 60;
  const PAGE_SIZE = 100;
  const MAX_THREADS = 2000;
  const TIME_BUDGET_MS = 4 * 60 * 1000; // marge sous la limite de 6 minutes d'Apps Script
  const NEGATIVE_CHECKS = 3; // après 3 mails sans en-tête, l'expéditeur n'est plus revérifié

  const parseFrom = (from) => {
    const raw = String(from || '');
    const match = raw.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>/);
    const email = (match ? match[2] : raw).trim().toLowerCase();
    const name = (match ? match[1] : '').trim() || email.split('@')[0];
    return { name, email };
  };

  const unsubscribeKind = (header, postHeader) => {
    const value = String(header || '');
    const kinds = [];
    if (/<https?:/i.test(value)) kinds.push('lien web');
    if (/<mailto:/i.test(value)) kinds.push('par mail');
    if (/One-Click/i.test(String(postHeader || ''))) kinds.unshift('1 clic');
    return kinds.join(' + ') || 'non précisé';
  };

  const shorten = (text, max) => {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  };

  /**
   * Parcourt les mails reçus sur la période et renvoie la liste des expéditeurs de newsletters,
   * du plus envahissant au plus discret.
   */
  const scan = (days = DEFAULT_DAYS) => {
    const startedAt = Date.now();
    const senders = {};
    const negatives = {};
    let threadsSeen = 0;
    let messagesSeen = 0;
    let stoppedEarly = false;
    const query = `newer_than:${days}d -in:sent -in:chats -in:spam -in:trash`;

    for (let offset = 0; offset < MAX_THREADS; offset += PAGE_SIZE) {
      if (Date.now() - startedAt > TIME_BUDGET_MS) { stoppedEarly = true; break; }
      const threads = GmailApp.search(query, offset, PAGE_SIZE);
      if (!threads.length) break;
      threadsSeen += threads.length;
      const batches = GmailApp.getMessagesForThreads(threads);

      for (let t = 0; t < batches.length && !stoppedEarly; t++) {
        for (const message of batches[t]) {
          if (Date.now() - startedAt > TIME_BUDGET_MS) { stoppedEarly = true; break; }
          messagesSeen++;
          const { name, email } = parseFrom(message.getFrom());
          if (!email || (negatives[email] || 0) >= NEGATIVE_CHECKS) continue;

          let entry = senders[email];
          if (!entry) {
            const header = message.getHeader('List-Unsubscribe');
            if (!header) { negatives[email] = (negatives[email] || 0) + 1; continue; }
            entry = senders[email] = {
              name, email, total: 0, unread: 0, inInbox: 0, subjects: [], last: null,
              unsubscribe: unsubscribeKind(header, message.getHeader('List-Unsubscribe-Post'))
            };
          }
          entry.total++;
          if (message.isUnread()) entry.unread++;
          if (message.isInInbox()) entry.inInbox++;
          const date = message.getDate();
          if (!entry.last || date > entry.last) entry.last = date;
          const subject = shorten(message.getSubject(), 80);
          if (subject && entry.subjects.length < 3 && !entry.subjects.includes(subject)) entry.subjects.push(subject);
        }
      }
      if (stoppedEarly || threads.length < PAGE_SIZE) break;
    }

    const list = Object.keys(senders).map((key) => senders[key]).sort((a, b) => b.total - a.total);
    return { days, list, threadsSeen, messagesSeen, stoppedEarly, seconds: Math.round((Date.now() - startedAt) / 1000) };
  };

  /** Écrit l'inventaire dans le journal d'exécution, une ligne par expéditeur. */
  const logReport = (result) => {
    const tz = Config.DEFAULTS.TIMEZONE;
    console.log(`=== Newsletters des ${result.days} derniers jours : ${result.list.length} expéditeur(s) ===`);
    console.log(`(${result.messagesSeen} mails lus dans ${result.threadsSeen} conversations en ${result.seconds} s${result.stoppedEarly ? ' — arrêt avant la fin pour ne pas dépasser le temps permis' : ''})`);
    const totalMails = result.list.reduce((sum, s) => sum + s.total, 0);
    const totalUnread = result.list.reduce((sum, s) => sum + s.unread, 0);
    console.log(`Total : ${totalMails} mails de newsletters, dont ${totalUnread} jamais ouverts.`);
    result.list.forEach((s, i) => {
      const last = s.last ? Utilities.formatDate(s.last, tz, 'dd/MM') : '?';
      const place = s.inInbox ? `${s.inInbox} en boîte de réception` : 'rangés hors boîte de réception';
      console.log(`${i + 1}. ${s.name} <${s.email}> | ${s.total} mails, ${s.unread} non lus, ${place} | dernier ${last} | désabonnement : ${s.unsubscribe} | objets : ${s.subjects.join(' // ')}`);
    });
    return result;
  };

  /**
   * Se désabonne d'un expéditeur choisi par l'utilisateur, avec le désabonnement « en 1 clic »
   * prévu par la norme (RFC 8058) : une simple requête envoyée à l'adresse fournie par l'expéditeur.
   * N'envoie jamais de mail et ne supprime rien. Le lien n'est jamais écrit en entier dans le journal.
   * @param {string} senderEmail
   * @returns {{ok: boolean, detail: string}}
   */
  const unsubscribe = (senderEmail) => {
    const threads = GmailApp.search(`from:${senderEmail}`, 0, 5);
    for (const thread of threads) {
      const messages = thread.getMessages();
      const message = messages[messages.length - 1];
      const header = String(message.getHeader('List-Unsubscribe') || '');
      const post = String(message.getHeader('List-Unsubscribe-Post') || '');
      const https = (header.match(/<(https:[^>]+)>/i) || [])[1];
      if (https && /One-Click/i.test(post)) {
        const response = UrlFetchApp.fetch(https, {
          method: 'post',
          contentType: 'application/x-www-form-urlencoded',
          payload: 'List-Unsubscribe=One-Click',
          muteHttpExceptions: true,
          followRedirects: true
        });
        const code = response.getResponseCode();
        const host = https.replace(/^https:\/\/([^/]+).*$/i, '$1');
        return { ok: code >= 200 && code < 400, detail: `demande envoyée à ${host} (réponse ${code})` };
      }
      if (header) return { ok: false, detail: 'pas de désabonnement en 1 clic : utiliser le bouton « Se désabonner » de Gmail' };
    }
    return { ok: false, detail: 'aucun mail récent de cet expéditeur avec un lien de désabonnement' };
  };

  return { scan, logReport, parseFrom, unsubscribeKind, unsubscribe };
})();
