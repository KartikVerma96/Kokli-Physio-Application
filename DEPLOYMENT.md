# Deploying Kokli

Everything needed to take this from a laptop to `kokli.in`, in the order it has
to happen. Written for one server running everything, because that is what the
application is: one Node process and one MySQL.

> **Kokli runs on a server of its own: §7** (Hostinger, Mumbai) — Docker containers
> with Caddy in front, deployed by GitHub Actions on every push to `main`. §1 and
> §3–§6 describe the other way: a dedicated server built by hand, with Node, MySQL
> and Caddy installed directly — kept as how to start again on a machine without
> Docker. Until 2026-12-10 Kokli ran on a shared server behind Nginx Proxy Manager,
> deployed by Jenkins; that set-up is in git history (`git show 9b38ee1:DEPLOYMENT.md`).

---

## What the app needs, and why the obvious hosts do not work

| Requirement | Why |
|---|---|
| **A long-lived Node process** | `npm start` runs `server.js`, a custom server that hosts Next.js **and** Socket.IO together. Serverless platforms ignore it. |
| **WebSockets** | Video consultations signal over Socket.IO. A serverless function cannot hold that connection open. |
| **Wildcard DNS + wildcard TLS** | Every clinic is `{slug}.kokli.in`. Without `*.kokli.in` the entire multi-tenant model stops working. |
| **A scheduler** | Two cron endpoints have to be called, one of them every ten minutes. |

That rules out Vercel, Netlify and Cloudflare Pages — not because they are bad,
but because this application is a server, not a set of functions.

---

## 1. The server

**Oracle Cloud Always Free, Mumbai region** — 4 ARM cores and 24 GB, free
forever, and physically close to Indian patients. Pick **Ubuntu 24.04**.

Choose the region carefully: it cannot be changed later, and a European region
adds ~150 ms to every page load for a clinic in Pune.

Oracle's ARM capacity is often exhausted. Give it half an hour; if no instance
appears, take a **₹500/month box in Bangalore or Mumbai** from DigitalOcean,
Vultr or Linode instead. The first clinic's ₹1,299 covers three months of it,
and time spent fighting a free tier is time not spent selling.

Open ports **22, 80 and 443** in the cloud firewall *and* in `ufw`. Oracle in
particular blocks everything by default at the VCN level, which is a reliable
way to lose an hour wondering why Caddy cannot get a certificate.

---

## 2. DNS

At the registrar for `kokli.in`:

```
A     @    <server IP>
A     *    <server IP>      ← the wildcard. Without it, no clinic has a website.
```

Check it before going further — TLS will fail silently and confusingly if DNS
is not ready:

```bash
dig +short kokli.in
dig +short anything.kokli.in     # must return the same IP
```

---

## 3. Server setup

> **On Kokli's server (§7) none of this section applies** — MySQL runs in its own
> container there. This is the hand-built server's way.

```bash
# India time for the whole machine, BEFORE MySQL is installed. MySQL's clock
# (time_zone=SYSTEM), Node under pm2 and cron in §6 all follow it — and it has
# to be right before the first row is written (see the note in §7a).
sudo timedatectl set-timezone Asia/Kolkata

# Node — the version is pinned in package.json's engines field
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs git mysql-server

sudo npm install -g pm2

sudo mysql_secure_installation
openssl rand -hex 24          # the app's MySQL password: use it below and in §4
sudo mysql <<'SQL'
CREATE DATABASE physio_clinic CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'kokli'@'localhost' IDENTIFIED BY '<the password>';
GRANT ALL ON physio_clinic.* TO 'kokli'@'localhost';
-- backup:verify (§6) restores into this throwaway database, then drops it.
GRANT ALL ON `physio\_clinic\_verify`.* TO 'kokli'@'localhost';
SQL
```

MySQL runs **natively, not in a container**. It holds medical records, and a
misconfigured Docker volume is one of the most common ways to lose a database.

---

## 4. The application

```bash
git clone https://github.com/KartikVerma96/Kokli-Physio-Application.git ~/kokli
cd ~/kokli
npm ci

cp .env.example .env.local
nano .env.local
```

The values that must change from the example:

```bash
DB_USER=kokli
DB_PASSWORD=<the password from step 3>

PLATFORM_DOMAIN=kokli.in
PLATFORM_PROTOCOL=https
# No AUTH_URL — it breaks Google sign-in on clinic subdomains. See auth.config.js.

# Generate each of these. Never reuse the development values.
AUTH_SECRET=$(openssl rand -base64 32)
PLATFORM_ENCRYPTION_KEY=$(openssl rand -base64 32)
CRON_SECRET=$(openssl rand -hex 32)
```

