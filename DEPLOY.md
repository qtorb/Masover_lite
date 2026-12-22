# DEPLOY.md — Fitxa (brief MQ1-1)

**Who runs this file:** builder M-B1 (brief MB1-141). Builder M-Q1 (author of this repo) never has server access.
**Gate 1:** RosmarOps must check these steps first (brief ROS-57). Until RosmarOps says yes, nothing here runs on the server.
**Gate 2:** run only after Albert writes exactly: `Sí, desplega la Fitxa.`
**Cost target:** extra hosting 0, GitHub Actions 0 (no workflows in this repository).

Fitxa listens on `127.0.0.1:8790` only and is exposed solely through the existing Caddy at `https://fitxa.masover.tech`. It must not be able to affect the other production service on this machine.

---

## 0. Pre-flight check (STOP conditions first)

```bash
free -m | awk '/^Mem:/ {printf "memory used: %.1f%%\n", $3*100/$2}'
systemctl is-active <existing-service>    # replace with the real unit name
systemctl status <existing-service> --no-pager | head -20
```

- If memory in use is **above 75%** → STOP and report. Do not continue.
- If the existing service is **not healthy** → STOP and report. Do not continue.

Record both values in the deploy log before proceeding.

## 1. Manual steps (done by Albert or M-B1, not by the Fitxa code)

1. **DNS record**: create `fitxa.masover.tech` (A / AAAA) pointing to this server. Wait until `getent hosts fitxa.masover.tech` resolves.
2. **SMTP credential**: on the mail service the server already uses, create a **separate** SMTP account used only for Fitxa (sender address + password). Never reuse an existing mailbox credential.
3. Confirm with RosmarOps that these steps were approved (ROS-57).

## 2. System user and folders (isolated from the existing service)

```bash
adduser --system --home /var/lib/fitxa --shell /usr/sbin/nologin --group fitxa
install -d -o fitxa -g fitxa -m 700 /var/lib/fitxa
install -d -o root  -g fitxa  -m 750 /etc/fitxa
```

## 3. Code (own folder, own runtime)

Target: **Node.js 22 LTS** (`node -v` must print `v22.x`). The server runs the compiled build; there is no TypeScript at runtime.

```bash
git clone https://github.com/qtorb/Masover_lite.git /opt/fitxa
cd /opt/fitxa
npm ci                    # the build needs the TypeScript compiler (a dev dependency)
npm run build
npm prune --omit=dev      # leave only the runtime packages
```

## 4. Environment file (secrets live ONLY here — R2)

```bash
install -m 640 -o root -g fitxa /opt/fitxa/.env.example /etc/fitxa/fitxa.env
# then edit /etc/fitxa/fitxa.env and fill real values (never commit them):
#   OWNER_EMAIL=<Albert's owner email>
#   SMTP_HOST=<mail host>  SMTP_PORT=<port>  SMTP_USER=<fitxa-only account>  SMTP_PASS=<password>
#   MAIL_FROM=<fitxa sender address>
#   FITXA_BASE_URL=https://fitxa.masover.tech
#   FITXA_BIND=127.0.0.1   FITXA_PORT=8790   FITXA_DB=/var/lib/fitxa/fitxa.db
chown root:fitxa /etc/fitxa/fitxa.env && chmod 640 /etc/fitxa/fitxa.env
```

## 4a. Outgoing network closed for user fitxa (own nftables table)

Runs before the first start. It adds one table of its own (`inet fitxa`) and one unit; no existing firewall rule or file changes.

```bash
command -v nft
```

If this prints nothing → **STOP and report**. Do not install anything.

Fill the addresses from `/etc/fitxa/fitxa.env` (`SMTP_HOST` and `SMTP_PORT` must have a value there) and `/etc/resolv.conf`:

