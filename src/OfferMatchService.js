/**
 * @fileoverview Offres proposées et lettres de motivation (« secrétaire » de recherche d'emploi).
 *
 * 1. remember()       : le briefing garde les offres reçues dans les villes visées
 *                       (Suisse : Morges, Nyon, Genève, Fribourg, Neuchâtel, Berne ; France : ~30 min autour d'Annemasse).
 * 2. propose()        : l'IA lit chaque offre, la compare au profil (CV) et la note sur 10.
 *                       Les offres notées 6 ou plus arrivent dans le tableau avec le statut « Proposée ».
 * 3. prepareLetters() : quand l'utilisateur met « Go » dans la colonne Statut, l'assistant écrit la lettre
 *                       de motivation et la range dans les brouillons Gmail. Rien n'est jamais envoyé.
 *
 * Le profil vient de la propriété du script CV_TEXT (texte du CV, jamais dans le code : le dépôt est public),
 * ou à défaut du profil de recherche de Config.JOB_PROFILE.
 *
 * Adresse sur la candidature (propriétés du script, jamais dans le code) : une candidature en Suisse exige une
 * adresse suisse. Près de Genève : ADRESSE_GENEVE ; ailleurs en Suisse : ADRESSE_LAUSANNE ; en France : ADRESSE_FRANCE.
 * En-tête de la lettre : CANDIDATE_NAME, CANDIDATE_PHONE (CANDIDATE_PHONE_FR pour la France), CANDIDATE_EMAIL.
 */

/* global OfferDedup, Config, Utils, GeminiService, GmailService, CandidaturesSheetService, PropertiesService, GmailApp, Utilities */