`PLATFORM_ENCRYPTION_KEY` encrypts every clinic's Razorpay and WhatsApp
credentials. **Losing it means every clinic has to re-enter them**; changing it
has the same effect. Keep a copy somewhere other than this server.

Then the database's first contents — in this order, before the site is public:

```bash
# 1. Schema, the three plans and the platform owner — plus a demo clinic whose
#    passwords are public in this repository, removed in step 3.
npm run db:setup

# 2. Every migration, NOW, while the database is empty. They are recorded as
#    done; run for the first time later, on live data, some would rebuild live
#    tables.
npm run db:migrate

# 3. The demo clinic out. Refuses to run if any real clinic exists.
sudo mysql physio_clinic < deploy/server/remove-demo.sql

# 4. The platform owner's password — the seeded owner123 is public. Prints the
#    new one once: straight into a password manager.
npm run set-password -- owner@kokli.in --generate

# 5. A first backup, and proof that it restores.
npm run backup && npm run backup:verify
```

And the app itself:

```bash
npm run build
pm2 start npm --name kokli -- start
pm2 save
pm2 startup           # run the line it prints, so it survives a reboot
```

---

## 5. TLS and the wildcard, with Caddy

> On Kokli's server, Caddy runs in a container and gets each clinic's certificate on
> demand — see §7d. This section is the hand-built server's. **Caution:** there is no
> `caddy-dns/hostinger` module, so the wildcard below cannot be issued while kokli.in's
> DNS is at Hostinger. Use [deploy/caddy/Caddyfile](deploy/caddy/Caddyfile)'s
> on-demand set-up instead, with `localhost:3000` in place of `kokli:3000`.

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

`/etc/caddy/Caddyfile`:

```caddyfile
# One certificate covering kokli.in and every clinic subdomain.
#
# Caddy obtains and renews it automatically, but a WILDCARD certificate can only
# be issued through a DNS-01 challenge — Let's Encrypt has to see a TXT record it
# asked for. That needs a Caddy build with your DNS provider's plugin:
#
#     sudo caddy add-package github.com/caddy-dns/hostinger
#
# Substitute your registrar's plugin if the domain moves. This is the one step
# that cannot be skipped: without DNS-01 there is no wildcard, and without a
# wildcard every clinic's site shows a certificate warning.

*.kokli.in, kokli.in {
	tls {
		dns hostinger {env.HOSTINGER_API_TOKEN}
	}

	reverse_proxy localhost:3000 {
		# Socket.IO upgrades to a WebSocket. Without the real client address the
		# sign-in rate limiter in lib/loginThrottle.js would see every request as
		# coming from the proxy and throttle all clinics together. Both headers
		# are OVERWRITTEN, so a client cannot choose its own (lib/clientIp.js).
		header_up X-Real-IP {remote_host}
		header_up X-Forwarded-For {remote_host}
		header_up X-Forwarded-Proto {scheme}
	}

	encode gzip zstd
}
```

```bash
sudo systemctl edit caddy      # add: Environment="HOSTINGER_API_TOKEN=..."
sudo systemctl restart caddy
sudo systemctl status caddy
```

---

## 6. The scheduled jobs

> On Kokli's server, deploy/server/bootstrap.sh installs these jobs (§7a), in UTC
> times chosen for India and running inside the container. The lines below are for
> the hand-built server, whose clock §3 set to India time.

```bash
crontab -e
```

```cron
# The jobs' bearer token — the value from .env.local. Without this line every
# call below is refused.
CRON_SECRET=<the value from .env.local>

# Subscription lifecycle: trials ending, grace periods, cancellations that have
# run out, and the nightly cleanup of expired OTPs and reset tokens.
30 2 * * * curl -sf -X POST -H "authorization: Bearer $CRON_SECRET" https://kokli.in/api/cron/subscriptions >/dev/null

# Appointment reminders, package nudges and review requests. Every ten minutes,
# as the route asks: a reminder is only useful at roughly the right moment.
*/10 * * * * curl -sf -X POST -H "authorization: Bearer $CRON_SECRET" https://kokli.in/api/cron/whatsapp >/dev/null

# Backups, before the day starts. `backup:verify` restores the newest dump into
# a throwaway database — an unverified backup is not a backup.
0 2 * * * cd ~/kokli && npm run backup >> backups/backup.log 2>&1
0 3 * * 0 cd ~/kokli && npm run backup:verify >> backups/verify.log 2>&1
```

