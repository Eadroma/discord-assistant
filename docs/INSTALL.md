# Guide d'installation

> Brouillon. Auteur de référence : DevOps.
> Ce guide liste, dans l'ordre, ce que seul le propriétaire du bot peut faire : comptes, jetons, serveur.
> Toutes les valeurs montrées sont factices (`100000000000000001`, `<ip-du-serveur>`, `<compte>`…). Remplace-les par les tiennes **sur le serveur uniquement**, jamais dans le dépôt, un ticket ou une capture d'écran partagée.

Durée : environ une heure. Il te faut un compte Discord, un compte GitHub, un compte Google et un compte Oracle Cloud.

Où va chaque secret :

| Valeur | Secret ? | Où elle finit |
|---|---|---|
| Jeton du bot Discord | oui | `/etc/discord-assistant/env` (`DISCORD_TOKEN`) |
| Ton id utilisateur, id du salon, id du webhook | non (mais personnels) | `/etc/discord-assistant/env` |
| URL complète du webhook | **oui** (elle contient le jeton du webhook) | nulle part : on n'en garde que l'id |
| Jeton GitHub | oui | `/etc/discord-assistant/env` (`GITHUB_TOKEN`) |
| Jeton Upstash d'écriture | oui | `/etc/discord-assistant/env` (`UPSTASH_REDIS_REST_TOKEN`) |
| Clé JSON du compte de service Google | oui | `/etc/discord-assistant/google-sa.json` |