const OfferMatchService = (() => {
  const INBOX_KEY = 'OFFERS_INBOX';
  const SEEN_KEY = 'OFFERS_SEEN_V2'; // V2 : les offres notées sans texte (avant le correctif) sont réexaminées
  const MIN_SCORE = 6;
  /** Offre en priorité basse (brevet, 3-4 ans, anglais courant…) : gardée jusqu'à 1,5 point sous MIN_SCORE. */
  const LOW_PRIORITY_MARGIN = 1.5;
  /** Marque écrite dans « Analyse IA » : le briefing range ces offres après les autres. */
  const LOW_PRIORITY_LABEL = 'Priorité : basse';
  const PER_RUN = 8;
  const LETTERS_PER_RUN = 3;
  const MAX_SEEN = 400;
  const MAX_INBOX_CHARS = 8000; // une propriété du script est limitée à 9 Ko
  const INBOX_MAX_AGE_DAYS = 10;
  const DAY_MS = 86400000;

  const T = () => CandidaturesSheetService.sheetTools;
  const tz = () => Config.DEFAULTS.TIMEZONE;
  const props = () => PropertiesService.getScriptProperties();
  const readJson = (key, fallback) => {
    try {
      return JSON.parse(props().getProperty(key) || 'null') || fallback;
    } catch {
      return fallback;
    }
  };
  const writeJson = (key, value) => {
    try {
      props().setProperty(key, JSON.stringify(value));
    } catch (error) {
      console.warn(`Offres proposées : mémoire non enregistrée (${key}) — ${error.message}`);
    }
  };

  const plain = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasWord = (text, words) => words.some((w) => new RegExp(`(^|[^a-z])${escapeRe(plain(w))}([^a-z]|$)`).test(text));

  /** Villes suisses visées et leurs alentours immédiats (communes du canton de Genève, région de Nyon). */
  const swissZone = () => [
    ...Config.JOB_TARGETS.swissCities,
    'geneve', 'geneva', 'genf', 'carouge', 'meyrin', 'plan-les-ouates', 'vernier', 'lancy', 'onex', 'thonex',
    'chene-bourg', 'grand-saconnay', 'cointrin', 'satigny', 'versoix', 'gland', 'rolle', 'bern', 'freiburg', 'neuchatel',
    'renens', 'prilly', 'pully', 'ecublens', 'crissier', 'epalinges', 'lutry', 'la conversion', 'bussigny', 'zurich',
    'zürich', 'zuerich', 'winterthur', 'kloten', 'dübendorf', 'wallisellen', 'opfikon', 'schlieren'
  ];

  /**
   * Zone d'une offre : « suisse », « france », ou null si elle n'est pas dans les villes visées.
   * @param {{title: string, location: string}} offer
   */
  const zoneOf = (offer) => {
    const text = plain(`${offer.location || ''} ${offer.title || ''}`);
    if (hasWord(text, Config.JOB_TARGETS.frenchCities.filter((c) => c !== 'Bonne'))) return 'france';
    if (hasWord(text, swissZone())) return 'suisse';
    return null;
  };

  /** Lien raccourci quand l'identifiant de l'offre est dans le chemin (LinkedIn, jobup…), sinon intact. */
  const shortUrl = (url) => {
    const u = String(url || '').trim();
    if (/linkedin\.com\/(?:comm\/)?jobs\/view\/\d+/i.test(u)) return u.replace(/\/comm\//, '/').split('?')[0];
    if (/jobup\.ch|jobs\.ch|indeed\.|welcometothejungle|hellowork|apec\.fr|francetravail/i.test(u) && /\d{5,}/.test(u.split('?')[0])) return u.split('?')[0];
    return u;
  };

  /** Sites d'emploi dont les alertes sont déjà filtrées par région (offres sans ville gardées). */
  const JOB_SITES = /jobup|jobs\.ch|jobscout|indeed|linkedin|jobteaser|monster|hellowork|apec|francetravail|welcometothejungle/i;

  const keyOf = (offer) => OfferDedup.keyOf(offer);
  /** Ancienne clé (avant le 16/12/2026) : évite de réexaminer des offres déjà vues. */
  const oldKeyOf = (offer) => (OfferDedup.hasDirectLink(offer.url) ? shortUrl(offer.url) : '');
  const hash = (text) => Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, text)).slice(0, 12);

  /**
   * Garde les nouvelles offres des villes visées pour le prochain passage (appelé par le briefing).
   * @param {Array<{title: string, company: string, location: string, url: string}>} offers
   * @returns {number} Nombre d'offres ajoutées.
   */
  const remember = (rawOffers) => {
    // Liens « compteur de clics » (HelloWork, Michael Page) : adresse réelle cherchée pour les offres des villes visées.
    const offers = (rawOffers || []).filter(Boolean).map((o) => Object.assign({}, o));
    const hidden = offers.filter((o) => Utils.isClickTracker(o.url));
    const wanted = hidden.filter((o) => zoneOf(o));
    const real = wanted.length > 0 ? Utils.resolveClickTrackers(wanted.map((o) => o.url)) : [];
    hidden.forEach((o) => {
      o.url = real[wanted.indexOf(o)] || o.mailUrl || o.emailUrl || '';
    });
    if (wanted.length > 0) console.log(`Liens cachés des alertes : ${real.filter(Boolean).length} adresse(s) trouvée(s) sur ${wanted.length} (${[...new Set(real.filter(Boolean).map(siteOf))].join(', ') || 'aucune'}).`);
    const seen = new Set(readJson(SEEN_KEY, []));
    let inbox = readJson(INBOX_KEY, []);
    const keys = new Set(inbox.map((o) => o.key));
    let added = 0;
    offers.forEach((o) => {
      if (!o.title) return;
      // Sans ville écrite, une offre d'un site d'emploi est gardée : l'IA lira le lieu dans la page ou le mail.
      const unknownPlace = !String(o.location || '').trim() && JOB_SITES.test(`${o.url || ''} ${o.source || ''}`);
      const zone = zoneOf(o) || (unknownPlace ? 'inconnue' : null);
      if (!zone) return;
      const key = keyOf(o);
      const oldKey = oldKeyOf(o);
      if (keys.has(key) || seen.has(hash(key)) || (oldKey && (keys.has(oldKey) || seen.has(hash(oldKey))))) return;
      // La même offre reçue par un autre site d'emploi : une seule est gardée, si possible avec son lien direct.
      const twin = inbox.find((x) => OfferDedup.compare(x, o) === 'same');
      if (twin) {
        if (!OfferDedup.hasDirectLink(twin.url) && OfferDedup.hasDirectLink(o.url)) twin.url = shortUrl(o.url);
        if (!twin.company && o.company) twin.company = Utils.sanitizeText(o.company).slice(0, 80);
        if (!twin.location && o.location) twin.location = Utils.sanitizeText(o.location).slice(0, 60);
        return;
      }
      keys.add(key);
      inbox.push({
        key,
        title: Utils.sanitizeText(o.title).slice(0, 140),
        company: Utils.sanitizeText(o.company || '').slice(0, 80),
        location: Utils.sanitizeText(o.location || '').slice(0, 60),
        url: shortUrl(o.url),
        context: Utils.sanitizeText(o.context || '').slice(0, 300),
        zone,
        at: Date.now()
      });
      added++;
    });
    while (inbox.length > 0 && JSON.stringify(inbox).length > MAX_INBOX_CHARS) inbox = inbox.slice(1);
    writeJson(INBOX_KEY, inbox);
    if (added > 0) console.log(`Offres proposées : ${added} nouvelle(s) offre(s) dans vos villes, à analyser.`);
    return added;
  };

  /** Nombre d'offres gardées qui attendent d'être notées. */
  const waitingCount = () => readJson(INBOX_KEY, []).length;

  /** Texte maximal gardé par offre (une fiche complète fait en général 2 000 à 6 000 caractères). */
  const MAX_TEXT = 12000;
  const LOGIN_WALL = /s['’]identifier|sign in|se connecter|log in|captcha|access denied|accès refusé|enable javascript|activez javascript/i;
  const READING = { complete: 'complète', partial: 'partielle', none: 'NON lue' };

  /** Adresse à lire. LinkedIn bloque sa page normale aux robots (erreur 429) : on lit sa fiche publique. */
  const readableUrl = (url) => {
    const m = String(url || '').match(/linkedin\.com\/(?:comm\/)?jobs\/view\/(?:[^/?#]*-)?(\d{6,})/i);
    return m ? `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${m[1]}` : url;
  };

  const siteOf = (url) => (String(url || '').match(/^https?:\/\/(?:www\.|[a-z]{2}\.)?([^/?#]+)/i) || [])[1] || 'site inconnu';
  const clean = (text) => Utils.stripMarkup(String(text || '').replace(/<(br|\/p|\/li|\/h\d)\b[^>]*>/gi, '\n')).trim();

  /**
   * Lit une page d'offre : la fiche officielle (JSON-LD JobPosting ou fiche publique LinkedIn),
   * sinon le texte de la page.
   * @returns {{text: string, reading: string, company: string, city: string}}
   *   reading : « complète » (fiche entière lue), « partielle » (page lue sans fiche structurée, ou fiche trop longue),
   *   « NON lue » (page bloquée ou vide).
   */
  const pageInfo = (html) => {
    const none = { text: '', reading: READING.none, company: '', city: '' };
    if (!html) return none;
    const cut = (text) => ({ text: text.slice(0, MAX_TEXT), reading: text.length > MAX_TEXT ? READING.partial : READING.complete });
    const blocks = html.match(/<script[^>]+application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) || [];
    for (const block of blocks) {
      try {
        const data = JSON.parse(block.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, ''));
        const list = [].concat(data && data['@graph'] ? data['@graph'] : data);
        const job = list.find((x) => x && /JobPosting/.test(String(x['@type'])));
        if (job && job.description) {
          const place = [].concat(job.jobLocation || [])[0];
          const address = (place && place.address) || {};
          return Object.assign(cut(clean(job.description)), {
            company: clean((job.hiringOrganization && job.hiringOrganization.name) || ''),
            city: clean(address.addressLocality || address.addressRegion || '')
          });
        }
      } catch {
        // bloc JSON-LD illisible : on passe au suivant
      }
    }
    // Fiche publique LinkedIn (jobs-guest) : la description complète est dans « show-more-less-html__markup ».
    const li = html.match(/class="show-more-less-html__markup[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (li && clean(li[1]).length > 200) {
      const pick = (re) => clean((html.match(re) || [])[1] || '');
      return Object.assign(cut(clean(li[1])), {
        company: pick(/topcard__org-name-link[^>]*>\s*([^<]+)/i),
        city: pick(/topcard__flavor--bullet[^>]*>\s*([^<]+)/i).split(',')[0].trim()
      });
    }
    const body = clean(html.replace(/<(script|style|noscript|svg|head|nav|footer|header)\b[\s\S]*?<\/\1>/gi, ' '));
    if (body.length < 400 || (body.length < 3000 && LOGIN_WALL.test(body))) return none;
    return { text: body.slice(0, MAX_TEXT), reading: READING.partial, company: '', city: '' };
  };

  /** Phrases des sites quand une offre est fermée ou retirée (LinkedIn, jobup, Indeed, sites d'entreprise). */
  const CLOSED = /no longer accepting applications|n['’]accepte plus (?:de )?candidatures|ne re[çc]oit plus de candidatures|candidatures ne sont (?:plus accept[ée]es|pas accept[ée]es pour le moment)|this job (?:is no longer available|has expired)|job (?:has )?expired|(?:cette )?(?:offre|annonce) (?:n['’]est plus (?:disponible|en ligne|active)|a (?:été|ete) (?:retirée|supprimée|pourvue)|a expiré)|cette (?:offre|annonce) est expirée|annonce expirée|le poste (?:a été|est) pourvu|position has been filled|stelle (?:ist )?(?:nicht mehr verfügbar|bereits besetzt)|inserat (?:ist )?nicht mehr/i;

  /** jobup : la date de fin de publication est passée (vu même si le site renvoie une ancienne copie de la page). */
  const isPastEndDate = (html) => {
    const end = (String(html || '').match(/"publicationEndDate":(?:"(\d{4}-\d{2}-\d{2})|undefined|null)/) || [])[1];
    return !!end && end < Utilities.formatDate(new Date(), tz(), 'yyyy-MM-dd');
  };

  /** Vrai si la page dit que l'offre est fermée (texte visible seulement, sans scripts). */
  const isClosedPage = (html) =>
    isPastEndDate(html) ||
    (!!html && CLOSED.test(clean(String(html).replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ')).slice(0, 20000)));

  /** Code HTTP d'une réponse (0 si le site n'a pas répondu). */
  const codeOf = (response) => {
    try {
      return response ? response.getResponseCode() : 0;
    } catch {
      return 0;
    }
  };

  /** Lit les pages des offres en parallèle (25 s maximum). Chaque page a aussi `code` (HTTP) et `closed`. */
  const fetchPages = (offers) => {
    const withUrl = offers.map((o, i) => ({ o, i })).filter((x) => /^https?:\/\//.test(x.o.url || ''));
    const pages = offers.map(() => ({ text: '', reading: READING.none, company: '', city: '', code: 0, closed: false }));
    if (withUrl.length === 0) return pages;
    const responses = Utils.fetchUrlsSafely(
      withUrl.map((x) => ({
        url: readableUrl(x.o.url),
        followRedirects: true,
        headers: { 'Accept-Language': 'fr-CH,fr;q=0.9,en;q=0.6', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
      })),
      { budgetMs: 25000, reserveMs: 60000 }
    );
    withUrl.forEach((x, k) => {
      const html = Utils.okText(responses[k]);
      pages[x.i] = Object.assign(pageInfo(html), { code: codeOf(responses[k]), closed: isClosedPage(html) });
    });
    return pages;
  };

  /** Phrase « Lecture de la fiche » écrite dans le tableau : dit si l'analyse repose sur l'offre entière. */
  const readingLine = (page, url) => {
    const site = siteOf(url);
    if (page.reading === READING.complete) return `Lecture de la fiche : complète (${site}, ${page.text.length} caractères)`;
    if (page.reading === READING.partial) return `Lecture de la fiche : partielle (${site}) — vérifiez sur la page qu’il ne manque rien`;
    if (!OfferDedup.hasDirectLink(url)) return 'Lecture de la fiche : NON lue (lien de l’offre introuvable dans le mail d’alerte) — analyse faite sur l’extrait du mail, vérifiez l’offre avant de postuler';
    return `Lecture de la fiche : NON lue (${site} bloque la lecture) — analyse faite sur l’extrait du mail, vérifiez la page avant de postuler`;
  };

  /**
   * Texte de la colonne « Analyse IA » d'une offre notée par l'IA.
   * @param {Object} a - Analyse (GeminiService.scoreJobOffers).
   * @param {Object} page - Fiche lue (pour la ligne « Lecture de la fiche »).
   * @param {string} url
   * @returns {string}
   */
  const analysisText = (a, page, url) =>
    [
      a.filtre === 'bas' ? `${LOW_PRIORITY_LABEL} (${a.raisonFiltre || 'exigence en plus'})` : '',
      `Atouts : ${a.atouts.join(' ; ') || '—'}`,
      `Manques : ${a.manques.join(' ; ') || 'aucun repéré'}`,
      `Pièges : ${a.pieges.join(' ; ') || 'aucun repéré'}`,
      readingLine(page, url)
    ]
      .filter(Boolean)
      .join(' | ');

  /**
   * Meilleure fiche d'une ligne du tableau : le lien de l'offre et les autres sites cités dans les notes
   * (ex. la même offre sur jobup). La première fiche complète sert.
   * @returns {{text: string, reading: string, company: string, city: string, url: string}}
   */
  const offerPage = (r) => {
    const { COL } = T();
    const urls = [String(r[COL.LINK]).trim(), ...(String(r[COL.NOTES]).match(/https?:\/\/[^\s)»]+/g) || [])]
      .filter((u, k, all) => /^https?:\/\//.test(u) && !/google\.com/.test(u) && all.indexOf(u) === k);
    const found = urls.length > 0 ? fetchPages(urls.map((url) => ({ url }))) : [];
    const best = found.find((p) => p.reading === READING.complete) || found.find((p) => p.text);
    return best ? Object.assign({ url: urls[found.indexOf(best)] }, best) : { text: '', reading: READING.none, company: '', city: '', url: '' };
  };

  /** « Nadège Devaud (HR Business Partner) » pour la colonne Contact. */
  const contactLabel = (contact) =>
    contact && contact.nom ? `${contact.nom}${contact.fonction ? ` (${contact.fonction})` : ''}` : '';

  const INTERVIEW_KEY = 'INTERVIEW_PREPS';
  const INTERVIEWS_PER_RUN = 2;
  /** Clé d'une candidature pour sa fiche entretien (numéro, entreprise et poste). */
  const interviewKey = (r) => {
    const { COL } = T();
    return hash(`${r[COL.NUM]}|${plain(r[COL.COMPANY])}|${plain(r[COL.JOB])}`);
  };

  /** Profil du candidat : texte du CV (propriété CV_TEXT) ou, à défaut, le profil de recherche. */
  const profileText = () => {
    const cv = String(props().getProperty('CV_TEXT') || '').trim();
    if (cv) return cv.slice(0, 8000);
    const p = Config.JOB_PROFILE;
    return [
      '(CV complet pas encore fourni : profil de recherche seulement, sois prudent dans la note.)',
      `Métiers recherchés : ${p.keywords.join(', ')}.`,
      'Zones : Suisse romande (Genève, Nyon, Morges, Fribourg, Neuchâtel, Berne) et Haute-Savoie autour d’Annemasse.'
    ].join('\n');
  };

  const signature = () => String(props().getProperty('CANDIDATE_NAME') || Config.DEFAULTS.RECIPIENT_NAME).trim();

  /**
   * Adresse à mettre sur la candidature selon le lieu de l'offre.
   * @param {string} city Ville (colonne Ville du tableau).
   * @returns {{label: string, value: string}}
   */
  const addressFor = (city) => {
    const get = (k) => String(props().getProperty(k) || '').trim();
    const text = plain(city);
    // Règle de l'utilisateur : offre en France = adresse française et numéro français uniquement ;
    // offre en Suisse = l'adresse suisse la plus proche (Genève ou Lausanne).
    const swiss = hasWord(text, Config.JOB_TARGETS.swissWords) || hasWord(text, Config.JOB_TARGETS.genevaArea);
    const french = hasWord(text, Config.JOB_TARGETS.frenchCities.filter((c) => c !== 'Bonne'))
      || hasWord(text, Config.JOB_TARGETS.frenchWords)
      || (!swiss && /(^|\D)(0[1-9]|[1-8]\d|9[0-5])\d{3}(\D|$)/.test(text)); // code postal français à 5 chiffres
    if (french) return { label: 'Annemasse (France)', value: get('ADRESSE_FRANCE'), france: true };
    if (hasWord(text, Config.JOB_TARGETS.genevaArea)) {
      if (get('ADRESSE_GENEVE')) return { label: 'Genève', value: get('ADRESSE_GENEVE') };
      return { label: 'Lausanne (adresse de Genève pas encore enregistrée)', value: get('ADRESSE_LAUSANNE') };
    }
    return { label: 'Lausanne', value: get('ADRESSE_LAUSANNE') || get('ADRESSE_GENEVE') };
  };

  /** En-tête de la lettre : nom, adresse choisie, téléphone, e-mail (lignes vides ignorées). */
  const letterHeader = (address) => {
    const get = (k) => String(props().getProperty(k) || '').trim();
    // Offre en France : numéro français (CANDIDATE_PHONE_FR) s'il est enregistré.
    const phone = (address.france && get('CANDIDATE_PHONE_FR')) || get('CANDIDATE_PHONE');
    return [get('CANDIDATE_NAME'), address.value, phone, get('CANDIDATE_EMAIL')].filter(Boolean).join('\n');
  };
  const today = () => Utilities.formatDate(new Date(), tz(), 'dd/MM');

  /** Lignes du tableau avec leur numéro de ligne. */
  const readRows = (sheet) => {
    const { HEADERS, COL } = T();
    const lastRow = sheet.getLastRow();
    const data = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues() : [];
    return data.map((r, i) => ({ r, line: i + 2 })).filter((x) => String(x.r[COL.COMPANY]).trim() || String(x.r[COL.JOB]).trim());
  };

  // ---------------------------------------------------------------------------
  // Alerte immédiate des meilleures offres (demande de l'utilisateur du 08/12/2026)
  // ---------------------------------------------------------------------------

  /** Note à partir de laquelle une offre proposée déclenche un mail tout de suite. */
  const ALERT_SCORE = 8;
  const ALERTS_PER_RUN = 3;

  /**
   * Mail court à l'utilisateur SEUL (son adresse du briefing), pour les offres notées 8/10 ou plus.
   * @param {Array<{out: Array, verdict: string, reading: string}>} hot
   * @returns {number} nombre d'offres signalées
   */
  const sendHotAlert = (hot) => {
    // Routine emploi en pause : les meilleures offres restent visibles dans le tableau, sans mail d'alerte.
    if (!CandidaturesSheetService.isRoutineOn()) return 0;
    const list = (hot || []).slice(0, ALERTS_PER_RUN);
    if (list.length === 0) return 0;
    const { COL } = T();
    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const sheetUrl = T().url();
    const first = list[0].out;
    const subject = list.length === 1
      ? `Offre à saisir : ${first[COL.SCORE]}/10 — ${first[COL.JOB]} — ${first[COL.COMPANY]}`
      : `Offre à saisir : ${list.length} offres notées ${ALERT_SCORE}/10 ou plus`;
    const text = list.map((h) => {
      const r = h.out;
      return [
        `${r[COL.SCORE]}/10 — ${r[COL.JOB]} — ${r[COL.COMPANY]} (${r[COL.CITY]})`,
        `Pourquoi : ${h.verdict}`,
        h.reading,
        `Offre : ${r[COL.LINK]}`,
        `Pour postuler : dans ton tableau, ligne n°${r[COL.NUM]}, écris « Go » dans la colonne Statut. Je prépare la lettre dans tes brouillons Gmail.`
      ].join('\n');
    }).join('\n\n');
    const blocks = list.map((h) => {
      const r = h.out;
      return '<div style="border:1px solid #D1FAE5;background:#ECFDF5;border-radius:10px;padding:12px 14px;margin:0 0 12px;">' +
        `<div style="font-size:15px;font-weight:700;color:#065F46;">${esc(r[COL.SCORE])}/10 — ${esc(r[COL.JOB])}</div>` +
        `<div style="font-size:13px;color:#374151;margin:2px 0 6px;">${esc(r[COL.COMPANY])} · ${esc(r[COL.CITY])}</div>` +
        `<div style="font-size:13px;line-height:1.55;color:#1F2937;">${esc(h.verdict)}</div>` +
        `<div style="font-size:12px;color:${/complète/.test(h.reading) ? '#6B7280' : '#B45309'};margin-top:6px;">${esc(h.reading)}</div>` +
        `<div style="font-size:13px;margin-top:8px;"><a href="${esc(r[COL.LINK])}">Voir l'offre</a>` +
        `${sheetUrl ? ` · <a href="${esc(sheetUrl)}">Ouvrir mon tableau (ligne n°${esc(r[COL.NUM])})</a>` : ''}</div></div>`;
    }).join('');
    GmailApp.sendEmail(Config.getRecipientEmail(), subject, `OFFRE À SAISIR\n\n${text}\n\nCe mail part seulement pour les offres notées ${ALERT_SCORE}/10 ou plus.`, {
      htmlBody: '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:16px;">' +
        `<div style="font-size:18px;font-weight:700;color:#111827;margin-bottom:4px;">Offre à saisir</div>` +
        `<div style="font-size:13px;color:#6B7280;margin-bottom:14px;">Notée ${ALERT_SCORE}/10 ou plus pour ton profil. Pour postuler : écris « Go » dans la colonne Statut de ton tableau, je prépare la lettre.</div>` +
        `${blocks}<div style="font-size:11.5px;color:#6B7280;">Ce mail part seulement pour les meilleures offres. Les autres restent dans ton briefing du matin.</div></div>`,
      name: 'Mon Briefing Quotidien'
    });
    console.log(`Alerte envoyée (à vous seul) : ${list.length} offre(s) notée(s) ${ALERT_SCORE}/10 ou plus.`);
    return list.length;
  };

  // ---------------------------------------------------------------------------
  // Surveillance des offres proposées (demande de l'utilisateur du 08/12/2026)
  // ---------------------------------------------------------------------------

  const CHECK_KEY = 'OFFER_CHECKS';
  const CHECKS_PER_RUN = 12;
  const FACTS_PER_RUN = 3;
  const GONE_NOTE = 'offre retirée du site';

  /** La page dit-elle que l'offre a disparu ? Jamais sur une erreur passagère (429, 5xx, pas de réponse). */
  const isGone = (page) => page.code === 404 || page.code === 410 || (page.code === 200 && page.closed);

  /**
   * Une fois par jour, pour chaque offre « Proposée », « Go » ou « Lettre prête », la moins récemment vue d'abord
   * (un site qui n'a pas répondu n'est pas compté comme vérifié : l'offre repasse en fin de file) :
   * 1. relit la page : si l'offre a disparu (vu deux fois de suite, à 2 heures d'écart), statut « Expirée »
   *    avec la note « offre retirée du site » ;
   * 2. complète ce qui manque (entreprise, ville, contact, ligne « Lecture de la fiche ») avec la fiche lue.
   * Ne supprime rien.
   * @returns {{checked: number, expired: number, completed: number}|null}
   */
  const checkProposals = () => {
    const sheet = T().open();
    if (!sheet) return null;
    const { COL, STATUS } = T();
    const watched = [STATUS.PROPOSED, STATUS.GO, STATUS.LETTER];
    const linkOf = (r) => String(r[COL.LINK]).trim();
    const rows = readRows(sheet).filter((x) => watched.indexOf(String(x.r[COL.STATUS]).trim()) >= 0 && /^https?:\/\//.test(linkOf(x.r)));
    const memo = readJson(CHECK_KEY, {});
    const keyOf = (r) => hash(linkOf(r));
    const keys = new Set(rows.map((x) => keyOf(x.r)));
    Object.keys(memo).forEach((k) => {
      if (!keys.has(k)) delete memo[k];
    });
    const day = Utilities.formatDate(new Date(), tz(), 'yyyy-MM-dd');
    const now = Math.floor(Date.now() / 60000); // en minutes : mémoire courte (9 Ko maximum par propriété)
    const strikes = (x) => (memo[keyOf(x.r)] || {}).strikes || 0;
    const seenAt = (x) => (memo[keyOf(x.r)] || {}).at || 0;
    const doneToday = (x) => {
      const m = memo[keyOf(x.r)] || {};
      return !!m.at && !m.mute && Utilities.formatDate(new Date(m.at * 60000), tz(), 'yyyy-MM-dd') === day;
    };
    const due = rows
      .filter((x) => strikes(x) > 0 || !doneToday(x))
      .sort((a, b) => strikes(b) - strikes(a) || seenAt(a) - seenAt(b))
      .slice(0, CHECKS_PER_RUN);
    if (due.length === 0) return { checked: 0, expired: 0, completed: 0 };

    const pages = fetchPages(due.map((x) => ({ url: linkOf(x.r) })));
    console.log(`Réponses des sites : ${due.map((x, i) => `n°${x.r[COL.NUM]} ${pages[i].code || 'muet'}${pages[i].closed ? ' fermée' : ''}`).join(', ')}.`);
    const unknownCo = (c) => OfferDedup.isUnknownCompany(c);
    const vagueCity = (c) => !String(c || '').trim() || /à vérifier|a verifier/i.test(String(c));
    let expired = 0;
    let completed = 0;
    let factsCalls = 0;
    let extraReads = 0;
    due.forEach((x, i) => {
      const r = x.r;
      const key = keyOf(r);
      const m = memo[key] || {};
      const page = pages[i];
      delete m.day; // ancien format
      m.at = now;
      if (page.code === 200 || isGone(page)) delete m.mute;
      else m.mute = 1;
      if (isGone(page)) {
        m.strikes = (m.strikes || 0) + 1;
        if (m.strikes >= 2) {
          const notes = String(r[COL.NOTES]).trim();
          sheet.getRange(x.line, COL.STATUS + 1).setValue(STATUS.EXPIRED);
          sheet.getRange(x.line, COL.NEXT + 1).setValue('');
          sheet.getRange(x.line, COL.NOTES + 1).setValue(`${notes ? `${notes} ` : ''}Expirée le ${today()} : ${GONE_NOTE}.`);
          delete memo[key];
          expired++;
          console.log(`Offre expirée (${GONE_NOTE}) : n°${r[COL.NUM]} ${String(r[COL.JOB]).trim()}.`);
          return;
        }
        memo[key] = m;
        console.log(`Offre peut-être retirée (code ${page.code}) : n°${r[COL.NUM]}, nouvelle vérification au prochain passage.`);
        return;
      }
      if (page.code === 200) delete m.strikes;
      memo[key] = m;

      // Ce qui manque encore sur la ligne.
      const needCompany = unknownCo(r[COL.COMPANY]);
      const needCity = vagueCity(r[COL.CITY]);
      const needReading = !/Lecture de la fiche/.test(String(r[COL.ANALYSIS]));
      const needContact = !String(r[COL.CONTACT]).trim() && !m.facts;
      if (!needCompany && !needCity && !needReading && !needContact) return;
      if (page.code !== 200 && page.reading === READING.none && !needReading) return; // site muet aujourd'hui : on réessaiera demain
      // Fiche incomplète : on essaie aussi les autres sites cités dans les notes (2 lignes par passage, pour le temps).
      const best = page.reading === READING.complete || extraReads >= 2 ? Object.assign({ url: linkOf(r) }, page) : (extraReads++, offerPage(r));
      const updates = {};
      let company = best.company;
      let city = best.city;
      let contact = null;
      if (best.text && !m.facts && (needContact || (needCompany && !company) || (needCity && !city)) && factsCalls < FACTS_PER_RUN) {
        factsCalls++;
        const facts = GeminiService.extractOfferFacts({ title: String(r[COL.JOB]).trim(), text: best.text });
        if (facts) {
          m.facts = true;
          company = company || facts.entreprise;
          city = city || facts.ville;
          contact = facts.contact;
        }
      }
      if (needCompany && company && !unknownCo(company)) updates[COL.COMPANY] = company;
      if (needCity && city) updates[COL.CITY] = city;
      if (contact && contact.nom && !String(r[COL.CONTACT]).trim()) updates[COL.CONTACT] = contactLabel(contact);
      if (contact && contact.email && !String(r[COL.CONTACT_MAIL]).trim()) updates[COL.CONTACT_MAIL] = contact.email;
      if (needReading && (best.reading !== READING.none || page.code === 200)) {
        const analysis = String(r[COL.ANALYSIS]).trim();
        updates[COL.ANALYSIS] = `${analysis ? `${analysis} | ` : ''}${readingLine(best, best.url || linkOf(r))}`;
      }
      const cols = Object.keys(updates);
      if (cols.length === 0) return;
      cols.forEach((c) => sheet.getRange(x.line, Number(c) + 1).setValue(updates[c]));
      completed++;
      console.log(`Offre complétée n°${r[COL.NUM]} : ${cols.map((c) => T().HEADERS[c]).join(', ')}.`);
    });
    writeJson(CHECK_KEY, memo);
    if (expired > 0 || completed > 0) T().saveView(sheet);
    console.log(`Surveillance des offres : ${due.length} vérifiée(s), ${expired} expirée(s), ${completed} complétée(s).`);
    return { checked: due.length, expired, completed };
  };

  // ---------------------------------------------------------------------------
  // Liens vers le mail d'alerte au lieu de l'offre (correctif du 21/12/2026)
  // ---------------------------------------------------------------------------

  const REPAIR_KEY = 'OFFER_LINK_REPAIRS_V2'; // { "n°|threadId": nombre d'essais }
  const REPAIRS_PER_RUN = 6;
  const REPAIR_MAX_TRIES = 2;

  /** Identifiant du fil Gmail dans un lien « Détails » de l'assistant (…/dev?id=…), sinon vide. */
  const threadIdOf = (url) => (String(url || '').match(/script\.google\.com\/macros\/s\/[^?]+\?(?:.*&)?id=([0-9a-f]{10,24})/i) || [])[1] || '';

  /**
   * Lignes dont le lien mène au mail d'alerte (et pas à l'offre) : relit le mail, retrouve le lien
   * de l'offre d'après son intitulé (OfferDedup.bestLink), puis relit la fiche. Si la fiche est lisible,
   * l'IA refait la note et l'analyse avec les règles de tri (priorité basse, à écarter).
   * Ne change jamais le statut et ne supprime rien. 6 lignes par passage, 2 essais par ligne.
   * @returns {{repaired: number, rescored: number}|null}
   */
  const repairMailLinks = () => {
    const sheet = T().open();
    if (!sheet) return null;
    const { COL, STATUS } = T();
    const watched = [STATUS.PROPOSED, STATUS.GO, STATUS.LETTER, STATUS.TODO];
    const memo = readJson(REPAIR_KEY, {});
    const todo = readRows(sheet)
      .filter((x) => watched.indexOf(String(x.r[COL.STATUS]).trim()) >= 0 && threadIdOf(x.r[COL.LINK]))
      .map((x) => Object.assign(x, { memoKey: `${x.r[COL.NUM]}|${threadIdOf(x.r[COL.LINK])}` }))
      .filter((x) => (memo[x.memoKey] || 0) < REPAIR_MAX_TRIES)
      .slice(0, REPAIRS_PER_RUN);
    if (todo.length === 0) return { repaired: 0, rescored: 0 };

    const found = [];
    todo.forEach((x) => {
      memo[x.memoKey] = (memo[x.memoKey] || 0) + 1;
      let links = [];
      let from = 'mail introuvable';
      try {
        const thread = GmailApp.getThreadById(threadIdOf(x.r[COL.LINK]));
        (thread ? thread.getMessages().slice(0, 3) : []).forEach((m) => {
          from = GmailService.senderAddress(m.getFrom()).split('@')[1] || '';
          links = links.concat(GmailService.extractJobLinks(m.getBody(), 60));
        });
      } catch (error) {
        console.warn(`Lien de l'offre n°${x.r[COL.NUM]} : mail illisible (${error.message}).`);
      }
      const link = OfferDedup.bestLink(links, String(x.r[COL.JOB]), 0);
      if (link && Utils.isClickTracker(link.url)) link.url = Utils.resolveClickTrackers([link.url])[0];
      if (link && link.url) found.push({ x, url: link.url });
      else console.log(`Lien de l'offre n°${x.r[COL.NUM]} : introuvable dans le mail d'alerte (${from}, ${links.length} lien(s) d'offre, essai ${memo[x.memoKey]}).`);
    });
    writeJson(REPAIR_KEY, memo);
    if (found.length === 0) return { repaired: 0, rescored: 0 };

    const pages = fetchPages(found.map((f) => ({ url: f.url })));
    const readable = found.filter((f, i) => pages[i].reading !== READING.none);
    const analyses = readable.length > 0
      ? GeminiService.scoreJobOffers(`${profileText()}\n\nPOSTES VISÉS : ${Config.JOB_PROFILE.targets}`, readable.map((f) => {
        const page = pages[found.indexOf(f)];
        return { title: String(f.x.r[COL.JOB]), company: String(f.x.r[COL.COMPANY]), location: String(f.x.r[COL.CITY]), text: page.text };
      })) || []
      : [];
    let rescored = 0;
    let repaired = 0;
    found.forEach((f, i) => {
      const { x, url } = f;
      const page = pages[i];
      const updates = { [COL.LINK]: url };
      const oldAnalysis = String(x.r[COL.ANALYSIS]);
      const cvPart = (oldAnalysis.match(/CV à adapter : [^|]+/) || [])[0] || '';
      const a = analyses.find((y) => readable[y.index - 1] === f);
      if (!a && page.reading !== READING.none) {
        // Fiche lisible mais IA indisponible : rien n'est changé, nouvel essai au prochain passage.
        memo[f.x.memoKey] = Math.max(0, (memo[f.x.memoKey] || 1) - 1);
        return;
      }
      if (a) {
        rescored++;
        updates[COL.SCORE] = a.note;
        const verdict = a.filtre === 'ecarter' ? `Filtre : à écarter (${a.raisonFiltre || 'critère éliminatoire'}) | ` : '';
        updates[COL.ANALYSIS] = `${verdict}${analysisText(a, page, url)}${cvPart ? ` | ${cvPart.trim()}` : ''}`;
        if (OfferDedup.isUnknownCompany(x.r[COL.COMPANY]) && page.company) updates[COL.COMPANY] = page.company;
      } else {
        // Fiche illisible (site qui bloque les robots) : le lien est quand même réparé, l'ancienne analyse reste.
        updates[COL.ANALYSIS] = oldAnalysis.replace(/Lecture de la fiche : NON lue[^|]*/, readingLine(page, url));
      }
      Object.keys(updates).forEach((c) => sheet.getRange(x.line, Number(c) + 1).setValue(updates[c]));
      console.log(`Lien de l'offre réparé n°${x.r[COL.NUM]} : ${siteOf(url)}${a ? `, nouvelle note ${a.note}/10${a.filtre !== 'normal' ? ` (${a.filtre} : ${a.raisonFiltre})` : ''}` : ', fiche illisible'}.`);
      repaired++;
    });
    writeJson(REPAIR_KEY, memo);
    if (repaired > 0) T().saveView(sheet);
    return { repaired, rescored };
  };

  // ---------------------------------------------------------------------------
  // Lettres qui apprennent des corrections (demande de l'utilisateur du 08/12/2026)
  // ---------------------------------------------------------------------------

  const DRAFTS_KEY = 'LETTER_DRAFTS'; // { draftId: { objet, orig, at } }
  const SNAP_PREFIX = 'LETTER_SNAP_'; // dernière version modifiée d'un brouillon (une propriété par brouillon)
  const STYLE_KEY = 'LETTER_STYLE'; // 2 dernières lettres finales de l'utilisateur
  const STYLE_MAX = 2;
  const STYLE_CHARS = 2500;
  const DRAFT_MAX_DAYS = 30;

  const squash = (text) => String(text || '').replace(/\s+/g, ' ').trim();

  /** Le corps de la lettre seul (sans l'en-tête d'adresse ni la citation d'une réponse). */
  const letterPart = (text) => {
    const t = String(text || '').replace(/\r/g, '');
    const start = t.search(/^(?:Madame|Monsieur|Bonjour|Cher|Chère|Dear|Sehr)\b/m);
    const body = (start >= 0 ? t.slice(start) : t).split(/\n(?:-- ?\n|Le .{5,80} a écrit ?:|On .{5,80} wrote:)/)[0];
    return body.trim().slice(0, STYLE_CHARS);
  };

  /** Retient un brouillon de lettre créé par l'assistant, pour voir plus tard si l'utilisateur l'a corrigé. */
  const trackDraft = (draft, objet, body) => {
    try {
      const memo = readJson(DRAFTS_KEY, {});
      memo[draft.getId()] = { objet, orig: hash(squash(letterPart(body))), at: Date.now() };
      writeJson(DRAFTS_KEY, memo);
    } catch (error) {
      console.warn(`Brouillon non suivi : ${error.message}`);
    }
  };

  /** Lettres finales gardées comme modèles de style (les plus récentes en dernier). */
  const styleExamples = () => readJson(STYLE_KEY, []).map((e) => e.text).filter(Boolean);

  /**
   * Compare chaque brouillon suivi à la version d'origine :
   * - brouillon encore là et modifié : on garde sa dernière version ;
   * - brouillon parti (envoyé ou supprimé) : la version envoyée (dossier « Envoyés »), sinon la dernière
   *   version modifiée, devient un modèle de style si elle diffère de la lettre écrite par l'assistant.
   * Adopte aussi les lettres « Lettre prête » plus anciennes que ce suivi (ex. n°25).
   * @returns {{tracked: number, learned: number}}
   */
  const learnFromLetters = () => {
    const memo = readJson(DRAFTS_KEY, {});
    const p = props();
    const drafts = GmailApp.getDrafts();
    const byId = {};
    drafts.forEach((d) => (byId[d.getId()] = d));

    // Adoption des brouillons de lettres déjà prêts avant ce suivi (objet noté dans « Prochaine étape »).
    try {
      const sheet = T().open();
      if (sheet) {
        const { COL, STATUS } = T();
        const tracked = new Set(Object.keys(memo));
        readRows(sheet).filter((x) => String(x.r[COL.STATUS]).trim() === STATUS.LETTER).forEach((x) => {
          const m = String(x.r[COL.NEXT]).match(/Brouillons \(« (.+?) »\)/);
          if (!m) return;
          const d = drafts.find((dr) => !tracked.has(dr.getId()) && dr.getMessage().getSubject() === m[1]);
          if (!d) return;
          memo[d.getId()] = { objet: m[1], orig: hash(squash(letterPart(d.getMessage().getPlainBody()))), at: Date.now() };
          tracked.add(d.getId());
          console.log(`Lettre suivie (pour apprendre de vos corrections) : « ${m[1]} ».`);
        });
      }
    } catch (error) {
      console.warn(`Adoption des lettres existantes impossible : ${error.message}`);
    }

    const style = readJson(STYLE_KEY, []);
    let learned = 0;
    Object.keys(memo).forEach((id) => {
      const entry = memo[id];
      const snapKey = `${SNAP_PREFIX}${hash(id)}`;
      const draft = byId[id];
      if (draft) {
        const now = letterPart(draft.getMessage().getPlainBody());
        if (hash(squash(now)) !== entry.orig) p.setProperty(snapKey, now);
        if (Date.now() - entry.at > DRAFT_MAX_DAYS * DAY_MS) {
          delete memo[id];
          p.deleteProperty(snapKey);
        }
        return;
      }
      // Brouillon parti : version envoyée, sinon dernière version modifiée.
      let final = '';
      try {
        const subject = String(entry.objet || '').replace(/"/g, '');
        const threads = subject ? GmailApp.search(`in:sent subject:"${subject}" newer_than:${DRAFT_MAX_DAYS + 5}d`, 0, 3) : [];
        const sent = threads.map((t) => t.getMessages().pop()).filter(Boolean).sort((a, b) => b.getDate() - a.getDate())[0];
        if (sent) final = letterPart(sent.getPlainBody());
      } catch (error) {
        console.warn(`Lettre envoyée introuvable : ${error.message}`);
      }
      if (!final) final = String(p.getProperty(snapKey) || '');
      if (final && hash(squash(final)) !== entry.orig && squash(final).length > 300) {
        style.push({ at: Date.now(), objet: entry.objet, text: final });
        learned++;
        console.log(`Lettre apprise (votre version de « ${entry.objet} ») : elle servira de modèle de style.`);
      }
      delete memo[id];
      p.deleteProperty(snapKey);
    });
    writeJson(DRAFTS_KEY, memo);
    if (learned > 0) writeJson(STYLE_KEY, style.slice(-STYLE_MAX));
    return { tracked: Object.keys(memo).length, learned };
  };

  /**
   * Analyse les offres en attente et ajoute les meilleures au tableau (statut « Proposée »).
   * @returns {{scored: number, added: number, postponed?: number}|null}
   */
  // ---------------------------------------------------------------------------
  // Doublons : la même offre reçue par plusieurs sites d'emploi (demande du 16/12/2026)
  // ---------------------------------------------------------------------------

  const DUPLICATE_NOTE = /Doublon de la n°/;
  /** Au-delà, le même poste republié est une nouvelle occasion : il est proposé, avec un avertissement. */
  const REPOST_DAYS = 60;

  const asOffer = (r) => {
    const { COL } = T();
    return { title: String(r[COL.JOB]), company: String(r[COL.COMPANY]), location: String(r[COL.CITY]), url: String(r[COL.LINK]) };
  };
  const rowDate = (r) => {
    const { COL } = T();
    const proposed = String(r[COL.NOTES]).match(/Proposée le (\d{1,2}\/\d{1,2})/);
    return T().toDate(r[COL.DATE]) || (proposed ? T().toDate(proposed[1]) : null);
  };

  /** Ligne du tableau qui correspond à une offre : « same » (la même), « maybe » (ressemblante) ou « none ». */
  const findTwin = (rows, offer) => {
    const { COL } = T();
    let maybe = null;
    for (const row of rows) {
      if (DUPLICATE_NOTE.test(String(row.r[COL.NOTES]))) continue;
      const kind = OfferDedup.compare(asOffer(row.r), offer);
      if (kind === 'different') continue;
      const id = OfferDedup.offerId(offer.url);
      const sameLink = Boolean(id) && id === OfferDedup.offerId(row.r[COL.LINK]);
      const date = rowDate(row.r);
      const old = date && Date.now() - date.getTime() > REPOST_DAYS * DAY_MS;
      if (kind === 'same' && (sameLink || !old)) return { kind: 'same', row };
      maybe = maybe || row;
    }
    return maybe ? { kind: 'maybe', row: maybe } : { kind: 'none', row: null };
  };

  const lookalikeNote = (row) => {
    const { COL } = T();
    return `Attention, ressemble à la n°${row.r[COL.NUM]} (${String(row.r[COL.STATUS]).trim() || 'sans statut'}) : vérifiez que ce n’est pas la même offre avant de postuler.`;
  };

  /** La ligne gardée n'avait qu'un lien vers le mail : elle reçoit le vrai lien de l'offre. */
  const improveLink = (sheet, row, url) => {
    const { COL } = T();
    if (!OfferDedup.hasDirectLink(url) || OfferDedup.hasDirectLink(row.r[COL.LINK])) return;
    sheet.getRange(row.line, COL.LINK + 1).setValue(url);
    row.r[COL.LINK] = url;
  };

  /**
   * Doublons déjà présents dans le tableau : la ligne « Proposée » la plus récente passe en « Expirée » avec une note.
   * Aucune ligne n'est supprimée, et une ligne où l'utilisateur a agi (Go, Postulé…) n'est jamais touchée.
   * @returns {{folded: number}|null}
   */
  const foldDuplicates = () => {
    const sheet = T().open();
    if (!sheet) return null;
    const { COL, STATUS } = T();
    const rows = readRows(sheet);
    const statusOf = (x) => String(x.r[COL.STATUS]).trim();
    const ended = [STATUS.EXPIRED, STATUS.DROPPED, STATUS.REFUSED];
    let folded = 0;
    rows.forEach((x) => {
      if (statusOf(x) !== STATUS.PROPOSED || DUPLICATE_NOTE.test(String(x.r[COL.NOTES]))) return;
      const others = rows.filter((y) => y !== x && ended.indexOf(statusOf(y)) < 0 && (y.line < x.line || statusOf(y) !== STATUS.PROPOSED));
      const match = findTwin(others, asOffer(x.r));
      if (match.kind !== 'same') return;
      improveLink(sheet, match.row, String(x.r[COL.LINK]).trim());
      const notes = String(x.r[COL.NOTES]).trim();
      const note = `${notes ? `${notes}\n` : ''}Doublon de la n°${match.row.r[COL.NUM]} (${statusOf(match.row)}), repéré le ${today()} : ne pas postuler deux fois.`;
      sheet.getRange(x.line, COL.STATUS + 1).setValue(STATUS.EXPIRED);
      sheet.getRange(x.line, COL.NEXT + 1).setValue('');
      sheet.getRange(x.line, COL.NOTES + 1).setValue(note);
      x.r[COL.STATUS] = STATUS.EXPIRED;
      x.r[COL.NOTES] = note;
      folded++;
      console.log(`Doublon rangé : n°${x.r[COL.NUM]} = n°${match.row.r[COL.NUM]} (${String(x.r[COL.JOB]).trim()}).`);
    });
    if (folded > 0) T().saveView(sheet);
    return { folded };
  };

  const propose = () => {
    const sheet = T().open();
    if (!sheet) return null;
    T().ensureColumns(sheet);
    const { HEADERS, COL, STATUS } = T();
    const inbox = readJson(INBOX_KEY, []).filter((o) => Date.now() - o.at < INBOX_MAX_AGE_DAYS * DAY_MS);
    if (inbox.length === 0) return { scored: 0, added: 0 };

    const batch = inbox.slice(0, PER_RUN);
    const rows = readRows(sheet);
    // Même offre publiée sur plusieurs sites (LinkedIn, jobup…) : règle unique dans OfferDedup.
    const already = (o) => {
      const match = findTwin(rows, o);
      if (match.kind !== 'same') return false;
      improveLink(sheet, match.row, o.url);
      console.log(`Offre en double, non ajoutée : ${o.title} — déjà dans le tableau (n°${match.row.r[COL.NUM]}).`);
      return true;
    };
    const fresh = batch.filter((o) => !already(o));
    const done = (list) => {
      const seen = readJson(SEEN_KEY, []);
      list.forEach((o) => seen.push(hash(o.key)));
      writeJson(SEEN_KEY, seen.slice(-MAX_SEEN));
      const doneKeys = new Set(list.map((o) => o.key));
      writeJson(INBOX_KEY, inbox.filter((o) => !doneKeys.has(o.key)));
    };
    if (fresh.length === 0) {
      done(batch);
      return { scored: 0, added: 0 };
    }

    const allPages = fetchPages(fresh);
    // Page illisible : un nouvel essai au passage suivant avant d'analyser sur le seul extrait du mail.
    const retry = fresh.filter((o, i) => allPages[i].reading === READING.none && o.url && !(o.tries >= 1));
    retry.forEach((o) => {
      o.tries = (o.tries || 0) + 1;
    });
    const toScore = fresh.filter((o) => retry.indexOf(o) < 0);
    const pages = toScore.map((o) => allPages[fresh.indexOf(o)]);
    if (retry.length > 0) console.log(`Offres proposées : ${retry.length} page(s) illisible(s), nouvel essai au prochain passage.`);
    const finished = batch.filter((o) => retry.indexOf(o) < 0);
    if (toScore.length === 0) {
      done(finished);
      return { scored: 0, added: 0, postponed: retry.length };
    }
    const withText = toScore.map((o, i) => Object.assign({}, o, {
      company: o.company || pages[i].company,
      location: o.location || pages[i].city,
      text: pages[i].text || (o.context ? `(Page de l'offre illisible. Extrait du mail d'alerte : ${o.context})` : '')
    }));
    const analyses = GeminiService.scoreJobOffers(`${profileText()}

POSTES VISÉS : ${Config.JOB_PROFILE.targets}`, withText);
    if (analyses === null) {
      console.warn(`Offres proposées : IA indisponible, ${toScore.length} offre(s) gardée(s) pour le prochain passage.`);
      return { scored: 0, added: 0, postponed: toScore.length };
    }

    let nextNum = rows.reduce((m, x) => Math.max(m, Number(x.r[COL.NUM]) || 0), 0) + 1;
    const toAppend = [];
    const hot = []; // offres notées ALERT_SCORE ou plus : alerte immédiate
    analyses.forEach((a) => {
      const o = toScore[a.index - 1];
      if (!o) return;
      const page = pages[a.index - 1];
      if (!o.company && page.company) o.company = page.company;
      if (!o.location && page.city) o.location = page.city;
      // Lieu lu par l'IA quand l'alerte n'en donnait pas : écarte les offres hors des villes visées.
      if (o.zone === 'inconnue') {
        const lieu = a.lieu || o.location || '';
        const place = lieu ? zoneOf({ title: '', location: lieu }) : null;
        if (lieu && !place) {
          console.log(`Offre écartée (hors de vos villes : ${lieu}) : ${o.title}.`);
          return;
        }
        o.location = lieu;
        o.zone = place || (/jobup|jobs\.ch|jobscout/i.test(o.url || '') ? 'suisse' : '');
      }
      // Règles de tri choisies par l'utilisateur le 21/12/2026 (GeminiService.scoreJobOffers, champ « filtre »).
      if (a.filtre === 'ecarter') {
        console.log(`Offre écartée (filtre : ${a.raisonFiltre || 'critère éliminatoire'}) : ${o.title} — ${o.company || 'entreprise inconnue'}.`);
        return;
      }
      // Priorité basse (brevet, 3-4 ans, anglais courant…) : gardée même un peu sous le seuil, en bas de liste.
      const floor = a.filtre === 'bas' ? MIN_SCORE - LOW_PRIORITY_MARGIN : MIN_SCORE;
      if (a.note < floor) {
        console.log(`Offre écartée (${a.note}/10) : ${o.title} — ${o.company || 'entreprise inconnue'}. ${a.verdict}`);
        return;
      }
      // L'entreprise et la ville sont maintenant connues (page de l'offre) : dernier contrôle des doublons.
      const pending = toAppend.map((r) => ({ r, line: 0 }));
      const match = findTwin(rows.concat(pending), o);
      if (match.kind === 'same') {
        if (match.row.line > 0) improveLink(sheet, match.row, o.url);
        else if (!OfferDedup.hasDirectLink(match.row.r[COL.LINK]) && OfferDedup.hasDirectLink(o.url)) match.row.r[COL.LINK] = o.url;
        console.log(`Offre en double, non ajoutée : ${o.title} — déjà dans le tableau (n°${match.row.r[COL.NUM]}).`);
        return;
      }
      const out = new Array(HEADERS.length).fill('');
      out[COL.NUM] = nextNum++;
      out[COL.COMPANY] = o.company || '(à préciser)';
      out[COL.JOB] = o.title;
      out[COL.CITY] = o.location || (o.zone === 'suisse' ? 'Suisse (ville à vérifier)' : o.zone === 'france' ? 'France (ville à vérifier)' : 'Lieu à vérifier');
      out[COL.CONTRACT] = a.contrat;
      out[COL.LINK] = o.url;
      // Contact de recrutement, seulement s'il est écrit dans l'offre.
      out[COL.CONTACT] = contactLabel(a.contact);
      out[COL.CONTACT_MAIL] = (a.contact && a.contact.email) || '';
      out[COL.STATUS] = STATUS.PROPOSED;
      out[COL.NEXT] = 'Lire l’analyse. Si l’offre vous plaît : mettre « Go » dans Statut (je prépare la lettre dans vos brouillons Gmail).';
      out[COL.NOTES] = `Proposée le ${today()} par l’assistant. ${a.verdict} Adresse à mettre sur la candidature : ${addressFor(out[COL.CITY]).label}.${match.kind === 'maybe' ? ` ${lookalikeNote(match.row)}` : ''}`;
      out[COL.DETAIL] = a.competencesRequises.length > 0 ? `Compétences demandées : ${a.competencesRequises.join(', ')}` : '';
      out[COL.ORIGIN] = 'Offre proposée (IA)';
      out[COL.SCORE] = a.note;
      out[COL.ANALYSIS] = analysisText(a, page, o.url);
      toAppend.push(out);
      if (a.note >= ALERT_SCORE && a.filtre !== 'bas') hot.push({ out, verdict: a.verdict, reading: readingLine(page, o.url) });
    });

    if (toAppend.length > 0) {
      const first = Math.max(sheet.getLastRow(), 1) + 1;
      sheet.getRange(first, 1, toAppend.length, HEADERS.length).setValues(toAppend);
      T().writeFormulas(sheet, first, toAppend.length);
      T().fixRowHeights(sheet, first, toAppend.length);
      if (sheet.getFilter()) {
        sheet.getFilter().remove();
        sheet.getRange(1, 1, first + toAppend.length - 1, HEADERS.length).createFilter();
      }
    }
    done(finished);
    T().saveView(sheet);
    let alerted = 0;
    try {
      alerted = sendHotAlert(hot);
    } catch (error) {
      console.warn(`Alerte des meilleures offres non envoyée : ${error.message}`);
    }
    console.log(`Offres proposées : ${analyses.length} offre(s) notée(s), ${toAppend.length} ajoutée(s) au tableau (note de ${MIN_SCORE}/10 ou plus).`);
    return { scored: analyses.length, added: toAppend.length, alerted };
  };

  /**
   * Lignes « Go » : écrit la lettre de motivation et la range dans les brouillons Gmail.
   * @returns {{letters: number}|null}
   */
  const prepareLetters = (options = {}) => {
    const sheet = T().open();
    if (!sheet) return null;
    T().ensureColumns(sheet);
    const { COL, STATUS } = T();
    const goRows = readRows(sheet).filter((x) => String(x.r[COL.STATUS]).trim() === STATUS.GO).slice(0, LETTERS_PER_RUN);
    let letters = 0;
    for (const x of goRows) {
      const r = x.r;
      const offer = {
        title: String(r[COL.JOB]).trim(),
        company: String(r[COL.COMPANY]).replace('(à préciser)', '').trim(),
        location: String(r[COL.CITY]).trim(),
        url: String(r[COL.LINK]).trim()
      };
      const page = offerPage(r);
      console.log(`Lettre — ${readingLine(page, page.url || offer.url)}`);
      const text = page.text || String(r[COL.DETAIL]).trim();
      if (!offer.company && page.company) {
        offer.company = page.company;
        sheet.getRange(x.line, COL.COMPANY + 1).setValue(page.company);
      }
      const letter = GeminiService.writeCoverLetter(profileText(), Object.assign({}, offer, {
        text,
        atouts: String(r[COL.ANALYSIS]).split('|')[0].replace(/^Atouts\s*:\s*/i, '').trim(),
        signature: signature(),
        styleExamples: styleExamples()
      }));
      if (!letter) {
        console.warn(`Lettre non préparée (IA indisponible) : ${offer.title} — nouvel essai au prochain passage.`);
        continue;
      }
      // Contact : celui du tableau, sinon celui écrit dans l'offre (ajouté au tableau).
      const found = letter.contact || {};
      let contactName = String(r[COL.CONTACT]).trim();
      if (!contactName && found.nom) {
        contactName = contactLabel(found);
        sheet.getRange(x.line, COL.CONTACT + 1).setValue(contactName);
      }
      let contact = String(r[COL.CONTACT_MAIL]).trim();
      if (!contact && found.email) {
        contact = found.email;
        sheet.getRange(x.line, COL.CONTACT_MAIL + 1).setValue(contact);
      }
      const to = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(contact) ? contact : '';
      const address = addressFor(offer.location);
      const header = letterHeader(address);
      // « À l'attention de » : la lettre va à une personne précise, sans deviner Madame ou Monsieur.
      const attention = contactName ? `À l’attention de ${contactName.replace(/\s*\((.+)\)$/, ', $1')}` : '';
      const body = [header, attention, letter.lettre].filter(Boolean).join('\n\n');
      // Réécriture demandée d'un brouillon déjà créé : on le met à jour au lieu d'en créer un second.
      const draft = options.updateDraft ? options.updateDraft.update(to, letter.objet, body) : GmailApp.createDraft(to, letter.objet, body);
      trackDraft(draft, letter.objet, body); // pour apprendre de vos corrections
      sheet.getRange(x.line, COL.STATUS + 1).setValue(STATUS.LETTER);
      sheet.getRange(x.line, COL.NEXT + 1).setValue(
        `Relire la lettre dans Gmail > Brouillons (« ${letter.objet} »), joindre votre CV avec l’adresse de ${address.label}, envoyer${to ? '' : ' (ou la coller sur le site de l’offre)'}. Puis mettre « Postulé » si le statut ne change pas seul.` +
          (page.reading === READING.complete ? ' (Lettre écrite avec la fiche complète de l’offre.)' : ' Attention : la fiche n’a pas pu être lue en entier, relisez la lettre avec l’offre sous les yeux.')
      );
      const notes = String(r[COL.NOTES]).trim();
      if (!/Lettre préparée le/.test(notes)) sheet.getRange(x.line, COL.NOTES + 1).setValue(`${notes ? `${notes} ` : ''}Lettre préparée le ${today()} (brouillon Gmail).`);
      letters++;
      console.log(`Lettre de motivation prête dans vos brouillons : ${offer.title} — ${offer.company || 'entreprise à préciser'}.`);
    }
    if (letters > 0) T().saveView(sheet);
    return { letters };
  };

  /**
   * Fiches de préparation des candidatures au statut « Entretien » (une par candidature, gardée en mémoire).
   * Questions probables, points à mettre en avant, points faibles à préparer, d'après l'offre lue en entier et le CV.
   * @returns {{prepared: number}|null}
   */
  const prepareInterviews = () => {
    const sheet = T().open();
    if (!sheet) return null;
    const { COL, STATUS } = T();
    const rows = readRows(sheet).filter((x) => String(x.r[COL.STATUS]).trim() === STATUS.INTERVIEW);
    const memory = readJson(INTERVIEW_KEY, {});
    const keys = new Set(rows.map((x) => interviewKey(x.r)));
    Object.keys(memory).forEach((k) => {
      if (!keys.has(k)) delete memory[k]; // entretien passé (statut changé) : fiche oubliée
    });
    let prepared = 0;
    for (const x of rows) {
      const key = interviewKey(x.r);
      if (memory[key] || prepared >= INTERVIEWS_PER_RUN) continue;
      const page = offerPage(x.r);
      const prep = GeminiService.prepareInterview(profileText(), {
        title: String(x.r[COL.JOB]).trim(),
        company: String(x.r[COL.COMPANY]).replace('(à préciser)', '').trim(),
        text: page.text || `${String(x.r[COL.DETAIL]).trim()} ${String(x.r[COL.ANALYSIS]).trim()}`.trim()
      });
      if (!prep) continue;
      memory[key] = Object.assign(prep, { at: Date.now(), reading: page.reading });
      prepared++;
      console.log(`Fiche entretien préparée : ${String(x.r[COL.COMPANY]).trim()} — ${String(x.r[COL.JOB]).trim()}.`);
    }
    writeJson(INTERVIEW_KEY, memory);
    if (prepared > 0) T().saveView(sheet);
    return { prepared };
  };

  const CV_PER_RUN = 2;
  const CV_MARK = 'CV à adapter :';

  /** Une ligne lisible des conseils CV, ajoutée à la colonne « Analyse IA ». */
  const cvLine = (tips) =>
    [
      `${CV_MARK} titre conseillé « ${tips.titre} »`,
      `à mettre en haut : ${tips.enHaut.join(' ; ')}`,
      tips.motsCles.length > 0 ? `mots de l’offre à écrire tels quels : ${tips.motsCles.join(', ')}` : '',
      tips.aRetirer.length > 0 ? `à raccourcir : ${tips.aRetirer.join(' ; ')}` : ''
    ]
      .filter(Boolean)
      .join(' • ');

  /**
   * Conseils pour adapter le CV, pour chaque offre retenue (« Go », « Lettre prête », « À postuler »).
   * Rien n'est réécrit à la place du candidat : 3 points à remonter, les mots-clés de l'offre, ce qui peut partir.
   * Nécessite le texte du CV (propriété CV_TEXT) : sans lui, l'IA inventerait.
   * @returns {{tips: number}|{skipped: string}|null}
   */
  const prepareCvTips = () => {
    if (!String(props().getProperty('CV_TEXT') || '').trim()) return { skipped: 'CV_TEXT absent' };
    const sheet = T().open();
    if (!sheet) return null;
    const { COL, STATUS } = T();
    const wanted = [STATUS.GO, STATUS.LETTER, STATUS.TODO];
    const rows = readRows(sheet)
      .filter((x) => wanted.indexOf(String(x.r[COL.STATUS]).trim()) >= 0 && String(x.r[COL.ANALYSIS]).indexOf(CV_MARK) < 0)
      .slice(0, CV_PER_RUN);
    let tips = 0;
    for (const x of rows) {
      const page = offerPage(x.r);
      const advice = GeminiService.adviseCv(profileText(), {
        title: String(x.r[COL.JOB]).trim(),
        company: String(x.r[COL.COMPANY]).replace('(à préciser)', '').trim(),
        text: page.text || `${String(x.r[COL.DETAIL]).trim()} ${String(x.r[COL.ANALYSIS]).trim()}`.trim()
      });
      if (!advice) continue;
      const analysis = String(x.r[COL.ANALYSIS]).trim();
      sheet.getRange(x.line, COL.ANALYSIS + 1).setValue(`${analysis ? `${analysis} | ` : ''}${cvLine(advice)}`);
      tips++;
      console.log(`Conseils CV écrits : ${String(x.r[COL.COMPANY]).trim()} — ${String(x.r[COL.JOB]).trim()}.`);
    }
    if (tips > 0) T().saveView(sheet);
    return { tips };
  };

  /** Fiche entretien gardée pour une ligne du tableau (lue par le briefing), ou null. */
  const interviewPrepFor = (row) => readJson(INTERVIEW_KEY, {})[interviewKey(row)] || null;

  /** Passage complet : analyser les nouvelles offres, préparer les lettres validées et les entretiens. */
  const run = () => {
    const proposed = propose();
    // Avant les nouvelles lettres : retenir vos corrections des lettres précédentes.
    let learning = null;
    try {
      learning = learnFromLetters();
    } catch (error) {
      console.warn(`Apprentissage des lettres : ${error.message}`);
    }
    const letters = prepareLetters();
    let cv = null;
    try {
      cv = prepareCvTips();
    } catch (error) {
      console.warn(`Conseils CV : ${error.message}`);
    }
    let interviews = null;
    try {
      interviews = prepareInterviews();
    } catch (error) {
      console.warn(`Fiches entretien : ${error.message}`);
    }
    let links = null;
    try {
      links = repairMailLinks();
    } catch (error) {
      console.warn(`Liens des offres : ${error.message}`);
    }
    let checks = null;
    try {
      checks = checkProposals();
    } catch (error) {
      console.warn(`Surveillance des offres : ${error.message}`);
    }
    let duplicates = null;
    try {
      duplicates = foldDuplicates();
    } catch (error) {
      console.warn(`Doublons du tableau : ${error.message}`);
    }
    return { proposed, learning, letters, cv, interviews, links, checks, duplicates };
  };

  return {
    remember,
    waitingCount,
    propose,
    repairMailLinks,
    checkProposals,
    foldDuplicates,
    learnFromLetters,
    prepareLetters,
    prepareInterviews,
    prepareCvTips,
    interviewPrepFor,
    run,
    // exposés pour les tests locaux
    _zoneOf: zoneOf,
    _addressFor: addressFor,
    _shortUrl: shortUrl,
    _pageInfo: pageInfo,
    _readableUrl: readableUrl,
    _readingLine: readingLine,
    _threadIdOf: threadIdOf,
    _analysisText: analysisText,
    _fetchPages: fetchPages,
    _isClosedPage: isClosedPage,
    _isGone: isGone,
    _letterPart: letterPart,
    _sendHotAlert: sendHotAlert,
    _cvLine: cvLine
  };
})();
