# Deploying who-can-publish on a Vultr VM

The app runs as a systemd service on 127.0.0.1:8787. nginx terminates TLS and proxies to it. The only outbound traffic is to the Tiger Cloud database and `https://registry.npmjs.org`.

Placeholders: `__VM_IP__` (the VM's IPv4), `__HOST__` (`<ip-with-dashes>.sslip.io`; the IP 203.0.113.7 becomes `203-0-113-7.sslip.io`), `__OWNER_IP__` (your own public IP), `__OWNER_EMAIL__` (the Let's Encrypt contact). Every SSH session and every local shell starts fresh, so each code block that uses them begins with its own `export` line. Fill in the real values in that line.

Commands marked "dev" run on your machine from the repo root. Commands marked "root" run in a root SSH session on the server. The deploy user is in the `sudo` group, so its sudo needs a password that only you set and type; the one exception is `/usr/local/sbin/wcp-deploy`, which runs without a password and nothing else. After step 7 closes root login, every command that needs root runs as the deploy user with `sudo`.

## 1. Create the VM and the Vultr firewall

1. Create a Cloud Compute instance: Ubuntu 24.04 LTS x64, the 1 GB plan, IPv4 enabled, your SSH key added. The cheaper 512 MB plan is IPv6-only on Vultr, and the sslip.io certificate needs IPv4, so do not use it. On a smaller VM lower `--max-old-space-size` and `MemoryMax` in the unit file.
2. Create a firewall group with exactly these inbound rules and attach it to the instance. Everything else is dropped.
   - SSH, TCP 22, source `__OWNER_IP__/32`
   - HTTP, TCP 80, sources `0.0.0.0/0` and `::/0`
   - HTTPS, TCP 443, sources `0.0.0.0/0` and `::/0`

## 2. Provisioning as root

Provisioning runs as root, in one session, before root login is switched off at the end of step 7.

Dev. Before the first connection, open the instance's web console in Vultr and run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. Accept the host key in `ssh` only if its fingerprint matches. Then copy the config files over:

```
export VM_IP=__VM_IP__
ssh root@$VM_IP true && scp -r deploy root@$VM_IP:/root/
```

Root (`ssh root@$VM_IP`). Reset ufw first: Vultr images may already allow 22/tcp from anywhere, and the reset removes that. The block runs in its own `bash`, so a failed guard or command ends the block and never closes your root session. It stops, and `ufw --force enable` never runs, if `OWNER_IP` is empty or still the `__OWNER_IP__` placeholder, or if the SSH allow rule fails.

```
export VM_IP=__VM_IP__ HOST=__HOST__ OWNER_IP=__OWNER_IP__
bash <<'EOF'
set -euo pipefail
case "$OWNER_IP" in ""|__*) echo "OWNER_IP is empty or still a placeholder" >&2; exit 1 ;; esac
DEBIAN_FRONTEND=noninteractive apt-get update </dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y nginx certbot rsync gnupg ufw </dev/null
ufw --force reset
ufw default deny incoming
ufw default allow outgoing
ufw allow from "$OWNER_IP" to any port 22 proto tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
ufw status verbose
EOF
```

Check that `ufw status` lists 22/tcp only for the owner address.

Create the deploy user, its staging directory, the lockfile check and the sudo rules:

```
adduser --disabled-password --gecos "" deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
install -m 600 -o deploy -g deploy /root/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
install -d -m 755 -o deploy -g deploy /home/deploy/stage
install -m 755 -o root -g root /root/deploy/wcp-deploy.sh /usr/local/sbin/wcp-deploy
install -d -m 755 -o root -g root /usr/local/lib/wcp
install -m 644 -o root -g root /root/deploy/check-lockfile.mjs /usr/local/lib/wcp/check-lockfile.mjs
usermod -aG sudo deploy
echo 'deploy ALL=(root) NOPASSWD: /usr/local/sbin/wcp-deploy' > /etc/sudoers.d/wcp-deploy
chmod 440 /etc/sudoers.d/wcp-deploy
visudo -cf /etc/sudoers.d/wcp-deploy
passwd deploy
```

`usermod -aG sudo deploy` gives the deploy user sudo with a password, and `passwd deploy` sets it. You, the owner, type it at that prompt; choose one and keep it to yourself. No agent or script types it. Later steps that need root (config changes, logs, the Node patch) ask for it. Only `wcp-deploy` is passwordless, because the sudoers drop-in above comes after the `sudo` group rule and wins for that one command.

Harden SSH. The `00-` prefix makes this file win over cloud-init's drop-in. Root stays allowed until step 7.