Les modules sont facultatifs : un module dont les variables sont vides est désactivé (le journal l'indique). Seuls `DISCORD_TOKEN` et `OWNER_USER_ID` sont obligatoires. Tu peux donc sauter l'étape 3, 4 ou 4 bis si tu ne veux pas les modules GitHub, l'agenda ou la surveillance des sites. Les incidents GitHub, Discord et Vercel sont toujours suivis : ils ne demandent aucun réglage. Le bilan de la semaine (`WEEKLY_CRON`, dimanche 20 h par défaut) s'active dès que le relais de contact, les modules GitHub ou la surveillance des sites sont configurés. Il couvre du dimanche précédent au samedi, parce que le récap GitHub de 21 h du dimanche n'est pas encore enregistré à 20 h (décision du PO). Il additionne commits, PR fusionnées, dépôts les plus actifs, messages de contact, nouvelles étoiles et disponibilité de chaque site. La disponibilité est arrondie à l'inférieur à 0,1 %, comme sur eadroma-dev : « 100,0 % » veut dire aucun échec. Ses compteurs quotidiens restent 14 jours dans `state.json` : des nombres, des noms de dépôts et des ids de sites, jamais un titre ni un message. Les alertes CI et PR (étape 4 ter) et la commande `/pr` sont facultatives elles aussi.

---

## 1. Portail Discord : application, bot, invitation

### 1.1 Créer l'application et le bot
1. Ouvre <https://discord.com/developers/applications> et clique **New Application**. Donne-lui un nom.
2. Onglet **Installation** : **Install Link** sur **None**, et décoche **User Install** (seul **Guild Install** reste coché). Enregistre.
3. Onglet **Bot** :
   - **Reset Token**, puis copie le jeton dans ton gestionnaire de mots de passe. Il ne sera plus affiché. C'est `DISCORD_TOKEN`.
   - Désactive **Public Bot** : personne d'autre que toi ne pourra l'inviter.
   - Laisse **Requires OAuth2 Code Grant** désactivé.
   - **Privileged Gateway Intents** : active **Message Content Intent** seulement si tu utilises le relais du formulaire de contact (sans lui, le bot reçoit des messages vides). Les récaps GitHub et agenda n'en ont pas besoin. Laisse Presence et Server Members désactivés.
4. Clique **Save Changes**.

### 1.2 Inviter le bot
1. Onglet **OAuth2**, section **OAuth2 URL Generator** :
   - **Scopes** : coche `bot`, et `applications.commands` si tu veux les commandes `/pr` et `/today`. Rien d'autre.
   - **Bot Permissions** : coche **View Channels** et **Read Message History**, rien d'autre. Pas Send Messages au niveau du serveur : le bot écrit en message privé, et seulement dans le salon d'alertes s'il est configuré (droit donné sur ce seul salon, étape 1.4).
2. Ouvre l'URL générée, choisis le serveur où arrivent les messages du formulaire de contact, valide.

Si le bot a été invité sans `applications.commands` et que tu veux `/pr` ou `/today`, rouvre une URL générée avec les deux scopes : l'invitation se met à jour, sans retirer le bot.

Le bot ne peut t'écrire en privé que s'il partage un serveur avec toi, et si tu acceptes les messages privés des membres de ce serveur (clic droit sur le serveur, **Paramètres de confidentialité**, **Messages privés**).

### 1.3 Limiter le bot au seul salon de contact
L'intent Message Content donne au bot le texte de **tous** les salons qu'il peut voir. Il ne doit voir que le salon de contact.

Le plus simple : un serveur dédié, où il n'y a que toi, le bot et le salon de contact. Sinon, sur un serveur existant :

1. **Paramètres du serveur**, **Rôles**, ouvre le rôle du bot (il porte son nom) : décoche **Voir les salons** et **Voir les anciens messages**. Le bot n'a plus aucun droit de lecture au niveau du serveur.
2. Le bot hérite quand même des droits de `@everyone`. Si `@everyone` peut voir les salons (cas par défaut), refuse **Voir les salons** au rôle du bot sur chaque catégorie et chaque salon autre que celui de contact (**Modifier la catégorie** ou **Modifier le salon**, **Permissions**, ajoute le rôle du bot, croix rouge sur **Voir les salons**).
3. Sur le salon de contact : **Modifier le salon**, **Permissions**, ajoute le rôle du bot, autorise (coche verte) **Voir les salons** et **Voir les anciens messages**. Rien d'autre.
4. Vérifie : **Paramètres du serveur**, **Rôles**, rôle du bot, **Voir le serveur en tant que rôle**. Seuls le salon de contact (et le salon d'alertes, étape 1.4) doivent apparaître. Refais cette vérification chaque fois que tu crées un salon.

### 1.4 Salon d'alertes CI et PR (facultatif)
Les alertes citent des noms de dépôts, des titres de PR et des messages de commit. **Le salon doit être privé : seuls toi et le bot y ont accès.** Ne mets des dépôts privés dans `ALERTS_REPOS` que dans ce cas.

1. Crée un salon textuel, par exemple `#alertes-ci`, dans le serveur du bot.
2. **Modifier le salon**, **Permissions** : sur `@everyone`, croix rouge sur **Voir le salon** (le salon devient privé). Ajoute ton compte avec **Voir le salon**.
3. Ajoute le rôle du bot, coche verte sur **Voir le salon**, **Envoyer des messages** et **Intégrer des liens** (Embed Links). Rien d'autre.
4. Vérifie avec **Voir le serveur en tant que rôle** sur `@everyone` : le salon ne doit pas apparaître.

Le bot vérifie à chaque démarrage que `@everyone` ne voit pas le salon (permissions de base du serveur, puis permissions du salon). Sinon, les alertes restent inactives et le DM de santé l'indique :
- `salon d'alertes public` : `@everyone` peut voir le salon. Refais le point 2.
- `permissions du salon d'alertes illisibles` : salon introuvable, erreur de Discord, ou le bot n'a pas **Voir le salon**. Dans le doute, le bot n'écrit rien. Vérifie l'id et le point 3.

Corrige, puis redémarre le service : le contrôle n'est fait qu'au démarrage. Un salon rendu public pendant que le bot tourne n'est pas détecté.

**Aucun autre rôle que le tien et celui du bot ne doit avoir Voir le salon.** Le contrôle ne porte que sur `@everyone`. Par exemple, un rôle « Membre » qu'un bot d'accueil attribue à tous les membres rend le salon public s'il a **Voir le salon**, et le bot ne le détecte pas. Après chaque changement de permissions, refais le point 4 et relis la liste des rôles et des membres du salon.

**Mise à jour depuis une version sans encadré :** ajoute **Intégrer des liens** au rôle du bot sur ce salon **avant** de déployer. Le bot n'avait pas besoin de ce droit jusque-là.

Sans **Envoyer des messages** ou **Intégrer des liens** sur ce salon, ou si **Voir le salon** est retiré après le démarrage, les alertes et les notifications ne partent pas (elles restent à envoyer et repartent si le droit est rendu le jour même ; les alertes de la veille sont effacées à minuit), et le journal indique une fois `échec de l'envoi dans le salon d'alertes` avec `code="salon-invalide"`. Un `ALERTS_CHANNEL_ID` qui n'est pas un id Discord arrête le bot au démarrage.

---

## 2. Récupérer les ids Discord

1. Active le mode développeur : **Paramètres utilisateur**, **Avancés**, **Mode développeur**.
2. Ton id : clic droit sur ton nom (dans la liste des membres ou sur ton avatar), **Copier l'identifiant utilisateur**. C'est `OWNER_USER_ID` (17 à 20 chiffres).
3. Le salon : clic droit sur le salon de contact, **Copier l'identifiant du salon**. C'est `CONTACT_CHANNEL_ID`.
4. Le webhook du formulaire de contact : **Modifier le salon** (salon de contact), **Intégrations**, **Webhooks**, ouvre le webhook utilisé par le portfolio, **Copier l'URL du webhook**. L'URL a la forme :

   ```
   https://discord.com/api/webhooks/100000000000000003/xxxxxxxxxxxxxxxxxxxxxxxx
   ```

   L'id est le nombre juste après `/webhooks/` (ici `100000000000000003`). C'est `CONTACT_WEBHOOK_ID`. Ce qui suit est le **jeton du webhook** : quiconque l'a peut poster dans ton salon. Ne colle jamais l'URL entière ailleurs que dans un éditeur local, garde seulement l'id, puis vide le presse-papiers.

   Le bot ne relaie que les messages de ce webhook : ce qu'un autre membre ou un autre webhook écrit dans le salon n'est pas transféré.
5. Le serveur (pour `/pr` et `/today`) : clic droit sur l'icône du serveur, **Copier l'identifiant du serveur**. C'est `DISCORD_GUILD_ID`. Sans lui, `/pr` et `/today` ne sont pas enregistrées ; le reste fonctionne, briefing en DM compris.
6. Le salon d'alertes (étape 1.4) : clic droit sur le salon, **Copier l'identifiant du salon**. C'est `ALERTS_CHANNEL_ID`.

---

## 3. Jeton GitHub (modules GitHub, facultatif)

Un jeton dédié au bot, en lecture seule, qui expire. Il sert au récap du soir (avec la section « Sur tes dépôts »), aux alertes Dependabot, au contrôle de son expiration, aux alertes CI et PR, à `/pr` et au bilan des PR des agents.

1. GitHub, **Settings**, **Developer settings**, **Personal access tokens**, **Fine-grained tokens**, **Generate new token**.
2. **Token name** : par exemple `discord-assistant`. **Description** : « récap quotidien, lecture seule ».
3. **Expiration** : choisis une date (par exemple 90 jours). Le bot te prévient en DM 7 jours avant, la veille, puis une fois expiré ; si GitHub refuse le jeton (401), un DM part une fois par démarrage. Crée alors un nouveau jeton et remplace `GITHUB_TOKEN` (étape 7), puis `sudo systemctl restart discord-assistant`.
4. **Resource owner** : ton compte.
5. **Repository access** : **All repositories**, ou **Only select repositories** si tu veux limiter le récap à certains dépôts. (**Public repositories** suffit si le récap ne doit montrer que l'activité publique.)
6. **Permissions**, toutes en **Read-only**, aucune en écriture (le bot n'écrit jamais sur GitHub) :

   | Permission | Type | Pourquoi |
   |---|---|---|
   | Metadata | dépôt | obligatoire, ajoutée d'office par GitHub ; lister tes dépôts, leurs étoiles et leurs forks |
   | Contents | dépôt | comparer des commits (`/repos/{owner}/{repo}/compare/...`) |
   | Pull requests | dépôt | lire les pull requests et leurs relectures |
   | Checks | dépôt | lire l'état de la CI d'une PR (check runs) |
   | Commit statuses | dépôt | lire les statuts de commit d'une PR |
   | Actions | dépôt | lire les runs de CI de `main` (alertes CI) |
   | Dependabot alerts | dépôt | lire les alertes Dependabot ouvertes |
   | Events | compte | facultatif : seulement pour voir aussi tes événements privés |

   Sans **Dependabot alerts**, le module d'alertes se désactive au démarrage (code `permission-dependabot`) et le DM de santé le signale ; le reste fonctionne. Un dépôt dont les alertes Dependabot sont désactivées est simplement ignoré.

7. **Generate token**, copie-le dans ton gestionnaire de mots de passe. C'est `GITHUB_TOKEN`. Ton nom de compte GitHub est `GITHUB_USERNAME`.

Si le jeton fuit : **Fine-grained tokens**, ouvre-le, **Delete**, puis crée-en un autre.

---

## 4. Google Cloud : compte de service et agenda (récap agenda, facultatif)

Le bot lit l'agenda avec un compte de service, en lecture seule, sans écran de consentement ni expiration.

1. Ouvre <https://console.cloud.google.com/>, crée un projet (par exemple `discord-assistant`).
2. **API et services**, **Bibliothèque**, cherche **Google Calendar API**, **Activer**.
3. **IAM et administration**, **Comptes de service**, **Créer un compte de service**. Nom : `discord-assistant`. N'accorde **aucun rôle IAM** sur le projet (étapes facultatives : passe-les). Le compte n'a besoin d'aucun droit Google Cloud : il ne lit que l'agenda que tu lui partages à l'étape 6.
4. Ouvre le compte de service, onglet **Clés**, **Ajouter une clé**, **Créer une clé**, **JSON**. Le fichier se télécharge : c'est un secret. Ne le mets ni dans le dépôt, ni dans un nuage, ni en pièce jointe. Il ira sur le serveur à l'étape 7, hors du dépôt, dans `/etc/discord-assistant/google-sa.json`, en mode 640, propriétaire root, groupe `discord-assistant` (l'utilisateur du service) : lisible par le bot seul.
5. Note l'e-mail du compte de service, de la forme `discord-assistant@<projet>.iam.gserviceaccount.com`.
6. Google Agenda, **Paramètres**, choisis l'agenda à résumer, **Partager avec des personnes en particulier**, **Ajouter des personnes** : l'e-mail du compte de service, droit **Voir tous les détails des événements**. Pas plus : surtout pas **Apporter des modifications aux événements** ni **Apporter des modifications et gérer le partage**. Le bot n'a besoin que de lire.
7. Dans les mêmes paramètres, section **Intégrer l'agenda**, copie l'**ID de l'agenda**. C'est `GOOGLE_CALENDAR_ID`.
8. Conseillé : **Paramètres**, **Général**, **Paramètres des événements**, **Ajouter des invitations à mon agenda** : choisis **Uniquement si je connais l'expéditeur** (ou **Quand je réponds à l'invitation par e-mail**). Sinon, n'importe qui peut placer un événement dans ton agenda en t'envoyant une invitation, et son titre arrive dans ton récap du matin.

Si la clé fuit : onglet **Clés** du compte de service, supprime-la, crée-en une autre.

---

## 4 bis. Surveillance des sites (facultatif)

Le bot lit la liste des sites à surveiller sur la route de statut du portfolio, puis vérifie chacun toutes les 5 minutes. Il t'écrit quand un site est en panne deux contrôles de suite, puis quand il est rétabli.

`STATUS_URL` doit être exactement l'URL qui répond 200, en https, sans identifiants ni port. Pour le portfolio de l'auteur : `https://eadroma.dev/api/status`. **Pas `www.eadroma.dev`** : `www` répond par une redirection 307, et le bot ne suit aucune redirection. La liste des sites ne serait jamais lue : aucun site surveillé, et un DM « Liste des sites illisible » (`307`) après trois contrôles de suite. Vérifie depuis ton ordinateur :

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://eadroma.dev/api/status   # 200 attendu
```

Une URL invalide (http, identifiants, port) désactive le module, et le DM de santé du démarrage le signale.

### Historique dans Upstash (facultatif)

Avec la surveillance des sites, le bot peut écrire chaque contrôle dans une base Upstash Redis : par site et par jour UTC, le nombre de vérifications et de succès (`uptime:<site>:<jour>`, gardé 35 jours), et chaque panne finie (`outages:<site>`, 100 au plus). eadroma.dev en tire l'historique sur 30 jours. **Seul le propriétaire crée la base et pose les jetons ; aucun agent ne les manipule.**

1. Sur <https://console.upstash.com/>, crée une base **Redis** gratuite (région proche de la VM).
2. Onglet **REST API** de la base : copie l'URL REST (`https://…`) et le jeton REST **standard** (écriture), pas le jeton **read-only**.
3. Sur la VM, dans `/etc/discord-assistant/env` (étape 7) : `UPSTASH_REDIS_REST_URL` et `UPSTASH_REDIS_REST_TOKEN`. Le jeton en lecture seule va dans Vercel, pour eadroma-dev, jamais sur la VM.
4. `sudo systemctl restart discord-assistant`.

L'URL doit être en https, sans identifiants ni port : sinon le module est désactivé et le DM de santé signale `UPSTASH_REDIS_REST_URL`. Sans les deux variables, rien n'est écrit. Un échec d'écriture (Upstash indisponible, jeton refusé) est journalisé avec son code seulement (`historique de disponibilité non enregistré`, `code="401"` par exemple) : les alertes partent quand même, et le contrôle suivant écrit normalement. Ce contrôle-là et la panne qui finissait à ce contrôle manquent à l'historique.

Si le jeton fuit : console Upstash, **REST API**, **Reset** du jeton, puis remplace `UPSTASH_REDIS_REST_TOKEN`.

---

## 4 ter. Alertes CI et PR, `/pr` et bilan des agents (facultatif)

Tous les trois utilisent le jeton GitHub de l'étape 3.

- **Alertes CI et PR** : `ALERTS_CHANNEL_ID` (salon privé de l'étape 1.4) et `ALERTS_REPOS`, 1 à 10 dépôts `propriétaire/nom` séparés par des virgules (espaces, virgule finale et doublons ignorés). Chaque minute (`ALERTS_POLL_CRON`), le bot met à jour **un seul message par jour** (jour de `TZ`), un encadré de 5 alertes par page : « CI en échec » une fois par run en échec sur `main`, « CI verte » une fois par nouvelle tête de PR à CI verte sans changement demandé sur GitHub, et « CI rétablie » quand plus aucun workflow de `main` n'est rouge. Les boutons « ◀ Plus récentes » et « Plus anciennes ▶ » changent de page, pour `OWNER_USER_ID` seulement. Un message séparé, donc une notification, part seulement quand un workflow de `main` passe du vert au rouge, et le nomme : ses échecs suivants n'en envoient pas tant qu'il reste rouge, mais un autre workflow qui échoue ensuite envoie la sienne. Plusieurs workflows d'un même dépôt passés au rouge au même passage partagent une seule notification (trois noms, puis « + N »). Le lendemain, l'encadré garde son contenu et perd ses boutons. Le premier passage prend l'existant comme base, sans alerte.
- **`/pr`** : `DISCORD_GUILD_ID` (étape 2) et le scope `applications.commands` (étape 1.2). La commande liste tes PR ouvertes avec CI, relectures et ancienneté. Seul `OWNER_USER_ID` peut la lancer ; la réponse est éphémère (toi seul la vois).
- **Bilan des PR des agents** : chaque lundi à 9 h (`AGENTS_REPORT_CRON`), un DM sur les PR de la semaine précédente signées par un agent, reconnues au texte `AGENT_PR_MARKER` dans leur description (par défaut, la ligne d'attribution « Generated with [Claude Code] »). Vide, elle vaut la valeur par défaut ; une valeur posée de moins de 8 caractères arrête le bot au démarrage. N'importe qui peut recopier ce texte dans une PR publique : cela ne fausse que le bilan.
- **Briefing du matin et `/today`** : chaque jour à 9 h (`BRIEFING_CRON`, dans `TZ`), un DM avec le nombre de PR ouvertes et de brouillons, les contrôles de sites réussis depuis minuit, le nombre de messages de contact reçus depuis minuit (jamais leur contenu) et les événements du jour en cours ou à venir. Seules les sources configurées apparaissent ; une source en erreur affiche « données indisponibles » sans bloquer les autres. Il s'active dès que l'agenda, les modules GitHub, les sites ou le contact sont configurés, et ne remplace pas l'agenda de 7 h 30 ni le récap du soir. Avec `DISCORD_GUILD_ID`, `/today` donne le même briefing à jour, en éphémère, sans DM ; seul `OWNER_USER_ID` peut la lancer.

---

## 5. Oracle Cloud : la machine virtuelle

1. Crée un compte Oracle Cloud (Always Free), région **France South (Marseille)**.
2. **Compute**, **Instances**, **Create instance** :
   - **Image** : Canonical Ubuntu 24.04 (version **aarch64** pour l'A1).
   - **Shape** : **VM.Standard.A1.Flex** (Ampere, ARM), 1 OCPU et 6 Go suffisent largement.
   - **SSH keys** : colle ta clé publique (`~/.ssh/id_ed25519.pub`). N'utilise pas de mot de passe.
   - Réseau : le VCN par défaut. Garde l'adresse IP publique : elle sert seulement à SSH.
3. Si Oracle répond **Out of capacity** (fréquent pour l'A1 à Marseille) : réessaie plus tard, ou prends **VM.Standard.E2.1.Micro** (AMD, 1 Go, toujours gratuite) avec l'image Ubuntu 24.04 **x86_64**. 1 Go suffit au bot ; ajoute seulement un peu de swap pour la compilation (étape 6.1).
4. **Aucun port entrant à part SSH (22)**. Le bot n'ouvre aucun port : il se connecte vers Discord, GitHub et Google. Vérifie dans **Networking**, **Virtual cloud networks**, ton VCN, **Security Lists** : une seule règle d'entrée, TCP 22. N'en ajoute pas, et restreins sa source à ton adresse IP (`<ton-ip>/32`) plutôt que `0.0.0.0/0`.

---

## 6. Préparer le serveur

Connecte-toi : `ssh ubuntu@<ip-du-serveur>`. Les commandes ci-dessous se lancent en tant que `ubuntu` (l'utilisateur d'administration créé par Oracle), avec `sudo` quand il le faut.

### 6.1 Système
```sh
sudo apt-get update && sudo apt-get -y upgrade
sudo apt-get install -y git unattended-upgrades
```

SSH : connexion par clé uniquement, jamais en root. Vérifie que la commande suivante affiche `passwordauthentication no` et `permitrootlogin no` (sinon, corrige dans `/etc/ssh/sshd_config.d/`, puis `sudo systemctl reload ssh`) :
```sh
sudo sshd -T | grep -Ei '^(passwordauthentication|permitrootlogin) '
```
En option : `sudo apt-get install -y fail2ban` (sa configuration par défaut protège déjà SSH).

Sur E2.1.Micro seulement (1 Go de mémoire), ajoute 1 Go de swap pour `npm ci` et la compilation :
```sh
sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

### 6.2 Node.js 22
Depuis le dépôt NodeSource (installe `/usr/bin/node`, le chemin attendu par le service) :
```sh
curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
less /tmp/nodesource_setup.sh      # relis-le avant de le lancer
sudo bash /tmp/nodesource_setup.sh
sudo apt-get install -y nodejs
node -v                            # v22.x
```

### 6.3 Utilisateur du service
Un utilisateur système dédié, sans shell, sans dossier personnel, sans `sudo` :
```sh
sudo useradd --system --user-group --no-create-home --home-dir /nonexistent \
  --shell /usr/sbin/nologin discord-assistant
```

### 6.4 Déployer le code
Le code appartient à `ubuntu`, pas à `discord-assistant` : le service peut le lire, pas le modifier.
```sh
sudo install -d -o ubuntu -g ubuntu -m 755 /opt/discord-assistant
```

Le dépôt est public : clone-le en https, sans clé ni jeton.
```sh
git clone https://github.com/<compte>/discord-assistant.git /opt/discord-assistant
```

Seulement si tu déploies depuis un fork **privé** : clone-le plutôt avec une clé de déploiement en lecture seule.
```sh
ssh-keygen -t ed25519 -N '' -C discord-assistant-deploy -f ~/.ssh/discord-assistant-deploy
cat ~/.ssh/discord-assistant-deploy.pub
```
Sur GitHub : dépôt, **Settings**, **Deploy keys**, **Add deploy key**, colle la clé publique, **laisse « Allow write access » décoché**. Puis :
```sh
cat >> ~/.ssh/config <<'EOF'
Host github-discord-assistant
  HostName github.com
  User git
  IdentityFile ~/.ssh/discord-assistant-deploy
  IdentitiesOnly yes
EOF
git clone github-discord-assistant:<compte>/discord-assistant.git /opt/discord-assistant
```

Puis compile :
```sh
cd /opt/discord-assistant
npm ci --ignore-scripts --no-audit --no-fund   # aucun script d'installation des dépendances
npm run build
```

---

## 7. Secrets : `/etc/discord-assistant/env` et `google-sa.json`

Le dossier appartient à root, lisible par le groupe du service. `env` est en `root:root` 600 : c'est systemd, en root, qui le lit avant de lancer le bot. `google-sa.json` est en `root:discord-assistant` 640 : le bot peut le lire, pas le modifier.

```sh
sudo install -d -m 750 -o root -g discord-assistant /etc/discord-assistant
sudo install -m 600 -o root -g root /dev/null /etc/discord-assistant/env
sudoedit /etc/discord-assistant/env
```

Contenu (une variable par ligne, `NOM=valeur`, sans `export` ni espaces autour de `=` ; la liste à jour est dans `.env.example`) :

```sh
# Obligatoires
DISCORD_TOKEN=remplacer-par-le-jeton-du-bot
OWNER_USER_ID=100000000000000001

# Commandes /pr et /today (vide = pas de commande)
DISCORD_GUILD_ID=100000000000000004

# Général
TZ=Europe/Paris
STATE_DIR=/var/lib/discord-assistant

# Module contact (vide = désactivé)
CONTACT_CHANNEL_ID=100000000000000002
CONTACT_WEBHOOK_ID=100000000000000003

# Modules GitHub : récap, alertes Dependabot, expiration du jeton, bilan des agents (vide = désactivés)
GITHUB_USERNAME=<compte>
GITHUB_TOKEN=remplacer-par-le-jeton-github
# Un seul récap par jour, sinon le bilan de la semaine compte deux fois commits et étoiles
GITHUB_RECAP_CRON=0 21 * * *
DEPENDABOT_CRON=0 9 * * *
HEALTH_CRON=0 9 * * *
AGENTS_REPORT_CRON=0 9 * * 1
# AGENT_PR_MARKER=Generated with [Claude Code]

# Alertes CI et PR (vide = désactivées ; demande aussi GITHUB_*) : salon PRIVÉ uniquement
ALERTS_CHANNEL_ID=100000000000000006
ALERTS_REPOS=<compte>/<depot-a>,<compte>/<depot-b>
ALERTS_POLL_CRON=* * * * *

# Module agenda (vide = désactivé)
GOOGLE_CALENDAR_ID=<id-de-l-agenda>
GOOGLE_APPLICATION_CREDENTIALS=/etc/discord-assistant/google-sa.json
AGENDA_CRON=30 7 * * *

# Surveillance des sites (vide = désactivé) : exactement l'URL qui répond 200, sans www
STATUS_URL=https://eadroma.dev/api/status
SITES_CRON=*/5 * * * *

# Historique Upstash (vide = désactivé) : jeton d'écriture, posé par le propriétaire seulement
UPSTASH_REDIS_REST_URL=https://<base>.upstash.io
UPSTASH_REDIS_REST_TOKEN=remplacer-par-le-jeton-upstash

# Bilan de la semaine (actif avec le module contact, les modules GitHub ou les sites)
WEEKLY_CRON=0 20 * * 0
# Briefing du matin en DM (actif avec l'agenda, les modules GitHub, les sites ou le contact)
BRIEFING_CRON=0 9 * * *

# Incidents GitHub, Discord et Vercel (toujours actif)
INCIDENTS_CRON=*/15 * * * *
```

Clé Google : depuis **ton ordinateur**, envoie le fichier dans le dossier de `ubuntu`, installe-le, puis supprime la copie :
```sh
# sur ton ordinateur
scp ~/Téléchargements/<projet>-xxxxxxxx.json ubuntu@<ip-du-serveur>:google-sa.json
# sur le serveur
sudo install -m 640 -o root -g discord-assistant ~/google-sa.json /etc/discord-assistant/google-sa.json
rm ~/google-sa.json
```
Supprime aussi le fichier téléchargé sur ton ordinateur (ou range-le dans ton gestionnaire de mots de passe).

Vérifie :
```sh
sudo ls -la /etc/discord-assistant
# drwxr-x--- root              discord-assistant  .
# -rw------- root              root               env
# -rw-r----- root              discord-assistant  google-sa.json
```

---

## 8. Activer le service et lire les journaux

### 8.1 Limiter la taille du journal
Les journaux restent dans journald. Pour qu'ils ne remplissent pas le disque :
```sh
sudo install -d /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=200M\n' | sudo tee /etc/systemd/journald.conf.d/discord-assistant.conf
sudo systemctl restart systemd-journald
```

### 8.2 Installer et démarrer
```sh
sudo install -m 644 /opt/discord-assistant/deploy/discord-assistant.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now discord-assistant
systemctl status discord-assistant
```

Le service tourne sous `discord-assistant`, sans droits root. Il ne peut écrire que dans `/var/lib/discord-assistant` (créé par systemd, mode 700), redémarre seul après un arrêt, et démarre au boot. L'attente avant de redémarrer passe de 10 secondes à 15 minutes au fil des échecs consécutifs (`RestartSteps`, `RestartMaxDelaySec`) : un bot qui plante en boucle ne se reconnecte pas toutes les 10 secondes, car Discord réinitialise le jeton au-delà de 1 000 connexions par 24 heures. `systemd-analyze security discord-assistant` affiche son niveau de confinement.

### 8.3 Lire les journaux
```sh
journalctl -u discord-assistant -f            # en direct
journalctl -u discord-assistant -n 100        # les 100 dernières lignes
journalctl -u discord-assistant --since today
```

Au démarrage, le journal indique les modules actifs ou désactivés (avec les variables manquantes), puis la connexion. Il ne contient jamais le contenu des messages ni les secrets.

Teste : envoie un message par le formulaire du portfolio, il doit arriver en message privé en quelques secondes. Redémarre la machine (`sudo reboot`) une fois pour vérifier que le bot repart seul.

---

## Mettre à jour

```sh
/opt/discord-assistant/deploy/update.sh
```

En tant que `ubuntu` (pas root). Le script fait `git pull --ff-only`, `npm ci --ignore-scripts`, `npm run build`, redémarre le service, puis vérifie au bout de 15 secondes qu'il est actif et que systemd ne l'a pas relancé entre-temps. Si une étape échoue, il revient au commit d'avant (`git reset --hard`), réinstalle et recompile cette version, redémarre le service s'il l'avait déjà redémarré et refait le contrôle des 15 secondes sur cette version, affiche `ÉCHEC` et sort avec un code non nul. Il termine par `reste sur <commit>` si le retour arrière a réussi, sinon par `le retour arrière a échoué aussi` (voir Dépannage). Il refuse de partir si des fichiers suivis ont été modifiés dans `/opt/discord-assistant`. Si l'unité systemd a changé, réinstalle-la (étape 8.2, `install` puis `daemon-reload`) avant de relancer le service.

Après une modification de `/etc/discord-assistant/env` : `sudo systemctl restart discord-assistant`.

## Dépannage

| Symptôme | Cause probable |
|---|---|
| `Variable d'environnement manquante : …` puis redémarrages en boucle | variable obligatoire absente de `/etc/discord-assistant/env` |
| `module désactivé : configuration incomplète` | une variable du module est vide (le journal la nomme) |
| Le DM n'arrive pas | le bot ne partage pas de serveur avec toi, ou tes messages privés sont fermés aux membres du serveur (étape 1.2) |
| Message transféré vide | Message Content Intent non activé (étape 1.1) |
| Oracle : « Out of capacity » à la création de l'instance A1 | capacité ARM épuisée dans la région : réessaie plus tard, ou prends VM.Standard.E2.1.Micro (étape 5) |
| Google : la création de la clé JSON est refusée (« Service account key creation is disabled ») | une organisation Google Cloud applique la règle `iam.disableServiceAccountKeyCreation` : crée le projet sans organisation (compte personnel), ou demande à l'administrateur une exception pour ce projet |
| Rien n'est transféré | mauvais `CONTACT_CHANNEL_ID` ou `CONTACT_WEBHOOK_ID`, ou le bot ne voit pas le salon (étape 1.3) |
| Récap GitHub en erreur 401, ou DM « Jeton GitHub du bot refusé (401) » | jeton GitHub expiré ou supprimé (étape 3) |
| DM de santé : `dependabot-alerts` : échec du démarrage (`permission-dependabot`) | le jeton n'a pas la permission **Dependabot alerts** en lecture (étape 3) |
| DM de santé : `sites` : configuration invalide (`STATUS_URL`) | `STATUS_URL` invalide (pas https, identifiants ou port) (étape 4 bis) |
| Journal : `historique de disponibilité non enregistré` avec `code="401"` | jeton Upstash refusé : jeton read-only, ou jeton réinitialisé (étape 4 bis) |
| DM « Liste des sites illisible » avec le code `307` | `STATUS_URL` pointe sur `www.` ou sur une URL qui redirige : la liste des sites n'est jamais lue (étape 4 bis) |
| `/pr` ou `/today` n'apparaît pas dans Discord | `DISCORD_GUILD_ID` vide ou d'un autre serveur, ou bot invité sans le scope `applications.commands` (étapes 1.2 et 2) ; le journal indique `pending-prs` désactivé si l'id manque |
| `/pr` répond « Commande réservée » | la commande a été lancée par un autre compte que `OWNER_USER_ID` |
| Journal : `échec de l'envoi dans le salon d'alertes` avec `code="salon-invalide"` | salon d'alertes introuvable, ou le bot n'y a pas **Voir le salon**, **Envoyer des messages** et **Intégrer des liens** (étape 1.4) |
| DM de santé : `ci-pr-alerts` : salon d'alertes public | `@everyone` peut voir le salon : rends-le privé, puis redémarre le service (étape 1.4) |
| DM de santé : `ci-pr-alerts` : permissions du salon d'alertes illisibles | mauvais `ALERTS_CHANNEL_ID`, bot sans **Voir le salon**, ou erreur de Discord au démarrage : corrige, puis redémarre le service (étape 1.4) |
| DM de santé : `alerts` : configuration incomplète, manque `GITHUB_TOKEN` | les alertes demandent aussi `GITHUB_USERNAME` et `GITHUB_TOKEN` (étape 3) |
| `ConfigError [ALERTS_REPOS]` au démarrage | `ALERTS_REPOS` vide, plus de 10 dépôts, ou un élément qui n'est pas `propriétaire/nom` |
| `ConfigError [AGENT_PR_MARKER]` au démarrage | `AGENT_PR_MARKER` de 1 à 7 caractères : allonge-le, ou retire la ligne pour garder la valeur par défaut |
| `ConfigError [TZ]` au démarrage | `TZ` n'est pas un fuseau IANA (`Europe/Paris`, `UTC`…) |
| Récap agenda en erreur 404 | agenda pas partagé avec le compte de service, ou mauvais `GOOGLE_CALENDAR_ID` (étape 4) |
| DM de santé : État du bot gardé en mémoire (`EACCES`, `EROFS`…) | `STATE_DIR` ne pointe pas sur `/var/lib/discord-assistant`, le seul dossier inscriptible |
| `update.sh` : `le retour arrière a échoué aussi (git reset, npm ci ou build)` | `npm ci` ou le build échoue durablement (réseau, disque plein) : ne redémarre pas le service, corrige la cause, puis relance `update.sh` |
| `update.sh` : `le retour arrière a échoué aussi : … ne tient pas non plus` | l'ancienne version plante aussi, donc la cause n'est pas le code : lis `journalctl -u discord-assistant -n 50` (souvent `/etc/discord-assistant/env` ou Discord) |

## Limites connues

- **Un seul récap GitHub par jour** (`GITHUB_RECAP_CRON`) : avec deux, le bilan de la semaine compte deux fois les commits et les étoiles du jour.
- Un message de contact peut être compté deux fois si l'écriture de `state.json` échoue : il est relayé et compté de nouveau au redémarrage suivant.
- Un message de contact rattrapé après une longue coupure compte le jour où il a été posté : si le bilan de cette semaine est déjà parti, il n'apparaît dans aucun bilan.
- Si la section « Sur tes dépôts » échoue, ce jour compte 0 étoile.
- Une `STATUS_URL` qui répond 307 (`www.` par exemple) n'est jamais lue : aucun site surveillé, aucun DM, seulement `code="307"` au journal (étape 4 bis).

## En cas de fuite d'un secret
Révoque-le d'abord, remplace-le ensuite dans `/etc/discord-assistant/env`, puis `sudo systemctl restart discord-assistant` :
- jeton Discord : portail, onglet **Bot**, **Reset Token** ;
- URL du webhook : supprime le webhook et crée-en un autre (son id change : mets à jour `CONTACT_WEBHOOK_ID` et le portfolio) ;
- jeton GitHub : supprime-le (étape 3) ;
- jeton Upstash : **Reset** dans la console Upstash (étape 4 bis) ;
- clé Google : supprime-la dans la console (étape 4).
