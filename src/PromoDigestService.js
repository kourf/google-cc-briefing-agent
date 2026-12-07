/**
 * PromoDigestService — « Les offres de tes enseignes » : résumé, chaque matin, des promotions
 * reçues des marques que l'utilisateur aime (onglet Promotions de Gmail, dernières 24 h).
 *
 * Les alertes emploi, les réseaux sociaux et les mails de sécurité ne sont pas concernés :
 * ils ont déjà leur place ailleurs dans le briefing. Le résumé ne marque rien comme lu.
 *
 * archiveOld() (accord de l'utilisateur du 07/12/2026, toutes les 2 heures hors briefing) : les promotions de plus de 7 jours encore dans
 * la boîte de réception sont ARCHIVÉES (rangées dans « Tous les messages »), jamais supprimées.
 * Les mails suivis d'une étoile ne sont pas touchés.
 */
const PromoDigestService = (() => {
  const MAX_THREADS = 30;
  /** Expéditeurs jamais résumés ici (emploi, réseaux sociaux, comptes, désabonnements demandés). */
  const EXCLUDED = /linkedin|jobup|meteojob|michaelpage|indeed|hellowork|jobs2web|welcometothejungle|apec|francetravail|google\.com|accounts\.|instagram|tiktok|facebook|sos-accessoire/i;

  const shorten = (text, max) => {
    const clean = String(text || '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  };

  /** Rassemble les mails promotionnels reçus depuis 24 h (un par conversation). */
  const collect = () => {
    const threads = GmailApp.search('category:promotions newer_than:1d -in:trash -in:spam', 0, MAX_THREADS);
    const items = [];
    const seen = {};
    threads.forEach((thread) => {
      const messages = thread.getMessages();
      const message = messages[messages.length - 1];
      const { name, email } = NewsletterAuditService.parseFrom(message.getFrom());
      if (EXCLUDED.test(email) || EXCLUDED.test(name)) return;
      const key = `${email}|${message.getSubject()}`;
      if (seen[key]) return;
      seen[key] = true;
      items.push({
        enseigne: name,
        email,
        subject: shorten(message.getSubject(), 140),
        text: shorten(message.getPlainBody(), 1200),
        url: `https://mail.google.com/mail/u/0/#inbox/${thread.getId()}`
      });
    });
    return items;
  };

  /**
   * Données de la rubrique pour le briefing.
   * @returns {Array<{enseigne: string, offre: string, dateFin: string, url: string}>}
   */
  const forBriefing = () => {
    const items = collect();
    if (items.length === 0) return [];
    const summaries = GeminiService.summarizePromos(items) || [];
    const byIndex = {};
    summaries.forEach((s) => { if (s && Number.isInteger(s.index)) byIndex[s.index] = s; });
    return items.map((item, i) => {
      const s = byIndex[i + 1];
      return {
        enseigne: (s && s.enseigne) || item.enseigne,
        offre: (s && s.offre) || item.subject,
        dateFin: (s && s.dateFin) || '',
        url: item.url
      };
    });
  };

  /** Âge minimal (jours) d'une promotion avant d'être archivée. */
  const ARCHIVE_AFTER_DAYS = 7;
  /** Nombre maximal de conversations archivées par passage (toutes les 2 heures, hors briefing). */
  const ARCHIVE_MAX = 200;
  const ARCHIVE_LOG_KEY = 'PROMO_ARCHIVE_LOG';

  /** Garde la trace des archivages des dernières 48 h (pour la phrase « Boîte allégée » du briefing). */
  const logArchive = (count) => {
    const props = PropertiesService.getScriptProperties();
    const now = Date.now();
    let log = [];
    try { log = JSON.parse(props.getProperty(ARCHIVE_LOG_KEY) || '[]'); } catch { log = []; }
    log = log.filter((e) => now - e[0] < 48 * 3600000);
    if (count > 0) log.push([now, count]);
    props.setProperty(ARCHIVE_LOG_KEY, JSON.stringify(log));
  };

  /** Promotions archivées pendant les dernières 24 h. */
  const archivedLast24h = () => {
    let log = [];
    try { log = JSON.parse(PropertiesService.getScriptProperties().getProperty(ARCHIVE_LOG_KEY) || '[]'); } catch { log = []; }
    const now = Date.now();
    return log.filter((e) => now - e[0] < 24 * 3600000).reduce((n, e) => n + e[1], 0);
  };

  /**
   * Archive les promotions de plus de 7 jours (jamais supprimées, toujours retrouvables par la recherche).
   * @returns {number} Nombre de conversations archivées.
   */
  const archiveOld = () => {
    const threads = GmailApp.search(`category:promotions in:inbox older_than:${ARCHIVE_AFTER_DAYS}d -is:starred`, 0, ARCHIVE_MAX);
    for (let i = 0; i < threads.length; i += 100) GmailApp.moveThreadsToArchive(threads.slice(i, i + 100));
    console.log(`Promotions de plus de ${ARCHIVE_AFTER_DAYS} jours archivées : ${threads.length} (rien n'est supprimé).`);
    logArchive(threads.length);
    return threads.length;
  };

  return { collect, forBriefing, archiveOld, archivedLast24h };
})();