**Copy the backups off this machine.** A backup on the same disk as the database
does not survive the failure it exists for. Any S3-compatible bucket with a
lifecycle rule will do.

---

## 7. Production: Kokli's server

A Hostinger KVM 2 in Mumbai (Ubuntu 24.04, 2 vCPU, 8 GB, 100 GB, 2 GB swap) that runs
Kokli and nothing else. The app, MySQL and Caddy run in containers; GitHub Actions
builds every image and deploys it. Nothing in §1–§6 is needed on it. Once this section
is done, deploying is `git push` to `main`.

```
git push ──► GitHub ──► CI (ci.yml): lint, build, the full suite
                          └─ passed on main ──► Deploy (deploy.yml)
                                                  image: build, boot, schema/migrations/backup/restore, push to ghcr.io
                                                  deploy: ssh → deploy.sh on the server: backup → migrations → swap → health → (roll back)

patients ──► kokli-caddy :80/:443 ──kokli-network──► kokli (app) ──kokli-internal──► kokli-mysql
```

**Nothing is built on the server.** The image is built and proven on GitHub's runner —
it boots, builds the real schema, applies every migration, and a backup of it
restores — and only then pushed to `ghcr.io`, where the server pulls it from. The full
suite runs there too: it drives a Next.js dev server that holds every compiled route
in memory, gigabytes of it.

**What Kokli's containers keep to:**

- **Ports**: only Caddy publishes any (80 and 443). The app and MySQL publish none, so
  their privacy never depends on the firewall — Docker's published ports go around ufw.
  Caddy reaches the app over `kokli-network`; health checks run inside the container.
- **Memory**: the app's container is capped at 1.5 GB, so a leak ends in Kokli's own
  restart; if the machine ever runs out, the kernel considers the app and MySQL first.
- **Disk**: a deploy stops before it starts with less than 2 GB free, and the server
  keeps the three versions deployed last, not more.
- **The crontab** gets one marked block; every other line stays as it is, and if the
  crontab cannot be read, bootstrap stops instead of writing it.

**Certificates.** `kokli.in` and `www.kokli.in` (which redirects to `kokli.in`) get
ordinary certificates when Caddy starts. A clinic's subdomain gets its own the first
time anyone opens it: Caddy holds that handshake for a few seconds, asks the app
whether the name belongs to a clinic (`app/api/tls/ask`), and only then asks Let's
Encrypt. A name that is not a clinic's gets no certificate, and its handshake fails.
No wildcard: that needs a DNS challenge, an API token on the server able to rewrite
all of kokli.in's DNS, and Caddy has no module for Hostinger's. Let's Encrypt allows
50 new certificates a week for kokli.in; renewals do not count. Caddy renews every
certificate itself.

What lives where on the server:

```
~/kokli-src/                   a clone of the repository: bootstrap.sh and the first image come from it
~/kokli/                       the app
  docker-compose.yml           this commit's, put there by every deploy (the one before it: *.prev)
  docker-compose.override.yml  this server's part: the two networks, no published port
  .env.local                   production secrets — mode 600, never in git or GitHub
  .env                         KOKLI_IMAGE=ghcr.io/<owner>/kokli:<commit> — what is live; deploys write it
  .deployed                    the images deployed, newest last
  .docker/                     the registry login — only for the length of a deploy's pull
  deploy-<run>.*               each deploy (kept a month): .sh the script GitHub Actions sent,
                               .compose.yml / .override.yml the commit's compose files,
                               .log its log, .result its exit code, -app.log (mode 600)
                               the new version's own log if it never became healthy
  .kokli.lock                  taken by every deploy, the nightly backup and the restore test
  backups/                     the nightly dumps (newest 30), each with its .counts.json
  backups/predeploy/           a dump before every deploy (newest 10)
  backup.log, cron.log         the scheduled jobs' output
~/kokli-db/                    the database — a separate Compose project
  docker-compose.yml, .env (the two MySQL passwords), init/01-grants.sql
~/kokli-proxy/                 Caddy — a separate Compose project
  docker-compose.yml, caddy/Caddyfile, .env (KOKLI_DOMAIN, from PLATFORM_DOMAIN)
volume kokli-db-data           the data itself. External: Compose never deletes it,
                               not even with `docker compose down -v`
volume kokli-caddy-data        the certificates and the Let's Encrypt account (external too)
```

### 7a. The server, once

As root. The clock stays on **UTC**: the cron times in bootstrap.sh are UTC, and
bootstrap refuses any other. India time lives in MySQL (`+05:30`) and in the app's
image (`TZ`), never on the host.

