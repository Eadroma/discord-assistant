# PROJECT.md — discord-assistant

> Rédigé par le Tech Lead avant le lancement. Lu par le Développeur avant tout ticket.
> Règle : tout ce qui est écrit ici est vérifié dans le code. Si c'est faux, on corrige ce fichier dans la même PR.
> Dépôt destiné à devenir **public** (vitrine) : aucun identifiant personnel ni secret dans le code, les tests, les tickets ou l'historique.

## 1. Le projet en 5 lignes
- **Problème résolu :** le propriétaire ne voit pas à temps les messages du formulaire de contact de son portfolio (arrivés par webhook dans un salon Discord), et veut un point quotidien sur son activité GitHub et sa journée.
- **Pour qui :** une seule personne, le propriétaire du bot. N'importe qui peut l'installer pour soi avec sa propre configuration.
- **Ce que fait le produit :** un bot Discord qui envoie en message privé (1) chaque nouveau message d'un salon surveillé, (2) un récap quotidien de l'activité GitHub d'un compte, (3) chaque matin, les événements du jour d'un Google Agenda, (4) les nouvelles alertes Dependabot, les pannes des sites et les incidents GitHub, Discord et Vercel, (5) un bilan de la semaine et un bilan des PR des agents. Il écrit aussi les alertes CI et PR dans un salon privé, et envoie un briefing à 9 h et répond à `/pr` et `/today`, réservées au propriétaire, en éphémère.
- **Hors périmètre :** commandes pour d'autres que le propriétaire, base de données, interface web, écriture sur GitHub ou dans l'agenda, plusieurs utilisateurs.
- **État :** nouveau (lancé le 2026-12-24).

