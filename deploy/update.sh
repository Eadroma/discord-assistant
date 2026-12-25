#!/usr/bin/env bash
# Met à jour le bot sur le serveur : récupère main, réinstalle, recompile, redémarre, vérifie.
# À lancer par l'utilisateur d'administration propriétaire de /opt/discord-assistant
# (pas root, pas discord-assistant) :
#   /opt/discord-assistant/deploy/update.sh
#
# En cas d'échec à n'importe quelle étape (pull, npm ci, build, redémarrage, ou service qui ne
# tient pas 15 s), le script revient au commit d'avant (git reset --hard), réinstalle et
# recompile cette version, redémarre le service s'il l'avait déjà redémarré, puis sort avec
# un code non nul. Il refuse de partir si des fichiers suivis sont modifiés (le reset les effacerait).
# Un build en échec n'écrit rien dans dist/ (noEmitOnError dans tsconfig.build.json).
set -Eeuo pipefail

readonly SERVICE=discord-assistant
readonly SETTLE_SECONDS=15

if [[ ${EUID} -eq 0 ]]; then
  echo "update.sh : ne pas lancer en root." >&2
  exit 1
fi

# Dossier du dépôt = parent du dossier de ce script, quel que soit le dossier courant.
cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.."

# Le retour arrière fait git reset --hard : refuser de partir si des fichiers suivis sont modifiés.
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "update.sh : des fichiers suivis sont modifiés dans $(pwd), rien n'est fait." >&2
  exit 1
fi

old=$(git rev-parse HEAD)
restarted=0

install_and_build() {
  # --ignore-scripts : aucun script d'installation des dépendances n'est exécuté.
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
}

rollback() {
  local reason=$1
  trap - ERR
  set +e
  echo "update.sh : ÉCHEC (${reason}). Retour à ${old:0:7}." >&2
  if git reset --hard "${old}" && install_and_build; then
    if ((restarted)); then
      sudo systemctl restart "${SERVICE}"
    fi
    echo "update.sh : mise à jour annulée, ${SERVICE} reste sur ${old:0:7}." >&2
  else
    echo "update.sh : le retour arrière a échoué aussi. Vérifie à la main : journalctl -u ${SERVICE} -n 50" >&2
  fi
  exit 1
}
# Dans un sous-shell ($(...)), on sort seulement : le shell principal échoue à son tour et fait le retour.
trap '[[ ${BASHPID} -eq $$ ]] || exit 1; rollback "commande en échec, ligne ${LINENO}"' ERR

echo "==> git pull --ff-only"
git pull --ff-only

echo "==> npm ci et npm run build"
install_and_build

echo "==> redémarrage de ${SERVICE}"
sudo systemctl restart "${SERVICE}"
restarted=1
# Un redémarrage manuel remet NRestarts à 0 : on relève donc le compteur juste après.
restarts=$(systemctl show -p NRestarts --value "${SERVICE}")

# Laisse au bot le temps de se connecter (ou de planter), puis vérifie qu'il tourne toujours
# et que systemd ne l'a pas relancé entre-temps.
sleep "${SETTLE_SECONDS}"
if ! systemctl is-active --quiet "${SERVICE}"; then
  rollback "${SERVICE} n'est pas actif après ${SETTLE_SECONDS} s"
fi
if [[ "$(systemctl show -p NRestarts --value "${SERVICE}")" != "${restarts}" ]]; then
  rollback "${SERVICE} a redémarré tout seul pendant ${SETTLE_SECONDS} s"
fi

trap - ERR
echo "==> ${SERVICE} actif ($(git rev-parse --short HEAD))"
