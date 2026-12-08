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

/* global Config, Utils, GeminiService, CandidaturesSheetService, PropertiesService, GmailApp, Utilities */

const OfferMatchService = (() => {
  const INBOX_KEY = 'OFFERS_INBOX';
  const SEEN_KEY = 'OFFERS_SEEN_V2'; // V2 : les offres notées sans texte (avant le correctif) sont réexaminées
  const MIN_SCORE = 6;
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

  const keyOf = (offer) => shortUrl(offer.url) || `${plain(offer.title)}|${plain(offer.company)}`;
  const hash = (text) => Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, text)).slice(0, 12);

  /**
   * Garde les nouvelles offres des villes visées pour le prochain passage (appelé par le briefing).
   * @param {Array<{title: string, company: string, location: string, url: string}>} offers
   * @returns {number} Nombre d'offres ajoutées.
   */
  const remember = (offers) => {
    const seen = new Set(readJson(SEEN_KEY, []));
    let inbox = readJson(INBOX_KEY, []);
    const keys = new Set(inbox.map((o) => o.key));
    let added = 0;
    (offers || []).forEach((o) => {
      if (!o || !o.title) return;
      // Sans ville écrite, une offre d'un site d'emploi est gardée : l'IA lira le lieu dans la page ou le mail.
      const unknownPlace = !String(o.location || '').trim() && JOB_SITES.test(`${o.url || ''} ${o.source || ''}`);
      const zone = zoneOf(o) || (unknownPlace ? 'inconnue' : null);
      if (!zone) return;
      const key = keyOf(o);
      if (keys.has(key) || seen.has(hash(key))) return;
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

  /** Lit les pages des offres en parallèle (25 s maximum). */
  const fetchPages = (offers) => {
    const withUrl = offers.map((o, i) => ({ o, i })).filter((x) => /^https?:\/\//.test(x.o.url || ''));
    const pages = offers.map(() => ({ text: '', reading: READING.none, company: '', city: '' }));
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
      pages[x.i] = pageInfo(Utils.okText(responses[k]));
    });
    return pages;
  };

  /** Phrase « Lecture de la fiche » écrite dans le tableau : dit si l'analyse repose sur l'offre entière. */
  const readingLine = (page, url) => {
    const site = siteOf(url);
    if (page.reading === READING.complete) return `Lecture de la fiche : complète (${site}, ${page.text.length} caractères)`;
    if (page.reading === READING.partial) return `Lecture de la fiche : partielle (${site}) — vérifiez sur la page qu’il ne manque rien`;
    return `Lecture de la fiche : NON lue (${site} bloque la lecture) — analyse faite sur l’extrait du mail, vérifiez la page avant de postuler`;
  };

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

  /**
   * Analyse les offres en attente et ajoute les meilleures au tableau (statut « Proposée »).
   * @returns {{scored: number, added: number, postponed?: number}|null}
   */
  const propose = () => {
    const sheet = T().open();
    if (!sheet) return null;
    T().ensureColumns(sheet);
    const { HEADERS, COL, STATUS } = T();
    const inbox = readJson(INBOX_KEY, []).filter((o) => Date.now() - o.at < INBOX_MAX_AGE_DAYS * DAY_MS);
    if (inbox.length === 0) return { scored: 0, added: 0 };

    const batch = inbox.slice(0, PER_RUN);
    const rows = readRows(sheet);
    // Même offre publiée sur deux sites (LinkedIn et jobup…) : même intitulé précis et entreprise inconnue d'un côté.
    const unknownCo = (c) => !String(c || '').trim() || T().UNKNOWN_COMPANY.test(String(c));
    const sameLongTitle = (a, b) => plain(a).length >= 25 && plain(a) === plain(b);
    const already = (o) =>
      rows.some((x) => (o.url && String(x.r[COL.LINK]).trim() === o.url) ||
        (o.company && T().sameCompany(x.r[COL.COMPANY], o.company) && plain(x.r[COL.JOB]) === plain(o.title)) ||
        (sameLongTitle(x.r[COL.JOB], o.title) && (unknownCo(x.r[COL.COMPANY]) || unknownCo(o.company))));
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
    const analyses = GeminiService.scoreJobOffers(profileText(), withText);
    if (analyses === null) {
      console.warn(`Offres proposées : IA indisponible, ${toScore.length} offre(s) gardée(s) pour le prochain passage.`);
      return { scored: 0, added: 0, postponed: toScore.length };
    }

    let nextNum = rows.reduce((m, x) => Math.max(m, Number(x.r[COL.NUM]) || 0), 0) + 1;
    const toAppend = [];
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
      if (a.note < MIN_SCORE) {
        console.log(`Offre écartée (${a.note}/10) : ${o.title} — ${o.company || 'entreprise inconnue'}. ${a.verdict}`);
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
      out[COL.NOTES] = `Proposée le ${today()} par l’assistant. ${a.verdict} Adresse à mettre sur la candidature : ${addressFor(out[COL.CITY]).label}.`;
      out[COL.DETAIL] = a.competencesRequises.length > 0 ? `Compétences demandées : ${a.competencesRequises.join(', ')}` : '';
      out[COL.ORIGIN] = 'Offre proposée (IA)';
      out[COL.SCORE] = a.note;
      out[COL.ANALYSIS] = [
        `Atouts : ${a.atouts.join(' ; ') || '—'}`,
        `Manques : ${a.manques.join(' ; ') || 'aucun repéré'}`,
        `Pièges : ${a.pieges.join(' ; ') || 'aucun repéré'}`,
        readingLine(page, o.url)
      ].join(' | ');
      toAppend.push(out);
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
    console.log(`Offres proposées : ${analyses.length} offre(s) notée(s), ${toAppend.length} ajoutée(s) au tableau (note de ${MIN_SCORE}/10 ou plus).`);
    return { scored: analyses.length, added: toAppend.length };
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
        signature: signature()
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
      if (options.updateDraft) options.updateDraft.update(to, letter.objet, body);
      else GmailApp.createDraft(to, letter.objet, body);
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

  /** Fiche entretien gardée pour une ligne du tableau (lue par le briefing), ou null. */
  const interviewPrepFor = (row) => readJson(INTERVIEW_KEY, {})[interviewKey(row)] || null;

  /** Passage complet : analyser les nouvelles offres, préparer les lettres validées et les entretiens. */
  const run = () => {
    const proposed = propose();
    const letters = prepareLetters();
    let interviews = null;
    try {
      interviews = prepareInterviews();
    } catch (error) {
      console.warn(`Fiches entretien : ${error.message}`);
    }
    return { proposed, letters, interviews };
  };

  return {
    remember,
    propose,
    prepareLetters,
    prepareInterviews,
    interviewPrepFor,
    run,
    // exposés pour les tests locaux
    _zoneOf: zoneOf,
    _addressFor: addressFor,
    _shortUrl: shortUrl,
    _pageInfo: pageInfo,
    _readableUrl: readableUrl,
    _readingLine: readingLine,
    _fetchPages: fetchPages
  };
})();
