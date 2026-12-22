/**
 * Google CC Briefing Agent
 * NewsService.js — Collecte des actualités du jour :
 * 1. HugoDécrypte « Les Actus du Jour » : dernière vidéo longue de la chaîne YouTube
 *    @hugodecrypteactus (Shorts exclus), chapitrage horodaté et articles sources de la description ;
 * 2. Complément Google Actualités en 9 rubriques PESTEL+ avec corroboration multi-sources.
 *
 * Toutes les requêtes passent par Utils.fetchUrlsSafely (parallèle, résilient, budget temps borné).
 *
 * @author Kouroufia
 * @version 3.0.0
 */

const NewsService = (() => {
  const buildGoogleSearchRss = (query) =>
    `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=fr&gl=FR&ceid=FR:fr`;

  const topicFeed = (topic) =>
    `https://news.google.com/rss/headlines/section/topic/${topic}?hl=fr&gl=FR&ceid=FR:fr`;

  /**
   * Flux Google Actualités par rubrique (identifiants de Config.NEWS_CATEGORIES).
   * @type {Readonly<Object<string, Array<string>>>}
   */
  const RSS_BY_CATEGORY = Object.freeze({
    P_POLITIQUE: [topicFeed('WORLD'), topicFeed('NATION')],
    E_ECONOMIE: [topicFeed('BUSINESS')],
    S_SOCIAL: [buildGoogleSearchRss('société OR grève OR "pouvoir d\'achat" OR santé OR éducation France when:2d')],
    T_TECH: [topicFeed('TECHNOLOGY')],
    E_ENVIRONNEMENT: [buildGoogleSearchRss('environnement OR climat OR écologie OR énergie France monde when:2d')],
    L_LEGAL: [buildGoogleSearchRss('justice OR procès OR "projet de loi" OR "proposition de loi" OR tribunal France when:2d')],
    CULTURE_SAVOIR: [topicFeed('SCIENCE'), topicFeed('ENTERTAINMENT')],
    SPORT: [topicFeed('SPORTS')],
    FAITS_DIVERS: [buildGoogleSearchRss('"faits divers" OR "garde à vue" OR "accident mortel" OR meurtre OR braquage France when:2d')]
  });

  /**
   * Flux de presse par rubrique (franceinfo, articles gratuits et lisibles en entier) : ils donnent
   * le chapô et le texte des articles, donc le contexte que les titres Google Actualités n'ont pas.
   * Google Actualités sert à repérer les sujets importants du jour.
   * @type {Readonly<Object<string, Array<string>>>}
   */
  const PRESS_BY_CATEGORY = Object.freeze({
    P_POLITIQUE: ['politique', 'monde'],
    E_ECONOMIE: ['economie'],
    S_SOCIAL: ['societe'],
    T_TECH: ['internet'],
    E_ENVIRONNEMENT: ['environnement'],
    L_LEGAL: ['societe/justice'],
    CULTURE_SAVOIR: ['culture', 'sciences'],
    SPORT: ['sports'],
    FAITS_DIVERS: ['faits-divers']
  });
  const pressFeed = (section) => `https://www.franceinfo.fr/${section}.rss`;
  /** Ordre dans lequel les rubriques choisissent leurs articles (les plus précises d'abord). */
  const CATEGORY_PRIORITY = Object.freeze([
    'FAITS_DIVERS', 'L_LEGAL', 'SPORT', 'CULTURE_SAVOIR', 'T_TECH', 'E_ENVIRONNEMENT', 'E_ECONOMIE', 'P_POLITIQUE', 'S_SOCIAL'
  ]);
  /** Articles de presse lus en entier par rubrique, et ancienneté maximale d'un article (heures). */
  const ARTICLES_PER_CATEGORY = 2;
  const PRESS_MAX_AGE_HOURS = 36;
  /** Sujets déjà présentés les jours précédents (mémoire courte, pour varier les actualités). */
  const RECENT_TOPICS_KEY = 'NEWS_RECENT_TOPICS';
  const RECENT_TOPICS_DAYS = 3;

  const PAYWALL_REGEX = /lemonde\.fr|liberation\.fr|mediapart\.fr|lesechos\.fr|lexpress\.fr|lepoint\.fr|telerama\.fr|humanite\.fr|courrierinternational\.com/;
  const EXCLUDED_LINK_REGEX = /youtube\.com|youtu\.be|instagram\.com|twitter\.com|(?:^|\/\/|\.)x\.com|tiktok\.com|acast\.com|hugodecrypte\.com|spotify\.com|apple\.com|deezer\.com|linktr\.ee/;
  const BROWSER_HEADERS = Object.freeze({ 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });

  /** Budgets minimaux (temps global restant) pour lancer les étapes facultatives. */
  const MIN_REMAINING_FOR_HUGO_ENRICHMENT_MS = 150000;
  const MIN_REMAINING_FOR_ARTICLES_MS = 110000;
  /** Délais des nouvelles tentatives si YouTube ne répond pas (erreurs 404 passagères du flux RSS). */
  const YOUTUBE_RETRY_DELAYS_MS = Object.freeze([2000, 4000, 8000]);

  /**
   * Rubriques PESTEL+ avec leurs flux RSS.
   * @returns {Array<{id: string, name: string, rssUrls: Array<string>, pressUrls: Array<string>}>}
   */
  const getCategories = () =>
    Config.NEWS_CATEGORIES.map((c) => ({
      id: c.id,
      name: c.name,
      rssUrls: RSS_BY_CATEGORY[c.id] || [],
      pressUrls: (PRESS_BY_CATEGORY[c.id] || []).map(pressFeed)
    }));

  /**
   * Lit la première balise correspondante d'un fragment XML.
   * @param {string} xml
   * @param {string} tag - Nom de balise (ex. 'title', 'media:description').
   * @returns {string} Contenu brut (non décodé) ou chaîne vide.
   */
  const readTag = (xml, tag) => {
    const m = String(xml || '').match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1') : '';
  };

  // ---------------------------------------------------------------------------
  // HugoDécrypte
  // ---------------------------------------------------------------------------

  /**
   * Extrait les segments horodatés d'un sommaire (ex. "00:27 Titre du sujet").
   * Ignore intro, outro, conclusion et générique.
   *
   * @param {string} text - Description décodée (avec retours à la ligne).
   * @returns {Array<{timestamp: string, title: string}>}
   */
  const parseSegments = (text) => {
    const segments = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      const m = line.match(/^\s*[-•*]?\s*\(?(\d{1,2}(?::\d{2}){1,2})\)?\s*[-–—:|]?\s*(.+?)\s*$/);
      if (!m) continue;
      const title = Utils.stripMarkup(m[2]).replace(/^[-–—:\s]+/, '');
      if (!title || /^(intro|introduction|outro|conclusion|générique|generique)\b/i.test(title)) continue;
      segments.push({ timestamp: m[1], title });
    }
    return segments;
  };

  /**
   * Extrait les URLs d'articles de presse d'une description (réseaux sociaux exclus),
   * médias ouverts en priorité avant les sites à abonnement.
   *
   * @param {string} text - Description décodée.
   * @returns {Array<string>} 12 URLs maximum.
   */
  const extractArticleUrls = (text) => {
    const urls = [...String(text || '').matchAll(/https?:\/\/[^\s<>"')]+/g)]
      .map((m) => m[0].split('#')[0].replace(/[.,;]+$/, '').trim())
      .filter((u) => /^https?:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(u) && !EXCLUDED_LINK_REGEX.test(u));
    const unique = [...new Set(urls)];
    return [...unique.filter((u) => !PAYWALL_REGEX.test(u)), ...unique.filter((u) => PAYWALL_REGEX.test(u))].slice(0, 12);
  };

  /**
   * Extrait titre, description et corps factuel d'un article HTML (JSON-LD prioritaire).
   * @param {string} html
   * @returns {string} Extrait (vide si page bloquée ou paywall).
   */
  const extractArticleFacts = (html) => {
    if (!html) return '';
    const title = Utils.stripMarkup(readTag(html, 'title'));
    if (/accès restreint|403 forbidden|access denied|just a moment|cloudflare/i.test(title) || title.toLowerCase() === 'liberation.fr') {
      return '';
    }

    const dMatch =
      html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([\s\S]*?)["']/i) ||
      html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([\s\S]*?)["']/i);
    const ogDesc = Utils.stripMarkup(dMatch ? dMatch[1] : '');

    let articleBody = '';
    for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const obj = JSON.parse(m[1]);
        const stack = Array.isArray(obj) ? [...obj] : [obj];
        while (stack.length > 0 && !articleBody) {
          const node = stack.shift();
          if (!node || typeof node !== 'object') continue;
          if (typeof node.articleBody === 'string' && node.articleBody.length > 80) {
            articleBody = Utils.stripMarkup(node.articleBody);
          } else if (Array.isArray(node['@graph'])) {
            stack.push(...node['@graph']);
          }
        }
      } catch {}
      if (articleBody) break;
    }

    if (!articleBody) {
      const artMatch = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
      articleBody = [...(artMatch ? artMatch[1] : html).matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
        .map((m) => Utils.stripMarkup(m[1]))
        .filter(
          (p) =>
            p.length > 65 &&
            !/cookie|abonner|newsletter|confidentialité|connecter|publicité|lire aussi|sur le même sujet|pour pouvoir enregistrer|activez les notifications|partenaire autorisé/i.test(p)
        )
        .slice(0, 5)
        .join(' ');
    }

    return [title, ogDesc && ogDesc !== title ? ogDesc : '', articleBody].filter(Boolean).join(' | ').substring(0, 1500);
  };

  /**
   * Extrait les dépêches d'un flux RSS Google Actualités.
   * @param {string} xml
   * @param {number} maxItems
   * @returns {Array<{title: string, headline: string, source: string, desc: string, url: string}>}
   */
  const parseGoogleNewsItems = (xml, maxItems = 5) => {
    if (!xml) return [];
    const results = [];
    for (const rItem of xml.split('<item>').slice(1, maxItems + 1)) {
      const title = Utils.stripMarkup(readTag(rItem, 'title'));
      if (!title) continue;
      const desc = Utils.stripMarkup(readTag(rItem, 'description'));
      const sourceTag = Utils.stripMarkup(readTag(rItem, 'source'));
      // Format Google Actualités : "<title>Titre - Source</title>" + "<source>Source</source>"
      const parts = title.split(' - ');
      const source = sourceTag || (parts.length > 1 ? parts[parts.length - 1].trim() : 'Google Actualités');
      const suffix = ` - ${source}`;
      const headline = title.endsWith(suffix) ? title.slice(0, -suffix.length).trim() : title;
      results.push({
        title,
        headline: headline || title,
        source,
        desc: desc && desc !== title ? desc.substring(0, 280) : '',
        url: Utils.stripMarkup(readTag(rItem, 'link'))
      });
    }
    return results;
  };

  /**
   * En-têtes « navigateur » pour les pages YouTube (langue française + consentement cookies
   * pré-accepté, sinon YouTube peut renvoyer sa page de consentement au lieu de la chaîne).
   */
  const YOUTUBE_HEADERS = Object.freeze({
    'User-Agent': BROWSER_HEADERS['User-Agent'],
    'Accept-Language': 'fr-FR,fr;q=0.9',
    Cookie: 'CONSENT=YES+1; SOCS=CAI'
  });

  const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

  /**
   * Vidéos longues du flux RSS de la chaîne (Shorts exclus), de la plus récente à la plus ancienne.
   * @param {string} feedXml - Flux YouTube Atom.
   * @returns {Array<{id: string, title: string, url: string, published: string, description: string}>}
   */
  const parseFeedVideos = (feedXml) =>
    String(feedXml || '')
      .split('<entry>')
      .slice(1)
      .map((entry) => {
        const linkMatch = entry.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/) || entry.match(/<link[^>]*href="([^"]+)"/);
        const url = linkMatch ? linkMatch[1] : '';
        return {
          id: readTag(entry, 'yt:videoId') || (url.match(/[?&]v=([\w-]{11})/) || [])[1] || '',
          title: Utils.stripMarkup(readTag(entry, 'title')),
          url,
          published: readTag(entry, 'published'),
          description: Utils.decodeHtmlEntities(readTag(entry, 'media:description'))
        };
      })
      .filter((v) => v.url && !v.url.includes('/shorts/') && !/#shorts?\b/i.test(`${v.title} ${v.description}`));

  /**
   * Identifiant de la première vidéo de l'onglet « Vidéos » de la chaîne
   * (https://www.youtube.com/@hugodecrypteactus/videos) : cet onglet ne contient que les
   * vidéos longues, de la plus récente à la plus ancienne (les Shorts ont leur propre onglet).
   * @param {string} html
   * @returns {string} Identifiant (11 caractères) ou chaîne vide.
   */
  const firstVideoIdFromChannelPage = (html) => {
    const m = String(html || '').match(/"videoId":"([\w-]{11})"/);
    return m ? m[1] : '';
  };

  /**
   * Détails d'une vidéo lus sur sa page YouTube (titre, description complète avec chapitres, date).
   * @param {string} id - Identifiant de la vidéo.
   * @returns {Object|null} { id, title, url, published, description }
   */
  const fetchWatchDetails = (id) => {
    const [res] = Utils.fetchUrlsSafely([{ url: `${watchUrl(id)}&hl=fr`, headers: YOUTUBE_HEADERS }]);
    const html = Utils.okText(res);
    if (!html) return null;
    const jsonString = (re) => {
      const m = html.match(re);
      if (!m) return '';
      try {
        return JSON.parse(`"${m[1]}"`);
      } catch {
        return '';
      }
    };
    const title =
      jsonString(/"videoDetails":\{[^}]*?"title":"((?:[^"\\]|\\.)*)"/) ||
      Utils.stripMarkup((html.match(/<meta\s+name="title"\s+content="([^"]*)"/) || [])[1]);
    if (!title) return null;
    return {
      id,
      title,
      url: watchUrl(id),
      published: jsonString(/"publishDate":"([^"]+)"/) || jsonString(/"uploadDate":"([^"]+)"/),
      description: jsonString(/"shortDescription":"((?:[^"\\]|\\.)*)"/)
    };
  };

  /**
   * Repli sur le seul flux RSS : préférence pour une vidéo chapitrée publiée dans les 30 h
   * suivant la plus récente (l'édition quotidienne comporte toujours un sommaire).
   * @param {Array<Object>} videos
   * @returns {Object|null}
   */
  const selectFromFeed = (videos) => {
    if (videos.length === 0) return null;
    const newestTime = new Date(videos[0].published).getTime() || 0;
    const chaptered = videos.find(
      (v) => parseSegments(v.description).length >= 2 && newestTime - (new Date(v.published).getTime() || 0) <= 30 * 3600 * 1000
    );
    return chaptered || videos[0];
  };

  /**
   * Durée ISO 8601 de l'API YouTube (ex. "PT11M38S", "PT1H2M") en secondes.
   * @param {string} iso
   * @returns {number}
   */
  const isoDurationToSeconds = (iso) => {
    const m = String(iso || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!m) return 0;
    const [, d, h, min, s] = m.map((v) => parseInt(v, 10) || 0);
    return d * 86400 + h * 3600 + min * 60 + s;
  };

  /** Au-delà de 3 minutes, une vidéo ne peut pas être un Short YouTube. */
  const SHORT_MAX_SECONDS = 180;

  /**
   * Dernière vidéo longue via l'API officielle YouTube Data v3 (service avancé « YouTube »).
   * Source principale : contrairement au flux RSS et aux pages web, l'API n'est pas bloquée
   * depuis les serveurs Google Apps Script. Coût : 2 unités de quota par jour.
   *
   * @returns {Object|null} { id, title, url, published, description }
   */
  const fetchLatestVideoViaApi = () => {
    if (typeof YouTube === 'undefined' || !YouTube.PlaylistItems || !YouTube.Videos) {
      console.warn('HugoDécrypte : service avancé YouTube non disponible.');
      return null;
    }
    try {
      // Playlist « mises en ligne » de la chaîne : UC… -> UU… (de la plus récente à la plus ancienne)
      const uploadsPlaylist = `UU${Config.NEWS_SOURCES.HUGO_CHANNEL_ID.slice(2)}`;
      const playlist = YouTube.PlaylistItems.list('contentDetails', { playlistId: uploadsPlaylist, maxResults: 15 });
      const ids = ((playlist && playlist.items) || []).map((it) => it.contentDetails && it.contentDetails.videoId).filter(Boolean);
      if (ids.length === 0) return null;

      const details = YouTube.Videos.list('snippet,contentDetails', { id: ids.join(',') });
      const byId = new Map(((details && details.items) || []).map((v) => [v.id, v]));
      const videos = ids
        .map((id) => byId.get(id))
        .filter((v) => v && v.snippet && v.snippet.liveBroadcastContent === 'none')
        .filter((v) => isoDurationToSeconds(v.contentDetails && v.contentDetails.duration) > SHORT_MAX_SECONDS)
        .filter((v) => !/#shorts?\b/i.test(`${v.snippet.title} ${v.snippet.description}`))
        .map((v) => ({
          id: v.id,
          title: Utils.sanitizeText(v.snippet.title),
          url: watchUrl(v.id),
          published: v.snippet.publishedAt,
          description: v.snippet.description || ''
        }));
      const pick = selectFromFeed(videos);
      if (pick) console.log(`HugoDécrypte : dernière vidéo longue (API YouTube) « ${pick.title} » publiée le ${pick.published}.`);
      return pick;
    } catch (error) {
      console.warn(`HugoDécrypte : API YouTube indisponible — ${error.message}`);
      return null;
    }
  };

  /**
   * Code HTTP lisible pour le journal (diagnostic des refus YouTube).
   * @param {GoogleAppsScript.URL_Fetch.HTTPResponse|null} res
   * @returns {string}
   */
  const httpStatus = (res) => {
    try {
      return res ? `HTTP ${res.getResponseCode()}` : 'aucune réponse';
    } catch {
      return 'aucune réponse';
    }
  };

  /**
   * Dernière vidéo longue publique de la chaîne YouTube HugoDécrypte (source unique, jamais de Short) :
   * la vidéo d'actualité publiée la veille au soir, résumée dans le briefing du lendemain matin.
   * 1. API officielle YouTube Data v3 (source principale, non bloquée depuis Apps Script) ;
   * 2. en secours : page « Vidéos » de la chaîne + flux RSS / page de la vidéo pour le sommaire,
   *    avec jusqu'à YOUTUBE_RETRY_DELAYS_MS.length nouvelles tentatives espacées.
   *
   * @param {string} feedXml - Flux RSS déjà téléchargé (secours).
   * @param {string} pageHtml - Page « Vidéos » déjà téléchargée (secours).
   * @returns {Object|null} { title, url, published, description }
   */
  const resolveLatestVideo = (feedXml, pageHtml) => {
    const viaApi = fetchLatestVideoViaApi();
    if (viaApi) return viaApi;

    let feedVideos = parseFeedVideos(feedXml);
    let pageId = firstVideoIdFromChannelPage(pageHtml);

    for (const delay of YOUTUBE_RETRY_DELAYS_MS) {
      // Dès que la page « Vidéos » ou le flux RSS répond, inutile d'insister.
      if (pageId || feedVideos.length > 0) break;
      if (!Utils.hasTimeFor(MIN_REMAINING_FOR_HUGO_ENRICHMENT_MS)) break;
      Utilities.sleep(delay);
      const [feedRes, pageRes] = Utils.fetchUrlsSafely([
        { url: Config.NEWS_SOURCES.HUGO_YOUTUBE_FEED },
        { url: Config.NEWS_SOURCES.HUGO_CHANNEL_VIDEOS_URL, headers: YOUTUBE_HEADERS }
      ]);
      const feedText = Utils.okText(feedRes);
      const pageText = Utils.okText(pageRes);
      feedVideos = parseFeedVideos(feedText);
      pageId = firstVideoIdFromChannelPage(pageText);
      if (!pageId && feedVideos.length === 0) {
        const pageNote = pageText && /consent\.youtube|before you continue|avant d.accéder/i.test(pageText) ? ' (page de consentement)' : '';
        console.warn(`HugoDécrypte : YouTube refuse toujours (flux RSS ${httpStatus(feedRes)}, page Vidéos ${httpStatus(pageRes)}${pageNote}), nouvelle tentative après ${delay / 1000} s d’attente.`);
      }
    }

    if (pageId) {
      const inFeed = feedVideos.find((v) => v.id === pageId);
      if (inFeed && parseSegments(inFeed.description).length > 0) return inFeed;
      const details = fetchWatchDetails(pageId) || (Utilities.sleep(2000), fetchWatchDetails(pageId));
      if (details) return details;
      if (inFeed) return inFeed;
    }
    return selectFromFeed(feedVideos);
  };

  /**
   * Date de publication formatée (repli : date du jour).
   * @param {string} raw
   * @returns {string}
   */
  const formatPublished = (raw) => {
    const d = raw ? new Date(raw) : new Date();
    return Utils.formatDateFrench(isNaN(d.getTime()) ? new Date() : d);
  };

  /**
   * Enrichit les segments (recherches Google Actualités dédiées) et extrait les articles sources,
   * en deux appels parallèles indépendants.
   *
   * @param {Array<Object>} segments
   * @param {Array<string>} articleUrls
   * @returns {{segmentHeadlines: Array<Array<string>>, articleSnippets: Array<string>}}
   */
  const enrichHugoSegments = (segments, articleUrls) => {
    const segmentsToQuery = segments.slice(0, 10);
    const segmentResponses = Utils.fetchUrlsSafely(
      segmentsToQuery.map((seg) => ({
        url: buildGoogleSearchRss(seg.title.replace(/:\s*dernières infos/i, '').replace(/[:«»"“”]/g, ' ').trim())
      }))
    );
    const articleResponses = Utils.fetchUrlsSafely(articleUrls.map((url) => ({ url, headers: BROWSER_HEADERS })));

    return {
      segmentHeadlines: segmentsToQuery.map((_, s) => parseGoogleNewsItems(Utils.okText(segmentResponses[s]), 5).map((it) => it.title)),
      articleSnippets: articleResponses
        .map((res) => extractArticleFacts(Utils.okText(res)))
        .filter(Boolean)
        .map((facts) => `- ${facts}`)
    };
  };

  /**
   * Édition « indisponible » (YouTube injoignable après toutes les tentatives) :
   * aucun contenu inventé et aucun renvoi vers la chaîne.
   * @returns {{episode: Object, context: string}}
   */
  const buildUnavailableHugo = () => ({
    episode: {
      available: false,
      title: 'Les Actus du Jour',
      url: '',
      publishedDate: Utils.formatDateFrench(new Date()),
      segments: []
    },
    context: '=== HUGODÉCRYPTE : AUCUNE VIDÉO YOUTUBE DISPONIBLE CE MATIN (ne génère aucun segment) ===\n\n'
  });

  /**
   * Construit l'édition HugoDécrypte du jour (dernière vidéo longue YouTube uniquement)
   * et le contexte texte correspondant pour l'IA.
   *
   * @param {string} feedXml - Flux RSS de la chaîne.
   * @param {string} pageHtml - Page « Vidéos » de la chaîne.
   * @returns {{episode: Object, context: string}}
   */
  const buildHugoEpisode = (feedXml, pageHtml) => {
    const pick = resolveLatestVideo(feedXml, pageHtml);
    if (!pick) {
      console.warn('HugoDécrypte : chaîne YouTube indisponible ce matin.');
      return buildUnavailableHugo();
    }

    const publishedDate = formatPublished(pick.published);
    const segments = parseSegments(pick.description);
    const articleUrls = extractArticleUrls(pick.description);

    let enrichment = { segmentHeadlines: [], articleSnippets: [] };
    if (Utils.hasTimeFor(MIN_REMAINING_FOR_HUGO_ENRICHMENT_MS)) {
      enrichment = enrichHugoSegments(segments, articleUrls);
    } else {
      console.warn('HugoDécrypte : enrichissement presse ignoré (budget temps).');
    }

    let context = `=== SOURCE PRIORITAIRE : HUGODÉCRYPTE (VIDÉO YOUTUBE DU ${publishedDate}) ===\n`;
    context += `Titre de l'édition : "${pick.title}"\nLien : ${pick.url}\n\n`;
    if (segments.length > 0) {
      context += 'SOMMAIRE DÉTAILLÉ ET FAITS DE PRESSE PAR SEGMENT :\n';
      segments.forEach((seg, s) => {
        context += `[${seg.timestamp}] ${seg.title}\n`;
        for (const hl of enrichment.segmentHeadlines[s] || []) context += `  • Presse : ${hl}\n`;
      });
      context += '\n';
    } else {
      context += `DESCRIPTION DE L'ÉDITION :\n${Utils.stripMarkup(pick.description).substring(0, 1500)}\n\n`;
    }
    if (enrichment.articleSnippets.length > 0) {
      context += `DÉTAILS COMPLETS ISSUS DES ARTICLES SOURCES :\n${enrichment.articleSnippets.join('\n')}\n\n`;
    } else if (articleUrls.length > 0) {
      context += `LIENS SOURCES :\n${articleUrls.join('\n')}\n\n`;
    }

    // Titres de presse rattachés à chaque sujet (utilisés si l'IA ne peut pas rédiger l'analyse)
    segments.forEach((seg, s) => {
      seg.pressHeadlines = enrichment.segmentHeadlines[s] || [];
    });

    return {
      episode: {
        available: true,
        title: pick.title,
        url: pick.url,
        publishedDate,
        segments
      },
      context
    };
  };

  // ---------------------------------------------------------------------------
  // Google Actualités (PESTEL+)
  // ---------------------------------------------------------------------------

  /** Mots trop courants pour distinguer deux sujets d'actualité. */
  const TOPIC_STOPWORDS = new Set([
    'les', 'des', 'une', 'pour', 'dans', 'avec', 'sans', 'sous', 'leur', 'leurs', 'cette', 'ces', 'son', 'ses', 'sont',
    'etre', 'avoir', 'fait', 'faire', 'plus', 'moins', 'apres', 'avant', 'depuis', 'pendant', 'contre', 'entre', 'vers',
    'chez', 'lors', 'selon', 'mais', 'aussi', 'comme', 'tout', 'tous', 'toute', 'toutes', 'dont', 'quand', 'nouveau',
    'nouvelle', 'nouveaux', 'nouvelles', 'france', 'francais', 'francaise', 'premier', 'premiere', 'deux', 'trois',
    'direct', 'video', 'info', 'infos', 'ans', 'jour', 'jours', 'mardi', 'lundi', 'mercredi', 'jeudi', 'vendredi',
    'samedi', 'dimanche', 'veut', 'peut', 'doit', 'encore', 'deja', 'pourquoi', 'comment', 'quoi', 'ce', 'qui', 'que'
  ]);

  /**
   * Mots porteurs d'un texte (minuscules, sans accents, 4 lettres ou plus, mots courants retirés).
   * @param {string} text
   * @returns {Set<string>}
   */
  const topicWords = (text) =>
    new Set(
      String(text || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4 && !TOPIC_STOPWORDS.has(w))
    );

  /**
   * Deux textes parlent-ils du même sujet ? (au moins 2 mots porteurs communs, soit 40 % du plus court)
   * Les mots très fréquents dans l'actualité du jour (ex. « Emmanuel Macron ») comptent pour moitié :
   * citer la même personnalité ne suffit pas, mais une grande affaire (« incendie de Crans-Montana »)
   * reste reconnue grâce à plusieurs mots communs.
   *
   * @param {Set<string>} a
   * @param {Set<string>} b
   * @param {Set<string>} [frequent] - Mots présents dans beaucoup de titres du jour.
   * @returns {boolean}
   */
  const sameTopic = (a, b, frequent) => {
    if (!a.size || !b.size) return false;
    let common = 0;
    a.forEach((w) => {
      if (b.has(w)) common += frequent && frequent.has(w) ? 0.5 : 1;
    });
    return common >= 2 && common / Math.min(a.size, b.size) >= 0.4;
  };

  /**
   * Un titre est-il déjà raconté dans un texte plus long ? (au moins 3 mots porteurs, soit la moitié du titre)
   * @param {string} headline
   * @param {string} text
   * @returns {boolean}
   */
  const isToldIn = (headline, text) => {
    const title = topicWords(headline);
    const words = topicWords(text);
    const common = [...title].filter((w) => words.has(w)).length;
    return common >= 3 && common / title.size >= 0.5;
  };

  /**
   * Mots présents dans au moins 4 titres différents du jour.
   * @param {Array<string>} headlines
   * @returns {Set<string>}
   */
  const frequentWords = (headlines) => {
    const counts = new Map();
    for (const h of headlines) topicWords(h).forEach((w) => counts.set(w, (counts.get(w) || 0) + 1));
    return new Set([...counts.entries()].filter(([, n]) => n >= 4).map(([w]) => w));
  };

  /**
   * Articles d'un flux de presse (franceinfo) : titre, chapô, lien direct et date.
   * Directs, vidéos, podcasts et articles de plus de 36 h sont ignorés.
   *
   * @param {string} xml
   * @param {number} [maxItems=10]
   * @returns {Array<{headline: string, desc: string, url: string, source: string, date: Date|null}>}
   */
  const parsePressItems = (xml, maxItems = 10) => {
    if (!xml) return [];
    const now = Date.now();
    const items = [];
    for (const raw of xml.split('<item>').slice(1)) {
      if (items.length >= maxItems) break;
      const headline = Utils.stripMarkup(readTag(raw, 'title'));
      const url = Utils.stripMarkup(readTag(raw, 'link')).split('#')[0].trim();
      if (!headline || !/^https?:\/\//.test(url)) continue;
      if (/^(?:en\s+)?direct\b|^vid[ée]o\b|^podcast\b|^replay\b|^m[ée]t[ée]o\b|^(?:le\s+)?(?:jt|journal)\b/i.test(headline)) continue;
      if (/\/(?:replay-[a-z-]+|podcasts?|videos?)\//i.test(url)) continue;
      const parsed = new Date(Utils.stripMarkup(readTag(raw, 'pubDate')));
      const date = isNaN(parsed.getTime()) ? null : parsed;
      if (date && now - date.getTime() > PRESS_MAX_AGE_HOURS * 3600 * 1000) continue;
      items.push({ headline, desc: Utils.stripMarkup(readTag(raw, 'description')).substring(0, 400), url, source: 'franceinfo', date });
    }
    return items;
  };

  /** Date du jour (AAAA-MM-JJ, fuseau du script). */
  const todayIso = () => Utilities.formatDate(new Date(), Config.DEFAULTS.TIMEZONE, 'yyyy-MM-dd');

  /**
   * Titres présentés lors des briefings des jours précédents (aujourd'hui exclu : relancer
   * un briefing le même jour redonne les mêmes sujets).
   * @returns {Array<string>}
   */
  const readRecentTopics = () => {
    try {
      const raw = PropertiesService.getScriptProperties().getProperty(RECENT_TOPICS_KEY);
      const today = todayIso();
      return (raw ? JSON.parse(raw) : []).filter((e) => e && e.d !== today).flatMap((e) => e.h || []);
    } catch {
      return [];
    }
  };

  /**
   * Mémorise les sujets présentés aujourd'hui, pour proposer d'autres actualités les jours suivants.
   * @param {Array<string>} headlines
   */
  const rememberTopics = (headlines) => {
    try {
      const props = PropertiesService.getScriptProperties();
      const today = todayIso();
      const raw = props.getProperty(RECENT_TOPICS_KEY);
      const list = (raw ? JSON.parse(raw) : []).filter((e) => e && e.d !== today);
      list.push({ d: today, h: (headlines || []).filter(Boolean).map((h) => String(h).substring(0, 140)).slice(0, 40) });
      props.setProperty(RECENT_TOPICS_KEY, JSON.stringify(list.slice(-RECENT_TOPICS_DAYS)));
    } catch (error) {
      console.warn(`Actualités : mémoire des sujets non enregistrée — ${error.message}`);
    }
  };

  /**
   * Construit le complément d'actualités par rubrique :
   * - candidats = articles de presse du jour (franceinfo) ; Google Actualités dit lesquels sont
   *   importants (un sujet repris par plusieurs médias passe devant) et sert de corroboration ;
   * - sujets déjà traités par HugoDécrypte retirés, sujets déjà présentés les jours précédents relégués ;
   * - les 2 meilleurs articles de chaque rubrique sont lus en entier (contexte, chiffres, enjeux).
   *
   * @param {Array<Object>} categories - Rubriques avec flux (getCategories).
   * @param {Array<{catIndex: number, kind: string}>} feedMappings - Aligné sur feedResponses.
   * @param {Array<Object|null>} feedResponses - Réponses HTTP des flux.
   * @param {Object|null} hugoEpisode - Édition HugoDécrypte du jour (sujets à ne pas répéter).
   * @returns {{context: string, fallbackCategories: Array<Object>, refs: Object<string, {url: string, source: string}>}}
   */
  const buildGoogleNewsComplement = (categories, feedMappings, feedResponses, hugoEpisode) => {
    const press = categories.map(() => []);
    const google = categories.map(() => []);
    feedMappings.forEach((mapping, idx) => {
      const text = Utils.okText(feedResponses[idx]);
      if (mapping.kind === 'press') press[mapping.catIndex].push(...parsePressItems(text, 10));
      else google[mapping.catIndex].push(...parseGoogleNewsItems(text, categories[mapping.catIndex].rssUrls.length > 1 ? 4 : 6));
    });

    const hugoTopics = ((hugoEpisode && hugoEpisode.segments) || []).map((s) =>
      topicWords([s.title, ...(s.pressHeadlines || []).slice(0, 3)].join(' '))
    );
    const recentTopics = readRecentTopics().map(topicWords);
    const googleAll = google.flat().map((g) => ({ item: g, words: topicWords(g.headline) }));
    const frequent = frequentWords([...press.flat().map((p) => p.headline), ...google.flat().map((g) => g.headline)]);
    const fromHugo = (words) => hugoTopics.some((h) => sameTopic(words, h, frequent));

    // 1. Choix des articles : importance (repris par Google Actualités), nouveauté, sujets distincts.
    //    Un sujet n'apparaît que dans UNE rubrique : les rubriques précises (faits divers, justice, sport…)
    //    choisissent avant les rubriques larges (société, politique), qui reprennent souvent les mêmes articles.
    let skippedHugo = 0;
    const taken = [];
    const picks = categories.map(() => []);
    const priority = categories
      .map((cat, i) => ({ i, rank: CATEGORY_PRIORITY.indexOf(cat.id) }))
      .sort((a, b) => (a.rank < 0 ? 99 : a.rank) - (b.rank < 0 ? 99 : b.rank));
    for (const { i } of priority) {
      const seenUrls = new Set();
      const scored = [];
      for (const it of press[i]) {
        if (seenUrls.has(it.url)) continue;
        seenUrls.add(it.url);
        const words = topicWords(it.headline);
        if (fromHugo(words)) {
          skippedHugo += 1;
          continue;
        }
        const echoes = googleAll.filter((g) => sameTopic(words, g.words, frequent));
        const seenBefore = recentTopics.some((r) => sameTopic(words, r, frequent));
        const ageHours = it.date ? (Date.now() - it.date.getTime()) / 3600000 : 24;
        const score = echoes.length * 2 - (seenBefore ? 6 : 0) + Math.max(0, 1 - ageHours / 24);
        const sources = [...new Set(echoes.map((g) => g.item.source).filter((s) => s && !/franceinfo/i.test(s)))].slice(0, 3);
        scored.push(Object.assign({}, it, { words, score, sources }));
      }
      scored.sort((a, b) => b.score - a.score);
      for (const it of scored) {
        if (picks[i].length >= ARTICLES_PER_CATEGORY) break;
        if (taken.some((w) => sameTopic(w, it.words, frequent))) continue;
        picks[i].push(it);
        taken.push(it.words);
      }
    }
    if (skippedHugo > 0) console.log(`Actualités : ${skippedHugo} article(s) écarté(s), sujet déjà traité par HugoDécrypte.`);

    // 2. Lecture des articles choisis (en parallèle, dans le budget temps).
    const toRead = picks.flat();
    if (toRead.length > 0 && Utils.hasTimeFor(MIN_REMAINING_FOR_ARTICLES_MS)) {
      const pages = Utils.fetchUrlsSafely(toRead.map((it) => ({ url: it.url, headers: BROWSER_HEADERS })));
      toRead.forEach((it, i) => {
        // Titre et chapô déjà donnés à part : seul le corps de l'article est gardé.
        it.facts = extractArticleFacts(Utils.okText(pages[i]))
          .split(' | ')
          .filter((part) => part && part !== it.desc && !part.startsWith(it.headline.substring(0, 30)))
          .join(' | ');
      });
      console.log(`Actualités : ${toRead.filter((it) => it.facts).length}/${toRead.length} article(s) de presse lus en entier.`);
    } else if (toRead.length > 0) {
      console.warn('Actualités : lecture des articles ignorée (budget temps), chapôs seulement.');
    }

    // 3. Contexte pour l'IA, références (liens) et rubriques de repli (sans IA).
    const refs = {};
    let refCount = 0;
    const newRef = (prefix, item) => {
      refCount += 1;
      const ref = `${prefix}${refCount}`;
      refs[ref] = { url: item.url, source: item.source };
      return ref;
    };
    let context =
      "=== COMPLÉMENT D'ACTUALITÉS PAR RUBRIQUE (ARTICLES DE PRESSE DU JOUR, SUJETS DIFFÉRENTS DE HUGODÉCRYPTE) ===\n";
    const fallbackCategories = [];
    const tz = Config.DEFAULTS.TIMEZONE;

    categories.forEach((cat, i) => {
      const chosen = picks[i];
      const others = google[i].filter((g) => !fromHugo(topicWords(g.headline)) && !chosen.some((c) => sameTopic(c.words, topicWords(g.headline), frequent)));
      if (chosen.length === 0 && others.length === 0) return;

      context += `\n[${cat.name}]\n`;
      for (const it of chosen) {
        const when = it.date ? ` ${Utilities.formatDate(it.date, tz, 'dd/MM à HH')}h` : '';
        context += `- [${newRef('A', it)}] ${it.headline} (${it.source},${when})\n`;
        if (it.desc) context += `  Chapô : ${it.desc}\n`;
        if (it.facts) context += `  Article : ${it.facts}\n`;
        if (it.sources.length > 0) context += `  Aussi couvert par : ${it.sources.join(', ')}\n`;
      }
      const shownOthers = others.slice(0, chosen.length > 0 ? 3 : 4);
      if (shownOthers.length > 0) {
        context += chosen.length > 0 ? '  Autres titres du jour (pour situer l’importance) :\n' : '';
        for (const g of shownOthers) {
          context += `${chosen.length > 0 ? '  ' : ''}- [${newRef('G', g)}] ${g.headline} (source : ${g.source})${g.desc ? ` — ${g.desc}` : ''}\n`;
        }
      }

      const fallbackItems = chosen.length > 0
        ? chosen.map((it) => ({ headline: Utils.sanitizeText(it.headline), summary: Utils.sanitizeText(it.desc || `Selon ${it.source}.`), url: it.url, source: it.source }))
        : others.slice(0, 2).map((g) => ({ headline: Utils.sanitizeText(g.headline), summary: Utils.sanitizeText(`Selon ${g.source}.`), url: g.url, source: g.source }));
      fallbackCategories.push({ name: cat.name, items: fallbackItems });
    });

    return { context, fallbackCategories, refs };
  };

  /**
   * Point d'entrée : collecte HugoDécrypte + Google Actualités + presse en parallèle.
   * @returns {{rawContext: string, hugoEpisode: Object, fallbackCategories: Array<Object>, refs: Object}}
   */
  const fetchDailyNewsData = () => {
    const categories = getCategories();
    const feedMappings = [];
    categories.forEach((cat, catIndex) => {
      cat.pressUrls.forEach((url) => feedMappings.push({ catIndex, url, kind: 'press' }));
      cat.rssUrls.forEach((url) => feedMappings.push({ catIndex, url, kind: 'google' }));
    });

    const responses = Utils.fetchUrlsSafely([
      { url: Config.NEWS_SOURCES.HUGO_YOUTUBE_FEED },
      { url: Config.NEWS_SOURCES.HUGO_CHANNEL_VIDEOS_URL, headers: YOUTUBE_HEADERS },
      ...feedMappings.map((m) => (m.kind === 'press' ? { url: m.url, headers: BROWSER_HEADERS } : { url: m.url }))
    ]);

    let hugo;
    try {
      hugo = buildHugoEpisode(Utils.okText(responses[0]), Utils.okText(responses[1]));
    } catch (e) {
      console.warn(`HugoDécrypte : erreur de lecture — ${e.message}`);
      hugo = buildUnavailableHugo();
    }

    let complement = { context: '', fallbackCategories: [], refs: {} };
    try {
      complement = buildGoogleNewsComplement(categories, feedMappings, responses.slice(2), hugo.episode);
    } catch (e) {
      console.warn(`Google Actualités : erreur de lecture — ${e.message}`);
    }

    return {
      rawContext: `${hugo.context}${complement.context}`,
      hugoEpisode: hugo.episode,
      fallbackCategories: complement.fallbackCategories,
      refs: complement.refs
    };
  };

  /**
   * Vérification rapide de la chaîne YouTube HugoDécrypte (diagnostic).
   * @returns {{api: boolean, rss: string, page: string, latestTitle: string, latestUrl: string}}
   */
  const checkHugoFeeds = () => {
    const apiVideo = fetchLatestVideoViaApi();
    const [feedRes, pageRes] = Utils.fetchUrlsSafely([
      { url: Config.NEWS_SOURCES.HUGO_YOUTUBE_FEED },
      { url: Config.NEWS_SOURCES.HUGO_CHANNEL_VIDEOS_URL, headers: YOUTUBE_HEADERS }
    ]);
    const feedOk = parseFeedVideos(Utils.okText(feedRes)).length > 0;
    const pageOk = Boolean(firstVideoIdFromChannelPage(Utils.okText(pageRes)));
    const video = apiVideo || (feedOk || pageOk ? resolveLatestVideo(Utils.okText(feedRes), Utils.okText(pageRes)) : null);
    return {
      api: Boolean(apiVideo),
      rss: feedOk ? 'OK' : httpStatus(feedRes),
      page: pageOk ? 'OK' : httpStatus(pageRes),
      latestTitle: video ? video.title : '',
      latestUrl: video ? video.url : ''
    };
  };

  return {
    fetchDailyNewsData,
    rememberTopics,
    isToldIn,
    checkHugoFeeds
  };
})();
