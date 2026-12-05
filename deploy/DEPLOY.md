# Deploying who-can-publish on a Vultr VM

The app runs as a systemd service on 127.0.0.1:8787. nginx terminates TLS and proxies to it. The only outbound traffic is to the Tiger Cloud database and `https://registry.npmjs.org`.

Placeholders used below: `__VM_IP__` (the VM's IPv4), `__HOST__` (`<ip-with-dashes>.sslip.io`, for example the IP 203.0.113.7 becomes `203-0-113-7.sslip.io`), `__OWNER_IP__` (your own public IP), `__OWNER_EMAIL__` (the Let's Encrypt contact). In every shell you use for this runbook, run:

```
export VM_IP=__VM_IP__ HOST=__HOST__ OWNER_IP=__OWNER_IP__
```

Commands marked "dev" run on your machine from the repo root. Commands marked "VM" run over SSH on the server.

## 1. Create the VM and the Vultr firewall

1. Create a Cloud Compute instance: Ubuntu 24.04 LTS x64, the 1 GB plan, IPv4 enabled, your SSH key added. The cheaper 512 MB plan is IPv6-only on Vultr, and the sslip.io certificate needs IPv4, so do not use it. On a smaller VM lower `--max-old-space-size` in the unit file.
2. Create a firewall group with exactly these inbound rules and attach it to the instance. Everything else is dropped.
   - SSH, TCP 22, source `__OWNER_IP__/32`
   - HTTP, TCP 80, sources `0.0.0.0/0` and `::/0`
   - HTTPS, TCP 443, sources `0.0.0.0/0` and `::/0`

## 2. First login: deploy user, SSH, host firewall, packages

VM, as root (`ssh root@$VM_IP`):

```
adduser --disabled-password --gecos "" deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
install -m 600 -o deploy -g deploy /root/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
echo 'deploy ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/deploy && chmod 440 /etc/sudoers.d/deploy
visudo -cf /etc/sudoers.d/deploy
```

From a second terminal, confirm `ssh deploy@$VM_IP` works and `sudo -n true` succeeds. Then, still as root, turn off password logins and root login. The `00-` prefix makes this file win over cloud-init's drop-in.

```
printf 'PasswordAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/00-hardening.conf
sshd -t && systemctl restart ssh
```

Keep the root session open until a new `ssh deploy@$VM_IP` login works and `ssh root@$VM_IP` is refused.

VM, as deploy. The host firewall repeats the Vultr rules as a second layer. Check `sudo ufw status` afterwards.

```
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow from "$OWNER_IP" to any port 22 proto tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
sudo apt-get update && sudo apt-get install -y nginx certbot rsync
```

## 3. Install Node 24

VM. `uname -m` must print `x86_64`. On `aarch64` replace `linux-x64` with `linux-arm64` in both lines below. The version and checksums come from https://nodejs.org/dist/index.json (Node 24 LTS "Krypton") and the `SHASUMS256.txt` in the same directory.

```
cd "$(mktemp -d)"
curl -fsSLO https://nodejs.org/dist/v24.23.0/node-v24.23.0-linux-x64.tar.xz
curl -fsSLO https://nodejs.org/dist/v24.23.0/SHASUMS256.txt
sha256sum -c --ignore-missing SHASUMS256.txt
sudo tar -xJf node-v24.23.0-linux-x64.tar.xz -C /usr/local --strip-components=1 --no-same-owner
/usr/local/bin/node --version
```

The checksum line must say `OK` and the last command must print `v24.23.0`. Stop if either is wrong.

## 4. Tiger Cloud: allow list and schema

1. In the Tiger console, add `__VM_IP__` and your dev machine's public IP to the service's IP allow list.
2. Apply the schema once from the dev machine, never from the VM. Put the password in `~/.pgpass` (mode 600), not on the command line. The file is safe to re-run.

```
psql "host=__DB_HOST__ port=__DB_PORT__ dbname=__DB_NAME__ user=__DB_USER__ sslmode=require" -f db/schema.sql
```

Without a local `psql`, run the file's statements one at a time in the console's SQL editor instead.

## 5. Service user, app files, settings

VM:

```
sudo useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin wcp
sudo install -d -m 755 /opt/who-can-publish
sudo install -m 600 -o root -g root /dev/null /etc/who-can-publish.env
sudo -e /etc/who-can-publish.env
```

In the editor, write these four lines. `DATABASE_URL` is the Tiger connection string and must carry `sslmode=require` or `sslmode=verify-full` and no other TLS parameters. `ALLOWED_HOSTS` is the exact Host header value.

```
DATABASE_URL=postgres://__DB_USER__:__DB_PASSWORD__@__DB_HOST__:__DB_PORT__/__DB_NAME__?sslmode=require
ALLOWED_HOSTS=__HOST__
PORT=8787
BACKFILL_CONCURRENCY=1
```

