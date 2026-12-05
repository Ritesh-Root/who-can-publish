#!/usr/bin/env bash
# Installed root-owned (mode 755) as /usr/local/sbin/wcp-deploy. The deploy user may run only this,
# through sudo, with no arguments. It publishes what the dev machine staged in /home/deploy/stage.
# Staged files come from the deploy user, so symlinks are refused and ownership and modes are reset here.
set -euo pipefail
umask 022
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

[ "$#" -eq 0 ] || { echo "usage: wcp-deploy (no arguments)" >&2; exit 2; }

STAGE=/home/deploy/stage
APP=/opt/who-can-publish

for d in dist web db; do
  [ -d "$STAGE/$d" ] && [ ! -L "$STAGE/$d" ] || { echo "missing or invalid $STAGE/$d" >&2; exit 1; }
done
for f in package.json package-lock.json; do
  [ -f "$STAGE/$f" ] && [ ! -L "$STAGE/$f" ] || { echo "missing or invalid $STAGE/$f" >&2; exit 1; }
done

install -d -m 755 -o root -g root "$APP"
for d in dist web db; do
  # Without --links, rsync skips symlinks inside the staged tree.
  rsync -rt --delete --chmod=D755,F644 --chown=root:root "$STAGE/$d/" "$APP/$d/"
done
for f in package.json package-lock.json; do
  install -m 644 -o root -g root "$STAGE/$f" "$APP/$f"
done

# The server needs pg, a devDependency, so no --omit=dev. Install scripts stay off.
(cd "$APP" && npm ci --ignore-scripts --no-audit --no-fund)

systemctl restart who-can-publish
sleep 2
systemctl is-active --quiet who-can-publish || { echo "who-can-publish is not active; see journalctl -u who-can-publish" >&2; exit 1; }
echo "deployed"
