/**
 * Google CC Briefing Agent
 * HistoryService.js — Rubrique « Le personnage du jour » (demande de l'utilisateur du 04/12/2026).
 *
 * Chaque jour, un personnage historique différent, dans l'esprit de la collection Quelle Histoire.
 * Le site quellehistoire.com refuse les lectures automatiques et son contenu est réservé aux comptes :
 * il n'est donc PAS lu. Les faits viennent de Wikipédia (contenu libre, API publique) ; Gemini en fait
 * une fiche courte sans rien ajouter. Un lien de recherche vers Quelle Histoire est proposé.
 * La fiche est préparée à l'avance (preparerSuivisAutomatiques) et gardée en mémoire pour la journée.
 *
 * Personnages choisis par e-mail : « Consigne : personnage Toussaint Louverture » (un par mail) ;
 * ils passent avant la liste de base, chacun une seule fois.
 *
 * @author Kouroufia
 * @version 1.0.0
 */

const HistoryService = (() => {
  const MEMORY_KEY = 'HISTORY_OF_DAY';
  const DONE_KEY = 'HISTORY_REQUESTED_DONE';
  const WIKI_API = 'https://fr.wikipedia.org/w/api.php';

  /** Grands personnages de l'histoire (titres exacts des articles Wikipédia en français). */
  const PERSONNAGES = Object.freeze([
    'Vercingétorix', 'Jules César', 'Cléopâtre VII', 'Toutânkhamon', 'Ramsès II', 'Alexandre le Grand', 'Clovis Ier',
    'Charlemagne', 'Aliénor d\'Aquitaine', 'Louis IX', 'Jeanne d\'Arc', 'Marco Polo', 'Gengis Khan', 'Christophe Colomb',
    'Léonard de Vinci', 'Michel-Ange', 'François Ier (roi de France)', 'Henri IV (roi de France)', 'Galilée (savant)',
    'William Shakespeare', 'Molière', 'Louis XIV', 'Jean de La Fontaine', 'Isaac Newton', 'Wolfgang Amadeus Mozart',
    'Marie-Antoinette d\'Autriche', 'Gilbert du Motier de La Fayette', 'Toussaint Louverture', 'Napoléon Ier',
    'Ludwig van Beethoven', 'Victor Hugo', 'Abraham Lincoln', 'Charles Darwin', 'Louis Pasteur', 'Gustave Eiffel',
    'Jules Verne', 'Vincent van Gogh', 'Thomas Edison', 'Marie Curie', 'Albert Einstein', 'Coco Chanel', 'Pablo Picasso',
    'Charles de Gaulle', 'Joséphine Baker', 'Jean Moulin', 'Gandhi', 'Frida Kahlo', 'Rosa Parks', 'Martin Luther King',
    'Nelson Mandela', 'Simone Veil', 'Neil Armstrong', 'Antoine de Saint-Exupéry', 'Alexandre Dumas', 'Soundiata Keïta',
    'Mansa Moussa', 'Hannibal Barca', 'Spartacus', 'Saladin', 'Louis Braille'
  ]);

  const tz = () => Config.DEFAULTS.TIMEZONE;
  const todayIso = () => Utilities.formatDate(new Date(), tz(), 'yyyy-MM-dd');
  const props = () => PropertiesService.getScriptProperties();
  const readJson = (key, fallback) => {
    try {
      return JSON.parse(props().getProperty(key) || 'null') || fallback;
    } catch {
      return fallback;
    }
  };

  /** Personnages demandés par e-mail (« Consigne : personnage … »), du plus ancien au plus récent. */
  const requestedNames = () => {
    try {
      return GmailService.findInstructions()
        .map((c) => (c.title.match(/^personnages?\s*[:：-]?\s*(.{3,80})$/i) || [])[1])
        .filter(Boolean)
        .map((n) => n.trim());
    } catch {
      return [];
    }
  };

  /** Personnage du jour : d'abord ceux demandés par e-mail (une fois chacun), sinon la liste, un par jour. */
  const pickName = () => {
    const done = readJson(DONE_KEY, []);
    const asked = requestedNames().find((n) => !done.includes(n.toLowerCase()));
    if (asked) return { name: asked, requested: true };
    const dayIndex = Math.floor(new Date(`${todayIso()}T12:00:00Z`).getTime() / 86400000);
    return { name: PERSONNAGES[dayIndex % PERSONNAGES.length], requested: false };
  };

  /**
   * Introduction de l'article Wikipédia (texte brut) et son adresse.
   * @param {string} name
   * @returns {{title: string, extract: string, url: string}|null}
   */
  const fetchWikipedia = (name) => {
    const query = (params) =>
      `${WIKI_API}?${Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
    const headers = { 'User-Agent': 'BriefingQuotidien/1.0 (usage personnel ; Google Apps Script)' };
    const get = (url) => {
      const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers });
      return res.getResponseCode() === 200 ? JSON.parse(res.getContentText()) : null;
    };
    let data = get(query({ action: 'query', prop: 'extracts', exintro: 1, explaintext: 1, redirects: 1, format: 'json', titles: name }));
    let page = data && data.query && Object.values(data.query.pages || {})[0];
    if (!page || page.missing !== undefined || !page.extract) {
      // Nom approximatif (demande par e-mail) : on cherche l'article le plus proche.
      const search = get(query({ action: 'query', list: 'search', srsearch: name, srlimit: 1, format: 'json' }));
      const hit = search && search.query && search.query.search && search.query.search[0];
      if (!hit) return null;
      data = get(query({ action: 'query', prop: 'extracts', exintro: 1, explaintext: 1, redirects: 1, format: 'json', titles: hit.title }));
      page = data && data.query && Object.values(data.query.pages || {})[0];
      if (!page || !page.extract) return null;
    }
    return {
      title: page.title,
      extract: Utils.sanitizeText(page.extract).slice(0, 3500),
      url: `https://fr.wikipedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`
    };
  };

  /**
   * Prépare (une fois par jour) la fiche du personnage du jour. N'envoie aucun e-mail.
   * @returns {Object|null} Fiche enregistrée.
   */
  const prepare = () => {
    const today = todayIso();
    const memory = readJson(MEMORY_KEY, null);
    if (memory && memory.date === today && memory.fiche) return memory;
    const pick = pickName();
    const wiki = fetchWikipedia(pick.name);
    if (!wiki) {
      console.warn(`Personnage du jour : article Wikipédia introuvable pour « ${pick.name} ».`);
      return null;
    }
    const fiche = GeminiService.writeHistoryCard(wiki.title, wiki.extract) || {
      // Repli sans IA : les premières phrases de l'article, telles quelles.
      quiEtaitCe: wiki.extract.split(/(?<=\.)\s/).slice(0, 2).join(' '),
      sonHistoire: wiki.extract.split(/(?<=\.)\s/).slice(2, 5).join(' '),
      leSaviezVous: '',
      pourquoiImportant: ''
    };
    const saved = {
      date: today,
      name: wiki.title,
      requested: pick.requested,
      fiche,
      wikiUrl: wiki.url,
      quelleHistoireUrl: `https://www.quellehistoire.com/?s=${encodeURIComponent(wiki.title.replace(/\s*\(.*\)$/, ''))}`
    };
    try {
      props().setProperty(MEMORY_KEY, JSON.stringify(saved));
      if (pick.requested) {
        const done = readJson(DONE_KEY, []);
        done.push(pick.name.toLowerCase());
        props().setProperty(DONE_KEY, JSON.stringify(done.slice(-100)));
      }
    } catch (error) {
      console.warn(`Personnage du jour : mémoire non enregistrée — ${error.message}`);
    }
    console.log(`Personnage du jour : ${wiki.title}${pick.requested ? ' (demandé par e-mail)' : ''}.`);
    return saved;
  };

  /**
   * Fiche du jour pour le briefing : relue en mémoire, ou préparée sur le moment s'il reste du temps.
   * @returns {Object|null}
   */
  const forBriefing = () => {
    const memory = readJson(MEMORY_KEY, null);
    if (memory && memory.date === todayIso()) return memory;
    return Utils.hasTimeFor(100000) ? prepare() : null;
  };

  return {
    prepare,
    forBriefing
  };
})();