```bash
timedatectl set-timezone Etc/UTC
apt-get update && apt-get -y full-upgrade && apt-get -y install ufw unattended-upgrades git
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp && ufw --force enable

# Key-only SSH. 00- sorts before cloud-init's 50-, and sshd keeps the first value it reads.
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' \
  > /etc/ssh/sshd_config.d/00-kokli.conf && sshd -t && systemctl reload ssh
```

Docker from Docker's own repository (docs.docker.com/engine/install/ubuntu), with
`docker-compose-plugin`, and `/etc/docker/daemon.json` capping container logs:
`{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" } }`.

The account that runs Kokli, and that GitHub Actions logs in as. Its `docker` group is
root in all but name, so it gets nothing else. Two keys: yours, and a deploy key made
for GitHub alone — `restrict` takes away forwarding and terminals, which a deploy
never needs:

```bash
adduser --disabled-password --gecos '' kokli && usermod -aG docker kokli
install -d -m 700 -o kokli -g kokli /home/kokli/.ssh
cat > /home/kokli/.ssh/authorized_keys <<'KEYS'
ssh-ed25519 AAAA…your key… you
restrict ssh-ed25519 AAAA…the deploy key… kokli-github-deploy
KEYS
chown kokli:kokli /home/kokli/.ssh/authorized_keys && chmod 600 /home/kokli/.ssh/authorized_keys
```

Then, as `kokli`. The repository is public, so the server clones it without
credentials:

```bash
git clone https://github.com/KartikVerma96/Kokli-Physio-Application.git ~/kokli-src
bash ~/kokli-src/deploy/server/bootstrap.sh
```

A run that worked ends with **`== Done`**. Anything else stopped on an `ERROR` that
says what to fix; fix it and run it again. To run it again later, first
`git -C ~/kokli-src pull --ff-only` — it refuses an out-of-date copy. Re-run it after
changing `deploy/caddy/Caddyfile`: it validates the new file before installing it, and
reloads Caddy.

[bootstrap.sh](deploy/server/bootstrap.sh) never prints a secret or puts one on a
command line, never overwrites a secret file, never touches a data volume, and never
replaces a compose file already in place — after the first deploy the deploy owns
`~/kokli`'s, and a difference in `~/kokli-db`'s is reported for a person to apply,
because re-creating MySQL is the one step that can stop every clinic at once.

| It makes | Why |
|---|---|
| network `kokli-network` | Caddy reaches the app by its name, `kokli` |
| network `kokli-internal` (`--internal`: no route to the internet) | the only way to MySQL, which publishes no port at all |
| volume `kokli-db-data` | the database's files, outside any Compose project |
| `~/kokli-db/.env`, `~/kokli/.env.local` | freshly generated secrets, from [env.local.example](deploy/server/env.local.example), checked by [check-env.js](deploy/server/check-env.js) |
| `kokli-mysql` started, and checked | MySQL 9.7 with **`--default-time-zone=+05:30`** and **utf8mb4_unicode_ci** — see the note below. Root can log in only from inside its own container |
| `kokli-caddy` in `~/kokli-proxy`, and volume `kokli-caddy-data` | TLS for kokli.in and every clinic, and the redirects from `http://` and `www` (§7d). Its Caddyfile is validated before it is installed |
| a marked block in the crontab | 02:00 IST backup, 02:30 subscriptions, Sunday 03:00 restore test, WhatsApp every 10 minutes. The backup and the restore test run in a container of their own, under the lock a deploy takes, so a deploy can neither kill one half-way nor start under one |

**Until DNS points here (§7d), stop Caddy:** `cd ~/kokli-proxy && docker compose stop`.
Every certificate it asks for before then fails, and Let's Encrypt limits failed
attempts per hour.

Then, **before anything else, copy `PLATFORM_ENCRYPTION_KEY` off the server** into a
password manager. It encrypts every clinic's Razorpay and WhatsApp credentials; lose
it and every clinic has to reconnect both, and backups do not contain it:

```bash
grep '^PLATFORM_ENCRYPTION_KEY=' ~/kokli/.env.local; clear
```

> **India time, on both sides.** Appointment times are stored as the clinic's wall
> clock and compared with MySQL's `NOW()`. The server's clock is UTC, so without the
> two settings reminders go out 5.5 hours late, cancellations inside the refund window
> get refunded, and "today" changes at 05:30. The image sets `TZ=Asia/Kolkata`; the
> database runs `+05:30`. They must always match — one without the other is worse than
> neither — and it has to be true before the first row is written, because DATETIME
> never converts afterwards.

### 7b. The database's first contents, once

