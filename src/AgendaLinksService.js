/**
 * AgendaLinksService — met les liens du Doc « programme » de l'utilisateur dans la description
 * des blocs de sa semaine type (Google Agenda).
 *
 * Le Doc est la seule source : pour ajouter, changer ou supprimer un lien, l'utilisateur modifie
 * son Doc. Chaque matin (briefing de 06:00) les descriptions sont recopiées si elles ont changé.
 * Le texte que l'utilisateur écrit lui-même dans un bloc, au-dessus du repère, est conservé.
 * L'identifiant du Doc est dans la propriété privée PROGRAMME_DOC_ID (le dépôt est public).
 */
const AgendaLinksService = (() => {
  const MARKER = '— Liens du programme (mis à jour chaque matin depuis ton Doc) —';

  /**
   * Bloc de l'agenda (titre) -> passages du Doc à reprendre.
   * item : début de la ligne numérotée du Doc ; heading : titre de section du Doc (toute la section).
   */
  const RULES = [
    { block: /Islam/i, item: /^Formation Islam/i },
    { block: /Suisse \(/i, item: /^(Formation Comptabilit[ée] Suisse|Pr[ée]paration entretien)/i },
    { block: /Emploi/i, item: /^Recherche d'Emploi/i },
    { block: /Anglais/i, item: /^Anglais/i },
    { block: /MCG.*MSI/i, item: /^(MCG|MSI)\b/i },
    { block: /Culture G/i, item: /^Culture G[ée]n[ée]rale/i },
    { block: /Finance d'Entreprise/i, item: /^Finance d'entreprise/i },
    { block: /Finances Personnelles/i, item: /^Finance personnelle/i },
    { block: /Audit/i, heading: /^Audit$/i },
    { block: /Administratif/i, heading: /^Gestion Administrative$/i },
    { block: /Projet IA/i, heading: /^PROJETS IA$/i }
  ];

  /** Lit le Doc en Markdown (les liens y restent visibles). */
  const readDoc = (docId) => {
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(docId)}/export?mimeType=text/markdown`;
    const res = UrlFetchApp.fetch(url, { headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}` }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) throw new Error(`Doc programme illisible (code ${res.getResponseCode()})`);
    return res.getContentText('UTF-8');
  };

  const clean = (s) => String(s || '').replace(/\*\*|__|\\/g, '').replace(/\s+/g, ' ').trim();

  /**
   * Découpe le Doc en passages : une ligne numérotée (« 1. … ») et ses sous-lignes,
   * avec le titre de section au-dessus.
   * @returns {Array<{heading: string, title: string, links: Array<{label: string, url: string}>}>}
   */
  const parse = (markdown) => {
    const items = [];
    let heading = '';
    let current = null;
    const LINK_SRC = '\\[([^\\]]*)\\]\\((https?:\\/\\/[^)\\s]+)\\)|<(https?:\\/\\/[^>\\s]+)>';
    const stripLinks = (text) => text.replace(new RegExp(LINK_SRC, 'g'), (m, label) => label || '');
    String(markdown).split(/\r?\n/).forEach((raw) => {
      const line = raw.trim();
      const h = line.match(/^#{1,6}\s+(.*)$/);
      if (h) { heading = clean(h[1]); current = null; return; }
      const numbered = line.match(/^\d+\.\s+(.*)$/);
      if (numbered) {
        current = { heading, title: clean(stripLinks(numbered[1])), links: [] };
        items.push(current);
      }
      if (!current || !line) return;
      // Libellé d'un lien nu (<https://…>) : le texte avant lui sur la ligne (« MCG Gemini : »).
      const lineLabel = clean(stripLinks(line).replace(/^[-*\d.\s]+/, '').replace(/https?:\/\/\S+/g, '').replace(/[:(\s]+$/, ''));
      const re = new RegExp(LINK_SRC, 'g');
      let m;
      while ((m = re.exec(line)) !== null) {
        const url = (m[2] || m[3]).replace(/\\_/g, '_');
        const label = clean(m[1] || '') || lineLabel || 'Lien';
        if (!current.links.some((l) => l.url === url)) current.links.push({ label, url });
      }
    });
    return items;
  };

  /** Texte des liens pour un bloc de l'agenda, ou '' si aucun passage ne correspond. */
  const linksFor = (title, items) => {
    const rule = RULES.find((r) => r.block.test(title));
    if (!rule) return '';
    const picked = items.filter((it) => (rule.item ? rule.item.test(it.title) : rule.heading.test(it.heading)));
    const lines = [];
    const seen = {};
    picked.forEach((it) => it.links.forEach((l) => {
      if (seen[l.url]) return;
      seen[l.url] = true;
      lines.push(`• ${l.label} : ${l.url}`);
    }));
    return lines.join('\n');
  };

  /** Garde le texte écrit à la main au-dessus du repère, remplace la partie « liens ». */
  const merge = (description, links) => {
    const own = String(description || '').split(MARKER)[0].trim();
    if (!links) return own;
    return `${own ? `${own}\n\n` : ''}${MARKER}\n${links}\nPour changer un lien : modifie ton Doc programme.`;
  };

  /**
   * Recopie les liens du Doc dans les blocs des 7 prochains jours.
   * @param {boolean} dryRun - true : affiche seulement ce qui changerait.
   * @returns {number} Nombre de séries mises à jour.
   */
  const sync = (dryRun) => {
    const docId = String(PropertiesService.getScriptProperties().getProperty('PROGRAMME_DOC_ID') || '').trim();
    if (!docId) { console.warn('Liens agenda : PROGRAMME_DOC_ID absent, rien à faire.'); return 0; }
    const items = parse(readDoc(docId));
    const cal = CalendarApp.getDefaultCalendar();
    const from = new Date(); from.setDate(from.getDate() + 1); from.setHours(0, 0, 0, 0);
    const to = new Date(from.getTime() + 7 * 86400000);
    const done = {};
    let changed = 0;
    cal.getEvents(from, to).forEach((e) => {
      if (!e.isRecurringEvent() || done[e.getId()]) return;
      done[e.getId()] = true;
      const links = [RevisionService.linkFor(e.getTitle()), linksFor(e.getTitle(), items)].filter(Boolean).join('\n');
      const next = merge(e.getDescription(), links);
      if (next === String(e.getDescription() || '').trim()) return;
      const count = links ? links.split('\n').length : 0;
      console.log(`${dryRun ? '[ESSAI] ' : ''}${e.getTitle()} : ${count} lien(s)`);
      if (!dryRun) e.getEventSeries().setDescription(next);
      changed++;
    });
    console.log(`Liens agenda : ${changed} bloc(s) ${dryRun ? 'à mettre à jour' : 'mis à jour'}.`);
    return changed;
  };

  return { sync, _parse: parse, _linksFor: linksFor, _merge: merge };
})();
