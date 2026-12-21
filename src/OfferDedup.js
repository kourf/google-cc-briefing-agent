/**
 * @fileoverview Doublons d'offres d'emploi (règle unique, utilisée par le briefing et le tableau).
 *
 * La même offre arrive souvent par plusieurs sites (jobup, LinkedIn, Indeed, France Travail…), avec un intitulé
 * écrit autrement : « Comptable (H/F) à 100% » et « Un(e) comptable ». compare() répond :
 * - « same »      : la même offre (une seule est gardée) ;
 * - « maybe »     : ressemblance forte mais pas certaine (l'offre est gardée, avec un avertissement) ;
 * - « different » : deux offres différentes.
 * En cas de doute, l'offre n'est jamais cachée : mieux vaut un avertissement qu'une offre perdue.
 */

/* global Config */

const OfferDedup = (() => {
  const plain = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’`]/g, "'");
  const words = (text) => text.replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);

  // --- Adresse de l'offre -----------------------------------------------------

  /**
   * Identifiant de l'offre lu dans son adresse (les paramètres de suivi « utm… » sont ignorés).
   * Un lien vers un mail Gmail ne désigne pas une offre : réponse vide.
   */
  const offerId = (url) => {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u) || /^https?:\/\/(?:mail|accounts|script)\.google\.com/i.test(u)) return '';
    const linkedIn = u.match(/linkedin\.com\/(?:comm\/)?jobs\/view\/(?:[^/?#]*-)?(\d{6,})/i);
    if (linkedIn) return `linkedin:${linkedIn[1]}`;
    const uuid = u.split('?')[0].match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuid && /\/detail\//i.test(u)) return `uuid:${uuid[0].toLowerCase()}`;
    const indeed = u.match(/indeed\.[^?]*\?(?:.*&)?(?:jk|vjk)=([0-9a-f]{8,})/i);
    if (indeed) return `indeed:${indeed[1].toLowerCase()}`;
    const [path, query] = u.split('#')[0].split('?');
    const kept = (query || '').split('&').filter((p) => p && !/^(?:utm_|trk|ref|source|campaign|mid=|eid=)/i.test(p)).join('&');
    return `${path.replace(/\/+$/, '').toLowerCase()}${/\d{5,}/.test(path) || !kept ? '' : `?${kept}`}`;
  };

  // --- Intitulé du poste ------------------------------------------------------

  const FILLER = new Set(('h f m w d x hf fh mf fm mw mwd fhd hfd hfx un une le la les l de du des d a au aux en et ou e pour chez poste emploi ' +
    'cdi cdd temps plein partiel complet taux duree indeterminee determinee annualise annualisee').split(' '));
  const MASCULINE = [
    [/trices?$/, 'teur'], [/euses?$/, 'eur'], [/eres?$/, 'er'], [/ees?$/, 'e'], [/antes?$/, 'ant'], [/iennes?$/, 'ien'], [/ales?$/, 'al']
  ];
  const baseForm = (w) => {
    for (const [re, to] of MASCULINE) if (w.length > 5 && re.test(w)) return w.replace(re, to);
    return w.length > 5 ? w.replace(/s$/, '') : w;
  };

  /** Mots utiles d'un intitulé : sans « H/F », taux, contrat, écriture inclusive ni ville. */
  const titleWords = (title, location) => {
    const city = new Set(words(plain(location)));
    const text = plain(title)
      .replace(/\d{1,3}\s*%?\s*(?:-|–|—|a|\/|bis)\s*\d{1,3}\s*%|\d{1,3}\s*%/g, ' ')
      .replace(/([a-z]{3,})\s?[(\-·./•]\s?(?:e|ne|ere|trice|euse|rice|se|le|ive)s?\b\)?/g, '$1')
      .replace(/\b(un|une)\s?[(\-·./•]\s?e?\)?\s/g, ' ')
      .replace(/[(\-·./•]-?(?:trice|euse|ere|ne|e)\)/g, ' ');
    const list = words(text).filter((w) => !FILLER.has(w) && !/^\d+$/.test(w));
    const withoutCity = list.filter((w) => !city.has(w));
    return (withoutCity.length > 0 ? withoutCity : list).map(baseForm);
  };
  const titleKey = (title, location) => [...new Set(titleWords(title, location))].sort().join(' ');

  /** Taux d'activité écrit dans l'intitulé (« 60% - 80% » -> « 60-80 »), sinon vide. */
  const rateOf = (title) => {
    const range = plain(title).match(/(\d{1,3})\s*%?\s*(?:-|–|—|a|\/)\s*(\d{1,3})\s*%/);
    if (range) return `${Number(range[1])}-${Number(range[2])}`;
    const one = plain(title).match(/(\d{1,3})\s*%/);
    return one ? String(Number(one[1])) : '';
  };

  // --- Entreprise et ville ----------------------------------------------------

  const UNKNOWN_COMPANY = /non indiqu|non sp[ée]cifi|non pr[ée]cis|non communiqu|inconnue?\b|[àa] pr[ée]ciser|anonyme|confidenti|^soci[ée]t[ée] (?:internationale|suisse|de la place)$/i;
  const isUnknownCompany = (name) => !String(name || '').trim() || UNKNOWN_COMPANY.test(String(name));
  /** Mots trop courants pour reconnaître une entreprise (« Fiduciaire A » et « Fiduciaire B » sont deux entreprises). */
  const COMMON = new Set(('sa sarl sas sasu ag gmbh ltd inc cie co group groupe holding suisse switzerland swiss schweiz france hr in et de du des la le les d l ' +
    'jobs job careers career recrutement recruiting fiduciaire fiduciaires treuhand conseil conseils consulting gestion societe cabinet audit expertise ' +
    'expert experts comptable comptables comptabilite services service banque bank credit caisse assurance assurances agence regie gerance gerances ville commune ' +
    'canton cantonale international internationale emploi placement formation interim personnel associes partners finance fondation association ' +
    'geneve geneva lausanne vaud annemasse savoie haute leman').split(' '));
  const companyWords = (name) => words(plain(name).replace(/\.(?:ch|fr|com|net|org|io)\b/g, ' ').replace(/\b([a-z])\.(?=[a-z]\b)/g, '$1'));
  const sameCompany = (a, b) => {
    if (isUnknownCompany(a) || isUnknownCompany(b)) return false;
    const x = companyWords(a);
    const y = companyWords(b);
    if (x.length === 0 || y.length === 0) return false;
    if (x.join(' ') === y.join(' ')) return true;
    const rare = (list) => list.filter((w) => !COMMON.has(w) && w.length >= 2);
    const rx = rare(x);
    const ry = rare(y);
    if (rx.length === 0 || ry.length === 0) return false;
    const [small, big] = rx.length <= ry.length ? [rx, ry] : [ry, rx];
    return small.every((w) => big.includes(w));
  };

  const CITY_ALIAS = { geneva: 'geneve', genf: 'geneve', bern: 'berne', zuerich: 'zurich', freiburg: 'fribourg', neuenburg: 'neuchatel', st: 'saint' };
  const cityKey = (location) => {
    const text = plain(location).replace(/\([^)]*\)/g, ' ').replace(/\b(?:vd|ge|fr|ne|be|zh|vs|ju)\b\s*$/, ' ');
    const list = words(text).filter((w) => !/^\d+$/.test(w)).map((w) => CITY_ALIAS[w] || w);
    const useful = list.filter((w) => !/^(?:suisse|switzerland|schweiz|france|romande|canton|region|district|de|du|et|environs|alentours)$/.test(w));
    return /a verifier/.test(plain(location)) ? '' : useful.join(' ');
  };
  /** « same », « different » ou « unknown ». */
  const cityRelation = (a, b) => {
    const x = cityKey(a);
    const y = cityKey(b);
    if (!x || !y) return 'unknown';
    return ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `) ? 'same' : 'different';
  };
  const inGenevaArea = (location) => {
    const key = ` ${cityKey(location)} `;
    return Config.JOB_TARGETS.genevaArea.some((c) => key.includes(` ${cityKey(c)} `));
  };

  // --- Comparaison ------------------------------------------------------------

  const LONG_TITLE = 25;

  /**
   * @param {{title: string, company: string, location: string, url: string}} a
   * @param {{title: string, company: string, location: string, url: string}} b
   * @returns {'same'|'maybe'|'different'}
   */
  const compare = (a, b) => {
    const idA = offerId(a.url);
    if (idA && idA === offerId(b.url)) return 'same';
    const key = titleKey(a.title, a.location);
    if (key.length < 6 || key !== titleKey(b.title, b.location)) return 'different';
    const precise = key.length >= LONG_TITLE;
    const city = cityRelation(a.location, b.location);
    const rateA = rateOf(a.title);
    const rateB = rateOf(b.title);
    const otherRate = Boolean(rateA && rateB && rateA !== rateB);
    const unknownA = isUnknownCompany(a.company);
    const unknownB = isUnknownCompany(b.company);

    if (!unknownA && !unknownB) {
      if (!sameCompany(a.company, b.company)) return precise && city === 'same' ? 'maybe' : 'different'; // agence qui republie l'offre
      // Même poste dans deux villes = deux offres ; autour de Genève, les sites n'écrivent pas toujours la même commune.
      if (city === 'different') return inGenevaArea(a.location) && inGenevaArea(b.location) ? 'maybe' : 'different';
      return otherRate ? 'maybe' : 'same';
    }
    if (city === 'different') return 'different';
    if (otherRate) return city === 'same' ? 'maybe' : 'different';
    if (unknownA && unknownB) return city === 'same' || precise ? 'same' : 'different';
    if (precise && city === 'same') return 'same';
    return city === 'same' || precise ? 'maybe' : 'different';
  };

  /** L'adresse mène-t-elle à la page de l'offre (et pas à un mail) ? */
  const hasDirectLink = (url) => offerId(url) !== '';

  /** Clé stable d'une offre : son identifiant, sinon intitulé + entreprise + ville. */
  const keyOf = (o) => offerId(o.url) || [titleKey(o.title, o.location), rateOf(o.title), isUnknownCompany(o.company) ? '' : plain(o.company).trim(), cityKey(o.location)].join('|');

  /**
   * Liste sans doublons certains. La version avec un lien direct vers l'offre est préférée.
   * @param {Array<Object>} offers
   * @returns {Array<Object>}
   */
  const unique = (offers) => {
    const kept = [];
    (offers || []).forEach((o) => {
      const i = kept.findIndex((k) => compare(k, o) === 'same');
      if (i < 0) kept.push(o);
      else if (!hasDirectLink(kept[i].url) && hasDirectLink(o.url)) kept[i] = o;
    });
    return kept;
  };

  const isCommonWord = (word) => COMMON.has(word);

  // --- Lien de l'offre dans un mail d'alerte ----------------------------------

  /**
   * Part des mots de l'intitulé qu'on retrouve dans le texte d'un lien (0 à 1).
   * @param {string} title
   * @param {string} text
   * @returns {number}
   */
  const titleOverlap = (title, text) => {
    const wanted = titleKey(title, '').split(' ').filter(Boolean);
    if (wanted.length === 0) return 0;
    const found = new Set(titleKey(text, '').split(' '));
    return wanted.filter((w) => found.has(w)).length / wanted.length;
  };

  /**
   * Lien d'une offre parmi les liens d'un mail d'alerte.
   * 1. Le numéro donné par l'IA, s'il pointe vers un lien qui reprend l'intitulé (ou s'il n'y a qu'un lien).
   * 2. Sinon, le lien dont le texte reprend le plus de mots de l'intitulé (au moins la moitié).
   * 3. En dernier recours, le numéro de l'IA (intitulé traduit d'une autre langue), ou rien.
   * @param {Array<{text: string, url: string}>} links
   * @param {string} title
   * @param {number} [index] - Numéro du lien choisi par l'IA (à partir de 1), 0 si aucun.
   * @returns {{text: string, url: string}|null}
   */
  const bestLink = (links, title, index) => {
    const list = links || [];
    const byIndex = list[(parseInt(index, 10) || 0) - 1] || null;
    if (byIndex && (list.length === 1 || titleOverlap(title, byIndex.text) >= 0.5)) return byIndex;
    let best = null;
    let bestScore = 0;
    list.forEach((l) => {
      const score = titleOverlap(title, l.text);
      if (score > bestScore) {
        best = l;
        bestScore = score;
      }
    });
    return best && bestScore >= 0.5 ? best : byIndex;
  };

  return { isCommonWord, compare, unique, keyOf, offerId, hasDirectLink, sameCompany, isUnknownCompany, titleKey, cityKey, rateOf, titleOverlap, bestLink };
})();