The first image is built on the server from the clone; GitHub Actions builds every one
after it. Run these in order, before DNS sends anyone to the site. Steps 1 and 3 run
**once**: setup-db refuses a database that already has tables, and the demo clinic is
already gone. Steps 2, 4, 5 and 6 are safe to repeat.

```bash
cd ~/kokli-src && git pull --ff-only && TAG=$(git rev-parse --short=12 HEAD)
docker build -t kokli:$TAG --build-arg NEXT_PUBLIC_SITE_URL=https://kokli.in --build-arg KOKLI_VERSION=$TAG .

# Which image ~/kokli runs — written into .env, the file Compose reads by itself.
# Not exported: a variable in your shell would outrank .env in every later
# `docker compose` typed in that shell, deploys included.
echo "KOKLI_IMAGE=kokli:$TAG" > ~/kokli/.env && cd ~/kokli

# 1. Schema, the three plans and the platform owner — plus the demo clinic, removed
#    in step 3. Its output lists the demo passwords, so it is kept off the screen.
docker compose run --rm --no-deps -T kokli node scripts/setup-db.js </dev/null | grep 'Database ready'

# 2. Every migration, NOW, while the database is empty. They are recorded as done;
#    run for the first time later, on live data, some would rebuild live tables.
docker compose run --rm --no-deps -T kokli node scripts/migrate.js </dev/null

# 3. The demo clinic out: its logins are in this repository, so on a public server
#    anyone could sign in as the admin of a live clinic. Refuses to run if any real
#    clinic exists.
docker exec -i kokli-mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot physio_clinic' \
  < ~/kokli-src/deploy/server/remove-demo.sql

# 4. The platform owner's password: long, random, into a file only you can read.
#    The seeded owner123 is public. --stdin keeps it out of every command line.
( umask 077; openssl rand -base64 24 > ~/kokli/OWNER-PASSWORD.txt )
docker compose run --rm --no-deps -T kokli node scripts/set-password.js owner@kokli.in --stdin \
  < ~/kokli/OWNER-PASSWORD.txt

# 5. A first backup, and proof that it restores.
docker compose run --rm --no-deps -T kokli node scripts/backup.js </dev/null
docker compose run --rm --no-deps -T kokli node scripts/backup.js --verify </dev/null

# 6. Start it, and ask it how it is. It takes a few seconds to answer.
docker compose up -d --no-build
for i in $(seq 1 30); do
  docker exec kokli node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>r.text()).then(t=>console.log(t)).catch(()=>process.exit(1))" && break
  sleep 2
done
#    → {"ok":true,"version":"<the commit>"}
```

Every later image comes from GitHub Actions (§7c), under the registry's name. Deploys
clean up only that name, so once the first one from GitHub is live, remove this one by
hand: `docker image rm kokli:<TAG>`.

**Sign in** — once §7d is done — at `https://kokli.in/login`, as `owner@kokli.in` with
the password in `~/kokli/OWNER-PASSWORD.txt`. Store it in a password manager and
delete the file. `owner@kokli.in` has no mailbox, so password reset cannot reach it; to
use a real address instead:

```bash
docker exec -i kokli-mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot physio_clinic' \
  <<< "UPDATE users SET email = 'you@example.com' WHERE email = 'owner@kokli.in';"
```

The integrations in `~/kokli/.env.local` — SMTP, Google, Razorpay, WhatsApp, TURN —
start empty; each falls back to printing to the log. Fill them in as §7f shows.

Never run `npm run db:reset` (or `setup-db --reset`) on this server: it does not
recreate the database, and half-empties a current one.

### 7c. GitHub Actions, once

Repository → Settings → Secrets and variables → Actions:

| Kind | Name | Value |
|---|---|---|
| variable | `KOKLI_DEPLOY_HOST` | the server's IP address — set this **last**: it switches deploys on |
| variable | `KOKLI_DEPLOY_USER` | `kokli` |
| variable | `KOKLI_SITE_URL` | `https://kokli.in` — compiled into the JavaScript browsers download |
| variable | `KOKLI_SSH_KNOWN_HOSTS` | the output of `ssh-keyscan -t ed25519 <server IP>`: nothing is trusted on first sight |
| secret | `KOKLI_SSH_KEY` | the private half of the `restrict` deploy key from §7a |

Until `KOKLI_DEPLOY_HOST` is set, every Deploy run is skipped, not failed. From then on
a push to `main` deploys once CI passes, and Actions → Deploy → Run workflow deploys
the tip of `main` by hand, without waiting for CI.

