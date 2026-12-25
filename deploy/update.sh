#!/usr/bin/env bash
# Met à jour le bot sur le serveur : récupère main, réinstalle, recompile, redémarre.
# À lancer par l'utilisateur d'administration propriétaire de /opt/discord-assistant
# (pas root, pas discord-assistant) :
#   /opt/discord-assistant/deploy/update.sh
# S'arrête à la première erreur : le service garde alors l'ancienne version de dist/.
set -euo pipefail

readonly SERVICE=discord-assistant

if [[ ${EUID} -eq 0 ]]; then
  echo "update.sh : ne pas lancer en root (npm ci exécuterait les scripts des dépendances en root)." >&2
  exit 1
fi

# Dossier du dépôt = parent du dossier de ce script, quel que soit le dossier courant.
cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.."

echo "==> git pull --ff-only"
git pull --ff-only

echo "==> npm ci"
npm ci --no-audit --no-fund

echo "==> npm run build"
npm run build

echo "==> redémarrage de ${SERVICE}"
sudo systemctl restart "${SERVICE}"

# Laisse au bot le temps de démarrer (ou d'échouer), puis vérifie qu'il tourne toujours.
sleep 5
if ! systemctl is-active --quiet "${SERVICE}"; then
  echo "update.sh : ${SERVICE} ne tourne pas. Journaux : journalctl -u ${SERVICE} -n 50" >&2
  exit 1
fi
echo "==> ${SERVICE} actif ($(git rev-parse --short HEAD))"
