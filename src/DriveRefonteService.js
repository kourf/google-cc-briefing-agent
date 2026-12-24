/**
 * DriveRefonteService — rangement de la racine de Google Drive (phase 3).
 *
 * Règles de l'utilisateur (06/12/2026) : dossiers en MAJUSCULES, fichiers en minuscules, ne jamais
 * supprimer, proposer d'abord et attendre son accord. Les deux « Takeout » vont ensemble. Les voyages
 * ont leur propre dossier. L'administratif a des sous-dossiers. Les scans et documents « sans titre »
 * sont lus par Gemini qui propose un nom (validé par l'utilisateur avant d'être appliqué).
 *
 * - plan()         : affiche le plan, ne touche à rien ;
 * - proposeNames() : lit les scans / « sans titre » et mémorise des noms proposés, ne touche à rien ;
 * - apply()        : range pour de vrai, et note chaque changement dans un tableau « journal » pour
 *                    pouvoir tout remettre comme avant. Ne supprime jamais rien.
 * Les fichiers de code synchronisés (des milliers) ne sont pas concernés : seule la racine est triée.
 */
const DriveRefonteService = (() => {
  const A = '02 ADMINISTRATIF';
  const F = {
    EMPLOI: '01 EMPLOI & CARRIERE',
    ADMIN: A,
    IMPOTS: `${A}/IMPOTS`,
    ASSURANCES: `${A}/ASSURANCES & GARANTIES`,
    LOGEMENT: `${A}/LOGEMENT`,
    BANQUE: `${A}/BANQUE`,
    URSSAF: `${A}/URSSAF`,
    SANTE: `${A}/SANTE & MUTUELLE`,
    SCANS: `${A}/SCANS`,
    FORMATION: '03 FORMATION',
    F_AUDIT: '03 FORMATION/AUDIT',
    F_SUISSE: '03 FORMATION/COMPTABILITE SUISSE & IFRS',
    F_DSCG: '03 FORMATION/DSCG',
    F_UE2: '03 FORMATION/DSCG/UE2 FINANCE D\'ENTREPRISE',
    F_UE3: '03 FORMATION/DSCG/UE3 MANAGEMENT & CONTROLE DE GESTION',
    F_UE5: '03 FORMATION/DSCG/UE5 SYSTEMES D\'INFORMATION',
    F_FINPERSO: '03 FORMATION/FINANCES PERSONNELLES & BOURSE',
    F_DATA: '03 FORMATION/DATA (POWER BI & EXCEL)',
    F_CULTURE: '03 FORMATION/CULTURE GENERALE',
    F_ANGLAIS: '03 FORMATION/ANGLAIS',
    F_METHODES: '03 FORMATION/METHODES D\'APPRENTISSAGE',
    F_CREATION: '03 FORMATION/CREATION D\'ENTREPRISE',
    F_ISLAM: '03 FORMATION/ISLAM',
    PROJETS: '04 PROJETS',
    BOUCHERIE: '04 PROJETS/BOUCHERIE',
    PERSO: '05 PERSO & FAMILLE',
    NAYSSA: '05 PERSO & FAMILLE/NAYSSA',
    IA: '06 IA & PROMPTS',
    MEDIAS: '07 PHOTOS & MEDIAS',
    VOYAGES: '08 VOYAGES & HOTELS',
    TRIER: '00 A DEPOSER ICI',
    ARCHIVES: '99 ARCHIVES',
    TAKEOUT: '99 ARCHIVES/TAKEOUT'
  };
  const ALL_FOLDERS = Object.keys(F).map((k) => F[k]);
  const PROPOSALS_KEY = 'DRIVE_NAME_PROPOSALS';
  const NEEDS_READING = /sans titre|untitled|num[ée]ris[ée]/i;

  /** Dossiers déjà présents à la racine. */
  const FOLDER_RULES = [
    { re: /takeout/i, to: F.TAKEOUT },
    { re: /a reprendre sur samsung/i, to: F.ARCHIVES },
    { re: /boucherie/i, to: F.BOUCHERIE },
    { re: /lumina|live karam/i, to: F.PROJETS },
    { re: /gemini gems/i, to: F.IA },
    { re: /nayssa/i, to: F.NAYSSA },
    { re: /photo|nyc/i, to: F.MEDIAS },
    { re: /audit - dilan/i, to: F.F_AUDIT },
    { re: /kpmg/i, to: F.EMPLOI },
    { re: /^excel$/i, to: F.PERSO, rename: 'TABLEAUX DE GESTION' }, // tableaux perso et famille, pas des cours
    { re: /fortuneo/i, to: F.BANQUE },
    { re: /urs?saf/i, to: F.URSSAF },
    { re: /ticket de caisse/i, to: F.ADMIN }
  ];

  /** Fichiers posés à la racine : règles par mots-clés du nom, testées dans l'ordre. */
  const FILE_RULES = [
    { re: /sans titre|untitled/i, to: F.TRIER },
    { re: /num[ée]ris[ée]/i, to: F.SCANS },
    { re: /prompt|gemini|co-thinker|formation ia/i, to: F.IA },
    { re: /boucherie|briefing agent|agendas v2|antigravity|lumina|tiktok|pwa|marrakech|naistaba|projet/i, to: F.PROJETS },
    { re: /business ?class|beach|resort|h[oô]tel|voyag/i, to: F.VOYAGES },
    { re: /beliny|el hani/i, to: F.PERSO },
    { re: /comptabilit[ée] suisse|compta suisse|ifrs/i, to: F.F_SUISSE },
    { re: /bo[iî]te [àa] outils|auditeur/i, to: F.F_AUDIT },
    { re: /candidature|entretien|\bcv\b|lettre de motiv|int[ée]rim|march[ée] comptable|audit junior|strat[ée]gi|van cleef|fiche de paie|coworking/i, to: F.EMPLOI },
    { re: /imp[oô]t/i, to: F.IMPOTS },
    { re: /assurance|cdiscount|ipid|notice|rappel_|garantie/i, to: F.ASSURANCES },
    { re: /logement|plomberie|saiem|fuite|pilet/i, to: F.LOGEMENT },
    { re: /banque|^sg\b|fortuneo|revolut|\bpea\b/i, to: F.BANQUE },
    { re: /urs?saf/i, to: F.URSSAF },
    { re: /mutuelle|sant[ée]/i, to: F.SANTE },
    { re: /administratif|mail :|dipl[ôo]me|\bcap\b|brevet/i, to: F.ADMIN },
    { re: /tigui|fanta|malick|mahawa/i, to: F.PERSO },
    { re: /\bmsi\b|ue ?5|syst[eè]mes? d'information/i, to: F.F_UE5 },
    { re: /\bmcg\b|ue ?3|contr[oô]le de gestion/i, to: F.F_UE3 },
    { re: /^finance$|conseil en finance|finance d'entreprise|ue ?2/i, to: F.F_UE2 },
    { re: /bourse|finances? perso|finary/i, to: F.F_FINPERSO },
    { re: /culture g/i, to: F.F_CULTURE },
    { re: /apprendre/i, to: F.F_METHODES },
    { re: /excel|power ?bi/i, to: F.F_DATA },
    { re: /anglais|english/i, to: F.F_ANGLAIS },
    { re: /formation|dscg|\bcours\b|finance/i, to: F.FORMATION },
    { re: /perte de poids|futur achat|chicha|snap|islam|judo|programme|pragramme|prigramme|\bkrf\b/i, to: F.PERSO }
  ];

  /** Choix explicites de l'utilisateur (06/12/2026) : priorité sur tout le reste. */
  const NAME_OVERRIDES = [
    { re: /^formation theorique/i, to: F.IA },
    { re: /conseil en finance/i, to: F.F_CREATION },
    { re: /^islam\s*$/i, to: F.F_ISLAM }
  ];

  const isMedia = (mime) => /^(image|video)\//.test(mime) || mime === 'application/vnd.google-apps.vid';
  const getProposals = () => JSON.parse(PropertiesService.getScriptProperties().getProperty(PROPOSALS_KEY) || '{}');

  const targetForFile = (file, proposals) => {
    const override = NAME_OVERRIDES.find((o) => o.re.test(file.getName().trim()));
    if (override) return override.to;
    const p = proposals && proposals[file.getId()];
    if (p && ALL_FOLDERS.includes(p.dossier)) return p.dossier;
    const name = file.getName();
    if (isMedia(file.getMimeType())) return /sans titre|untitled/i.test(name) ? F.TRIER : F.MEDIAS;
    const rule = FILE_RULES.find((r) => r.re.test(name));
    return rule ? rule.to : F.TRIER;
  };
  const newFileName = (file, proposals) => {
    const p = proposals && proposals[file.getId()];
    const base = p && p.nom ? p.nom : file.getName().trim();
    const ext = (file.getName().match(/\.(pdf|png|jpe?g|docx?|xlsx?)$/i) || [''])[0].toLowerCase();
    const lower = base.toLowerCase();
    return p && p.nom && ext && !lower.endsWith(ext) ? `${lower}${ext}` : lower;
  };

  /** Liste de tout ce qui bougerait : [{kind, item, name, to, newName}]. */
  const collect = () => {
    const root = DriveApp.getRootFolder();
    const proposals = getProposals();
    const moves = [];
    const it = root.getFolders();
    while (it.hasNext()) {
      const folder = it.next();
      const name = folder.getName().trim();
      if (/^\d\d [A-Z]/.test(name)) continue; // déjà un dossier de la nouvelle structure
      const rule = FOLDER_RULES.find((r) => r.re.test(name));
      moves.push({ kind: 'dossier', item: folder, name, to: rule ? rule.to : F.TRIER, newName: rule && rule.rename ? rule.rename : name.toUpperCase() });
    }
    const files = root.getFiles();
    while (files.hasNext()) {
      const file = files.next();
      moves.push({ kind: 'fichier', item: file, name: file.getName().trim(), to: targetForFile(file, proposals), newName: newFileName(file, proposals) });
    }
    // Deux dossiers qui arrivent au même endroit avec le même nom : on les numérote.
    const seen = {};
    moves.filter((m) => m.kind === 'dossier').forEach((m) => {
      const key = `${m.to}|${m.newName}`;
      seen[key] = (seen[key] || 0) + 1;
      if (seen[key] > 1) m.newName = `${m.newName} (${seen[key]})`;
    });
    return moves;
  };

  /** Affiche le plan de rangement, regroupé par dossier de destination. Ne modifie rien. */
  const plan = () => {
    const moves = collect();
    const proposals = getProposals();
    console.log('=== Plan de rangement de Google Drive (proposition, rien n’est modifié) ===');
    ALL_FOLDERS.forEach((folder) => {
      const group = moves.filter((m) => m.to === folder);
      if (group.length === 0) return;
      console.log(`### ${folder} (${group.length})`);
      group.forEach((m) => {
        const p = m.kind === 'fichier' && proposals[m.item.getId()];
        console.log(`  - ${m.kind === 'dossier' ? '[dossier] ' : ''}${m.name}${m.newName !== m.name ? ` -> « ${m.newName} »` : ''}${p ? ` (lu : ${p.resume})` : ''}`);
      });
    });
    console.log(`=== Fin du plan : ${moves.length} élément(s). Aucun fichier n’a été déplacé, renommé ni supprimé. ===`);
  };

  /** Lit les scans et documents « sans titre » et mémorise un nom proposé pour chacun. Ne modifie rien. */
  const proposeNames = () => {
    const root = DriveApp.getRootFolder();
    const proposals = getProposals();
    const files = root.getFiles();
    console.log('=== Lecture des scans et documents « sans titre » (rien n’est modifié) ===');
    while (files.hasNext()) {
      const file = files.next();
      const name = file.getName();
      if (!NEEDS_READING.test(name) || proposals[file.getId()]) continue;
      const mime = file.getMimeType();
      let text = ''; let pdfBase64 = '';
      try {
        if (mime === MimeType.GOOGLE_DOCS || mime === MimeType.GOOGLE_SHEETS) {
          // Export en texte via l'accès Drive déjà accordé (pas besoin d'autorisation supplémentaire).
          const format = mime === MimeType.GOOGLE_DOCS ? 'text/plain' : 'text/csv';
          const response = UrlFetchApp.fetch(`https://www.googleapis.com/drive/v3/files/${file.getId()}/export?mimeType=${encodeURIComponent(format)}`, {
            headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}` },
            muteHttpExceptions: true
          });
          text = response.getResponseCode() === 200 ? response.getContentText().replace(/,{2,}/g, ',').slice(0, 4000) : '';
        } else if (mime === MimeType.PDF && file.getSize() < 8 * 1024 * 1024) {
          pdfBase64 = Utilities.base64Encode(file.getBlob().getBytes());
        } else {
          console.log(`  - ${name} : type non lisible (${mime}), reste dans 00 A DEPOSER ICI`);
          continue;
        }
      } catch (error) {
        console.warn(`  - ${name} : lecture impossible (${Utils.redactSensitive(error.message)})`);
        continue;
      }
      if (!pdfBase64 && !text.trim()) {
        proposals[file.getId()] = { nom: name.toLowerCase(), dossier: F.TRIER, resume: 'document vide' };
        console.log(`  - ${name} : vide, reste dans 00 A DEPOSER ICI`);
        continue;
      }
      const p = GeminiService.proposeFileName({ currentName: name, text, pdfBase64, folders: ALL_FOLDERS });
      if (!p || !p.nom) { console.warn(`  - ${name} : pas de proposition (Gemini indisponible)`); continue; }
      if (!ALL_FOLDERS.includes(p.dossier)) p.dossier = F.TRIER;
      proposals[file.getId()] = { nom: String(p.nom).toLowerCase().slice(0, 120), dossier: p.dossier, resume: String(p.resume || '').slice(0, 160) };
      console.log(`  - ${name} -> « ${proposals[file.getId()].nom} » dans ${p.dossier} (${proposals[file.getId()].resume})`);
    }
    PropertiesService.getScriptProperties().setProperty(PROPOSALS_KEY, JSON.stringify(proposals));
    console.log('=== Propositions mémorisées. Rien n’a été renommé ni déplacé. ===');
  };

  /** Lit le contenu d'un fichier (texte pour Docs/Sheets, PDF brut sinon). Lecture seule. */
  const readContent = (file) => {
    const mime = file.getMimeType();
    if (mime === MimeType.GOOGLE_DOCS || mime === MimeType.GOOGLE_SHEETS) {
      const format = mime === MimeType.GOOGLE_DOCS ? 'text/plain' : 'text/csv';
      const response = UrlFetchApp.fetch(`https://www.googleapis.com/drive/v3/files/${file.getId()}/export?mimeType=${encodeURIComponent(format)}`, {
        headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}` },
        muteHttpExceptions: true
      });
      return { text: response.getResponseCode() === 200 ? response.getContentText().replace(/,{2,}/g, ',').slice(0, 4000) : '' };
    }
    if (mime === MimeType.PDF && file.getSize() < 8 * 1024 * 1024) return { pdfBase64: Utilities.base64Encode(file.getBlob().getBytes()) };
    return null;
  };

  /**
   * Lit chaque fichier destiné à 03 FORMATION et propose sa matière (sous-dossier).
   * Les noms ne changent pas (seulement mis en minuscules). Montre aussi le contenu des dossiers
   * de formation existants. Ne modifie rien.
   */
  const analyseFormation = () => {
    const root = DriveApp.getRootFolder();
    const proposals = getProposals();
    const subjects = ALL_FOLDERS.filter((f) => f.indexOf('03 FORMATION/') === 0).concat(['03 FORMATION/AUTRE MATIERE A CREER']);
    console.log('=== Analyse des fichiers de formation (rien n’est modifié) ===');
    const files = root.getFiles();
    while (files.hasNext()) {
      const file = files.next();
      if (targetForFile(file, {}).indexOf('03 FORMATION') !== 0) continue;
      const name = file.getName();
      let content = null;
      try { content = readContent(file); } catch (error) { content = null; }
      if (!content || (!content.pdfBase64 && !String(content.text || '').trim())) {
        console.log(`  - ${name} : vide ou illisible, garde la règle (${targetForFile(file, {})})`);
        continue;
      }
      const p = GeminiService.proposeFileName({ currentName: name, text: content.text, pdfBase64: content.pdfBase64, folders: subjects });
      if (!p) { console.warn(`  - ${name} : pas de proposition (Gemini indisponible)`); continue; }
      const dossier = ALL_FOLDERS.includes(p.dossier) ? p.dossier : targetForFile(file, {});
      if (p.dossier === '03 FORMATION/AUTRE MATIERE A CREER') console.log(`  - ${name} : AUCUNE MATIÈRE NE CONVIENT, nouvelle matière suggérée — ${p.resume}`);
      proposals[file.getId()] = { nom: name.trim().toLowerCase(), dossier, resume: String(p.resume || '').slice(0, 160) };
      console.log(`  - ${name} -> ${dossier} (${proposals[file.getId()].resume})`);
    }
    [/audit - dilan/i, /^excel/i].forEach((re) => {
      const it = root.getFolders();
      while (it.hasNext()) {
        const folder = it.next();
        if (!re.test(folder.getName().trim())) continue;
        const names = []; const fi = folder.getFiles();
        while (fi.hasNext() && names.length < 40) names.push(fi.next().getName());
        console.log(`  [dossier ${folder.getName().trim()}] contient : ${names.join(' • ')}`);
      }
    });
    PropertiesService.getScriptProperties().setProperty(PROPOSALS_KEY, JSON.stringify(proposals));
    console.log('=== Propositions mémorisées. Rien n’a été renommé ni déplacé. ===');
  };

  const folderAt = (path, cache) => {
    if (cache[path]) return cache[path];
    let current = DriveApp.getRootFolder();
    path.split('/').forEach((part) => {
      const found = current.getFoldersByName(part);
      current = found.hasNext() ? found.next() : current.createFolder(part);
    });
    cache[path] = current;
    return current;
  };

  /** Range pour de vrai. Chaque changement est noté dans un tableau « journal » (99 ARCHIVES). */
  const apply = () => {
    const moves = collect();
    const cache = {};
    ALL_FOLDERS.forEach((path) => folderAt(path, cache));
    const journal = SpreadsheetApp.create(`journal du rangement drive - ${Utilities.formatDate(new Date(), Config.DEFAULTS.TIMEZONE, 'dd-MM-yyyy HH-mm')}`);
    DriveApp.getFileById(journal.getId()).moveTo(cache[F.ARCHIVES]);
    const sheet = journal.getSheets()[0];
    sheet.appendRow(['type', 'id', 'ancien nom', 'nouveau nom', 'ancien emplacement', 'nouvel emplacement', 'résultat']);
    let ok = 0; let failed = 0;
    moves.forEach((m) => {
      let result = 'ok';
      try {
        m.item.moveTo(cache[m.to]);
        if (m.newName !== m.item.getName()) m.item.setName(m.newName);
        ok++;
      } catch (error) {
        result = `non fait : ${Utils.redactSensitive(error.message)}`;
        failed++;
      }
      sheet.appendRow([m.kind, m.item.getId(), m.name, m.newName, 'Mon Drive (racine)', m.to, result]);
    });
    console.log(`=== Rangement terminé : ${ok} élément(s) rangé(s), ${failed} non fait(s). Rien n’a été supprimé. Journal : ${journal.getUrl()} ===`);
  };

  return { plan, proposeNames, analyseFormation, apply, targetForFile, newFileName };
})();
