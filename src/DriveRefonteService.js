/**
 * DriveRefonteService — plan de rangement de Google Drive (phase 3).
 * Règles de l'utilisateur : dossiers en MAJUSCULES, fichiers en minuscules, ne jamais supprimer,
 * proposer d'abord et attendre son accord. Les deux dossiers « Takeout » vont dans un même dossier.
 *
 * Cette version ne fait QUE proposer : elle affiche « tel élément ira dans tel dossier ».
 * Les fichiers de code synchronisés (des milliers) ne sont pas concernés : seule la racine est triée.
 */
const DriveRefonteService = (() => {
  const F = {
    EMPLOI: '01 EMPLOI & CARRIERE',
    ADMIN: '02 ADMINISTRATIF',
    FORMATION: '03 FORMATION',
    PROJETS: '04 PROJETS',
    PERSO: '05 PERSO & FAMILLE',
    IA: '06 IA & PROMPTS',
    MEDIAS: '07 PHOTOS & MEDIAS',
    TRIER: '98 A TRIER',
    ARCHIVES: '99 ARCHIVES'
  };

  /** Dossiers déjà présents à la racine : destination (et sous-dossier éventuel). */
  const FOLDER_RULES = [
    { re: /takeout/i, to: `${F.ARCHIVES}/TAKEOUT` },
    { re: /a reprendre sur samsung/i, to: F.ARCHIVES },
    { re: /boucherie/i, to: `${F.PROJETS}/BOUCHERIE` },
    { re: /lumina|live karam/i, to: F.PROJETS },
    { re: /gemini gems/i, to: F.IA },
    { re: /nayssa/i, to: `${F.PERSO}/NAYSSA` },
    { re: /photo|nyc/i, to: F.MEDIAS },
    { re: /kpmg|audit/i, to: F.EMPLOI },
    { re: /excel/i, to: F.FORMATION },
    { re: /fortuneo|ursaff|urssaf|ticket de caisse/i, to: F.ADMIN }
  ];

  /** Fichiers posés à la racine : règles par mots-clés du nom, testées dans l'ordre. */
  const FILE_RULES = [
    { re: /sans titre|untitled/i, to: F.TRIER },
    { re: /prompt|gemini|co-thinker|formation ia/i, to: F.IA },
    { re: /boucherie|briefing agent|agendas v2|antigravity|lumina|tiktok|pwa|marrakech|naistaba|projet\]?/i, to: F.PROJETS },
    { re: /candidature|entretien|\bcv\b|lettre de motiv|int[ée]rim|march[ée] comptable|audit junior|strat[ée]gi|van cleef|fiche de paie|coworking|compta suisse/i, to: F.EMPLOI },
    { re: /imp[oô]t|urs?saf|mutuelle|assurance|cdiscount|ipid|rappel_|num[ée]ris[ée]|administratif|plomberie|saiem|fuite|pilet|mail :|audience|partie civile|dipl[ôo]me|\bcap\b|brevet/i, to: F.ADMIN },
    { re: /nayssa|tigui|fanta|malick|mahawa/i, to: F.PERSO },
    { re: /formation|dscg|\bmsi\b|culture g|apprendre|finance|bourse|\bcours\b/i, to: F.FORMATION },
    { re: /perte de poids|futur achat|chicha|snap|islam|judo|programme|pragramme|prigramme|\bkrf\b/i, to: F.PERSO }
  ];

  const targetForFile = (file) => {
    const name = file.getName();
    const mime = file.getMimeType();
    if (/^(image|video)\//.test(mime) || mime === 'application/vnd.google-apps.vid') {
      return /sans titre|untitled/i.test(name) ? F.TRIER : F.MEDIAS;
    }
    const rule = FILE_RULES.find((r) => r.re.test(name));
    return rule ? rule.to : F.TRIER;
  };

  /** Affiche le plan de rangement, regroupé par dossier de destination. Ne modifie rien. */
  const plan = () => {
    const root = DriveApp.getRootFolder();
    const groups = {};
    const add = (to, line) => { (groups[to] = groups[to] || []).push(line); };
    const it = root.getFolders();
    while (it.hasNext()) {
      const folder = it.next();
      const name = folder.getName().trim();
      if (/^\d\d [A-Z]/.test(name)) continue; // déjà un dossier de la nouvelle structure
      const rule = FOLDER_RULES.find((r) => r.re.test(name));
      add(rule ? rule.to : F.TRIER, `[dossier] ${name} -> renommé « ${name.toUpperCase()} »`);
    }
    const files = root.getFiles();
    while (files.hasNext()) {
      const file = files.next();
      const name = file.getName().trim();
      const lower = name.toLowerCase();
      add(targetForFile(file), `${name}${lower !== name ? ` -> renommé « ${lower} »` : ''}`);
    }
    console.log('=== Plan de rangement de Google Drive (proposition, rien n’est modifié) ===');
    Object.keys(F).map((k) => F[k]).forEach((top) => {
      Object.keys(groups).filter((g) => g === top || g.indexOf(`${top}/`) === 0).sort().forEach((g) => {
        console.log(`### ${g} (${groups[g].length})`);
        groups[g].forEach((line) => console.log(`  - ${line}`));
      });
    });
    console.log('=== Fin du plan. Aucun fichier n’a été déplacé, renommé ni supprimé. ===');
  };

  return { plan, targetForFile };
})();
