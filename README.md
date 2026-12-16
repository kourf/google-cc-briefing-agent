# Google CC Briefing Agent — Mon Briefing Quotidien (v3.0)

Agent exécutif autonome hébergé sur **Google Apps Script** (runtime V8, fuseau `Europe/Paris`) et propulsé par l'API **Google Gemini**.
Chaque matin à **06:00:00 pile**, il analyse vos e-mails non lus, votre agenda, la météo et l'actualité, puis vous envoie un briefing lisible en 2 minutes.

Vos e-mails restent intacts : aucun message n'est marqué comme lu, archivé ou supprimé.

---

## Contenu du briefing

1. **Actions prioritaires** : e-mails demandant une action humaine, avec temps estimé, échéance et bouton « Détails ». Tous les boutons « Détails » et « Voir l'e-mail » ouvrent une **page Détails privée** (`WebApp.js`, application web réservée au propriétaire du script) qui affiche le mail complet, sur téléphone comme sur ordinateur, avec un bouton « Ouvrir dans Gmail ». Elle remplace les liens Gmail directs, que l'appli Gmail sur téléphone ramène toujours à l'accueil. L'adresse utilisée est celle du déploiement `@HEAD` (`/dev`), qui suit automatiquement le code poussé par clasp (`Config.DEFAULTS.DETAILS_PAGE_URL`). Les alertes Google liées à l'autorisation de votre propre assistant ne sont jamais des actions.
1 bis. **Dossiers urgents en cours** (`UrgentFilesService.js`) : tous les mails rangés sous le libellé Gmail `À traiter/1. Urgent` (lus ou non), regroupés par organisme (huissier, Qonto, Urssaf, impôts…). Pour chaque dossier, l'IA lit les derniers mails **et les PDF joints** et indique « Où on en est », « À faire », l'échéance (avec compte à rebours) et le montant restant dû. Une mémoire (propriétés du script `URGENT_FILE::…`) garde l'analyse d'un jour sur l'autre : un dossier n'est réanalysé que si un nouveau mail arrive, et il est alors marqué « Nouveau » avec « Ce qui a changé ». Niveaux d'alerte : Urgent (échéance à 7 jours ou moins), À surveiller, En attente, Réglé. Un garde-fou retire toute phrase employant un mot sensible (« bloqué », « payé », « annulé »…) absent des mails. Un dossier disparaît du briefing dès que le libellé est retiré dans Gmail (`Config.DEFAULTS.URGENT_LABEL`). L'analyse IA (parfois lente avec les PDF) tourne à part dans `preparerDossiersUrgents()` ; le briefing de 06:00 se contente de relire la dernière analyse et ne peut donc jamais être bloqué par elle.
   - **« Comment faire »** sous chaque dossier : étapes numérotées, personne à joindre (nom, rôle, téléphone cliquable, horaires, e-mail, adresse), références à rappeler (n° de dossier, SIREN…) et ce qu'il faut avoir sous la main. Deux sources seulement : les coordonnées **écrites dans les mails et courriers du dossier** (un numéro ou une adresse proposés par l'IA mais absents des mails sont retirés), et la **fiche officielle** de l'organisme (`OfficialContacts.js` : Qonto, Urssaf auto-entrepreneurs, impôts des professionnels), relevée sur son site officiel avec la source et la date affichées.
   - **Mails prêts dans les Brouillons Gmail** quand un écrit fait avancer le dossier (demander un RIB, confirmer un échéancier, demander le montant exact…) : destinataire (uniquement une adresse liée au dossier), objet avec la référence, texte poli, et la liste de ce que l'IA a ajouté. Jamais envoyé automatiquement ; jamais d'engagement de payer à votre place ; un brouillon que vous avez modifié n'est plus jamais touché. Nécessite l'autorisation Gmail « brouillons » (`gmail.compose`) ; sans elle, les brouillons sont gardés en attente et créés à la prochaine analyse. `voirDossiersUrgents()` affiche dans le journal ce qui a été retenu pour chaque dossier.
   - **Notes de suivi « Suivi : Dossier »** : pour donner des nouvelles d'un dossier (appel passé, virement fait, rendez-vous), envoyez-vous un e-mail dont l'objet est `Suivi : Huissier` (ou Qonto, Urssaf, Impôts…) et racontez ce qui s'est passé dans le texte. `GmailService.findFollowUpNotes()` lit ces e-mails (uniquement envoyés depuis vos comptes, 120 jours, signature retirée) ; `UrgentFilesService` relie chaque note au dossier dont le nom correspond (synonymes : commissaire → huissier, impôt/fisc/DGFiP → Finances publiques). Une nouvelle note déclenche une nouvelle analyse du dossier : l'IA la traite comme un fait daté (une note plus récente qu'un mail l'emporte). Le briefing affiche « Votre note du JJ/MM » sous le dossier, et signale pendant 3 jours une note qui ne correspond à aucun dossier. Ces e-mails ne sont jamais résumés comme des e-mails reçus.
   - **Actions prioritaires** : quand un mail demande d'appeler, le numéro écrit dans le mail est affiché, cliquable sur téléphone.
