# DEPLOY.md — Fitxa (brief MQ1-1)

**Who runs this file:** builder M-B1 (brief MB1-141). Builder M-Q1 (author of this repo) never has server access.
**Gate 1:** RosmarOps must check these steps first (brief ROS-57). Until RosmarOps says yes, nothing here runs on the server.
**Gate 2:** run only after Albert writes exactly: `Sí, desplega la Fitxa.`
**Cost target:** extra hosting 0, GitHub Actions 0 (no workflows in this repository).

Fitxa listens on a Unix socket only (`/run/fitxa/fitxa.sock`), never on a TCP port, and is exposed solely through the existing Caddy at `https://fitxa.masover.tech`. It must not be able to affect the other production service on this machine.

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
2. **SMTP credential**: on the mail service the server already uses, sender address + password. The Fitxa may use the mail account the server already uses to send its sign-in codes (advisor decision, 2026-12-22). Copy the values server to server; never print them.
3. Confirm with RosmarOps that these steps were approved (ROS-57).

## 2. System user and folders (isolated from the existing service)

```bash
adduser --system --home /var/lib/fitxa --shell /usr/sbin/nologin --group fitxa
install -d -o fitxa -g fitxa -m 700 /var/lib/fitxa
install -d -o root  -g fitxa  -m 750 /etc/fitxa
```

## 3. Code (own folder, own runtime)

Everything here runs as root. Fitxa brings its own **Node.js 22 LTS**, in `/opt/fitxa/node`. Never use `/opt/node` (it belongs to the other service) and never use `apt`. The server runs the compiled build; there is no TypeScript at runtime.

1. Its own Node, with the sum checked:

```bash
set -o pipefail
T=$(mktemp -d); cd "$T"
curl -fsSLO https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt
F=$(awk '$2 ~ /^node-v22\.[0-9.]+-linux-x64\.tar\.xz$/ {print $2}' SHASUMS256.txt); echo "$F"     # exactly one name
curl -fsSLO "https://nodejs.org/dist/latest-v22.x/$F"
grep "  $F\$" SHASUMS256.txt | sha256sum -c -      # must say OK
```

If the sum does not match → **STOP and report**. Do not unpack it.

```bash
install -d -o root -g root -m 755 /opt/fitxa /opt/fitxa/node
tar -xJf "$F" -C /opt/fitxa/node --strip-components=1
/opt/fitxa/node/bin/node -v       # v22.x
```

2. The code, next to it:

```bash
git clone https://github.com/qtorb/Masover_lite.git "$T/code"
git -C "$T/code" rev-parse HEAD       # write this commit in the report
cp -a "$T/code/." /opt/fitxa/
cd /opt/fitxa
export PATH=/opt/fitxa/node/bin:$PATH
npm ci                    # the build needs the TypeScript compiler (a dev dependency)
npm run build
npm prune --omit=dev      # leave only the runtime packages
node -e 'new (require("better-sqlite3"))(":memory:"); console.log("sqlite ok")'
rm -rf "$T"
```

If `better-sqlite3` cannot download its prebuilt binary (`npm ci` fails, or the last check does not say `sqlite ok`) → **STOP and report**. Do not install a compiler.

3. fitxa can read and run it, never write it:

```bash
chown -R root:root /opt/fitxa
chmod -R a+rX,go-w /opt/fitxa
```

## 4. Environment file (secrets live ONLY here — R2)

```bash
install -m 640 -o root -g fitxa /opt/fitxa/.env.example /etc/fitxa/fitxa.env
# then edit /etc/fitxa/fitxa.env and fill real values (never commit them):
#   OWNER_EMAIL=<Albert's owner email>
#   SMTP_HOST=<mail host>  SMTP_PORT=<port>  SMTP_USER=<account>  SMTP_PASS=<password>
#   MAIL_FROM=<sender address of that account>
#   FITXA_BASE_URL=https://fitxa.masover.tech
#   FITXA_SOCKET=/run/fitxa/fitxa.sock   FITXA_DB=/var/lib/fitxa/fitxa.db
chown root:fitxa /etc/fitxa/fitxa.env && chmod 640 /etc/fitxa/fitxa.env
```

## 4a. Outgoing network closed for user fitxa (own nftables table)

This is the second layer. The first one is the filter of step 4a-2, which lives in the unit itself and does not depend on the server's firewall.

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

`fitxa.service` needs this unit: without it, Fitxa does not start. A `systemctl reload` or `restart` of the server's own firewall loads this table again. A direct `nft -f` of the server's firewall file, without systemd, removes it with no warning; the first layer stays. To put it back: `systemctl reload fitxa-nft.service`.

## 4a-2. The filter of the unit itself (IP addresses, private paths and Unix sockets)

It lives in the unit's own control group and folders, so a firewall reload cannot remove it. All of `/srv`, `/var/lib` and `/opt` is hidden from Fitxa except its own folders; the lists below close the rest. Run it in the same shell as step 4a (it uses `SMTP4`, `SMTP6`, `DNS4` and `DNS6`).

