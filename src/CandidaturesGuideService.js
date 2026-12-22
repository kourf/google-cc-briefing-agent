/**
 * @fileoverview Onglet « Comment ça marche » du tableau des candidatures (légende, demande du 08/12/2026).
 *
 * L'onglet est réécrit en entier à chaque changement de VERSION (vérifié à chaque synchronisation du tableau) :
 * modifier le texte ci-dessous et augmenter VERSION suffit pour que la légende suive les nouveautés.
 * Seul cet onglet est touché : jamais l'onglet « Candidatures » ni l'onglet d'origine.
 */

const CandidaturesGuideService = (() => {
  const TAB = 'Comment ça marche';
  const VERSION = 5;
  const VERSION_KEY = 'CANDIDATURES_GUIDE_VERSION';
  const NAVY = '#1F3A5F';

  /** Statut -> [couleur de la ligne, ce que ça veut dire, qui le met, ce que tu fais]. */
  const STATUSES = [
    ['Proposée', '#FEF9C3', 'L’assistant a trouvé cette offre dans tes alertes emploi, l’a lue en entier et l’a notée 6/10 ou plus.', 'L’assistant', 'Lis la note et l’analyse. Si elle te plaît, mets « Go ». Sinon, ne fais rien : elle passera seule en « Expirée » au bout de 14 jours (jamais pendant une pause de la routine).'],
    ['Go', '#E0E7FF', 'Tu veux postuler.', 'Toi', 'Rien : dans les 2 heures, l’assistant écrit la lettre de motivation et des conseils pour ton CV.'],
    ['Lettre prête', '#E0E7FF', 'La lettre t’attend dans Gmail > Brouillons. Les conseils CV sont dans la colonne « Analyse IA ».', 'L’assistant', 'Adapte ton CV, relis la lettre, joins le CV, envoie. Si tu postules sur un site, mets « Postulé » toi-même.'],
    ['À postuler', '#EFF6FF', 'Une offre que tu as trouvée toi-même et que tu veux faire.', 'Toi', 'Postule. L’assistant ajoute des conseils CV dans la colonne « Analyse IA ».'],
    ['Postulé', '#FFFFFF', 'La candidature est partie. Elle passe en orange après 10 jours sans réponse.', 'L’assistant (mail envoyé repéré) ou toi', 'Attends. Après 10 jours, une relance t’attend dans tes brouillons Gmail.'],
    ['Relancé', '#FFFFFF', 'Tu as envoyé la relance.', 'L’assistant (dès que la relance part)', 'Attends la réponse.'],
    ['Réponse reçue', '#DBEAFE', 'L’entreprise a répondu.', 'L’assistant', 'Lis le mail (lien dans la colonne « Mail (Gmail) ») et réponds si besoin.'],
    ['Entretien', '#DCFCE7', 'Tu as un entretien.', 'L’assistant ou toi', 'Lis la fiche entretien dans ton briefing du matin (questions probables, points forts, points faibles).'],
    ['Offre reçue', '#DCFCE7', 'L’entreprise te propose le poste.', 'Toi', 'Bravo ! Décide et réponds.'],
    ['Refus', '#F3F4F6', 'Réponse négative. La ligne passe en gris : c’est fini.', 'L’assistant (mail de refus repéré) ou toi', 'Rien.'],
    ['Sans suite', '#F3F4F6', 'Aucune nouvelle depuis 60 jours.', 'L’assistant', 'Rien. Si l’entreprise répond plus tard, le statut se remet à jour tout seul.'],
    ['Expirée', '#F3F4F6', 'Offre proposée sans « Go » depuis 14 jours (jamais pendant une pause de la routine), ou offre retirée du site.', 'L’assistant', 'Rien. Remets « Go » si l’offre est encore en ligne.']
  ];

  /** Colonne -> [à quoi elle sert, qui la remplit]. */
  const COLUMNS = [
    ['N°', 'Numéro de la ligne. Sert à parler d’une offre (« la n°25 »).', 'Automatique'],
    ['Date d’envoi', 'Le jour où la candidature est partie. Sert à compter tes objectifs et à calculer les relances.', 'L’assistant ou toi'],
    ['Entreprise / Poste / Ville / Contrat', 'L’offre. « Entreprise Anonyme » : l’annonce cache le nom, l’assistant n’invente rien.', 'L’assistant ou toi'],
    ['Lien de l’offre', 'La page de l’annonce. Vérifiée chaque jour : si elle disparaît, la ligne passe en « Expirée ».', 'L’assistant ou toi'],
    ['Contact / E-mail ou LinkedIn du contact', 'La personne à qui écrire, lue dans l’annonce quand elle y est.', 'L’assistant ou toi'],
    ['Statut', 'Où en est la candidature (voir le tableau des statuts). Liste déroulante.', 'L’assistant et toi'],
    ['Dernière nouvelle', 'Date du dernier mail reçu de l’entreprise.', 'L’assistant'],
    ['Jours sans réponse', 'Calculé tout seul pour « Postulé » et « Relancé ».', 'Automatique'],
    ['Relance conseillée le', 'Date d’envoi + 10 jours.', 'Automatique'],
    ['Prochaine étape', 'Ce que TU dois faire maintenant pour cette ligne. C’est la colonne la plus utile.', 'L’assistant'],
    ['Ma note (1-5)', 'Ton envie pour ce poste, de 1 (faible) à 5 (très forte).', 'Toi'],
    ['Infos entreprise / Détail de l’offre', 'Ce qu’on sait de l’entreprise et du poste.', 'L’assistant ou toi'],
    ['Notes', 'Le journal de la ligne : date de proposition, lettre préparée, changements automatiques. Tu peux écrire dedans.', 'L’assistant et toi'],
    ['Origine', 'D’où vient la ligne : « Offre proposée (IA) », « Site d’emploi (auto) », « Gmail (auto) », « Saisie manuelle ».', 'L’assistant'],
    ['Mail (Gmail)', 'Lien vers le mail de la candidature.', 'L’assistant'],
    ['Note IA /10', 'À quel point l’offre colle à ton CV. 8/10 ou plus : tu reçois tout de suite un mail « Offre à saisir » (sauf offre en priorité basse).', 'L’assistant'],
    ['Analyse IA', 'Atouts, manques et pièges de l’offre. « Priorité : basse » au début = offre gardée mais proposée après les autres (brevet fédéral demandé, 3 ou 4 ans d’expérience, anglais courant exigé, métier spécialisé jamais fait). Les offres avec allemand obligatoire, poste senior ou 5 ans d’expérience ne te sont plus proposées. Puis « Lecture de la fiche » (offre lue en entier ou non) et « CV à adapter » (titre conseillé, 3 points à mettre en haut, mots de l’offre à reprendre).', 'L’assistant'],
    ['Mon CV adapté', 'Le CV fait exprès pour cette offre : son nom et son dossier sur ton PC (OneDrive > … > cv-prive > sortie). Dans ce dossier, le fichier « A-LIRE.txt » dit ce qui a été adapté et ce que l’offre demande en plus.', 'Claude (sur ton PC)']
  ];

  /** Couleur de ligne -> sens. */
  const COLORS = [
    ['#FEF9C3', 'Jaune : offre proposée, à toi de décider (« Go » ou rien).'],
    ['#E0E7FF', 'Violet clair : tu as dit « Go », la lettre arrive ou est prête.'],
    ['#EFF6FF', 'Bleu très clair : à postuler.'],
    ['#FFEDD5', 'Orange : 10 jours ou plus sans réponse, pense à relancer.'],
    ['#DBEAFE', 'Bleu : l’entreprise a répondu.'],
    ['#DCFCE7', 'Vert : entretien ou offre reçue.'],
    ['#F3F4F6', 'Gris : terminé (refus, sans suite, expirée).']
  ];

  const ROUTINE = [
    '1. Le matin, ouvre ton briefing : partie « Votre tableau de candidatures » (objectif, offres proposées, lettres prêtes, conseils CV, relances).',
    '2. Pendant ton bloc « Emploi » de l’agenda : la liste du jour est écrite dans sa description.',
    '3. Dans ce tableau, mets « Go » sur les offres jaunes qui te plaisent.',
    '4. Dans Gmail > Brouillons : relis chaque lettre. Prends le CV indiqué dans la colonne « Mon CV adapté » (ou demande-le à Claude), joins-le, envoie.',
    '5. Envoie aussi les relances prêtes. Le statut change tout seul.',
    '6. Objectif de la semaine, du lundi au vendredi : au moins 4 candidatures en Suisse et 2 en France (idéal : 6 + 4), la Suisse d’abord. Créneau de 2 heures à 8h dans ton agenda. Le compteur est dans le briefing. Tant que tu organises tes autres plans, la routine est en pause : pas d’objectif ni de créneau.'
  ];

  const RULES = [
    'Toutes les 2 heures, l’assistant lit tes mails, ajoute les candidatures envoyées et fait avancer les statuts.',
    'Un statut ne recule jamais tout seul. Tes changements à la main sont toujours respectés.',
    'L’assistant ne supprime jamais une ligne et n’envoie jamais rien à ta place : lettres et relances restent dans tes brouillons.',
    'Ce qui part en « Expirée » ou « Sans suite » est expliqué dans la colonne « Notes ».',
    'À ne pas faire : changer les titres des colonnes ou déplacer les colonnes (l’assistant ne s’y retrouverait plus).',
    'Pour plus de nouvelles offres : ajoute des alertes emploi qui arrivent dans ta boîte Gmail principale. Elles sont lues en entier toutes les 2 heures, même déjà ouvertes ou tombées dans les Spams.'
  ];

  /**
   * Écrit (ou réécrit) l'onglet « Comment ça marche ».
   * @returns {string} Message court.
   */
  const write = () => {
    const book = SpreadsheetApp.openById(Config.CANDIDATURES_SHEET.id);
    const main = book.getSheetByName('Candidatures');
    let sheet = book.getSheetByName(TAB);
    if (!sheet) sheet = book.insertSheet(TAB, main ? main.getIndex() : book.getSheets().length);
    sheet.clear();
    sheet.clearConditionalFormatRules();
    sheet.getRange(1, 1, sheet.getMaxRows(), sheet.getMaxColumns()).breakApart();

    const rows = [];
    const styles = []; // [ligne (1-based), type, couleur]
    const push = (cells, type, color) => {
      rows.push([cells[0] || '', cells[1] || '', cells[2] || '', cells[3] || '']);
      styles.push([rows.length, type, color]);
    };
    push(['Comment marche ton tableau de candidatures'], 'title');
    push(['Ce tableau se remplit presque tout seul. Ton travail : dire « Go » aux offres qui te plaisent, adapter ton CV, relire et envoyer. L’assistant fait le reste.'], 'text');
    push([''], 'gap');
    push(['Ta routine en 6 étapes'], 'section');
    ROUTINE.forEach((t) => push([t], 'text'));
    push([''], 'gap');
    push(['Le parcours d’une offre'], 'section');
    push(['Proposée → Go → Lettre prête → Postulé → Relancé → Réponse reçue → Entretien → Offre reçue.  Fins possibles : Refus, Sans suite, Expirée.'], 'text');
    push([''], 'gap');
    push(['Les statuts (colonne « Statut »)'], 'section');
    push(['Statut', 'Ce que ça veut dire', 'Qui le met', 'Ce que tu fais'], 'head');
    STATUSES.forEach((s) => push([s[0], s[2], s[3], s[4]], 'status', s[1]));
    push([''], 'gap');
    push(['Les couleurs des lignes'], 'section');
    COLORS.forEach((c) => push(['', c[1]], 'color', c[0]));
    push([''], 'gap');
    push(['Les colonnes'], 'section');
    push(['Colonne', 'À quoi elle sert', 'Qui la remplit', ''], 'head');
    COLUMNS.forEach((c) => push([c[0], c[1], c[2]], 'row'));
    push([''], 'gap');
    push(['Les règles automatiques'], 'section');
    RULES.forEach((t) => push([`• ${t}`], 'text'));
    push([''], 'gap');
    push([`Légende tenue à jour par ton assistant (version ${VERSION}). Le mode d’emploi complet est en bas de ton briefing.`], 'foot');

    if (sheet.getMaxRows() < rows.length + 2) sheet.insertRowsAfter(sheet.getMaxRows(), rows.length + 2 - sheet.getMaxRows());
    sheet.getRange(1, 1, rows.length, 4).setValues(rows).setWrap(true).setVerticalAlignment('top').setFontSize(10).setFontFamily('Arial');
    [190, 430, 210, 380].forEach((w, i) => sheet.setColumnWidth(i + 1, w));
    styles.forEach(([r, type, color]) => {
      const line = sheet.getRange(r, 1, 1, 4);
      if (['title', 'text', 'section', 'foot', 'gap'].includes(type)) line.merge();
      if (type === 'title') line.setFontSize(16).setFontWeight('bold').setFontColor(NAVY);
      if (type === 'section') line.setFontSize(12).setFontWeight('bold').setFontColor('#FFFFFF').setBackground(NAVY);
      if (type === 'head') line.setFontWeight('bold').setBackground('#E5E7EB');
      if (type === 'status') {
        line.setBorder(true, true, true, true, true, true, '#E5E7EB', SpreadsheetApp.BorderStyle.SOLID);
        sheet.getRange(r, 1).setBackground(color).setFontWeight('bold');
      }
      if (type === 'row') {
        line.setBorder(true, true, true, true, true, true, '#E5E7EB', SpreadsheetApp.BorderStyle.SOLID);
        sheet.getRange(r, 1).setFontWeight('bold');
      }
      if (type === 'color') {
        sheet.getRange(r, 1).setBackground(color);
        sheet.getRange(r, 2, 1, 3).merge();
      }
      if (type === 'foot') line.setFontColor('#6B7280').setFontStyle('italic');
    });
    // Les cellules fusionnées ne s'agrandissent pas seules : hauteur estimée d'après la longueur du texte.
    sheet.autoResizeRows(1, rows.length);
    styles.forEach(([r, type]) => {
      if (type === 'text' || type === 'color') {
        const len = String(rows[r - 1][type === 'color' ? 1 : 0]).length;
        sheet.setRowHeight(r, Math.max(21, 17 * Math.ceil(len / (type === 'color' ? 120 : 150)) + 6));
      }
      if (type === 'gap') sheet.setRowHeight(r, 10);
      if (type === 'section') sheet.setRowHeight(r, 26);
    });
    sheet.setRowHeight(1, 34);
    sheet.setFrozenRows(0);
    sheet.setHiddenGridlines(true);
    if (sheet.getMaxColumns() > 4) sheet.hideColumns(5, sheet.getMaxColumns() - 4);
    sheet.setTabColor(NAVY);
    PropertiesService.getScriptProperties().setProperty(VERSION_KEY, String(VERSION));
    const msg = `Onglet « ${TAB} » écrit (${rows.length} lignes, version ${VERSION}).`;
    console.log(msg);
    return msg;
  };

  /** Réécrit l'onglet seulement si la légende a changé depuis la dernière fois (appelé par la synchronisation). */
  const ensure = () => {
    if (String(PropertiesService.getScriptProperties().getProperty(VERSION_KEY) || '') === String(VERSION)) return false;
    write();
    return true;
  };

  return { write, ensure, TAB, VERSION };
})();