The image goes to `ghcr.io/<owner>/kokli`, pushed with the run's own `GITHUB_TOKEN`:
the registry needs no setting, and the server's login with that token is undone when
the deploy ends. The package is public, like the repository — the image holds the
code, never a secret; those stay in `~/kokli/.env.local`.

The very first push, the one that creates the package, can be refused part-way with
`denied`: GHCR creates a package from the first manifest that reaches it and refuses
the others arriving in the same moment. Re-run the job — the package exists by then.
(It happened here, on 2026-12-10.) A `denied` on a package that already exists means
the repository has no write access to it: the package's settings → Manage Actions
access.

### 7d. DNS and Caddy, once

At Hostinger (hPanel → Domains → kokli.in → DNS), both pointing at the server:

| Type | Name | Points to |
|---|---|---|
| A | `@` | the server's IPv4 address |
| A | `*` | the server's IPv4 address |

No AAAA record: through Docker, every IPv6 visitor would arrive from one internal
address and share one sign-in throttle (see the Caddyfile). Lower the TTL to 300 a day
before switching, so a mistake is five minutes long.

Once `dig +short kokli.in @1.1.1.1` gives the server's address, start Caddy and watch
it get kokli.in's and www's certificates:

```bash
cd ~/kokli-proxy && docker compose up -d
docker logs -f kokli-caddy 2>&1 | grep -i 'certificate obtained'     # Ctrl-C after both
```

Then check from anywhere else:

```bash
curl -s https://kokli.in/api/health                          # {"ok":true,"version":"<commit>"}
curl -sI http://kokli.in/ | head -1                          # 301 or 308 → https
curl -sI https://www.kokli.in/ | grep -i location            # https://kokli.in/
curl -s -o /dev/null -w '%{http_code}\n' 'https://kokli.in/api/tls/ask?domain=kokli.in'   # 404 from outside
curl -sS -o /dev/null https://no-such-clinic.kokli.in/       # fails: no clinic, no certificate
echo | openssl s_client -connect kokli.in:443 -servername <a clinic>.kokli.in 2>/dev/null \
  | openssl x509 -noout -subject -issuer -enddate            # CN = <a clinic>.kokli.in, ~90 days out
```

An invented `X-Real-IP` must get nowhere — the sign-in throttle counts attempts by it.
The Caddyfile's `header_up X-Real-IP {remote_host}` writes over whatever the client
sent; never remove that line. To see it work, put a header-echo container on
`kokli-network` for a minute and point a test request through Caddy at it — the
address it reports must be yours, not the one you sent.

Let's Encrypt no longer emails before a certificate expires. Put `https://kokli.in`
and one clinic subdomain on an uptime monitor with certificate-expiry alerts.

### 7e. What a push does

| Pushed to | CI: lint, build, the full suite | Deploy: image built (lint included), booted, backup tested, pushed | Deployed |
|---|:-:|:-:|:-:|
| `main`, `KOKLI_DEPLOY_HOST` set | ✓ | ✓ once CI passes | ✓ |
| `main`, `KOKLI_DEPLOY_HOST` unset | ✓ | — | — |
| a pull request | ✓ | — | — |
| another branch | — | — | — |

The image gets its registry name (`ghcr.io/<owner>/kokli:<commit>`) only after it has
booted and passed its backup round trip on GitHub's runner; until then it has a name of
that run's own and never leaves the runner.

**The deploy runs on the server, not on GitHub.** The workflow sends
[deploy/server/deploy.sh](deploy/server/deploy.sh), starts it detached, and follows its
log, `~/kokli/deploy-<run>.log`. So stopping the run — Cancel, a timeout, a dropped
connection — never stops a deploy half-way through the swap: it carries on to its end,
live or rolled back, and the log says which. Step by step, and what each failure does:

