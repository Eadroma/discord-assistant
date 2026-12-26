# PROJECT.md — discord-assistant

> Rédigé par le Tech Lead avant le lancement. Lu par le Développeur avant tout ticket.
> Règle : tout ce qui est écrit ici est vérifié dans le code. Si c'est faux, on corrige ce fichier dans la même PR.
> Dépôt destiné à devenir **public** (vitrine) : aucun identifiant personnel ni secret dans le code, les tests, les tickets ou l'historique.

## 1. Le projet en 5 lignes
- **Problème résolu :** le propriétaire ne voit pas à temps les messages du formulaire de contact de son portfolio (arrivés par webhook dans un salon Discord), et veut un point quotidien sur son activité GitHub et sa journée.
- **Pour qui :** une seule personne, le propriétaire du bot. N'importe qui peut l'installer pour soi avec sa propre configuration.
- **Ce que fait le produit :** un bot Discord qui envoie en message privé (1) chaque nouveau message d'un salon surveillé, (2) un récap quotidien de l'activité GitHub d'un compte, (3) chaque matin, les événements du jour d'un Google Agenda.
- **Hors périmètre :** commandes slash, base de données, interface web, écriture sur GitHub ou dans l'agenda, plusieurs utilisateurs.
- **État :** nouveau (lancé le 2026-12-24).

## 2. Comment ça marche
```
            ┌──────────────────────── Bot (src/core/Bot.ts) ────────────────────────┐
Discord ──▶ │ client discord.js · cycle de vie · répartit les événements aux modules │
Gateway     │ planifie les tâches des modules via Scheduler · isole leurs erreurs     │
            └───────┬──────────────────────┬──────────────────────┬──────────────────┘
                    ▼                      ▼                      ▼
             ContactNotifier          GitHubRecap            CalendarRecap      (src/modules/, implémentent Module)
             │ OwnerMessenger         │ GitHubClient          │ CalendarClient
             │ StateStore             │ OwnerMessenger        │ OwnerMessenger
                    ▼                      ▼                      ▼
             DM au propriétaire     API GitHub (lecture)   Google Calendar (lecture)
```
1. `src/index.ts` (point d'entrée, compilé en `dist/index.js`) crée le logger et appelle `main()`. `src/main.ts` (racine de composition) charge `Config`, construit les services, puis enregistre chaque module actif : `bot.register(new GitHubRecap({...}))`. C'est le seul fichier qui fait des `new` de services (hors `ConsoleLogger` dans `index.ts`, pour journaliser un échec de démarrage).
2. `Bot.start()` : pour chaque module, appelle d'abord `start()` ; s'il échoue, le module est désactivé (journalisé « module <nom> désactivé », ni tâches, ni événements, pas de `stop()`) et les autres démarrent normalement ; s'il réussit, planifie ses `tasks` via `Scheduler` (nom `module:tâche`) et l'ajoute à la répartition. Ensuite, abonne une seule fois chaque événement Discord écouté par au moins un module actif (`ready` d'un module = événement discord.js `clientReady`), puis `client.login(token)`. `Bot.stop()` arrête les tâches, appelle `stop()` sur les modules actifs dans l'ordre inverse, puis `client.destroy()` (SIGTERM/SIGINT, code de sortie 0). Le Bot reçoit `{ client, scheduler, logger, token }` ; `client` est l'interface `BotClient` (`on`, `once`, `login`, `destroy`) que `Client` satisfait.
3. Un module ne connaît que des **interfaces** de services (`src/services/*.ts`) reçues par son constructeur. Il ne crée ni client Discord, ni `fetch`, ni cron lui-même : les tests lui passent des doubles.
4. Les fonctions de mise en forme sont pures (`src/format/*.ts`) et testées sans réseau.
5. Une erreur dans un module (gestionnaire d'événement, tâche, `start()` ou `stop()`) est journalisée avec le nom du module et celui de l'événement ou de la tâche ; les autres modules continuent. Le `Logger` n'accepte qu'un message et un contexte plat de scalaires (jamais d'objet Discord).

Ajouter une fonctionnalité = une classe dans `src/modules/` qui implémente `Module`, sa section dans `Config` et `.env.example`, une ligne `bot.register(...)` dans `main.ts`. Aucun autre module n'est modifié.

Données : rien n'est stocké hors de `STATE_DIR/state.json` (id du dernier message de contact traité, jamais de contenu). Le contenu des messages n'est jamais journalisé.

## 3. Stack et versions
| Élément | Choix | Version | Pourquoi |
|---|---|---|---|
| Langage | TypeScript strict | 5.x | même langage que le portfolio |
| Runtime | Node.js LTS | 22 | ARM64 disponible sur Oracle A1 |
| Discord | discord.js | 14 | référence, Gateway gérée (reconnexion) |
| Planification | node-cron | dernière stable | option `timezone`, aucune infra |
| GitHub | `fetch` natif | — | quelques GET REST (events sur 3 pages au plus, puis `compare` et `pulls`, 10 de chaque au plus), pas besoin d'Octokit |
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
    Scheduler.ts             # interface + CronScheduler (node-cron, fuseau TZ)
    StateStore.ts            # interface + JsonFileStateStore (écriture atomique)
    GitHubClient.ts          # interface + GitHubRestClient (fetch)
    CalendarClient.ts        # interface + GoogleCalendarClient (compte de service)
  modules/
    ContactNotifier.ts       # class ContactNotifier implements Module
    GitHubRecap.ts           # class GitHubRecap implements Module
    CalendarRecap.ts         # class CalendarRecap implements Module
    BotHealth.ts             # class BotHealth implements Module : au ready, un DM des modules désactivés (config incomplète, start() en échec)
  format/health.ts           # texte du DM de BotHealth : noms de modules, noms de variables, codes SAFE_CODE
  format/                    # fonctions pures de mise en forme (split.ts : découpage à 2000 caractères ; agenda.ts : récap agenda et bornes du jour dans TZ ; markdown.ts : escapeMarkdown partagé)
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
- Jeton GitHub : fine-grained, en lecture seule, limité aux dépôts voulus, avec une date d'expiration. Permissions de dépôt : Metadata, Contents (`compare`) et Pull requests (`pulls`) en lecture ; permission de compte Events en lecture pour les événements privés. Jamais un jeton classique avec le scope `repo`.
- Rendre le dépôt public : après relecture Sécurité de tout l'historique, décision du propriétaire.
- Contenu des messages de contact (nom, e-mail, téléphone) : transféré en DM au propriétaire uniquement, jamais journalisé ni stocké.

## 9 bis. CI
GitHub Actions sur chaque PR et sur `main` : `npm ci`, `format:check`, `lint`, `test`, `build`. Node 22. Aucun secret. `permissions: contents: read`, actions épinglées par SHA, `persist-credentials: false`.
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