0. **Rendez-vous hebdomadaires** (`WeeklyReviewService.js`), en tête du briefing :
   - **Vendredi — « Bilan de la semaine »** (on regarde en arrière) : e-mails analysés, actions demandées, offres d'emploi reçues depuis lundi, dossiers qui ont bougé, meilleures offres et échéances à ne pas oublier. Un journal quotidien (`WEEKLY_JOURNAL` dans les propriétés du script) garde l'essentiel de chaque briefing.
   - **Dimanche — « Votre semaine à venir »** (on regarde devant) : rendez-vous des 7 prochains jours jour par jour (journée type exclue), échéances de la semaine et dossiers à faire avancer.
   - Essais à tout moment : `testerBilanVendredi()` et `testerSemaineDimanche()`.
1 ter. **Offres d'emploi du jour** : chaque offre de vos alertes (LinkedIn, Meteojob, Jobup…) avec poste, entreprise et ville, et deux boutons explicites : « Voir l'offre » (annonce sur le site d'emploi) et « Voir l'e-mail » (alerte d'origine dans Gmail). Les postes de comptabilité et de finance en Suisse passent en premier, avec un badge « Correspond à votre recherche ». Les autres e-mails emploi (newsletters, alertes sans offre lisible) figurent dans cette même section, sous « Autres e-mails liés à l'emploi », et ne sont plus répétés dans le récapitulatif.
2. **Récapitulatif des e-mails non lus** classés en 11 catégories canoniques (Emploi & Carrière, Démarches & Administration, Banque & Finances, Santé & Soins, Commandes & Livraisons, Sécurité & Accès, Tech & Outils Numériques, Voyages & Loisirs, Achats & Offres, Réseaux Sociaux, Actualités & Newsletters). Les e-mails reçus sur le **Compte Pro** ou l'**Ancien Perso** portent un badge de provenance. Les notifications sans importance (réseaux sociaux, promotions, newsletters) tiennent en une seule ligne, et les copies en double d'un même e-mail ne sont comptées qu'une fois.
3. **Planning du jour** (Google Calendar) avec liens de visioconférence, plus une rubrique compacte **À anticiper demain**. Chaque créneau du jour est détaillé (horaires, durée, description, lieu, visioconférence) ; les rendez-vous en dehors de la journée type (créneaux récurrents ou identiques d'un jour à l'autre) sont mis en couleur avec un badge « Rendez-vous ». Les liens Google Meet ajoutés directement dans l'agenda sont lus via le service avancé Calendar (activé dans `appsscript.json`, sans autorisation supplémentaire). Les liens Zoom et Microsoft Teams écrits dans le lieu ou la description sont également détectés.
4. **Météo & conseil vestimentaire** pour la ville détectée dans l'agenda du jour, sinon la dernière **position envoyée par e-mail** (objet « Position : Genève », envoyé depuis l'un de vos comptes, valable 60 jours, jamais résumé dans le briefing), sinon Annemasse : en-tête `Pour [Ville] :`, puis `Matin (9h)`, `Après-midi (15h)`, `Soir (21h)` sur des lignes séparées, températures au format `10 °C` et pluie au format `29%`.
5. **Les Actus du Jour — Synthèse HugoDécrypte** : dernière vidéo longue de [@hugodecrypteactus](https://www.youtube.com/@hugodecrypteactus/videos) (Shorts exclus), analysée sujet par sujet au même format que le complément Google Actualités (chaque sujet classé dans sa rubrique PESTEL+, titre précis, résumé de 2 à 3 phrases, minutage cliquable vers le moment exact de la vidéo, aucun sujet omis). YouTube est la seule source : la vidéo d'actu publiée la veille au soir est lue via l'API officielle YouTube Data v3 (service avancé `YouTube`), car le flux RSS et les pages web YouTube sont bloqués depuis les serveurs Apps Script. La page « Vidéos » et le flux RSS restent en secours. Règles anti-vague : villes exactes, prénom + nom + fonction, sigles expliqués.
6. **Complément d'actualités issu de Google Actualités** en 9 rubriques PESTEL+ (Politique, Économie, Social, Technologie, Environnement, Légal, Culture & Savoir, Sport, Faits divers), avec corroboration multi-sources. Chaque rubrique s'appuie sur les **articles complets** de la presse du jour (flux franceinfo par rubrique, gratuits et lisibles en entier) : Google Actualités sert à repérer les sujets importants (un sujet repris par plusieurs médias passe devant) et à citer les autres médias qui en parlent. Chaque sujet est résumé en 3 à 4 phrases (le fait, le contexte chiffré, les enjeux, la suite), avec un lien « lire l'article ». Variété garantie : les sujets déjà traités par HugoDécrypte sont écartés, un sujet n'apparaît que dans une seule rubrique, et les sujets présentés les 3 jours précédents passent après les nouveautés (mémoire `NEWS_RECENT_TOPICS` dans les propriétés du script).
7. **Agent de Contrôle & Bon Fonctionnement** : vérifie et répare automatiquement le suivi des e-mails, l'horloge d'envoi et la connexion au service de résumé, puis rend compte en français clair, sans jargon ni emoji.

---

## Architecture (`src/`)

| Fichier | Rôle |
| :--- | :--- |
| `Code.js` | Points d'entrée publics et chaîne d'exécution commune. |
| `Config.js` | Source unique de configuration : constantes, budgets temps, cascade Gemini, taxonomies e-mails et PESTEL+, comptes connus, Script Properties. |
| `Utils.js` | Budget temps global, décodeur HTML unifié, nettoyage de texte, `fetchUrlsSafely`, dates et URLs. |
| `EmailClassifier.js` | Règles déterministes de classement (désambiguïsation LinkedIn, emploi, administration…) et analyse de repli sans IA. |
| `GmailService.js` | Lecture des non-lus, déduplication pré-IA, détection du compte de destination. |
| `CalendarService.js` | Agenda du jour et du lendemain, liens de visioconférence (Meet natif via le service avancé Calendar, repli sur le texte). |
| `GeminiService.js` | Accès unique à Gemini : cascade de modèles, budget temps, sortie JSON (e-mails, météo, actualités). |
| `WeatherService.js` | Données wttr.in, bulletin IA ou déterministe, mise en forme stricte. |
| `NewsService.js` | HugoDécrypte (YouTube uniquement), Google Actualités et articles de presse franceinfo, PESTEL+. |
| `BriefingService.js` | Assemblage, rendu HTML et texte, envoi. |
| `DevOpsAgentService.js` | Agent de Contrôle & Bon Fonctionnement. |
| `StateService.js` | Verrou d'exécution, checkpoint des e-mails, anti-double envoi. |
| `TriggerService.js` | Déclencheur exact de 06:00:00 (calcul explicite du fuseau et du changement d'heure) et watchdog vers 06h30. |
| `VideoDigestService.js` | Vidéos suivies : dernière vidéo de chaque chaîne (API YouTube), résumé Gemini, mémoire `VIDEO_DIGEST::`. |
| `JobApplicationsService.js` | Suivi des candidatures et brouillons de relance (mémoire `JOB_APPLICATIONS`). |
| `CandidaturesSheetService.js` | Tableau Google Sheets des candidatures : onglet propre « Candidatures » (l’onglet d’origine reste intact), complété toutes les 2 heures depuis Gmail, chiffres repris dans le briefing. Ménage automatique : « Postulé »/« Relancé » sans nouvelles depuis 60 jours -> « Sans suite » (une réponse tardive remet à jour), « Proposée » sans « Go » depuis 14 jours -> « Expirée ». Relance prête dans les brouillons (7 à 45 jours, une seule fois) pour les lignes avec un vrai e-mail de contact (jamais une adresse « ne pas répondre ») ; brouillon envoyé -> « Relancé ». Nécessite l’autorisation Google Sheets. |
| `OfferDedup.js` | Doublons d’offres : règle unique qui compare deux offres (identifiant du lien, intitulé sans « H/F » ni taux, entreprise, ville). Doublon certain = une seule offre gardée, avec le lien direct ; doute = offre gardée avec un avertissement dans Notes. Aucune ligne du tableau n’est supprimée : un doublon passe en « Expirée » avec la note « Doublon de la n°… ». |
| `OfferMatchService.js` | Offres proposées : garde les offres reçues dans les villes visées (Suisse : Morges, Nyon, Genève, Fribourg, Neuchâtel, Berne ; France : environ 30 min autour d’Annemasse), les fait noter sur 10 par Gemini selon le CV (propriété `CV_TEXT`), ajoute au tableau celles notées 6 ou plus (statut « Proposée »). Chaque offre est lue en entier (fiche officielle JSON-LD, fiche publique LinkedIn) et la colonne Analyse IA indique « Lecture de la fiche : complète / partielle / NON lue » (aussi signalé dans le briefing) ; page bloquée = un nouvel essai avant analyse. Contact RH lu dans la fiche (colonnes Contact / E-mail) et lettre « À l’attention de … ». Statut « Entretien » : fiche entretien (questions probables, points à mettre en avant, points faibles à préparer) dans le briefing. Statut « Go » : lettre de motivation rangée dans les brouillons Gmail, jamais envoyée. Offre notée 8/10 ou plus : mail court « Offre à saisir » à l’utilisateur seul (3 au plus par passage). Surveillance quotidienne des offres « Proposée », « Go », « Lettre prête » : page disparue (404/410 ou « n’accepte plus de candidatures », vu deux fois de suite) -> « Expirée » avec la note « offre retirée du site », jamais sur une erreur passagère (429, 5xx) ; entreprise, ville, contact et « Lecture de la fiche » complétés quand ils manquent. Lettres qui apprennent : chaque brouillon de lettre est suivi ; la version envoyée (ou corrigée) par l’utilisateur, si elle diffère, devient un modèle de style (2 dernières gardées, propriété `LETTER_STYLE`). |
| `GeminiTipsService.js` | L’astuce Gemini du jour : une fonction de Gemini et de l’écosystème Google expliquée simplement, avec un exemple à copier (rotation quotidienne, sans appel à l’IA). |
| `MeetingPrepService.js` | Mails et documents liés aux rendez-vous du jour ou du lendemain. |
| `EveningDebriefService.js` | Débriefing du soir et rappel la veille d’une échéance. Partie « Ta journée » : tâches cochées aujourd’hui et invitation à répondre en une ligne pour le suivi. |
| `SuiviService.js` | Carnet de suivi quotidien : chaque matin, la journée d’hier est notée dans le tableau « Suivi quotidien — mon secrétaire » (propriété `SUIVI_SHEET_ID`, créé tout seul dans « 05 PERSO & FAMILLE ») : candidatures Suisse/France, tâches cochées, et ce que l’utilisateur dit avoir fait (tâche « Fait … » créée à la main ou via Gemini, ou réponse en une ligne au briefing du matin ou au débriefing du soir ; une réponse qui commence par « hier » est notée pour la veille). La colonne « Note perso » n’est jamais écrasée. Total de la semaine dans le bilan du vendredi. |
| `TasksRefonteService.js` | Réorganisation de Google Tasks, tri quotidien de « Mes tâches », tâches du jour et en retard pour le briefing (d’après leur date d’échéance). |
| `PromoDigestService.js` | « Les offres de tes enseignes » (promotions des 24 dernières heures) et archivage des promotions de plus de 7 jours, toutes les 2 heures hors briefing (jamais supprimées, les mails étoilés ne sont pas touchés). |
| `AgendaLinksService.js` | Liens du Doc « programme » recopiés chaque matin dans les blocs de la semaine type. |
| `Template.html` | E-mail HTML responsive. |

### Garantie anti-timeout (limite Apps Script de 6 minutes)
- Budget global de **5 minutes** mesuré depuis le début de l'exécution (`Utils.remainingMs()`).
- Analyse des e-mails plafonnée à 140 s, en conservant toujours 120 s pour la météo, les actualités et l'envoi.
- Chaque appel Gemini essaie au plus 3 à 4 modèles et s'arrête dès que le budget devient insuffisant ; un repli déterministe prend alors le relais.
- `fetchUrlsSafely` exécute les requêtes en sous-lots parallèles de 10, isole une URL défaillante par dichotomie (sans repasser en séquentiel) et applique un budget de 25 s par appel.
- Les étapes facultatives (enrichissement presse, corroboration) sont sautées si le temps manque.

### Résilience
- Sans Gemini (quota, panne ou clé absente), le briefing part quand même : e-mails classés par `EmailClassifier`, météo rédigée de façon déterministe, actualités présentées avec leurs sources. Aucune information n'est inventée.
- Si YouTube ne répond pas, jusqu'à 3 nouvelles tentatives espacées sont faites. S'il reste injoignable, une phrase l'indique (sans lien vers la chaîne et sans résumé inventé).

---

## Points d'entrée (menu de l'éditeur Apps Script)

| Fonction | Usage |
| :--- | :--- |
| `runDailyBriefing` | Exécution automatique de production à 06:00:00, qui se reprogramme chaque jour (même en cas d'erreur). |
| `runBriefingNow` | Envoi immédiat sur les dernières 24 h, sans toucher au checkpoint de production. |
| `watchdogSafetyCheck` | Filet de sécurité quotidien vers 06h30 : rattrape un briefing manqué et vérifie le déclencheur du lendemain. |
| `reparerEtActiverBriefing` | Réparation en un clic : recalibre le checkpoint, réinstalle les déclencheurs (06:00 et 06:30) et envoie un briefing de confirmation. |
| `preparerSuivisAutomatiques` | Toutes les 2 heures : rappels d’échéance, candidatures, résumé des nouvelles vidéos, archivage des promotions de plus de 7 jours. |
| `envoyerDebriefingDuSoir` | Chaque soir vers 21h : débriefing de la journée, envoyé seulement s’il y a du neuf (action, échéance, rendez-vous demain, réponse à une candidature). |
| `testerDebriefingDuSoir` | Essai manuel : envoie le débriefing tout de suite, même sans nouveauté. |
| `mettreAuPropreSuiviCandidatures` | À lancer une fois : crée l’onglet propre « Candidatures » dans le tableau de suivi, puis le complète depuis Gmail. |
| `reparerTableauCandidatures` | Répare le tableau des candidatures (formules, hauteur des lignes, lignes automatiques erronées ou en double). Ne touche pas aux lignes saisies à la main, sauf « Contrat » et « Infos entreprise » recalculées depuis l’onglet d’origine. |
| `preparerOffresEtLettres` | Lance tout de suite la note sur 10 des offres en attente et la préparation des lettres pour les lignes « Go » (sinon : automatique toutes les 2 heures). N’envoie rien. |
| `activerPhase2` | À lancer une fois : donne les autorisations de la phase 2 (Google Tasks, écriture dans l’agenda, rangement de Gmail, Google Drive) et affiche ce qui est actif. Ne modifie rien. |
| `listerNewsletters` | Inventaire des newsletters des 60 derniers jours (expéditeur, nombre de mails, non lus, type de désabonnement). Lecture seule : ne se désabonne de rien et ne supprime rien. |
| `diagnostiquerRefonte` | État des lieux avant la refonte : listes et tâches Google Tasks, agendas et 4 semaines d’événements, dossiers et fichiers Google Drive. Lecture seule. |
| `desabonnerNewslettersChoisies` | Se désabonne (en 1 clic, norme officielle) des newsletters choisies par l’utilisateur. N’envoie aucun mail, ne supprime rien. |
| `essaiRefonteTasks` / `appliquerRefonteTasks` | Réorganise Google Tasks (listes EMPLOI, ADMINISTRATIF, FORMATION, PROJETS IA & PRO, MAISON, COURSES, PERSO). Le mode essai montre le plan. Ne supprime rien : les listes vidées deviennent « ARCHIVE - … ». La liste « Mes tâches » est ensuite triée chaque matin. |
| `essaiRefonteAgenda` / `appliquerRefonteAgenda` | Renomme le bloc Emploi (3 Suisse + 3 France) et ajoute 5 min de pause entre deux blocs collés. Ne supprime rien. |
| `voirSemaineAgenda` | Affiche les 7 prochains jours de l’agenda principal. Lecture seule. |
| `essaiLiensAgenda` / `mettreAJourLiensAgenda` | Recopie les liens du Doc « programme » (propriété `PROGRAMME_DOC_ID`) dans la description des blocs de la semaine type. Se fait aussi chaque matin avec le briefing. Pour changer un lien : modifier le Doc. Le texte écrit à la main au-dessus du repère est gardé. |
| `planRefonteDrive` / `proposerNomsDrive` / `appliquerRefonteDrive` | Range la racine de Google Drive (dossiers numérotés en majuscules, sous-dossiers administratifs, fichiers en minuscules). Le plan et la lecture des scans ne modifient rien ; le rangement réel note chaque changement dans un journal (99 ARCHIVES) pour pouvoir tout annuler. Ne supprime rien. |
| `installerNouveautes` | Facultatif : installe tout de suite les deux tâches ci-dessus (sinon installées seules sous 2 heures). |
| `diagnostiquerBriefing` | Teste Gemini, Gmail, l'agenda, la météo, HugoDécrypte et les déclencheurs, envoie un rapport par e-mail puis le briefing. |

---

## Installation

```bash
npm install
npx clasp login
npx clasp push --force
npx clasp open
```

Ensuite, dans **Paramètres du projet > Propriétés du script** :

| Propriété | Valeur | Description |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | *(votre clé Google AI Studio)* | **Obligatoire** pour les résumés IA. Ne l'écrivez jamais dans le code : le dépôt est public. |
| `BRIEFING_RECIPIENT_EMAIL` | `kouroufia15@gmail.com` | Destinataire du briefing. |
| `WEEKEND_ENABLED` | `true` | `false` pour ne recevoir le briefing que du lundi au vendredi. |
| `TEST_LOOKBACK_HOURS` | `24` | Fenêtre analysée par `runBriefingNow`. |
| `GEMINI_MODEL` | `gemini-3.1-flash-lite` | Modèle principal (les modèles obsolètes sont migrés automatiquement). |

Propriété facultative `GUIDE_URL` : lien du mode d’emploi affiché en bas du briefing.

Enfin, exécutez **`reparerEtActiverBriefing`** une fois : la production est active.

---

## Développement

```bash
# Vérification syntaxique
for f in src/*.js; do node --check "$f"; done

# Déploiement
npx clasp push --force
git add . && git commit -m "feat/fix: description" && git push origin main
```

Les règles métier non négociables sont décrites dans [`AGENTS.md`](AGENTS.md).

---

## Sécurité & confidentialité

- Scopes OAuth : `gmail.readonly`, `gmail.send`, `gmail.compose` (brouillons), `gmail.modify` (ranger, sans jamais supprimer), `calendar.readonly` et `calendar` (proposer et poser des créneaux), `tasks`, `drive` (ranger, sans jamais supprimer), `spreadsheets`, `youtube.readonly` (lecture de vidéos publiques uniquement), `script.external_request`, `script.scriptapp`.
- La clé Gemini est lue uniquement depuis les Script Properties et transmise dans l'en-tête `x-goog-api-key` (jamais dans l'URL ni dans les journaux).
- Tout contenu extrait est nettoyé et échappé avant d'être inséré dans l'e-mail HTML.
- Palier gratuit Gemini : les requêtes peuvent être examinées par Google. Les pièces jointes ne sont jamais transmises, et les corps d'e-mails sont tronqués et nettoyés avant envoi.