| Step | If it fails |
|---|---|
| checks the server ([preflight.sh](deploy/server/preflight.sh)): Docker, Compose, `.env.local`, `backups/`, 2 GB free, the two networks, `kokli-mysql` healthy — and warns if `kokli-caddy` is not running | stops, printing the command that fixes it |
| waits for `~/kokli/.kokli.lock` — a running nightly backup or restore test finishes first | after 25 minutes, stops; nothing changed |
| a newer deploy was started while this one waited? | stops; nothing changed — the newer one goes ahead |
| pulls the image from `ghcr.io`, logged in with the run's `GITHUB_TOKEN` for the pull alone (or finds it already here) | stops; nothing changed |
| checks this commit's compose files against this server's settings | stops; nothing changed |
| backs up the database **with the new image**, into `backups/predeploy` | stops; nothing changed — and it proves the new image reaches MySQL first |
| applies the new image's migrations (`--strict`: even an "already done" error stops it), while the old version keeps serving; a schema change waits at most 30 s for the tables it needs | stops before the swap; the old version stays live. Statements that did apply stay applied. MySQL's error is shown with any data value masked |
| swaps the compose files and the container; gives `/api/health` 90 s — every probe with a time limit of its own — to report the new commit from the new image | **puts the previous image and compose files back**, checks that they are healthy, and fails the run. The new version's own log goes to `~/kokli/deploy-<run>-app.log` (mode 600), not into the Actions log: it can hold patients' details |
| keeps the three images deployed last, plus `:rollback` (the one just replaced) and `:latest`; removes the image name's other tags more than six hours old. A clean-up that fails is only a warning: the new version is already live | — |
| `https://kokli.in/api/health`, asked from the server through DNS, TLS and Caddy | the run ends with a **warning**: the app is fine; DNS, TLS or Caddy is not |

If the workflow loses contact with the server mid-deploy, it keeps asking for five
minutes, then says so — **lost contact** is not **failed**: read the deploy's own log
and result on the server before touching anything.

**The swap is not invisible:** for about five seconds Caddy answers 502, and a video
call in progress drops. Merge to `main` outside clinic hours.

**Migrations ship with the code, and run before it.** Every deploy applies the new
image's migrations while the old version is still serving, and a rollback puts the
old code back on the new schema. So a migration must leave the schema usable by the
code before it:

- **Additive only**: a new table, a new column with a default, a new index.
- **Dropping or renaming** something comes in a later release, once no code that
  production might roll back to still uses it.
- Never edit a migration that has shipped: it is recorded statement by statement, and
  an edited statement is a new one. Write the next file instead.

### 7f. By hand

```bash
curl https://kokli.in/api/health                 # which commit is live
cd ~/kokli && docker compose logs -f kokli       # the app's log
tail ~/kokli/backup.log ~/kokli/cron.log         # the scheduled jobs
ls -t ~/kokli/deploy-*.log | head -3             # the latest deploys' logs
docker logs --tail 50 kokli-caddy                # Caddy: certificates, refused names

# Change a setting: edit, check, then RECREATE (restart does not re-read env files)
nano ~/kokli/.env.local
docker run --rm -v ~/kokli/.env.local:/env:ro -v ~/kokli-src/deploy/server/check-env.js:/c.js:ro \
  node:24-bookworm-slim node /c.js /env
cd ~/kokli && docker compose up -d --no-build

# Go back to an earlier version: one of the three deployed last (newest last), or
# :rollback — the one the last deploy replaced. Migrations are additive, so an
# older version runs on today's schema.
cat ~/kokli/.deployed; docker image ls ghcr.io/kartikverma96/kokli
cd ~/kokli && echo "KOKLI_IMAGE=ghcr.io/kartikverma96/kokli:<commit>" > .env && docker compose up -d --no-build

# Which migrations has this database not had yet? (Deploys apply them; this only looks.)
cd ~/kokli && docker compose run --rm --no-deps -T kokli node scripts/migrate.js --pending </dev/null

# A backup now, under the same lock as everything else
cd ~/kokli && flock .kokli.lock docker compose run --rm --no-deps -T kokli node scripts/backup.js </dev/null
```

**Disaster recovery** — putting a dump back into the live database. One block, pasted
whole: it stops at the first thing that fails. The app is stopped first, so nothing
writes while tables are being replaced; the state being replaced is dumped first, in
case the wrong file was picked; and the migrations run again afterwards, because a
dump older than the last migration brings back the older schema.

```bash
cd ~/kokli && ( set -euo pipefail
  f=~/kokli/backups/<file>.sql.gz
  gunzip -t "$f"                                         # the file is whole
  exec 9>>.kokli.lock; flock 9                           # no deploy or backup meanwhile
  docker compose stop kokli
  docker compose run --rm --no-deps -T -e BACKUP_DIR=/app/backups/before-restore kokli node scripts/backup.js </dev/null
  gunzip -c "$f" | docker exec -i kokli-mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot physio_clinic'
  docker compose run --rm --no-deps -T kokli node scripts/migrate.js </dev/null
  docker compose start kokli
  echo "restored $f"
)
```

If it stopped **before** the restore line (the file is damaged, the safety dump
failed), nothing was replaced: `docker compose start kokli` brings the site back as it
was. If it stopped **at or after** it, leave the app stopped and get help: the newest
file in `~/kokli/backups/before-restore` is the state from just before. Tables created
after the restored dump was taken stay as they are, and WhatsApp reminders sent after
it may go out a second time.