Dev: build, then copy the runtime files. `web/` must exist (it comes from the front-end task). The `-rlptz` flags leave files owned by root on the VM, so the `wcp` user can read the code but not change it. `node_modules` is left alone by `--delete`.

```
npm run build
rsync -rlptz --delete --rsync-path="sudo rsync" dist web db package.json package-lock.json "deploy@$VM_IP:/opt/who-can-publish/"
```

VM. The server needs `pg`, a devDependency, so install everything; `--ignore-scripts` blocks install scripts.

```
cd /opt/who-can-publish && sudo npm ci --ignore-scripts
```

## 6. systemd unit

Dev:

```
scp deploy/who-can-publish.service "deploy@$VM_IP:/tmp/"
```

VM:

```
sudo install -m 644 -o root -g root /tmp/who-can-publish.service /etc/systemd/system/who-can-publish.service
sudo systemctl daemon-reload
sudo systemctl enable --now who-can-publish
systemctl status who-can-publish --no-pager
curl -s -H "Host: $HOST" http://127.0.0.1:8787/api/trend | head -c 200
```

The status must be `active (running)`. The `curl` reaches the app directly and should print JSON (or a 503 body if the database is unreachable; if so, recheck the Tiger allow list and `journalctl -u who-can-publish`).

## 7. nginx and the TLS certificate

The full config cannot load before the certificate exists, so first install a port-80-only config, issue the certificate, then install the real file.

VM:

```
sudo mkdir -p /var/www/certbot
sudo rm -f /etc/nginx/sites-enabled/default
sudo tee /etc/nginx/sites-available/who-can-publish >/dev/null <<CONF
server {
    listen 80;
    listen [::]:80;
    server_name $HOST;
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 404; }
}
CONF
sudo ln -sf /etc/nginx/sites-available/who-can-publish /etc/nginx/sites-enabled/who-can-publish
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/certbot -d "$HOST" -m __OWNER_EMAIL__ --agree-tos --no-eff-email --deploy-hook "systemctl reload nginx"
```

Dev: install the real config with the host filled in.

```
sed "s/__HOST__/$HOST/g" deploy/nginx.conf | ssh "deploy@$VM_IP" 'sudo tee /etc/nginx/sites-available/who-can-publish >/dev/null && sudo nginx -t && sudo systemctl reload nginx'
```

VM: check that automatic renewal works.

```
sudo certbot renew --dry-run
```

Never run `certbot --nginx`: it rewrites the config, and the repo file is the source of truth.

## 8. Verify

Dev:

```
curl -sI "https://$HOST/"
```

It must show a 200 status and a `content-security-policy` header. Then POST the fixture's packages:

```
node -e "const l=JSON.parse(require('fs').readFileSync('test/fixtures/lock-v3-basic.json','utf8'));console.log(JSON.stringify({packages:Object.entries(l.packages).filter(([k,v])=>k&&v.version).map(([k,v])=>({name:k.split('node_modules/').pop(),version:v.version,hasInstallScript:v.hasInstallScript===true}))}))" > "${TMPDIR:-/tmp}/wcp-body.json"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' --data-binary "@${TMPDIR:-/tmp}/wcp-body.json" "https://$HOST/api/report"
```

It must print `200`. Then, from a machine outside your usual network (a phone hotspot works), check that the database port is closed:

```
nc -zv -w 5 "$VM_IP" 3306
```

"Connection refused" or a timeout both mean blocked. Also confirm port 22 is closed from that same outside machine, and that `curl -sI http://$HOST/` answers `301` to the https URL.

## 9. Update

Dev:

```
npm run build
rsync -rlptz --delete --rsync-path="sudo rsync" dist web db package.json package-lock.json "deploy@$VM_IP:/opt/who-can-publish/"
ssh "deploy@$VM_IP" 'cd /opt/who-can-publish && sudo npm ci --ignore-scripts && sudo systemctl restart who-can-publish'
```

After editing `deploy/who-can-publish.service`, copy it as in step 6, run `sudo systemctl daemon-reload`, then restart. After editing `deploy/nginx.conf`, rerun the `sed ... | ssh` command in step 7. Re-run `db/schema.sql` from the dev machine when it changes.

## 10. Logs

VM:

```
journalctl -u who-can-publish -f
journalctl -u who-can-publish --since "1 hour ago"
sudo tail -f /var/log/nginx/error.log
```

The app never logs request data. The nginx access log records client IPs; rotate or disable it to suit your privacy policy.

## 11. Screenshots for the GHW submission

- Browser at `https://__HOST__/` showing the page, with the host (and so the IP) and padlock visible.
- Terminal with the VM's IP visible (the `ssh deploy@__VM_IP__` prompt, then `curl -sI https://__HOST__/` showing 200 and the CSP header).
- The Vultr firewall group page showing the three inbound rules and the instance it is attached to.
- Terminal showing `nc -zv -w 5 __VM_IP__ 3306` blocked, run from outside, with the IP in the command.
- The Vultr instance page showing the plan, region and IP.