## 2. Comment ça marche
```
            ┌──────────────────────── Bot (src/core/Bot.ts) ────────────────────────┐
Discord ──▶ │ client discord.js · cycle de vie · répartit les événements aux modules │
Gateway     │ planifie les tâches des modules via Scheduler · isole leurs erreurs     │
            │ enregistre les commandes slash sur DISCORD_GUILD_ID · propriétaire seul │
            └───────────────────────────────────┬────────────────────────────────────┘
                                                ▼
                          modules (src/modules/, implémentent Module)
```
| Module | Services reçus | Sortie |
|---|---|---|
| ContactNotifier | historique du salon, StateStore, DailyCounters | DM |
| GitHubRecap | GitHubClient, RepoActivityClient, PullRequestClient (phrases « ## Changelog » des PR fusionnées depuis le dernier récap), StateStore, DailyCounters | DM |
| DailyBriefing (`/today`) | CalendarClient, PullRequestClient, DailyCounters selon configuration | DM à 9 h (`BRIEFING_CRON`) et réponse éphémère avec `DISCORD_GUILD_ID` |
| CalendarRecap | CalendarClient | DM |
| DependabotAlerts | DependabotClient, StateStore | DM |
| SiteMonitor | StatusClient, SiteProber, StateStore, DailyCounters | DM |
| ServiceIncidents | StatusPageClient, StateStore | DM |
| CiPrAlerts | PullRequestClient, GitHubHttp, StateStore, DailyAlerts | ChannelMessenger (salon d'alertes privé) : un encadré par jour, une notification par dépôt et par passage, qui nomme les workflows de `main` passés au rouge |
| PendingPrs (`/pr`) | PullRequestClient | réponse éphémère |
| AgentsWeeklyReport | PullRequestClient | DM |
| WeeklyReport | DailyCounters | DM |
| BotHealth | GitHubTokenClient, StateStore | DM |

Tous les modules qui écrivent un DM reçoivent `OwnerMessenger`. Un seul `JsonFileStateStore` et un seul `DailyCounters` sont créés dans `main.ts` et partagés ; un seul `PullRequestClient` sert au récap du soir, au briefing, à `/pr`, aux alertes et au bilan des agents.
1. `src/index.ts` (point d'entrée, compilé en `dist/index.js`) crée le logger et appelle `main()`. `src/main.ts` (racine de composition) charge `Config`, construit les services, puis enregistre chaque module actif : `bot.register(new GitHubRecap({...}))`. C'est le seul fichier qui fait des `new` de services (hors `ConsoleLogger` dans `index.ts`, pour journaliser un échec de démarrage).
2. `Bot.start()` : pour chaque module, appelle d'abord `start()` ; s'il échoue, le module est désactivé (journalisé « module <nom> désactivé », ni tâches, ni événements, pas de `stop()`) et les autres démarrent normalement ; s'il réussit, planifie ses `tasks` via `Scheduler` (nom `module:tâche`) et l'ajoute à la répartition. Ensuite, abonne une seule fois chaque événement Discord écouté par au moins un module actif (`ready` d'un module = événement discord.js `clientReady`), puis `client.login(token)`. `Bot.stop()` arrête les tâches, appelle `stop()` sur les modules actifs dans l'ordre inverse, puis `client.destroy()` (SIGTERM/SIGINT, code de sortie 0). Le Bot reçoit `{ client, scheduler, logger, token, ownerUserId, guildId? }` ; `client` est l'interface `BotClient` que `Client` satisfait. Si un module a des commandes, `Bot.start()` exige `guildId` et `ownerUserId` (sinon `ConfigError`), puis enregistre toutes les commandes sur ce serveur en un appel. `main.ts` n'enregistre `PendingPrs` que si `DISCORD_GUILD_ID` est posé et la section github présente.
3. Un module ne connaît que des **interfaces** de services (`src/services/*.ts`) reçues par son constructeur. Il ne crée ni client Discord, ni `fetch`, ni cron lui-même : les tests lui passent des doubles.
4. Les fonctions de mise en forme sont pures (`src/format/*.ts`) et testées sans réseau.
5. Commandes slash et boutons : le Bot vérifie que l'auteur est `OWNER_USER_ID` avant d'appeler le module (sinon réponse éphémère « Commande réservée »). Un module à commande répond d'abord par un `deferReply` éphémère, puis par `editReply` avec `allowedMentions: { parse: [] }` ; une erreur donne la réponse éphémère générique du Bot, sans détail. Un clic de bouton suit le même contrôle (refus : « Réservé au propriétaire du bot. »), puis va au module dont `buttons.prefix` ouvre le `customId` (`<préfixe>:<suite>`) ; seul le préfixe est journalisé. Le module fait `deferUpdate()` avant toute lecture : le Bot ne le fait pas à sa place, et passé 3 s Discord refuse toute réponse (code 10062 au journal, le bot continue). Des boutons exigent `ownerUserId`, pas `guildId`.
6. Une erreur dans un module (gestionnaire d'événement, tâche, `start()` ou `stop()`) est journalisée avec le nom du module et celui de l'événement ou de la tâche ; les autres modules continuent. Le `Logger` n'accepte qu'un message et un contexte plat de scalaires (jamais d'objet Discord).

Ajouter une fonctionnalité = une classe dans `src/modules/` qui implémente `Module`, sa section dans `Config` et `.env.example`, une ligne `bot.register(...)` dans `main.ts`. Aucun autre module n'est modifié.

Données : rien n'est stocké hors de `STATE_DIR/state.json`. On n'y garde que des identifiants et du contenu public de GitHub d'un jour au plus, jamais de données personnelles, ni de contenu de message. Chaque module garde son propre préfixe de clé :

| Clé | Module | Contenu |
|---|---|---|
| `lastContactMessageId` | ContactNotifier | id du dernier message traité |
| `githubRecap:lastSentAt` | GitHubRecap | fin de la fenêtre des changelogs du dernier récap envoyé (date ISO, 10 min avant ce récap) |
| `dependabotSeenAlerts`, `dependabotLastError` | DependabotAlerts | alertes déjà signalées (`propriétaire/dépôt#n`), dernier code d'erreur |
| `sites:list`, `sites:listState`, `sites:state` | SiteMonitor | liste des sites, échecs de sa lecture, état haut/bas |
| `ciPrAlertsRuns`, `ciPrAlertsPrs` | CiPrAlerts | runs en échec et têtes de PR déjà signalés |
| `ciPrAlertsMain` | CiPrAlerts | par dépôt de `ALERTS_REPOS` : workflows rouges sur `main` (id du workflow, id du run), 50 au plus, et nom (120 caractères) de ceux dont la notification reste à envoyer, retiré après l'envoi. Validé à la lecture, nom échappé à l'affichage. L'ancien `notify` booléen (avant #94) est encore lu |
| `alerts:day` | DailyAlerts (encadré de CiPrAlerts) | alertes du jour, 200 au plus : dépôt, id du run ou numéro de PR, état, heure, titre de PR ou première ligne du commit (120 caractères), nom du workflow, SHA court ; id du message de l'encadré. Effacées au changement de jour (`TZ`) et au démarrage. Le lien est reconstruit à l'affichage, pas stocké ; chaque champ est validé ou échappé de nouveau |
| `weekly:YYYY-MM-DD` | DailyCounters (bilan de la semaine) | nombres, noms de dépôts, ids de sites ; 14 jours |
| `reportedIncidents.<service>` | ServiceIncidents | ids des incidents déjà signalés |
| `health:token-expiration:<date>` | BotHealth | dernier rappel d'expiration envoyé |

Si `STATE_DIR` n'est pas inscriptible, `JsonFileStateStore` garde l'état en mémoire (perdu à l'arrêt), réessaie à chaque écriture, et `BotHealth` le signale au démarrage.

Le contenu des messages n'est jamais journalisé.

## 3. Stack et versions
| Élément | Choix | Version | Pourquoi |
|---|---|---|---|
| Langage | TypeScript strict | 5.x | même langage que le portfolio |
| Runtime | Node.js LTS | 22 | ARM64 disponible sur Oracle A1 |
| Discord | discord.js | 14 | référence, Gateway gérée (reconnexion) |
| Planification | node-cron | dernière stable | option `timezone`, aucune infra |
| GitHub | `fetch` natif | — | quelques GET REST (events sur 3 pages au plus, puis `compare` et `pulls`, 10 de chaque au plus, `commits/{sha}/pulls` et les pages de `pulls/{n}/commits`, 60 au plus ensemble, pour savoir quels commits viennent d'une PR), pas besoin d'Octokit |
| Google Agenda | `@googleapis/calendar` + `google-auth-library` | dernière stable | client officiel, léger (pas `googleapis` complet) |
| Tests | Vitest | dernière stable | comme le portfolio |
| Lint / format | ESLint + typescript-eslint (`strictTypeChecked`) + Prettier | — | `--max-warnings 0`, `no-floating-promises`, `explicit-member-accessibility` |
| CI | GitHub Actions | — | lint, tests, build, sans aucun secret |
| Hébergement | Oracle Cloud Always Free, France South | VM.Standard.A1.Flex (repli E2.1.Micro) | connexion Gateway permanente |
| Service | systemd | — | redémarrage auto, journald, pas de pm2 |

Règle de choix : existant → bibliothèque standard → dépendance déjà installée → nouvelle dépendance (justifiée dans le ticket, validée par le Tech Lead).

## 4. Architecture et arborescence
```
src/
  index.ts                   # point d'entrée (dist/index.js) : logger, main(), code de sortie 1 si échec
  main.ts                    # racine de composition : config → services → bot.register(...) → bot.start()
  config.ts                  # loadConfig(env, logger) : sections typées par module (undefined = désactivé), validation
  core/
    Bot.ts                   # classe Bot : client, register(), start(), stop(), répartition, isolation des erreurs
    Module.ts                # interface Module + types ModuleEvents, ScheduledTask
    Logger.ts                # interface Logger (info, warn, error, child) + ConsoleLogger (stdout/stderr → journald)
  services/
    OwnerMessenger.ts        # interface + DiscordOwnerMessenger (DM, découpage 2000 car.)
    ChannelMessenger.ts      # interface + DiscordChannelMessenger (salon d'alertes, droits vérifiés avant l'envoi, visibilité pour @everyone ; `post`/`edit` : encadré avec boutons, refusé si le salon n'est pas privé, droit Embed Links requis, limites de Discord vérifiées avant l'appel)
    PullRequestClient.ts     # interface + GitHubPullRequestClient (PR ouvertes, CI, relectures, PR fermées)
    DailyAlerts.ts           # encadré des alertes du jour : état `alerts:day`, pages, archivage au changement de jour
    DailyCounters.ts         # compteurs quotidiens du bilan de la semaine, sur StateStore
    Scheduler.ts             # interface + CronScheduler (node-cron, fuseau TZ)
    StateStore.ts            # interface + JsonFileStateStore (écriture atomique)
    GitHubClient.ts          # interface + GitHubRestClient (fetch)
    githubPatterns.ts        # regex partagées : REPO (`propriétaire/nom`), GITHUB_URL (lien affiché)
    CalendarClient.ts        # interface + GoogleCalendarClient (compte de service)
  modules/
    ContactNotifier.ts       # class ContactNotifier implements Module
    GitHubRecap.ts           # class GitHubRecap implements Module
    DailyBriefing.ts         # briefing du matin et /today
    CalendarRecap.ts         # class CalendarRecap implements Module
    BotHealth.ts             # class BotHealth implements Module : au ready, un DM des modules désactivés (config incomplète, start() en échec, salon d'alertes public ou illisible) et de l'état gardé en mémoire
    DependabotAlerts.ts, SiteMonitor.ts, ServiceIncidents.ts, WeeklyReport.ts
    CiPrAlerts.ts            # alertes CI et PR dans le salon ALERTS_CHANNEL_ID
    PendingPrs.ts            # commande /pr
    AgentsWeeklyReport.ts    # bilan hebdomadaire des PR des agents (AGENT_PR_MARKER)
  format/health.ts           # texte du DM de BotHealth : noms de modules, noms de variables, codes SAFE_CODE
  format/                    # fonctions pures de mise en forme (split.ts : découpage à 2000 caractères ; agenda.ts : récap agenda et bornes du jour dans TZ ; markdown.ts : escapeMarkdown partagé ; changelog.ts : section « ## Changelog » d'une PR)
test/                        # tests Vitest, même arborescence que src/ (test/core/Bot.test.ts…)
test/doubles/                # FakeClient, FakeLogger, FakeMessenger, FakeScheduler, InMemoryStateStore, FakeGitHubClient, FakeCalendarClient
deploy/
  discord-assistant.service  # unité systemd
```
Contrat d'un module :
```ts
export interface Module {
  readonly name: string;
  readonly events?: Partial<ModuleEvents>;      // { messageCreate(m: Message), ready() }, chacun → Promise<void>
  readonly tasks?: readonly ScheduledTask[];   // { name, cron, run(): Promise<void> }
  readonly commands?: readonly SlashCommand[]; // { data, execute(interaction) } : exige DISCORD_GUILD_ID
  readonly buttons?: ModuleButtons;            // { prefix, handle(interaction) } : customId `<prefix>:<suite>`
  start?(): Promise<void>;
  stop?(): Promise<void>;
}
```
Sens des dépendances : `modules/` → interfaces de `services/`, `format/`, `core/Module`, `core/Logger`. Jamais `modules/` → un autre module, ni `modules/` → une implémentation concrète de service. Seul `main.ts` importe les implémentations.

## 5. Bonnes pratiques (spécifiques à ce projet)
- Format : Prettier, lancé par `npm run format` ; la CI vérifie `format:check`.
- Nommage : fichiers en camelCase, types en PascalCase, constantes d'environnement en MAJUSCULES.
- Erreurs : une erreur d'une fonctionnalité est journalisée et n'arrête pas le bot. Une config invalide au démarrage arrête le bot avec un message clair (sauf fonctionnalité optionnelle désactivée).
- Typage : `strict: true`, pas de `any`.
- Async : toujours `await` ou `.catch` ; pas de promesse flottante (règle ESLint).
- Classes : une classe par fichier, dépendances par constructeur (objet `deps` typé), champs `private readonly`. Pas de singleton ni d'état global.
- Interdits : JavaScript, secret, id Discord, adresse d'agenda ou nom de compte en dur (même dans les tests : valeurs factices), `console.log` du contenu d'un message, intents Discord non nécessaires.

## 6. Commandes
| But | Commande |
|---|---|
| Installer | `npm ci` |
| Lancer en local | `cp .env.example .env` puis `npm run dev` (build, puis `node --env-file=.env dist/index.js`) |
| Tests | `npm test` |
| Lint + format | `npm run lint && npm run format:check` |
| Build | `npm run build` (`tsconfig.build.json`, sortie `dist/`) ; `tsconfig.json` type-vérifie aussi `test/` (lancé par `npm run lint`) |
| Production | `node dist/index.js` via systemd |

## 7. Définition de prêt / de fini
**Prêt :** but en une phrase, fichiers connus, critères testables, diff relisible en 5 minutes.
**Fini :** critères cochés, tests ajoutés, CI verte, PR liée (`Closes #n`), ce fichier à jour si l'architecture a bougé.

## 8. Git et tickets
- Branche : `<type>/<n°>-<slug>`. Commits : Conventional Commits.
- Une PR = un ticket. Relecture Reviewer obligatoire, plus Sécurité sur tout ce qui touche jetons, données personnelles, CI ou déploiement. L'équipe fusionne elle-même vers `main` toute PR validée par les relecteurs requis (aucun point bloquant ouvert) avec CI verte, zones du §9 et CI comprises. Les actions du §9 hors PR restent au propriétaire.

## 9. Zones sensibles (avis humain)
- Secrets (jeton du bot, jeton GitHub, clé du compte de service Google) : uniquement dans `/etc/discord-assistant/env` et `/etc/discord-assistant/google-sa.json` sur le serveur (mode 600, propriétaire = utilisateur du service). Saisis par le propriétaire, jamais par un agent.
- Jeton GitHub : fine-grained, en lecture seule, limité aux dépôts voulus, avec une date d'expiration. Permissions de dépôt, toutes en lecture : Metadata, Contents (`compare`), Pull requests (`pulls`, relectures), Checks (check runs), Commit statuses, Actions (runs de `main`) et Dependabot alerts ; permission de compte Events en lecture pour les événements privés. Aucun droit d'écriture. Jamais un jeton classique avec le scope `repo`.
- Salon d'alertes (`ALERTS_CHANNEL_ID`) : privé, seuls le propriétaire et le bot y ont accès (les alertes citent dépôts, titres et commits). Le bot n'y a que Voir le salon, Envoyer des messages et Intégrer des liens. Au `ready`, `CiPrAlerts` vérifie que `@everyone` ne le voit pas ; sinon, ou si c'est illisible, il reste inactif et `BotHealth` le signale. Des dépôts privés dans `ALERTS_REPOS` seulement dans ce cas.
- Invitation du bot : scopes `bot` et `applications.commands`, permissions View Channels et Read Message History ; Send Messages et Embed Links seulement sur le salon d'alertes.
- Rendre le dépôt public : après relecture Sécurité de tout l'historique, décision du propriétaire.
- Contenu des messages de contact (nom, e-mail, téléphone) : transféré en DM au propriétaire uniquement, jamais journalisé ni stocké.

## 9 bis. CI
GitHub Actions sur chaque PR et sur `main` : `npm ci`, `format:check`, `lint`, `test`, `build`. Node 22. Aucun secret, sauf pour `changelog-update.yml` (ci-dessous). `permissions: contents: read`, actions épinglées par SHA, `persist-credentials: false`. Le job `shell-and-workflows` de `ci.yml` passe shellcheck (celui du runner) sur tous les `*.sh` suivis et actionlint (binaire vérifié par somme SHA-256, version et somme à changer ensemble) sur les workflows.
`changelog.yml` (job `changelog`, nom à garder stable) échoue si la section `## Changelog` de la description de la PR est absente, vide ou dépasse 300 caractères ; il se relance quand la description change. Les PR de Dependabot sont exemptées : le job réussit tout de suite, d'après l'auteur de la PR (`pull_request.user.login`, jamais `github.actor`), et le récap du soir les compte « sans changement visible ». Les lignes d'attribution et les lignes entières de références de ticket (`Closes #N`, `Fixes #N, #M`, `Refs #N`, avec ou sans puce et point final) sont ignorées. Casse du titre ignorée, espaces en fin de ligne et jusqu'à 3 en début acceptés. Le job exécute le script de la base (`base.sha`), pas celui de la PR : une PR qui change la règle est donc jugée par l'ancienne. Le workflow, lui, reste lu dans la PR (événement `pull_request`) : toute modification de `changelog.yml` se relit. Règle dans `.github/scripts/changelog-check.sh`, testée par `test/changelog-check.test.ts`. `src/format/changelog.ts` applique la même règle pour le récap du soir ; `test/format/changelog.test.ts` compare les deux : les modifier ensemble. La description est un texte de tiers : elle passe par `env: BODY`, jamais par `${{ }}` dans `run:`.
`changelog-update.yml` : après chaque fusion sur `main`, `.github/scripts/changelog-update.sh` ajoute la phrase de la PR à `CHANGELOG.md`, sous « Non publié » (`feat` → Ajouté, `fix` → Corrigé, autre → Modifié), dans un commit `chore(changelog): #N [skip ci]`. Une PR ne modifie jamais ce fichier. Le push passe le ruleset de `main` avec un jeton de l'App `eadroma-changelog`, seule exception du ruleset : `CHANGELOG_APP_CLIENT_ID` (Client ID de l'App, pas un secret) est une variable du dépôt, la clé privée un secret de l'environnement `changelog`, limité à `main`. Le script refuse de pousser autre chose que `CHANGELOG.md`. Ce workflow ne se déclenche que sur `push`, jamais sur un événement de PR. Fichiers communs avec eadroma-vault : y reporter toute modification. Tests : `.github/scripts/changelog-update_test.sh`, lancé par `test/changelog-update.test.ts`.
Prettier ignore les `*.md` (tableaux alignés à la main).

## 10. Pièges connus
- Intent **Message Content** : privilégié, à activer par le propriétaire sur le portail Discord, sinon `message.content` est vide.
- Un DM n'est possible que si le bot partage un serveur avec le destinataire.
- Google OAuth en mode « Testing » : refresh token expiré après 7 jours. D'où le compte de service (ADR ci-dessous).
- API GitHub `/users/{user}/events` : 300 événements max, 90 jours ; les événements privés n'apparaissent qu'avec un jeton du même compte (permission Events en lecture), présence à vérifier au déploiement.
- L'API Events a été allégée : `PushEvent` n'a plus ni `commits` ni `size`, `PullRequestEvent` n'a plus de titre ni de `html_url` (`action` vaut aussi `merged`). D'où `GET /repos/{repo}/compare/{before}...{head}` et `GET /repos/{repo}/pulls/{n}`, 10 de chaque au plus par récap ; en cas d'échec, ligne courte.
- Événements « journée entière » Google : `start.date` au lieu de `start.dateTime`.

## 11. Décisions (ADR courts)
| Date | Décision | Alternative écartée | Raison |
|---|---|---|---|
| 2026-12-24 | Classes : Bot central + modules qui implémentent `Module`, services injectés (exigence du propriétaire) | fonctions `register(ctx)` | modules indépendants, testables avec des doubles, ajout d'une fonctionnalité sans toucher aux autres |
| 2026-12-24 | discord.js + node-cron, TypeScript | Python (discord.py) | même stack que le portfolio, client Gateway mature |
| 2026-12-24 | Compte de service Google, agenda partagé en lecture | OAuth + refresh token | pas d'expiration, pas d'écran de consentement, lecture seule par construction |
| 2026-12-24 | systemd + journald | pm2 | déjà sur la machine, aucune dépendance |
| 2026-12-24 | Fichier JSON pour l'état | SQLite | une seule valeur à garder |
| 2026-12-24 | Fonctionnalités optionnelles selon la config | tout obligatoire | installable par d'autres (vitrine) |
| 2026-12-24 | Récap agenda 07:30, récap GitHub 21:00 (Europe/Paris), modifiables par variable | — | proposition, à changer sans code |
| 2026-12-26 | Commandes slash réservées à `OWNER_USER_ID`, sur un seul serveur (`DISCORD_GUILD_ID`), réponses éphémères | commandes globales | un seul utilisateur, aucune réponse visible des autres |
| 2026-12-26 | Bilan de la semaine du dimanche précédent au samedi (décision du PO) | inclure le dimanche du bilan | le récap de 21 h du dimanche n'est pas enregistré à 20 h : chaque récap compte une fois |
| 2026-12-26 | Disponibilité arrondie à l'inférieur, en dixièmes entiers (décision du PO) | arrondi au plus proche | même valeur que `/api/history` d'eadroma-dev ; « 100,0 % » seulement sans échec |
| 2026-12-26 | `AGENT_PR_MARKER` : vide = valeur par défaut (comme toute variable) ; posé, au moins 8 caractères, sinon refusé au chargement | accepter toute valeur ; refuser aussi le vide | le marqueur effectif n'est jamais vide (un marqueur vide ferait compter toutes les PR), sans exception à la règle « vide = absente » |