```bash
env_value() { sed -n "s/^$1=//p" /etc/fitxa/fitxa.env; }
SMTP_HOST=$(env_value SMTP_HOST); SMTP_PORT=$(env_value SMTP_PORT)
SMTP4=$(getent ahostsv4 "$SMTP_HOST" | awk '{print $1}' | sort -u | paste -sd, -)
SMTP6=$(getent ahostsv6 "$SMTP_HOST" | awk '$1 !~ /^::ffff:/ {print $1}' | sort -u | paste -sd, -)
DNS4=$(awk '$1=="nameserver" && $2 !~ /:/ {print $2}' /etc/resolv.conf | sort -u | paste -sd, -)
DNS6=$(awk '$1=="nameserver" && $2 ~ /:/ {sub(/%.*/,"",$2); print $2}' /etc/resolv.conf | sort -u | paste -sd, -)

# A rule whose address list is empty is left out.
sed -e "s/__SMTP_PORT__/$SMTP_PORT/" \
    -e "s/__SMTP_IPV4__/$SMTP4/" -e "s/__SMTP_IPV6__/$SMTP6/" \
    -e "s/__DNS_IPV4__/$DNS4/"   -e "s/__DNS_IPV6__/$DNS6/" \
    -e '/{  }/d' /opt/fitxa/deploy/fitxa.nft > /etc/fitxa/fitxa.nft
chown root:root /etc/fitxa/fitxa.nft && chmod 644 /etc/fitxa/fitxa.nft
cat /etc/fitxa/fitxa.nft              # at least one SMTP line and one port 53 line; no placeholder left
nft -c -f /etc/fitxa/fitxa.nft        # check only, changes nothing
```

If there is no SMTP line, no port 53 line, a placeholder is left, or the check fails → **STOP and report**.

```bash
install -o root -g root -m 644 /opt/fitxa/deploy/fitxa-nft.service /etc/systemd/system/fitxa-nft.service
systemctl daemon-reload
systemctl enable --now fitxa-nft.service
nft list table inet fitxa
```

Checks, run as fitxa:

```bash
ss -ltn        # list every local port of the other service and of its database

# For EACH of those ports: as root it answers, as fitxa it must FAIL (no connection, exit code 28 or 7).
curl -s -o /dev/null --max-time 5 telnet://127.0.0.1:<port> </dev/null; echo "root: $?"
sudo -u fitxa curl -s -o /dev/null --max-time 5 telnet://127.0.0.1:<port> </dev/null; echo "fitxa: $?"

# The SMTP server must WORK (prints "smtp ok").
sudo -u fitxa timeout 10 bash -c "</dev/tcp/$SMTP_HOST/$SMTP_PORT" && echo "smtp ok"
```

If fitxa reaches any port of the other service, or cannot reach the SMTP server → `systemctl disable --now fitxa-nft.service`, **STOP and report**.

`fitxa.service` needs this unit: without the table, Fitxa does not start.

