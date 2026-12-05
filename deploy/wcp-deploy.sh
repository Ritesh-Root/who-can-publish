#!/usr/bin/env bash
# Installed root-owned (mode 755) as /usr/local/sbin/wcp-deploy. The deploy user may run only this,
# through sudo, with no arguments. It publishes what the dev machine staged in /home/deploy/stage,
# after the deploy user ran check-lockfile.mjs and `npm ci --ignore-scripts` there.
#
# The stage directory belongs to the deploy user, so root never opens a path under it: the deploy user
# (runuser) packs it into a tar stream, root unpacks that stream into a fresh private directory and
# works only on that copy. This script never runs npm or node.
set -euo pipefail
umask 022
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

[ "$#" -eq 0 ] || { echo "usage: wcp-deploy (no arguments)" >&2; exit 2; }

STAGE=/home/deploy/stage
APP=/opt/who-can-publish

work="$(mktemp -d /var/tmp/wcp-deploy.XXXXXX)" # root-owned, mode 0700
trap 'rm -rf "$work"' EXIT
tree="$work/tree"
mkdir "$tree"

# node_modules/.bin is only symlinks the server does not need; leaving it out keeps the archive link-free.
runuser -u deploy -- tar -C "$STAGE" --exclude=node_modules/.bin -cf - \
  dist web db node_modules package.json package-lock.json > "$work/stage.tar"

# Reject anything but regular files and directories before extracting (symlink, hard link, device, fifo).
tar -tvf "$work/stage.tar" | awk 'substr($0, 1, 1) != "-" && substr($0, 1, 1) != "d" { bad = 1 } END { exit bad }' ||
  { echo "staged tree holds links or special files" >&2; exit 1; }

# Extraction is safe against a hostile archive: the target is a fresh empty directory, GNU tar strips
# leading / and skips .. members, and the check above leaves no link to extract through.
tar -C "$tree" -xf "$work/stage.tar" --no-same-owner --no-same-permissions
# Belt and braces: nothing but files and directories survives, whatever the archive held.
find "$tree" ! -type f ! -type d -delete

for f in dist/src/server/main.js web/index.html node_modules/pg/package.json package.json package-lock.json; do
  [ -f "$tree/$f" ] || { echo "staged tree lacks $f" >&2; exit 1; }
done

install -d -m 755 -o root -g root "$APP"
for d in dist web db node_modules; do
  rsync -rt --delete --chmod=D755,F644 --chown=root:root "$tree/$d/" "$APP/$d/"
done
for f in package.json package-lock.json; do
  install -m 644 -o root -g root "$tree/$f" "$APP/$f"
done

systemctl restart who-can-publish
sleep 2
systemctl is-active --quiet who-can-publish || { echo "who-can-publish is not active; see journalctl -u who-can-publish" >&2; exit 1; }
echo "deployed"
