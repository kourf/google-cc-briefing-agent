/**
 * PromoDigestService — « Les offres de tes enseignes » : résumé, chaque matin, des promotions
 * reçues des marques que l'utilisateur aime (onglet Promotions de Gmail, dernières 24 h).
 *
 * Les alertes emploi, les réseaux sociaux et les mails de sécurité ne sont pas concernés :
 * ils ont déjà leur place ailleurs dans le briefing. Lecture seule : rien n'est lu, rangé ni supprimé.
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

  return { collect, forBriefing };
})();
