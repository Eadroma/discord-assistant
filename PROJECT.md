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
Discord Gateway ──messageCreate──▶ features/contactRelay ──▶ DM au propriétaire
node-cron (Europe/Paris) ──▶ features/githubRecap ──fetch──▶ API GitHub (lecture) ──▶ DM
node-cron (Europe/Paris) ──▶ features/agendaRecap ──▶ API Google Calendar (lecture, compte de service) ──▶ DM
state/ (fichier JSON) ◀──▶ contactRelay (dernier message vu, pour rattraper après une coupure)
```
1. `src/index.ts` charge la config (`src/config.ts`), crée le client discord.js, branche les fonctionnalités actives, puis se connecte.
2. `src/config.ts` lit les variables d'environnement, les valide et désactive une fonctionnalité dont la config manque (journal clair, pas de plantage).
3. `src/features/contactRelay.ts` écoute `messageCreate` sur `CONTACT_CHANNEL_ID` et transfère le message en DM (`src/discord/dm.ts` découpe au-delà de 2000 caractères).
4. `src/features/githubRecap.ts` et `src/features/agendaRecap.ts` sont planifiés par `src/scheduler.ts` (node-cron, fuseau `TZ`).
5. Les fonctions qui formatent les messages sont pures (`src/format/*.ts`) et testées sans réseau.

Données : rien n'est stocké hors de `STATE_DIR/state.json` (id du dernier message transféré). Le contenu des messages n'est jamais journalisé.

## 3. Stack et versions
| Élément | Choix | Version | Pourquoi |
|---|---|---|---|
| Langage | TypeScript strict | 5.x | même langage que le portfolio |
| Runtime | Node.js LTS | 22 | ARM64 disponible sur Oracle A1 |
| Discord | discord.js | 14 | référence, Gateway gérée (reconnexion) |
| Planification | node-cron | dernière stable | option `timezone`, aucune infra |
| GitHub | `fetch` natif | — | 2 appels REST, pas besoin d'Octokit |
| Google Agenda | `@googleapis/calendar` + `google-auth-library` | dernière stable | client officiel, léger (pas `googleapis` complet) |
| Tests | Vitest | dernière stable | comme le portfolio |
| Lint / format | ESLint + Prettier | — | `--max-warnings 0` |
| CI | GitHub Actions | — | lint, tests, build, sans aucun secret |
| Hébergement | Oracle Cloud Always Free, France South | VM.Standard.A1.Flex (repli E2.1.Micro) | connexion Gateway permanente |
| Service | systemd | — | redémarrage auto, journald, pas de pm2 |

Règle de choix : existant → bibliothèque standard → dépendance déjà installée → nouvelle dépendance (justifiée dans le ticket, validée par le Tech Lead).

## 4. Architecture et arborescence
```
src/
  index.ts          # point d'entrée : config → client → fonctionnalités → login
  config.ts         # lecture + validation des variables d'environnement
  scheduler.ts      # enregistre les tâches cron (fuseau TZ)
  logger.ts         # journal sur stdout/stderr (journald), jamais de contenu de message ni de secret
  discord/dm.ts     # envoi d'un DM au propriétaire, découpage 2000 caractères
  features/         # une fonctionnalité = un fichier, export `register(ctx)`
  format/           # fonctions pures de mise en forme, testées
  state.ts          # lecture/écriture atomique de STATE_DIR/state.json
deploy/
  discord-assistant.service   # unité systemd
tests/ ou *.test.ts à côté du fichier
```
- `features/*` peut importer `discord/`, `format/`, `state`, `logger`, `config`. `format/*` n'importe rien qui fait du réseau.
- Une nouvelle fonctionnalité = un fichier dans `features/` + une ligne dans `src/index.ts` + ses variables dans `config.ts` et `.env.example`.

## 5. Bonnes pratiques (spécifiques à ce projet)
- Format : Prettier, lancé par `npm run format` ; la CI vérifie `format:check`.
- Nommage : fichiers en camelCase, types en PascalCase, constantes d'environnement en MAJUSCULES.
- Erreurs : une erreur d'une fonctionnalité est journalisée et n'arrête pas le bot. Une config invalide au démarrage arrête le bot avec un message clair (sauf fonctionnalité optionnelle désactivée).
- Typage : `strict: true`, pas de `any`.
- Async : toujours `await` ou `.catch` ; pas de promesse flottante (règle ESLint).
- Interdits : secret, id Discord, adresse d'agenda ou nom de compte en dur (même dans les tests : valeurs factices), `console.log` du contenu d'un message, intents Discord non nécessaires.

## 6. Commandes
| But | Commande |
|---|---|
| Installer | `npm ci` |
| Lancer en local | `cp .env.example .env` puis `npm run dev` |
| Tests | `npm test` |
| Lint + format | `npm run lint && npm run format:check` |
| Build | `npm run build` (sortie `dist/`) |
| Production | `node dist/index.js` via systemd |

## 7. Définition de prêt / de fini
**Prêt :** but en une phrase, fichiers connus, critères testables, diff relisible en 5 minutes.
**Fini :** critères cochés, tests ajoutés, CI verte, PR liée (`Closes #n`), ce fichier à jour si l'architecture a bougé.

## 8. Git et tickets
- Branche : `<type>/<n°>-<slug>`. Commits : Conventional Commits.
- Une PR = un ticket. Relecture Reviewer obligatoire, plus Sécurité sur tout ce qui touche jetons, données personnelles, CI ou déploiement. Seul le propriétaire fusionne vers `main`.

## 9. Zones sensibles (avis humain)
- Secrets (jeton du bot, jeton GitHub, clé du compte de service Google) : uniquement dans `/etc/discord-assistant/env` et `/etc/discord-assistant/google-sa.json` sur le serveur (mode 600, propriétaire = utilisateur du service). Saisis par le propriétaire, jamais par un agent.
- Rendre le dépôt public : après relecture Sécurité de tout l'historique, décision du propriétaire.
- Contenu des messages de contact (nom, e-mail, téléphone) : transféré en DM au propriétaire uniquement, jamais journalisé ni stocké.

## 9 bis. CI
GitHub Actions sur chaque PR et sur `main` : `npm ci`, `format:check`, `lint`, `test`, `build`. Aucun secret. `permissions: contents: read`.

## 10. Pièges connus
- Intent **Message Content** : privilégié, à activer par le propriétaire sur le portail Discord, sinon `message.content` est vide.
- Un DM n'est possible que si le bot partage un serveur avec le destinataire.
- Google OAuth en mode « Testing » : refresh token expiré après 7 jours. D'où le compte de service (ADR ci-dessous).
- API GitHub `/users/{user}/events` : 300 événements max, 90 jours ; les événements privés n'apparaissent qu'avec un jeton du même compte ayant accès aux dépôts. À vérifier dans le ticket du récap.
- Événements « journée entière » Google : `start.date` au lieu de `start.dateTime`.

## 11. Décisions (ADR courts)
| Date | Décision | Alternative écartée | Raison |
|---|---|---|---|
| 2026-12-24 | discord.js + node-cron, TypeScript | Python (discord.py) | même stack que le portfolio, client Gateway mature |
| 2026-12-24 | Compte de service Google, agenda partagé en lecture | OAuth + refresh token | pas d'expiration, pas d'écran de consentement, lecture seule par construction |
| 2026-12-24 | systemd + journald | pm2 | déjà sur la machine, aucune dépendance |
| 2026-12-24 | Fichier JSON pour l'état | SQLite | une seule valeur à garder |
| 2026-12-24 | Fonctionnalités optionnelles selon la config | tout obligatoire | installable par d'autres (vitrine) |
| 2026-12-24 | Récap agenda 07:30, récap GitHub 21:00 (Europe/Paris), modifiables par variable | — | proposition, à changer sans code |