**Two pools of backups:** `~/kokli/backups` keeps the 30 newest nightly dumps (a month),
`~/kokli/backups/predeploy` the 10 newest taken before a deploy, so a busy day of
deploys never pushes nightly history out. Every Sunday the restore test restores the
newest nightly dump into a throwaway database and compares it with the row counts
recorded when it was taken; its verdict is the last lines of `~/kokli/backup.log`.

**Copy the backups off this server.** They sit on the same disk as the database, so a
lost disk loses both. Any S3-compatible bucket with a lifecycle rule will do — until
then, the nightly dump protects against mistakes, not against losing the machine.

### 7g. Taking Kokli off this server

Everything Kokli added, in the order to remove it. Deploys go **first**: on GitHub,
delete the variable `KOKLI_DEPLOY_HOST`, so no push deploys half-way through. Then the
cron block, whose jobs would otherwise keep running against things that are gone. Copy
the backups somewhere safe before the last steps — they are the clinics' records.

```bash
crontab -e                       # delete the lines from "# >>> kokli" to "# <<< kokli <<<"
cd ~/kokli-proxy && docker compose down           # Caddy: from here on nothing answers
cd ~/kokli && docker compose down                 # the app (never -v here or below)
cd ~/kokli-db && docker compose down              # MySQL; its data stays in the volume
docker network rm kokli-network kokli-internal
docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E '(^|/)kokli:' | xargs -r docker image rm
# Only once the data is safely elsewhere:  docker volume rm kokli-db-data kokli-caddy-data
# Then: ~/kokli, ~/kokli-db, ~/kokli-proxy, ~/kokli-src; and on GitHub the other KOKLI_*
# settings, the KOKLI_SSH_KEY secret and the ghcr.io/<owner>/kokli package.
```

---

## 8. Docker by hand, on a laptop

From a checkout of the repository, with MySQL in a throwaway container. In
`.env.local`, point the app at it:

```bash
DB_HOST=db
DB_USER=root
DB_PASSWORD=devpassword    # the profile's default root password
```

```bash
docker compose --profile local-db up -d --build
docker compose run --rm kokli node scripts/setup-db.js     # schema and demo data, once
```

The `local-db` profile runs the same MySQL as production (9.7, `+05:30`,
utf8mb4_unicode_ci). It must never be used on a server: its data is an ordinary
volume, one `docker compose down -v` from gone.

---

## 9. Before the first real clinic

Done in this repository:

- [x] The demo-accounts box on the sign-in page only exists in development builds
- [x] Backups restore — the image uses MySQL's own client, and every deploy proves a
      backup of the real schema restores before the image is pushed
- [x] A login code is never printed to a production log

Done once on the server (§4, or §7a and §7b) — on Kokli's server, 2026-12-10:

- [x] Fresh secrets generated; a copy of `.env.local` off the server (2026-12-11)
- [ ] `PLATFORM_ENCRYPTION_KEY` in a password manager
- [x] India time on both sides, before the first row
- [x] The demo clinic removed and the owner password replaced
- [x] Every migration run while the database was empty
- [x] `backup.js --verify` passed (2026-12-11)
- [x] GitHub Actions set up (§7c), and one deploy gone through it
- [x] DNS on this server (§7d); certificates for kokli.in and www.kokli.in

Still to do:

- [ ] Kokli taken off the old shared server (OVH, Warsaw), by someone with access to
      it: its cron block first, then the containers, the Jenkins job and its `KOKLI_*`
      settings and `kokli-*` credentials, and any proxy hosts and certificate for kokli.in in
      Nginx Proxy Manager. The steps for that server are in its own version of this
      file: `git show 9b38ee1:DEPLOYMENT.md`, §7g
- [ ] Email for `support@kokli.in` and `hello@kokli.in` (MX records) — the site shows both
- [ ] SMTP, with SPF, DKIM and DMARC on kokli.in — without it, password reset cannot work
- [ ] Google OAuth: `https://kokli.in/api/auth/callback/google` registered, consent screen
      **In production** (otherwise 100 accounts at most)
- [ ] Razorpay: live keys, webhook at `https://kokli.in/api/billing/webhook`
- [ ] WhatsApp (Meta) and a TURN server, when those features are switched on
- [ ] Backups copied off the server, automatically, and a failed nightly backup or
      restore test alerting someone (a dead-man's-switch ping such as healthchecks.io)
- [ ] An uptime monitor with certificate-expiry alerts on kokli.in and one clinic
- [ ] The legal pages carry the real company details (they already do — `config/platform.js`)