**If the SMTP provider changes its address** (or the server's DNS resolver changes), the table must be reloaded: repeat the block that fills the addresses, then `systemctl reload fitxa-nft.service`. The sign of it: code emails stop arriving. If someone reloads the server's own firewall and it clears all the rules, run `nft list table inet fitxa`; if the table is gone, run the same reload.

## 4b. Nothing of the other service readable by fitxa

1. List the other service's data, environment, backup and key files (the operator knows them; they are not named here on purpose).
2. Test each one. Every one must FAIL:

```bash
sudo -u fitxa test -r <file> && echo "READABLE: STOP" || echo "ok, not readable"
```

3. Groups: `id fitxa` shows no group other than `fitxa`.
4. If the other service's database accepts local socket connections, list its roles with the database's own administrator account: there must be no role called `fitxa`.

If any file is readable, there is another group, or the role exists → **STOP and report**.

## 5. systemd unit (copy as-is; it contains every line required by section 4b)

```bash
install -m 644 /opt/fitxa/deploy/fitxa.service /etc/systemd/system/fitxa.service
systemctl daemon-reload
systemctl enable --now fitxa.service
```

Checks:

```bash
systemctl is-active fitxa.service
ss -ltnp | grep 8790          # must show 127.0.0.1:8790 ONLY (T24)
curl -s http://127.0.0.1:8790/healthz
journalctl -u fitxa.service -n 20 --no-pager
systemd-analyze security fitxa.service     # last line must say OK or better
```

If the service does not start with the hardening lines of the unit → **STOP and report which line**, before removing anything.

## 6. Post-start memory check (section 4b)

```bash
free -m | awk '/^Mem:/ {printf "memory used: %.1f%%\n", $3*100/$2}'
```

If memory in use is now **above 75%** → `systemctl stop fitxa.service` and report. Do not leave both services competing.

## 7. Caddy (exactly ONE new file + ONE added import line)

```bash
install -o root -g root -m 644 /opt/fitxa/deploy/Caddyfile.fitxa.snippet /etc/caddy/fitxa.caddy
cp -a /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-fitxa
```

The file and its folder belong to root and fitxa cannot write to them:

```bash
stat -c '%U:%G %a %n' /etc/caddy/fitxa.caddy /etc/caddy     # file: root:root 644; folder: owned by root
sudo -u fitxa test -w /etc/caddy/fitxa.caddy && echo "WRITABLE: STOP" || echo "ok"
sudo -u fitxa test -w /etc/caddy             && echo "WRITABLE: STOP" || echo "ok"
```

If either is writable, or not owned by root → **STOP and report**.

Add **one line** to the main Caddyfile, at global scope (top level, outside any site block):

```
import /etc/caddy/fitxa.caddy
```

No other line of any existing file changes. Then:

```bash
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
curl -sI https://fitxa.masover.tech/healthz
```

Expected: HTTP 200 over TLS from Caddy (this also shows that Caddy still reaches 127.0.0.1:8790 with the table of step 4a loaded). If validation fails, restore `Caddyfile.bak-fitxa`, remove `/etc/caddy/fitxa.caddy`, delete the import line and report.

## 8. OAuth smoke test (D1 from section 13 — verify Grok Bot here)

```bash
curl -s https://fitxa.masover.tech/.well-known/oauth-authorization-server
curl -s https://fitxa.masover.tech/.well-known/oauth-protected-resource
```

Then follow section 9 below with Albert: connect Claude, connect Grok Bot.
**Stop conditions while testing (report the exact error text):**
- a redirect URI that is not one of the four in section 5.1 arrives (the server logs it as `REJECTED_REDIRECT_URI <value>`);
- claude.ai or Grok Bot fail to connect twice.

Known open doubt (D1): whether Grok Bot completes dynamic client registration against a non-Masover server can only be answered by this step, live.

## 9. Backup (daily copy, 7 kept, same user, nothing else on the server changes)

No packages are installed on the server. The backup runs `/opt/fitxa/build/scripts/backup.mjs` (Node + better-sqlite3 `.backup()`), already part of the build.

```bash
install -m 644 /opt/fitxa/deploy/fitxa-backup.service /etc/systemd/system/fitxa-backup.service
install -m 644 /opt/fitxa/deploy/fitxa-backup.timer   /etc/systemd/system/fitxa-backup.timer
systemctl daemon-reload
systemctl enable --now fitxa-backup.timer
systemctl start fitxa-backup.service        # first copy now
ls -l /var/lib/fitxa/backup/                # expect fitxa-YYYYmmdd-HHMMSS.db
```

The timer runs daily, keeps the newest 7 copies, and deletes older ones.

## 10. Verify isolation once more

```bash
systemctl show fitxa.service -p MemoryMax -p CPUQuotaPerSecUSec -p NoNewPrivileges -p ProtectSystem -p ReadWritePaths -p PrivateTmp -p User
id fitxa                     # shell must be nologin
sudo -l -U fitxa             # must not allow sudo
```

Report the output. Any deviation → fix before handing over.

## 11. Removal (complete, exact)

```bash
systemctl disable --now fitxa-backup.timer fitxa-backup.service fitxa.service
systemctl disable --now fitxa-nft.service                 # its stop removes the table
nft delete table inet fitxa 2>/dev/null || true            # in case it was still there
rm -f /etc/systemd/system/fitxa-nft.service
rm -f /etc/systemd/system/fitxa.service /etc/systemd/system/fitxa-backup.service /etc/systemd/system/fitxa-backup.timer
systemctl daemon-reload
rm -rf /opt/fitxa /var/lib/fitxa /etc/fitxa
rm -f /etc/caddy/fitxa.caddy
# delete ONLY the single import line added in step 7 from /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
deluser --remove-home fitxa        # or: userdel -r fitxa
# DNS: delete the fitxa.masover.tech record (manual step, mirror of step 1)
```

Nothing else on the server is touched by any step in this file.
