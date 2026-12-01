#!/usr/bin/env bash
set -euo pipefail
umask 027
[[ "$EUID" == 0 ]] || { echo 'Run with sudo.' >&2; exit 1; }
exec 9>/run/lock/salah-time-deploy.lock
flock -n 9 || { echo 'Another deployment is running.' >&2; exit 1; }
branch="${1:-main}"
mode="${2:-remote}"
[[ "$mode" == remote || "$mode" == --local ]] || exit 1
git check-ref-format --branch "$branch" >/dev/null
repo=/opt/nodeapp/repo
git_repo() { runuser -u ubuntu -- git -C "$repo" "$@"; }
[[ -z "$(git_repo status --porcelain)" ]] || { echo 'Repository has local changes; commit or stash them first.' >&2; exit 1; }
if [[ "$mode" == --local ]]; then
  git_repo switch "$branch"
else
  git_repo fetch --prune origin
  git_repo rev-parse --verify "refs/remotes/origin/$branch^{commit}" >/dev/null
  if git_repo show-ref --verify --quiet "refs/heads/$branch"; then
    git_repo switch "$branch"
    git_repo merge --ff-only "refs/remotes/origin/$branch"
  else
    git_repo switch --track -c "$branch" "origin/$branch"
  fi
fi
commit="$(git_repo rev-parse --short=12 HEAD)"
release="$(mktemp -d "/opt/nodeapp/releases/$(date -u +%Y%m%dT%H%M%SZ)-$commit.XXXXXX")"
git_repo archive HEAD | tar -x -C "$release"
chown -R nodeapp:nodeapp "$release"
chmod 0750 "$release"
runuser -u nodeapp -- env npm_config_cache=/opt/nodeapp/npm-cache \
  /usr/local/bin/npm ci --omit=dev --prefix "$release"
test -f "$release/ecosystem.config.cjs"
for migration in "$release"/sql/*.sql; do
  mysql < "$migration"
done
chown -R root:nodeapp "$release"
chmod -R g+rX,g-w,o-rwx "$release"
previous="$(readlink -f /opt/nodeapp/current)"
systemctl disable --now nodeapp.service
if [[ ! -L /opt/nodeapp/current ]]; then
  previous="/opt/nodeapp/releases/legacy-$(date -u +%Y%m%dT%H%M%SZ)"
  if [[ ! -f /opt/nodeapp/current/ecosystem.config.cjs ]]; then
    install -o root -g nodeapp -m 0644 "$release/ecosystem.config.cjs" /opt/nodeapp/current/ecosystem.config.cjs
  fi
  mv /opt/nodeapp/current "$previous"
fi
activate() {
  ln -s "$1" /opt/nodeapp/current.next &&
    mv -Tf /opt/nodeapp/current.next /opt/nodeapp/current &&
    systemctl restart pm2-nodeapp
}
if activate "$release"; then
for attempt in {1..20}; do
  if curl -fsS http://127.0.0.1:3000/health >/dev/null; then
    printf 'Deployed branch %s at commit %s\n' "$branch" "$commit"
    exit 0
  fi
  sleep 1
done
fi
echo 'Health check failed; restoring previous application release.' >&2
activate "$previous"
exit 1