```
cat > /etc/ssh/sshd_config.d/00-hardening.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
AllowUsers deploy root
CONF
sshd -t && systemctl restart ssh
sshd -T | grep -Ei 'password|kbd|permitroot|allowusers|authenticationmethods'
```

The output must show `passwordauthentication no`, `kbdinteractiveauthentication no`, `authenticationmethods publickey` and one `allowusers` line per user, `allowusers deploy` and `allowusers root`. From a second terminal, confirm `ssh deploy@$VM_IP` works before you go on.

## 3. Install Node 24

Root. The version and checksums come from https://nodejs.org/dist/index.json (Node 24 LTS "Krypton") and the files in https://nodejs.org/dist/v24.23.0/. The block picks the x64 or arm64 tarball from `uname -m`, checks the tarball against `SHASUMS256.txt`, and checks `SHASUMS256.txt` against the Node release signing keys (fingerprints from the "Release keys" section of the Node.js README at https://github.com/nodejs/node). It stops at the first failure, and the tarball is extracted only after both checks pass.

```
bash <<'EOF'
set -euo pipefail
V=v24.23.0
case "$(uname -m)" in x86_64) A=x64 ;; aarch64) A=arm64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac
T="node-$V-linux-$A.tar.xz"
NODE_SIGNERS="5BE8A3F6C8A5C01D106C0AD820B1A390B168D356 DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7 CC68F5A3106FF448322E48ED27F5E38D5B0A215F 890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4 C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C 108F52B48DB57BB0CC439B2997B01419BD92F80A 655F3B5C1FB3FA8D1A0CA6BDE4A7D232B936D2FD A363A499291CBBC940DD62E41F10027AF002F8B0"
cd "$(mktemp -d)"
export GNUPGHOME="$PWD/gnupg"; mkdir -m 700 "$GNUPGHOME"
curl -fsSLO "https://nodejs.org/dist/$V/$T"
curl -fsSLO "https://nodejs.org/dist/$V/SHASUMS256.txt"
curl -fsSLO "https://nodejs.org/dist/$V/SHASUMS256.txt.sig"
for fp in $NODE_SIGNERS; do gpg --batch --keyserver hkps://keys.openpgp.org --recv-keys "$fp"; done
gpg --batch --status-fd 1 --verify SHASUMS256.txt.sig SHASUMS256.txt | awk '$2=="VALIDSIG"{print $NF}' | grep -xFf <(printf '%s\n' $NODE_SIGNERS) >/dev/null
grep " $T\$" SHASUMS256.txt | sha256sum -c -
tar -xJf "$T" -C /usr/local --strip-components=1 --no-same-owner
/usr/local/bin/node --version
EOF
```

The `sha256sum` line must print `node-v24.23.0-linux-x64.tar.xz: OK` (or the arm64 name) and the last line must print `v24.23.0`. If `gpg --recv-keys` cannot fetch a key, import the project's keyring instead: download `https://github.com/nodejs/release-keys/raw/refs/heads/main/gpg-only-active-keys/pubring.kbx` and use it as `GNUPGHOME/pubring.kbx`. Do not skip the signature check.

Patching: check https://nodejs.org/en/blog/vulnerability monthly for Node 24.x security releases. When one lands, change `V` in this block to the new version, run it again, then run `sudo systemctl restart who-can-publish`. Run the block as the deploy user with `sudo bash <<'EOF'` in place of `bash <<'EOF'` (sudo asks for the deploy password). Update `v24.23.0` in this file too.

## 4. Tiger Cloud: allow list and schema

1. In the Tiger console, add `__VM_IP__` and your dev machine's public IP to the service's IP allow list.
2. Apply the schema once from the dev machine, never from the VM. Put the password in `~/.pgpass` (mode 600), not on the command line. The file is safe to re-run.

```
psql "host=__DB_HOST__ port=__DB_PORT__ dbname=__DB_NAME__ user=__DB_USER__ sslmode=require" -f db/schema.sql
```

Without a local `psql`, run the file's statements one at a time in the console's SQL editor instead.

3. Run the history seed (Task 9) from the dev machine. When it has finished, remove the dev IP from the allow list so only the VM remains.

## 5. Service user, settings, unit file

Root:

```
export HOST=__HOST__
useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin wcp
install -d -m 755 -o root -g root /opt/who-can-publish
install -m 600 -o root -g root /dev/null /etc/who-can-publish.env
${EDITOR:-nano} /etc/who-can-publish.env
install -m 644 -o root -g root /root/deploy/who-can-publish.service /etc/systemd/system/who-can-publish.service
systemctl daemon-reload
systemctl enable who-can-publish
```