First write the list of the other service's private paths, one per line, in a file outside the repository: its config, data, queue, backup, code copies, database and key folders. The operator knows them; they are not named here on purpose. Paths have no spaces and no commas.

```bash
PRIVATE_LIST=/root/fitxa-private-paths.txt      # the operator writes this file
xargs -r ls -ld < "$PRIVATE_LIST"               # as root, every path must exist: a mistyped path would pass the check without protecting anything
```

If any path does not exist → correct the list before going on.

Then the Unix sockets. An IP filter does not close them:

```bash
ss -xlp                                   # every listening Unix socket, with its process
ss -xlpH | awk '$5 ~ /^@/'                 # abstract sockets (they start with @)
find /run /tmp -type s 2>/dev/null         # every socket file, also those that ss does not show
```

Some services have their own network namespace; their sockets do not show in `ss -xlp`. Add every socket of the other service that `find` shows to the list below.

- If any abstract socket belongs to the other service or its database → **STOP and report** which one: it has no path and this filter cannot close it.
- Write the path of every other socket of the other service and of its database, one per line, in a second file:

```bash
SOCKET_LIST=/root/fitxa-private-sockets.txt      # the operator writes this file, from the outputs of ss and find above
xargs -r ls -ld < "$SOCKET_LIST"                 # as root, every one must exist and be a socket (first letter "s")
test -s "$SOCKET_LIST" || echo "EMPTY: STOP"
```

If the list is empty, or you do not know who owns a socket → **STOP and report**.

```bash
DNS_ALL=$(echo "$DNS4,$DNS6" | tr ',' ' ' | xargs)
SMTP_ALL=$(echo "$SMTP4,$SMTP6" | tr ',' ' ' | xargs)
UNIT_PATHS=$(cat "$PRIVATE_LIST" "$SOCKET_LIST" | sed -n 's/^\/.*/-&/p' | paste -sd' ' -)       # a leading "-": a missing path does not stop the unit
CHECK_PATHS=$(sed -n '/^\//p' "$PRIVATE_LIST" | paste -sd, -)
CHECK_SOCKETS=$(sed -n '/^\//p' "$SOCKET_LIST" | paste -sd, -)
CHECK_PORTS=$(ss -ltnH | awk '$4 ~ /^127\.0\.0\.1:/ {sub(/.*:/,"",$4); print $4}' | sort -un | paste -sd, -)

install -d -m 755 /etc/systemd/system/{fitxa,fitxa-check,fitxa-backup}.service.d
sed -e "s|__DNS_ADDRESSES__|$DNS_ALL|" -e "s|__SMTP_ADDRESSES__|$SMTP_ALL|" -e "s|__PRIVATE_PATHS__|$UNIT_PATHS|" \
    /opt/fitxa/deploy/isolation.conf.template > /etc/systemd/system/fitxa.service.d/isolation.conf
ln -sfn /etc/systemd/system/fitxa.service.d/isolation.conf /etc/systemd/system/fitxa-check.service.d/isolation.conf
ln -sfn /etc/systemd/system/fitxa.service.d/isolation.conf /etc/systemd/system/fitxa-backup.service.d/isolation.conf
# The backup needs no network: a second drop-in empties its list of allowed addresses.
printf '[Service]\nIPAddressAllow=\n' > /etc/systemd/system/fitxa-backup.service.d/no-network.conf

printf 'CHECK_PORTS=%s\nCHECK_PATHS=%s\nCHECK_SOCKETS=%s\nFITXA_PUBLIC_HOST=fitxa.masover.tech\n' "$CHECK_PORTS" "$CHECK_PATHS" "$CHECK_SOCKETS" > /etc/fitxa/check.env
chown root:fitxa /etc/fitxa/check.env && chmod 640 /etc/fitxa/check.env
cat /etc/systemd/system/fitxa.service.d/isolation.conf /etc/fitxa/check.env     # no placeholder left, no empty value
```

