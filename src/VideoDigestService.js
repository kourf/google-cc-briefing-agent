/**
 * Google CC Briefing Agent
 * VideoDigestService.js — Rubrique « Vidéos suivies » (demande de l'utilisateur du 04/12/2026).
 *
 * Pour chaque chaîne suivie (Idriss Aberkane, Finary, Rachel Finance, Roméo Bach, et celles ajoutées
 * par un e-mail « Consigne : chaîne @nom Finance ») :
 *   1. la dernière vidéo longue (jamais un Short) est trouvée via l'API officielle YouTube ;
 *      pour une chaîne qui publie surtout des Shorts, ses Shorts des 3 derniers jours sont regroupés ;
 *   2. Gemini « regarde » la vidéo à partir de son lien et en fait un résumé (repli : la description) ;
 *   3. le résumé est gardé en mémoire (Propriétés du script).
 * L'analyse tourne à part (preparerSuivisAutomatiques, toutes les 2 heures) : le briefing de 06:00
 * relit seulement la mémoire et n'est jamais ralenti.
 *
 * @author Kouroufia
 * @version 1.0.0
 */

const VideoDigestService = (() => {
  const MEMORY_PREFIX = 'VIDEO_DIGEST::';
  const HANDLES_KEY = 'VIDEO_HANDLES';
  /** Une vidéo plus ancienne n'est plus « nouvelle » : elle n'est ni analysée ni affichée. */
  const MAX_AGE_DAYS = 7;
  /** Shorts regroupés : ceux des 3 derniers jours, au plus 3. */
  const SHORTS_WINDOW_DAYS = 3;
  const SHORTS_MAX = 3;
  /** Au-delà de 3 minutes, une vidéo ne peut pas être un Short. */
  const SHORT_MAX_SECONDS = 180;
  /** Une vidéo reste affichée dans les briefings pendant 18 h après sa première apparition. */
  const SHOW_WINDOW_MS = 18 * 3600 * 1000;
  /** Nombre d'essais de l'analyse « vidéo » avant de garder le résumé d'après la description. */
  const MAX_VIDEO_ATTEMPTS = 3;
  /** Analyses par exécution (chacune peut prendre 1 minute). */
  const MAX_ANALYSES_PER_RUN = 2;

  const RUBRICS = ['Géopolitique', 'Finance', 'Économie', 'Tech', 'Sciences', 'Culture', 'Sport', 'Santé'];

  const props = () => PropertiesService.getScriptProperties();
  const tz = () => Config.DEFAULTS.TIMEZONE;

  const readJson = (key, fallback) => {
    try {
      const raw = props().getProperty(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };
  const writeJson = (key, value) => {
    try {
      props().setProperty(key, JSON.stringify(value));
    } catch (error) {
      console.warn(`Vidéos suivies : mémoire non enregistrée (${key}) — ${error.message}`);
    }
  };

  /** Durée ISO 8601 de l'API YouTube (ex. « PT11M38S ») en secondes. */
  const isoDurationToSeconds = (iso) => {
    const m = String(iso || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!m) return 0;
    const [, d, h, min, s] = m.map((v) => parseInt(v, 10) || 0);
    return d * 86400 + h * 3600 + min * 60 + s;
  };

  const durationLabel = (seconds) => {
    if (seconds < 120) return `${seconds} s`;
    const min = Math.round(seconds / 60);
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
  };

  // ---------------------------------------------------------------------------
  // Chaînes suivies (liste de base + consignes par e-mail)
  // ---------------------------------------------------------------------------

  /**
   * Identifiant d'une chaîne à partir de son nom « @… » (mémorisé pour ne pas rappeler l'API).
   * @param {string} handle
   * @returns {{id: string, name: string}|null}
   */
  const resolveHandle = (handle) => {
    const cache = readJson(HANDLES_KEY, {});
    const key = handle.toLowerCase();
    if (cache[key]) return cache[key];
    if (typeof YouTube === 'undefined' || !YouTube.Channels) return null;
    try {
      const res = YouTube.Channels.list('snippet', { forHandle: handle });
      const item = res && res.items && res.items[0];
      if (!item) return null;
      cache[key] = { id: item.id, name: Utils.sanitizeText(item.snippet.title) };
      writeJson(HANDLES_KEY, cache);
      return cache[key];
    } catch (error) {
      console.warn(`Vidéos suivies : chaîne ${handle} introuvable — ${error.message}`);
      return null;
    }
  };

  /**
   * Liste des chaînes suivies : celles de Config, plus ou moins celles demandées par e-mail
   * (« Consigne : chaîne @nom Finance » pour ajouter, « Consigne : retirer la chaîne @nom » pour retirer).
   * @returns {Array<Object>}
   */
  const getChannels = () => {
    const list = Config.FOLLOWED_CHANNELS.map((c) => Object.assign({}, c));
    let instructions = [];
    try {
      instructions = GmailService.findInstructions();
    } catch {}
    for (const c of instructions) {
      const text = `${c.title} ${c.text}`;
      const m = text.match(/cha[iî]ne\s+(@[\w.\-]{3,40})/i);
      if (!m) continue;
      const handle = m[1];
      const remove = /\b(?:retir|enl[eè]v|supprim|arr[eê]t|stop|ne plus)/i.test(text);
      const index = list.findIndex((x) => x.handle.toLowerCase() === handle.toLowerCase());
      if (remove) {
        if (index >= 0) list.splice(index, 1);
        continue;
      }
      if (index >= 0) continue;
      const found = resolveHandle(handle);
      if (!found) continue;
      const plain = (t) => String(t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const rubric = RUBRICS.find((r) => plain(text).includes(plain(r))) || 'Autres';
      list.push({ id: found.id, name: found.name, handle, rubric, shorts: /\bshorts?\b/i.test(text) });
    }
    return list;
  };

  // ---------------------------------------------------------------------------
  // Dernière vidéo d'une chaîne (API YouTube Data v3)
  // ---------------------------------------------------------------------------

  /**
   * Vidéos récentes d'une chaîne, de la plus récente à la plus ancienne (directs exclus).
   * @param {string} channelId
   * @returns {Array<Object>}
   */
  const recentVideos = (channelId) => {
    if (typeof YouTube === 'undefined' || !YouTube.PlaylistItems || !YouTube.Videos) return [];
    const playlist = YouTube.PlaylistItems.list('contentDetails', { playlistId: `UU${channelId.slice(2)}`, maxResults: 15 });
    const ids = ((playlist && playlist.items) || []).map((it) => it.contentDetails && it.contentDetails.videoId).filter(Boolean);
    if (ids.length === 0) return [];
    const details = YouTube.Videos.list('snippet,contentDetails', { id: ids.join(',') });
    const byId = new Map(((details && details.items) || []).map((v) => [v.id, v]));
    return ids
      .map((id) => byId.get(id))
      .filter((v) => v && v.snippet && v.snippet.liveBroadcastContent === 'none')
      .map((v) => {
        const seconds = isoDurationToSeconds(v.contentDetails && v.contentDetails.duration);
        const published = new Date(v.snippet.publishedAt);
        return {
          id: v.id,
          title: Utils.sanitizeText(v.snippet.title),
          description: v.snippet.description || '',
          published,
          publishedIso: published.toISOString(),
          publishedLabel: Utilities.formatDate(published, tz(), "dd/MM 'à' HH'h'mm"),
          seconds,
          durationLabel: durationLabel(seconds),
          isShort: seconds <= SHORT_MAX_SECONDS || /#shorts?\b/i.test(`${v.snippet.title} ${v.snippet.description}`),
          url: `https://www.youtube.com/watch?v=${v.id}`
        };
      })
      .sort((a, b) => b.published.getTime() - a.published.getTime());
  };

  /**
   * Ce qu'il faut résumer pour une chaîne : sa dernière vidéo longue de moins de 7 jours ;
   * sinon, pour une chaîne de Shorts, ses Shorts des 3 derniers jours.
   * @param {Object} channel
   * @returns {{key: string, kind: string, videos: Array<Object>}|null}
   */
  const pickFor = (channel) => {
    const now = Date.now();
    const videos = recentVideos(channel.id);
    const long = videos.find((v) => !v.isShort);
    if (long && now - long.published.getTime() <= MAX_AGE_DAYS * 86400000) {
      return { key: long.id, kind: 'video', videos: [long] };
    }
    if (channel.shorts) {
      const shorts = videos.filter((v) => v.isShort && now - v.published.getTime() <= SHORTS_WINDOW_DAYS * 86400000).slice(0, SHORTS_MAX);
      if (shorts.length > 0) return { key: shorts.map((v) => v.id).join(','), kind: 'shorts', videos: shorts };
    }
    return null;
  };

  // ---------------------------------------------------------------------------
  // Préparation (déclencheur toutes les 2 heures) et lecture (briefing)
  // ---------------------------------------------------------------------------

  /**
   * Cherche les nouvelles vidéos et les résume. N'envoie aucun e-mail.
   * @returns {number} Nombre de résumés faits.
   */
  const prepare = () => {
    let done = 0;
    for (const channel of getChannels()) {
      if (done >= MAX_ANALYSES_PER_RUN || !Utils.hasTimeFor(120000)) break;
      try {
        const pick = pickFor(channel);
        if (!pick) continue;
        const memory = readJson(MEMORY_PREFIX + channel.id, null);
        const sameVideo = memory && memory.key === pick.key;
        if (sameVideo && (memory.mode === 'video' || (memory.attempts || 0) >= MAX_VIDEO_ATTEMPTS)) continue;

        const attempts = sameVideo ? (memory.attempts || 0) + 1 : 1;
        console.log(`Vidéos suivies : résumé de « ${pick.videos[0].title} » (${channel.name}, essai ${attempts}).`);
        const result = GeminiService.summarizeVideo(channel, pick.videos, { allowVideo: true });
        done++;
        if (!result) {
          if (!sameVideo) writeJson(MEMORY_PREFIX + channel.id, { key: pick.key, attempts, analysis: null });
          continue;
        }
        writeJson(MEMORY_PREFIX + channel.id, {
          key: pick.key,
          kind: pick.kind,
          channel: { name: channel.name, handle: channel.handle, rubric: channel.rubric },
          items: pick.videos.map((v) => ({ title: v.title, url: v.url, publishedIso: v.publishedIso, publishedLabel: v.publishedLabel, durationLabel: v.durationLabel })),
          analysis: result.analysis,
          mode: result.mode,
          attempts,
          analyzedAt: Date.now(),
          firstShownAt: sameVideo ? memory.firstShownAt || null : null
        });
        console.log(`Vidéos suivies : ${channel.name} résumée (${result.mode === 'video' ? 'vidéo regardée' : 'd’après la description'}).`);
      } catch (error) {
        console.warn(`Vidéos suivies : ${channel.name} — ${error.message}`);
      }
    }
    return done;
  };

  /**
   * Résumés à afficher dans le briefing, regroupés par rubrique (Géopolitique, Finance…).
   * Une vidéo est montrée dans les briefings des 18 h qui suivent sa première apparition.
   * @param {{markShown: boolean}} [options] - markShown : retenir l'heure de première apparition.
   * @returns {Array<{rubric: string, isFinance: boolean, entries: Array<Object>}>}
   */
  const forBriefing = (options) => {
    const now = Date.now();
    const entries = [];
    for (const channel of getChannels()) {
      const memory = readJson(MEMORY_PREFIX + channel.id, null);
      if (!memory || !memory.analysis || !memory.items || memory.items.length === 0) continue;
      const newest = Math.max(...memory.items.map((i) => new Date(i.publishedIso).getTime()));
      if (now - newest > MAX_AGE_DAYS * 86400000) continue;
      if (memory.firstShownAt && now - memory.firstShownAt > SHOW_WINDOW_MS) continue;
      if (options && options.markShown && !memory.firstShownAt) {
        memory.firstShownAt = now;
        writeJson(MEMORY_PREFIX + channel.id, memory);
      }
      entries.push(Object.assign({ rubric: channel.rubric, name: channel.name, handle: channel.handle }, memory));
    }
    const groups = [];
    entries.forEach((e) => {
      let g = groups.find((x) => x.rubric === e.rubric);
      if (!g) {
        g = { rubric: e.rubric, isFinance: /finance|économie/i.test(e.rubric), entries: [] };
        groups.push(g);
      }
      g.entries.push(e);
    });
    const rank = (r) => (RUBRICS.indexOf(r) < 0 ? 99 : RUBRICS.indexOf(r));
    groups.sort((a, b) => rank(a.rubric) - rank(b.rubric));
    return groups;
  };

  return {
    getChannels,
    prepare,
    forBriefing
  };
})();