In the editor, write these four lines. `DATABASE_URL` is the Tiger connection string and must carry `sslmode=require` or `sslmode=verify-full` and no other TLS parameters. `ALLOWED_HOSTS` is the exact Host header value (the same as `__HOST__`). The file stays root-owned, mode 600.

```
DATABASE_URL=postgres://__DB_USER__:__DB_PASSWORD__@__DB_HOST__:__DB_PORT__/__DB_NAME__?sslmode=require
ALLOWED_HOSTS=__HOST__
PORT=8787
BACKFILL_CONCURRENCY=2
```

`BACKFILL_CONCURRENCY=2` was measured to fit the 384 MB V8 heap in the unit file. The server keeps 16 registry requests in flight at most, so the report path gets the other 14.

## 6. First deploy

Dev. Build, copy into the staging directory as the deploy user (no sudo), then over ssh as the deploy user: check the lockfile, install dependencies in the staging directory, and run the one passwordless command.

- `check-lockfile.mjs` fails unless every locked package comes from `https://registry.npmjs.org/` with an integrity hash and none is a link.
- `npm ci --ignore-scripts` runs as the deploy user in `~/stage`. The server needs `pg`, a devDependency, so dev dependencies are installed.
- `wcp-deploy` never runs npm or node, and root never opens a path under the staging directory. The deploy user packs `dist`, `web`, `db`, `node_modules` and the two package files into a tar stream; root unpacks it into a fresh private directory, rejects links and special files, checks that the required files exist, and copies the result into `/opt/who-can-publish` as root:root (directories 755, files 644). Then it restarts the service.

```
export VM_IP=__VM_IP__
npm run build
rsync -rtz --delete dist web db package.json package-lock.json "deploy@$VM_IP:stage/"
ssh "deploy@$VM_IP" 'cd stage && node /usr/local/lib/wcp/check-lockfile.mjs package-lock.json && npm ci --ignore-scripts --no-audit --no-fund && sudo /usr/local/sbin/wcp-deploy'
```

Root. Check the service and its sandbox score:

```
export HOST=__HOST__
systemctl status who-can-publish --no-pager
curl -s -H "Host: $HOST" http://127.0.0.1:8787/api/trend | head -c 200
systemd-analyze security who-can-publish --no-pager | tail -3
```

The status must be `active (running)`. The `curl` reaches the app directly and should print JSON (a 503 body means the database is unreachable: recheck the Tiger allow list and `journalctl -u who-can-publish`). `systemd-analyze security` ends with an overall exposure line; record the score in your notes.

## 7. nginx, the TLS certificate, and closing root login

The full config cannot load before the certificate exists, so first install a port-80-only config, issue the certificate, then install the real file.

Root:

```
export HOST=__HOST__
mkdir -p /var/www/certbot
rm -f /etc/nginx/sites-enabled/default
cat > /etc/nginx/sites-available/who-can-publish <<CONF
server {
    listen 80;
    listen [::]:80;
    server_name $HOST;
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 404; }
}
CONF
ln -sf /etc/nginx/sites-available/who-can-publish /etc/nginx/sites-enabled/who-can-publish
nginx -t && systemctl reload nginx
certbot certonly --webroot -w /var/www/certbot -d "$HOST" -m __OWNER_EMAIL__ --agree-tos --no-eff-email --deploy-hook "systemctl reload nginx"
sed "s/__HOST__/$HOST/g" /root/deploy/nginx.conf > /etc/nginx/sites-available/who-can-publish
nginx -t && systemctl reload nginx
certbot renew --dry-run --run-deploy-hooks
```

Never run `certbot --nginx`: it rewrites the config, and the repo file is the source of truth.

Provisioning is done. Still in the root session, close root login and keep only the deploy user:

```
cat > /etc/ssh/sshd_config.d/00-hardening.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
PermitRootLogin no
AllowUsers deploy
CONF
sshd -t && systemctl restart ssh
sshd -T | grep -Ei 'password|kbd|permitroot|allowusers|authenticationmethods'
```

The output must now show `permitrootlogin no` and a single `allowusers deploy` line. Keep the root session open until a new `ssh deploy@$VM_IP` login works and `ssh root@$VM_IP` is refused.

## 8. Verify

Dev. `curl -sI` sends HEAD; the app answers it like GET.

```
export VM_IP=__VM_IP__ HOST=__HOST__
curl -sI "https://$HOST/"
```