**If the SMTP provider changes its address** (or the server's DNS resolver changes), both layers must be filled again: repeat the block of step 4a that fills the addresses and `systemctl reload fitxa-nft.service`; then repeat this block, `systemctl daemon-reload` and `systemctl restart fitxa.service`. The sign of it: code emails stop arriving.

## 4b. Nothing of the other service readable by fitxa

1. **The check.** It runs inside the same limits as Fitxa:

```bash
install -o root -g root -m 644 /opt/fitxa/deploy/fitxa-check.service /etc/systemd/system/fitxa-check.service
systemctl daemon-reload
systemctl start fitxa-check.service; echo "result: $?"       # must be 0
journalctl -u fitxa-check.service -n 100 --no-pager
```

Every line must be `PASS` and the unit must end with success. Otherwise → **STOP and report**. The `smtp` line is a real login that sends nothing: `FAIL smtp 535` means that the mail server refused the user or the password. The check also covers the other service's Unix sockets, the groups of fitxa, and that fitxa reads nothing from `journalctl -u caddy`. As root, `journalctl -u caddy -n 1` must show a line; if not, that last check proves nothing: report it.

The check and Fitxa must carry the same filter. Both read the same file, and this must print `same filter`:

```bash
install -o root -g root -m 644 /opt/fitxa/deploy/fitxa.service /etc/systemd/system/fitxa.service && systemctl daemon-reload      # copied, not started yet
P=IPAddressDeny,IPAddressAllow,TemporaryFileSystem,BindPaths,BindReadOnlyPaths,InaccessiblePaths
diff <(systemctl show -p $P fitxa.service) <(systemctl show -p $P fitxa-check.service) && echo "same filter"
```

If it prints a difference → **STOP and report**.

2. **Groups:** `id fitxa` shows no group other than `fitxa` (never `systemd-journal` or `adm`).
3. **Database:** if the other service's database accepts local socket connections, list its roles with the database's own administrator account: there must be no role called `fitxa`.

If there is another group, or the role exists → **STOP and report**.

4. **Only for the report, not a condition** (they run outside the unit, so they test the nftables table and the plain file permissions):

```bash
sudo -u fitxa curl -s -o /dev/null --max-time 5 telnet://127.0.0.1:<port> </dev/null; echo "fitxa: $?"     # each port of CHECK_PORTS; expected 28 or 7
sudo -u fitxa timeout 10 bash -c "</dev/tcp/$SMTP_HOST/$SMTP_PORT" && echo "smtp ok"
sudo -u fitxa test -r <file> && echo "readable outside the unit" || echo "not readable"
```

## 5. systemd unit (copy as-is; it contains every line required by section 4b)

```bash
install -m 644 /opt/fitxa/deploy/fitxa.service /etc/systemd/system/fitxa.service
systemctl daemon-reload
systemctl enable --now fitxa.service
```

Checks:

```bash
systemctl is-active fitxa.service
curl -s --retry 20 --retry-delay 1 --retry-all-errors --unix-socket /run/fitxa/fitxa.sock http://localhost/healthz; echo     # as the operator, not as fitxa; {"ok":true}, it may take some seconds
ss -lxn | grep /run/fitxa/fitxa.sock          # it listens here
ss -ltnp | grep "pid=$(systemctl show -p MainPID --value fitxa.service),"     # must print nothing: no TCP port (T24)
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
install -d -o root -g root -m 755 /etc/caddy/fitxa
install -o root -g root -m 644 /opt/fitxa/deploy/Caddyfile.fitxa.snippet /etc/caddy/fitxa/fitxa.caddy
cp -a /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-fitxa
```

The file and its folder belong to root and fitxa cannot write to them:

```bash
stat -c '%U:%G %a %n' /etc/caddy/fitxa/fitxa.caddy /etc/caddy/fitxa     # root:root 644 and root:root 755
sudo -u fitxa test -w /etc/caddy/fitxa/fitxa.caddy && echo "WRITABLE: STOP" || echo "ok"
sudo -u fitxa test -w /etc/caddy/fitxa             && echo "WRITABLE: STOP" || echo "ok"
```

If either is writable, or not owned by root → **STOP and report**.

Add **one line** to the main Caddyfile, at global scope (top level, outside any site block):

```
import /etc/caddy/fitxa/*.caddy
```

The same line is also in the other service's repository Caddyfile, so its deploys keep it. If that line is already present, add nothing.

No other line of any existing file changes. Then:

```bash
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
curl -sI https://fitxa.masover.tech/healthz
```

Expected: HTTP 200 over TLS from Caddy (this also shows that Caddy reaches the socket). Run it as the operator: as fitxa it must fail, because its outgoing network is closed. If validation fails, restore `Caddyfile.bak-fitxa`, remove `/etc/caddy/fitxa/fitxa.caddy` and report.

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

No system packages are installed on the server. The backup runs `/opt/fitxa/build/scripts/backup.mjs` (Fitxa's own Node + better-sqlite3 `.backup()`), already part of the build.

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
rm -f /etc/systemd/system/fitxa-nft.service /etc/systemd/system/fitxa-check.service
rm -rf /etc/systemd/system/{fitxa,fitxa-check,fitxa-backup}.service.d        # the drop-ins
rm -f /etc/systemd/system/fitxa.service /etc/systemd/system/fitxa-backup.service /etc/systemd/system/fitxa-backup.timer
systemctl daemon-reload
rm -rf /opt/fitxa /var/lib/fitxa /etc/fitxa /run/fitxa      # with /opt/fitxa/node and /etc/fitxa/check.env
rm -f /root/fitxa-private-paths.txt /root/fitxa-private-sockets.txt
rm -f /etc/caddy/fitxa/fitxa.caddy && rmdir /etc/caddy/fitxa
# the import line can stay: with no file in the folder it imports nothing
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
deluser --remove-home fitxa        # or: userdel -r fitxa
# DNS: delete the fitxa.masover.tech record (manual step, mirror of step 1)
```

Nothing else on the server is touched by any step in this file.
