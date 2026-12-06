/**
 * @fileoverview « L'astuce Gemini du jour » : une fonction de Gemini et de l'écosystème Google
 * expliquée simplement, avec un exemple prêt à copier. Une astuce différente chaque jour (rotation).
 * Contenu fixe, sans appel à l'IA : zéro coût, zéro risque d'erreur à 06:00.
 */

/* global Config, Utilities */

const GeminiTipsService = (() => {
  /**
   * @type {ReadonlyArray<{titre: string, quoi: string, comment: string, exemple: string}>}
   * « comment » : où cliquer ; « exemple » : phrase à copier dans Gemini.
   */
  const TIPS = Object.freeze([
    {
      titre: 'Un rappel sans vous envoyer de mail',
      quoi: 'Gemini peut créer un rappel dans Google Tasks. Il arrive dans « Mes tâches » (votre boîte d’arrivée). Chaque matin à 6h, l’agent le range dans la bonne liste (EMPLOI, ADMINISTRATIF, FORMATION, COURSES…). Votre téléphone sonne à l’heure dite.',
      comment: 'Ouvrez l’application Gemini, appuyez sur le micro (ou écrivez), puis dites votre rappel avec un jour et une heure.',
      exemple: 'Rappelle-moi demain à 9h de relancer la fiduciaire de Nyon.'
    },
    {
      titre: 'Ajouter un rendez-vous à l’agenda en une phrase',
      quoi: 'Gemini écrit directement dans Google Agenda : plus besoin de remplir le formulaire.',
      comment: 'Dans l’application Gemini, donnez le quoi, le jour, l’heure et le lieu. Vérifiez l’aperçu, puis validez.',
      exemple: 'Ajoute à mon agenda un entretien chez BDO jeudi à 14h, rue du Rhône à Genève.'
    },
    {
      titre: 'Retrouver un mail sans fouiller',
      quoi: 'Gemini sait chercher dans votre Gmail et vous résumer ce qu’il trouve.',
      comment: 'Dans Gemini, commencez la phrase par @Gmail. Si rien ne marche : Paramètres > Applications, et activez Google Workspace.',
      exemple: '@Gmail trouve le dernier mail de France Travail et dis-moi ce que je dois faire.'
    },
    {
      titre: 'Créer votre propre assistant : un « Gem »',
      quoi: 'Un Gem, c’est un Gemini à qui vous donnez des consignes une seule fois. Par exemple un « Coach candidature » qui connaît votre CV.',
      comment: 'Dans Gemini sur ordinateur : menu de gauche > Gems > Nouveau Gem. Écrivez ses consignes, ajoutez votre CV, enregistrez.',
      exemple: 'Consigne du Gem : tu es mon coach candidature en comptabilité en Suisse. Tu connais mon CV. Tu réponds en français simple, en 10 lignes maximum.'
    },
    {
      titre: 'Noter une offre d’emploi vous-même',
      quoi: 'Avant de postuler, Gemini compare l’offre à votre CV et vous dit ce qui manque.',
      comment: 'Dans Gemini, joignez votre CV avec le bouton +, puis collez le texte de l’offre.',
      exemple: 'Compare cette offre à mon CV. Note sur 10, liste les compétences demandées que je n’ai pas, et dis-moi si je dois postuler.'
    },
    {
      titre: 'S’entraîner à l’entretien à voix haute',
      quoi: 'Gemini Live est un mode où l’on parle avec Gemini comme au téléphone. Parfait pour répéter un entretien.',
      comment: 'Dans l’application Gemini, appuyez sur l’icône Live (en bas à droite), puis parlez.',
      exemple: 'Fais-moi passer un entretien de comptable fournisseurs en Suisse. Une question à la fois, puis corrige ma réponse.'
    },
    {
      titre: 'Comprendre un courrier en le prenant en photo',
      quoi: 'Gemini lit une photo : lettre des impôts, d’un huissier, d’une banque. Il explique en mots simples.',
      comment: 'Dans l’application Gemini, appuyez sur + puis Appareil photo, photographiez le courrier et posez votre question.',
      exemple: 'Explique-moi ce courrier simplement : qu’est-ce que je dois faire, et avant quelle date ?'
    },
    {
      titre: 'Traduire une offre en allemand',
      quoi: 'Beaucoup d’offres suisses sont en allemand. Gemini traduit et repère le niveau de langue exigé.',
      comment: 'Collez le texte de l’offre dans Gemini.',
      exemple: 'Traduis cette offre en français et dis-moi quel niveau d’allemand est exigé.'
    },
    {
      titre: 'NotebookLM : un cahier qui connaît vos documents',
      quoi: 'NotebookLM (notebooklm.google.com) répond seulement à partir des documents que vous lui donnez. Il peut aussi en faire un résumé audio à écouter.',
      comment: 'Allez sur notebooklm.google.com, créez un carnet, ajoutez votre CV, l’offre et la page « À propos » de l’entreprise.',
      exemple: 'Quelles questions risque-t-on de me poser en entretien, d’après l’offre et mon CV ?'
    },
    {
      titre: 'Deep Research : une enquête complète en quelques minutes',
      quoi: 'Deep Research lit des dizaines de pages web et vous rend un rapport avec ses sources. Idéal avant un entretien.',
      comment: 'Dans Gemini, sous la zone de texte, choisissez Deep Research (ou « Recherche approfondie »), puis écrivez le sujet.',
      exemple: 'Fais une recherche approfondie sur la fiduciaire Fidu SA à Genève : histoire, taille, clients, actualités récentes.'
    },
    {
      titre: 'Calculer un trajet',
      quoi: 'Gemini utilise Google Maps pour donner un temps de trajet et un itinéraire.',
      comment: 'Dans Gemini, donnez le départ, l’arrivée, le moyen de transport et l’heure.',
      exemple: 'Combien de temps en transports en commun d’Annemasse à Nyon pour arriver à 9h un lundi ?'
    },
    {
      titre: 'Résumer une vidéo YouTube',
      quoi: 'Gemini peut résumer une vidéo YouTube à partir de son lien.',
      comment: 'Copiez le lien de la vidéo, collez-le dans Gemini avec votre question.',
      exemple: 'Résume cette vidéo en 5 points et donne-moi les chiffres cités : (collez le lien ici)'
    },
    {
      titre: 'Canvas : écrire et corriger un texte à deux',
      quoi: 'Canvas ouvre une page où Gemini écrit et où vous pouvez modifier le texte directement, comme dans un document.',
      comment: 'Dans Gemini, choisissez Canvas sous la zone de texte, puis demandez votre texte.',
      exemple: 'Écris ma lettre de motivation pour un poste de comptable à Morges, ton professionnel et chaleureux.'
    },
    {
      titre: 'Bien demander : la recette en 4 ingrédients',
      quoi: 'Une bonne demande contient : un rôle, le contexte, la tâche, et le format de réponse voulu.',
      comment: 'Écrivez les 4 morceaux dans une seule phrase ou en liste.',
      exemple: 'Tu es recruteur en fiduciaire (rôle). Je postule à Genève avec 3 ans d’expérience (contexte). Corrige mon CV (tâche). Réponds en liste de 5 points (format).'
    },
    {
      titre: 'Faire poser des questions à Gemini d’abord',
      quoi: 'Quand votre demande est floue, Gemini devine. Mieux vaut le laisser vous interroger.',
      comment: 'Ajoutez à la fin de votre demande la phrase de l’exemple.',
      exemple: 'Avant de répondre, pose-moi les 3 questions dont tu as besoin.'
    },
    {
      titre: 'Vérifier une réponse',
      quoi: 'Gemini peut se tromper. Il sait surligner ce que Google confirme (en vert) ou contredit (en orange).',
      comment: 'Sous la réponse, appuyez sur les 3 points, puis « Vérifier la réponse » (l’icône G).',
      exemple: 'Pour une info importante (loi, date, montant), demandez aussi : Donne-moi la source officielle.'
    },
    {
      titre: 'Une formule Google Sheets sans la connaître',
      quoi: 'Gemini écrit les formules à votre place, et explique comment les coller.',
      comment: 'Décrivez votre tableau (les colonnes) et ce que vous voulez compter.',
      exemple: 'Dans Google Sheets, colonne B = date d’envoi, colonne J = statut. Écris une formule qui compte les « Postulé » de cette semaine. Mon tableau est en français.'
    },
    {
      titre: 'Retrouver un fichier dans Drive',
      quoi: 'Gemini cherche dans votre Google Drive et ouvre le bon fichier.',
      comment: 'Dans Gemini, commencez par @Google Drive.',
      exemple: '@Google Drive trouve mon dernier avis d’imposition et donne-moi le revenu fiscal de référence.'
    },
    {
      titre: 'Les actions programmées',
      quoi: 'Gemini peut refaire une demande tout seul, chaque jour ou chaque semaine (si votre abonnement le propose).',
      comment: 'Écrivez votre demande avec « chaque lundi » ou « tous les jours à ». Retrouvez-les dans Paramètres > Actions programmées.',
      exemple: 'Chaque lundi à 8h, donne-moi 5 offres de comptable publiées cette semaine à Genève ou Nyon.'
    },
    {
      titre: 'Montrer son écran ou sa caméra à Gemini',
      quoi: 'Avec Gemini Live, vous pouvez partager votre écran ou filmer un objet, et poser des questions dessus.',
      comment: 'Ouvrez Gemini Live, puis appuyez sur l’icône caméra ou partage d’écran.',
      exemple: 'Je te montre ce formulaire de candidature : aide-moi à remplir la partie « prétentions salariales ».'
    },
    {
      titre: 'Protéger vos données',
      quoi: 'Ce que vous écrivez peut être gardé dans votre historique. Ne donnez jamais un mot de passe, un code ou un IBAN complet.',
      comment: 'Gemini > Paramètres > Activité : vous pouvez supprimer l’historique ou régler la durée de conservation.',
      exemple: 'Au lieu du numéro complet, écrivez : mon compte qui finit par 1234.'
    },
    {
      titre: 'Un mail de relance en 10 secondes',
      quoi: 'Gemini écrit un mail court et poli. Vous n’avez plus qu’à relire.',
      comment: 'Donnez à Gemini l’entreprise, le poste et la date d’envoi.',
      exemple: 'Écris un mail de relance poli, 5 lignes maximum, pour ma candidature de comptable chez Fidu SA envoyée il y a 8 jours.'
    },
    {
      titre: 'Préparer sa journée en une question',
      quoi: 'Gemini croise votre agenda et vos mails pour vous dire l’essentiel.',
      comment: 'Dans l’application Gemini, posez la question le matin ou la veille.',
      exemple: 'Qu’est-ce que j’ai dans mon agenda demain, et quels mails non lus sont importants ?'
    },
    {
      titre: 'Lire un contrat en PDF',
      quoi: 'Gemini lit un PDF joint et en sort les points importants.',
      comment: 'Dans Gemini, bouton + > Fichiers, choisissez le PDF, puis posez la question.',
      exemple: 'Liste les points importants de ce contrat : salaire, période d’essai, préavis, horaires, télétravail.'
    }
  ]);

  /**
   * Astuce du jour (change chaque jour, revient au début après la dernière).
   * @param {Date} [date]
   * @returns {{titre: string, quoi: string, comment: string, exemple: string, numero: number, total: number}}
   */
  const forDay = (date = new Date()) => {
    const dayNumber = Math.floor(new Date(`${Utilities.formatDate(date, Config.DEFAULTS.TIMEZONE, 'yyyy-MM-dd')}T12:00:00Z`).getTime() / 86400000);
    const index = ((dayNumber % TIPS.length) + TIPS.length) % TIPS.length;
    return Object.assign({ numero: index + 1, total: TIPS.length }, TIPS[index]);
  };

  /** Nombre d'astuces affichées chaque matin (choix de l'utilisateur : 5). */
  const PER_DAY = 5;

  /**
   * Les astuces du jour : PER_DAY astuces qui se suivent, différentes d'un jour à l'autre
   * (le jour suivant reprend là où la veille s'est arrêtée, puis on recommence au début).
   * @param {Date} [date]
   * @param {number} [count]
   * @returns {Array<{numero: number, total: number, titre: string, quoi: string, comment: string, exemple: string}>}
   */
  const listForDay = (date = new Date(), count = PER_DAY) => {
    const dayNumber = Math.floor(new Date(`${Utilities.formatDate(date, Config.DEFAULTS.TIMEZONE, 'yyyy-MM-dd')}T12:00:00Z`).getTime() / 86400000);
    const n = Math.max(1, Math.min(count, TIPS.length));
    const start = (((dayNumber * n) % TIPS.length) + TIPS.length) % TIPS.length;
    return Array.from({ length: n }, (_, i) => {
      const index = (start + i) % TIPS.length;
      return Object.assign({ numero: index + 1, total: TIPS.length }, TIPS[index]);
    });
  };

  return { forDay, listForDay, PER_DAY, TIPS };
})();