It must show a 200 status and a `content-security-policy` header. Then POST the fixture's packages:

```
export HOST=__HOST__
node -e "const l=JSON.parse(require('fs').readFileSync('test/fixtures/lock-v3-basic.json','utf8'));console.log(JSON.stringify({packages:Object.entries(l.packages).filter(([k,v])=>k&&v.version).map(([k,v])=>({name:k.split('node_modules/').pop(),version:v.version,hasInstallScript:v.hasInstallScript===true}))}))" > "${TMPDIR:-/tmp}/wcp-body.json"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' --data-binary "@${TMPDIR:-/tmp}/wcp-body.json" "https://$HOST/api/report"
```

It must print `200`. Then check that plain http redirects and the bare IP is not served:

```
export VM_IP=__VM_IP__ HOST=__HOST__
curl -sI "http://$HOST/" | head -1
curl -sI --max-time 10 "http://$VM_IP/" ; curl -skI --max-time 10 "https://$VM_IP/"
```

The first line must be a `301`. The two bare-IP requests must get no HTTP response (connection closed or TLS handshake refused).

Then, from a machine outside your usual network (a phone hotspot works), check that the database and service ports and SSH are closed:

```
export VM_IP=__VM_IP__
for p in 3306 5432 8787 22; do nc -zv -w 5 "$VM_IP" "$p"; done
```

Each must say "Connection refused" or time out. All four must be blocked from that outside machine (22 is open only from `__OWNER_IP__`).

## 9. Update

Dev. Code updates repeat the step 6 sequence:

```
export VM_IP=__VM_IP__
npm run build
rsync -rtz --delete dist web db package.json package-lock.json "deploy@$VM_IP:stage/"
ssh "deploy@$VM_IP" 'cd stage && node /usr/local/lib/wcp/check-lockfile.mjs package-lock.json && npm ci --ignore-scripts --no-audit --no-fund && sudo /usr/local/sbin/wcp-deploy'
```

Config changes need the deploy password, because only `wcp-deploy` is passwordless. Copy the files from the dev machine, then install them in an interactive session:

```
export VM_IP=__VM_IP__
scp deploy/nginx.conf deploy/who-can-publish.service "deploy@$VM_IP:"
ssh "deploy@$VM_IP"
```

On the VM, as deploy (sudo asks for the deploy password):

```
export HOST=__HOST__
sudo sh -c "sed 's/__HOST__/$HOST/g' nginx.conf > /etc/nginx/sites-available/who-can-publish" && sudo nginx -t && sudo systemctl reload nginx
sudo install -m 644 -o root -g root who-can-publish.service /etc/systemd/system/who-can-publish.service && sudo systemctl daemon-reload && sudo systemctl restart who-can-publish
```

Run only the command you need. Re-run `db/schema.sql` from the dev machine when it changes (add your IP to the Tiger allow list first, and remove it afterwards).

## 10. Logs

On the VM, as the deploy user (sudo asks for the deploy password):

```
sudo journalctl -u who-can-publish -f
sudo journalctl -u who-can-publish --since "1 hour ago"
sudo tail -f /var/log/nginx/error.log
```

What is and is not logged:

- The app logs no request data, no package names and no client addresses. Its journal holds start-up, shutdown and crash lines only.
- nginx's access log is off, so requests and their client addresses are not written there.
- nginx's error log is on, at the default `error` level. Rate-limit rejections are set to `info` (`limit_req_log_level` and `limit_conn_log_level` in `nginx.conf`), so they do not appear. Other error-level lines can still carry `client: <address>`, for example when the app is down and nginx cannot reach it, or when an upstream request times out.
- ufw logs blocked packets, with the source address, to `/var/log/ufw.log` at its default level `low`. Run `ufw logging off` if you do not want that.
- Vultr and the network between you and the VM keep their own records, which this file cannot change.

## 11. Screenshots for the GHW submission

Crop or blur the owner's `/32` address in the SSH rule, and any shell prompt or command that shows it, before submitting anything.

- Browser at `https://__HOST__/` showing the page, with the host (and so the IP) and padlock visible.
- Terminal with the VM's IP visible (the `ssh deploy@__VM_IP__` prompt, then `curl -sI https://__HOST__/` showing 200 and the CSP header).
- The Vultr firewall group page showing the three inbound rules and the instance it is attached to (owner IP blurred).
- Terminal showing `nc -zv -w 5 __VM_IP__ 3306` blocked, run from outside, with the IP in the command.
- The Vultr instance page showing the plan, region and IP.
