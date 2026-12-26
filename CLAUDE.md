# OpenVPS: project context for AI assistants

Read this first. It is the hand-off document for any new AI session (Claude Code reads
`CLAUDE.md` automatically; `AGENTS.md` points here for other tools). **Keep it up to date:**
when a session changes architecture, conventions, status or workflow, update this file in
the same change.

## What OpenVPS is

An open-source (MIT), self-hosted control panel for a single Ubuntu 24.04 VPS, aimed at
developers running Node.js apps. Repo: https://github.com/delowardhushor/openvps
(maintainer: `delowardhushor`). Built from a BRD with phases:

| Phase | Version | Status |
|---|---|---|
| 1 Foundation: installer, auth, dashboard | v0.1.0 | ✅ released |
| 2a Applications: PM2, agent, env vars | v0.2.0, v0.2.1 (provision hang fix) | ✅ released |
| 3 Sites, domains, SSL (Nginx + Certbot) | v0.3.0 | ✅ built; release in progress (see "Current state") |
| MongoDB browser + MongoDB auto-install | v0.5.0, v0.5.1 | ✅ released (0.5.1 adds Ubuntu 20.04 install via MongoDB 7.0 and the view fix) |
| Files page (file manager) + low-end resource work | v0.6.0 | ✅ built and version-bumped; maintainer commits, tags `v0.6.0`, pushes |
| 2b Git deployments (CI/CD), web terminal, IP allow list | v0.7.0 | ✅ built and version-bumped; released; new features not yet exercised end to end on a real Linux host |
| Git deployments for React/static sites | v0.8.0 | ✅ built and version-bumped; maintainer commits, tags `v0.8.0`, pushes; not yet tried with real Nginx on Ubuntu |
| 4 Backups (MongoDB, files, S3) | v0.4.0 | ✅ released; encryption and panel-DB backup still open; real-tools CI test written (`backups-e2e.sh`), workflow step to be added by the maintainer |
| 5 Public release / 6 Future (multi-server, teams, MFA) | later | — |

Details: `docs/roadmap.md`, `CHANGELOG.md`.

## Hard design rules (do not break)

- **Zero runtime npm dependencies on the server.** Only Node built-ins: `node:http`,
  `node:sqlite`, `node:crypto`, `node:test`. Node >= 22.13. TypeScript is run via type
  stripping in dev/tests (`erasableSyntaxOnly`, `rewriteRelativeImportExtensions`; imports use
  `.ts` extensions) and compiled with `tsc` for releases. No enums/namespaces/parameter properties.
- **Panel is unprivileged.** `openvps.service` runs as user `openvps`, `ProtectSystem=strict`,
  no capabilities, HTTPS on port 7443 with a self-signed cert by default.
- **All root work goes through the agent** (`openvps-agent.service`, root, moderate sandbox:
  `ProtectSystem=full` + `ReadWritePaths=-/etc/nginx -/etc/letsencrypt`). Unix socket
  `/run/openvps-agent/agent.sock` (root:openvps 0660, dir 0750), one JSON-line request per
  connection, **fixed allowlist of named actions** in `server/src/agent/spec.ts`
  (`AGENT_ACTIONS`). Never add an action that takes a command string. Validate in panel *and*
  agent. The one deliberate exception to free-form input is `terminal.open` (maintainer's decision):
  an interactive shell that runs **only as `ovapps`, never root**, behind a password prompt.
  Do not extend it to root.
- **Apps run as `ovapps`** under OpenVPS's bundled PM2 (`/opt/openvps/pm2`, daemon =
  `openvps-apps.service`, `Type=forking`, `pm2 resurrect`). Code lives in `/srv/apps`.
  Root's existing PM2 is **control-only** (list/start/stop/restart/reload/logs); OpenVPS never
  creates root processes. The agent never spawns a PM2 daemon if one is down.
- **Never touch what we don't own.** Nginx: only `openvps-*.conf` files; hand-made sites are
  read-only and their domains are refused. Root PM2 config is never edited.
- **Every Nginx change**: `nginx -t` before (refuse if already broken) and after; exact undo on
  failure; then reload. Certbot: `certonly --webroot -w /var/lib/openvps-agent/acme
  --cert-name openvps-<name> --deploy-hook "systemctl reload nginx"`, fixed args only.
  Renewal is left to Certbot's own timer.
- **Backups**: the agent holds no credentials. MongoDB connection strings and S3 keys are sealed
  in the panel DB and sent with each `backup.*` request; MongoDB gets its URI through a `0600`
  `--config` file in the job's staging dir (never argv); errors are scrubbed. Backup jobs are
  background jobs in the agent (one at a time, `busy` otherwise); the panel polls `backup.job`.
  Local backups: `/var/backups/openvps` (root 0700). File sources/restores must resolve inside
  `backups.fileRoots`. Retention only touches artifacts named after the plan.
- Secrets: app env vars sealed with AES-256-GCM (`secretbox.ts`, key file `secret.key`),
  write-only in the UI/API, redacted in logs/audit (`redact.ts`).
- Every mutating API call is audited (`audit.ts`, actions like `app.create`, `site.update`,
  `certificate.issue`).
- Security headers/CSRF: mutating requests need header `x-openvps-request: 1` plus
  Sec-Fetch-Site/Origin checks; session cookie `__Host-ovps_sid`, HttpOnly, SameSite=Strict.

## Repository layout

```
server/src/
  main.ts, bootstrap.ts, app.ts      panel entry, wiring, HTTP app (security headers, clientIp, CSRF)
  config.ts                          /etc/openvps/config.json + OPENVPS_* env, strict validation
  context.ts                         AppContext passed to routes (db, stores, agent client, ...)
  http/core.ts, http/static.ts       tiny router, HttpError, SPA static serving
  auth/                              scrypt passwords, sessions, rate limit, setup token, users
  db/index.ts, db/migrations.ts      node:sqlite; forward-only numbered migrations (1 initial, 2 apps, 3 sites, 4 backups, 5 mongo_connections, 6 git deployments, 7 site deployments)
  routes/system.ts|auth.ts|apps.ts|sites.ts|backups.ts   HTTP API (agentError() maps agent codes -> HTTP)
  apps-store.ts, sites-store.ts      SQLite records for apps (sealed env) and sites (spec JSON)
  backups-store.ts, backups.ts       backup plans/destinations/run history; BackupService = job polling + scheduler
  metrics/, system/                  /proc metrics collector, systemd service status
  cli.ts                             `openvps` local CLI (reset-password, unlock, setup-token, audit, backup-db...)
  agent.ts                           agent entry + buildAgent()/buildSites() (paths, systemd/nginx control)
  agent-client.ts                    panel -> agent socket client
  agent/spec.ts                      THE protocol: action allowlist + AppSpec validation
  agent/server.ts                    socket server + dispatcher (createDispatcher)
  agent/pm2.ts, apps.ts, runtimes.ts PM2 control, app apply/remove, Node runtimes
  agent/sites-spec.ts                SiteSpec {name, domains, type proxy|static|spa|panel, upstreamPort, root, https, forceHttps, hsts, maxBodyMb}
  agent/nginx-parse.ts               nginx config tokenizer/parser (existing servers, conflicts, layout)
  agent/nginx-render.ts              renders openvps-<name>.conf (+ openvps-00-shared.conf map)
  agent/sites.ts                     SitesManager: status, certificates, apply/remove with undo, checks, issue
  agent/exec.ts                      runTool (execFile, no shell, PATH incl. /snap/bin)
  agent/backup-spec.ts               backup model, schedule maths (nextRun), manifest, all validation (panel+agent)
  agent/backup.ts                    BackupManager: jobs, tar/mongodump, artifacts+sidecar manifest, retention, restore, verify
  agent/s3.ts                        SigV4 S3 client on node:http(s) (multipart, list, head, get, delete)
  mongo/                             panel-side MongoDB browser: bson, query-lang, uri, scram, client (OP_MSG), pool, browse (read-only commands)
  mongo-store.ts, routes/mongo.ts    saved connections (sealed) and /api/mongo/*
  agent/deploy-spec.ts, deploy.ts, deployworker.ts   Git deployments (worker runs as ovapps)
  deploys.ts, deploys-store.ts, routes/deploys.ts, ssh-key.ts   panel side, webhooks, deploy keys
  agent/terminal.ts, terminals.ts, routes/terminal.ts          web terminal (python3 pty, SSE)
  auth/ip-allowlist.ts, routes/security.ts                     allowed IP addresses
server/test/                         node:test suites; agent-fixture.ts (fake pm2 + temp nginx tree + fake certbot + fake mongodump/restore); fake-s3.ts (in-memory S3)
web/src/                             React (Vite) SPA, no UI library; plain CSS in styles.css (light/dark tokens)
  api.ts (typed client), router.ts, format.ts, components/ (BackupBits, PlanForm, ...), pages/ (BackupsPages)
scripts/install.sh|upgrade.sh|uninstall.sh|provision.sh   bash, shellcheck-clean (-S warning)
scripts/package-release.sh           builds release/openvps-<ver>.tar.gz (+ bundled PM2) and .sha256
scripts/ci/apps-e2e.sh, sites-e2e.sh, backups-e2e.sh   real-systemd end-to-end tests run on GitHub runners
packaging/                           systemd units, openvps CLI wrapper, config.example.json
docs/                                installation, applications, sites, backups, configuration, upgrading,
                                     uninstalling, recovery, architecture, security, development, roadmap
```

On the server: `/opt/openvps/releases/<ver>` + `current` symlink (atomic switch),
`/opt/openvps/node` (private Node), `/etc/openvps/config.json` (root:openvps 0640),
`/var/lib/openvps` (DB, DB snapshots), `/var/lib/openvps-agent` (state, app specs, `acme/`),
`/var/backups/openvps` (local backups, root 0700),
`/usr/local/bin/openvps`.

## Commands

```bash
npm ci                     # root workspace (server + web)
npm run typecheck          # server + web
npm test                   # server tests (node:test, --test-concurrency=1)
npm run build              # tsc for server, vite build for web
npm run dev:server         # OPENVPS_DEV=1: HTTP on 127.0.0.1:7800, data in ./.data
npm run dev:web            # Vite dev server
bash scripts/package-release.sh
shellcheck -S warning scripts/*.sh scripts/ci/*.sh packaging/*.sh
```

Known: on macOS, 6 pre-existing tests (agent.test.ts, apps-api.test.ts) fail because of `/var` vs
`/private/var` realpaths; they pass on Linux CI. Backup tests need `tar` (present on macOS and Linux).

Tests that use the real `nginx` binary skip unless running as root (`nginx -t` binds port 80);
`realNginxSkip()` in `server/test/agent-fixture.ts`. CI covers them in `sites-e2e.sh` (root,
real Nginx + Certbot + Pebble test CA).

## Install / upgrade behaviour (important when changing scripts)

- `install.sh`: preflight, checksum-verified package, private Node, `openvps` user, config,
  self-signed TLS (CN fixed to "OpenVPS"), units, then runs `provision.sh`. Rolls back only what
  this run created. Never enables ufw unless `--open-firewall`.
- `upgrade.sh`: DB snapshot, new release dir, atomic symlink switch, health check, rollback on
  failure, then runs `provision.sh` (so new units/agent changes apply automatically).
- `provision.sh` (idempotent): `ovapps` user, `/srv/apps`, bundled PM2, detects root's PM2
  **without starting a login/interactive shell** (that hung v0.2.0 in a TTY), acme dir, checks
  Nginx/Certbot, installs/restarts agent + apps units.
- `uninstall.sh [--purge]`: keeps websites created in OpenVPS running (removes only the
  panel-type site), keeps `/var/lib/openvps-agent/acme` if openvps sites remain.

## Workflow with the maintainer (how sessions have worked)

- The maintainer works on a Mac (`/Users/technonext/Desktop/works/next/openvps`) and **commits,
  tags and pushes himself**. AI sessions do not push. When a cloud session is linked to the Mac,
  files are written into that folder; files under `.github/` cannot be written that way, so CI
  workflow changes are delivered as a zip to unzip into the project.
- Watch file modes when copying: scripts must stay executable (`chmod +x scripts/*.sh`).
- Release: bump version in `package.json`, `server/package.json`, `web/package.json` and
  `package-lock.json` (4 places), update `CHANGELOG.md`, commit, `git tag vX.Y.Z`, push tags.
  `.github/workflows/release.yml` builds and publishes the GitHub release; users run
  `sudo openvps upgrade`. Publishing right after tagging can race: the upgrader may still see
  the old "latest" for a minute (`--version` forces one).
- The maintainer prefers explanations in plain language; he runs a production VPS with existing
  root-PM2 Node apps and a hand-made Nginx + Certbot site, so backwards compatibility with an
  existing server setup matters.

## Gotchas learned

- `bash -lic` / interactive shells grab the TTY and ignore SIGTERM: never use them in scripts.
- GitHub runner hostnames are long: TLS cert CN must not use the hostname (64-char limit).
- `nginx -s reload` / `systemctl reload nginx` return before new workers serve: the agent waits
  ~400 ms after reload, and the port-80 pre-flight retries.
- Nginx `add_header` in a location drops server-level headers: HSTS is repeated in locations.
- Nginx < 1.25.1: `http2` is a listen-socket flag; we only enable it if other 443 listeners have
  it (else "protocol options redefined"). >= 1.25.1 uses `http2 on;`.
- Static/SPA sites use `disable_symlinks if_not_owner` and roots are realpath-checked against
  `sites.staticRoots` (`/srv/apps`, `/var/www`).
- Panel behind its own Nginx site: trusts `X-Real-IP`/last `X-Forwarded-For` only from loopback.
- `pkill -f pattern` can match the invoking shell; use `[p]attern`.

## Current state (update this section every session)

- **v0.3.0** (sites/domains/SSL) is committed and tagged. CI's `npm test` failed on the first
  push because real-nginx suites ran as non-root; fixed by skipping them when not root. The
  maintainer may need to move the `v0.3.0` tag to the fix commit and confirm CI is green,
  including the new "Sites and certificates end-to-end" job (not yet seen passing on GitHub).
- **Backups (v0.4.0) are implemented and committed (release pending; the failed v0.3.1 tag was superseded by v0.4.0)**: agent engine
  (`agent/backup*.ts`, `s3.ts`), panel store/service/routes, Backups UI, docs/backups.md,
  CHANGELOG "Unreleased", provision.sh creates `/var/backups/openvps`. Unit/API tests use real tar
  with fake mongodump/mongorestore and an in-memory S3.
- **`scripts/ci/backups-e2e.sh`** (written, not yet seen passing on a GitHub runner) drives the
  panel API against a real S3 server, an authenticated real MongoDB with the real Database Tools,
  and the agent under its real systemd sandbox (ProtectSystem=full, UMask=0077): backup, quick and
  Full check, damaged-copy refusal, folder + MongoDB restores (alternate/over/deleted folder, with
  and without drop), forged-path refusals, multipart upload (70 MiB), busy/partial/failed runs
  without secret leaks, retention (age + count, foreign files kept), scheduler. It passed in full
  against the dev stack on macOS (`SKIP_SETUP=1`, see the script header); the Linux/systemd-only
  parts (apt install of MongoDB, sandbox checks, journal scan, ownership as `ovapps`) are still
  unproven. **MinIO is no longer downloadable** (binaries 410 Gone, Docker Hub repo removed, 2025),
  so the script uses SeaweedFS 4.48 (pinned, SHA-256 checked) as the S3 server. The workflow step
  must be added to `.github/workflows/ci.yml` by hand (after the sites step, before the reinstall).
- **v0.5.0 (MongoDB browser + auto-install) is built and version-bumped in the 4 places; the maintainer commits, tags `v0.5.0` and pushes.** Both features are untested on a real Ubuntu host / real mongod until CI's install step and `backups-e2e.sh` section 18 run.
- **MongoDB browser** (v0.5.0): `server/src/mongo/*` (bson, query-lang, uri, scram,
  client, pool, browse), `mongo-store.ts`, `routes/mongo.ts`, `web/.../DatabasesPages.tsx` +
  `BsonView.tsx`, docs/databases.md, migration 5 `mongo_connections`. Runs **in the panel**, not the
  agent. Read-only by design: `browse.ts` is the full command list. Tested with an in-process fake
  server (`server/test/fake-mongo.ts`) and the RFC 7677 SCRAM vector; **not yet run against a real
  mongod**; section 18 of `scripts/ci/backups-e2e.sh` does that in CI. Follow-ups: editing
  documents, aggregation, export, tlsCAFile, SASLprep for non-ASCII passwords.
- **MongoDB auto-install** (v0.5.0): `provision.sh` `provision_mongodb` installs `mongodb-org`
  8.0 from repo.mongodb.org when neither `mongodump` nor `mongod` exists, only
  `mongodb-database-tools` when a server already exists or the CPU has no AVX; Ubuntu
  focal (7.0), jammy/noble (8.0) only; opt out `--no-mongodb` / `OPENVPS_SKIP_MONGODB=1`. It runs in provision (root,
  outside the agent's `ProtectSystem=full` sandbox), not as an agent action. Never fatal.
  Not yet run on a real Ubuntu host (written and `bash -n` checked on macOS); CI's install step
  will exercise it.
- Backup follow-ups not done: client-side encryption, a dashboard warning when the last backup
  failed / is overdue, backing up OpenVPS's own DB + `secret.key`, restoring Mongo to a different
  connection from the UI (API/agent accept per-source URIs; UI only uses the plan's), testing
  against real AWS S3/R2/B2 (only SeaweedFS is exercised).
- **Resource footprint (v0.6.0):** see `docs/performance.md` (measured vs
  estimated numbers). Low-end VPS is a design concern: keep idle cost near zero. Done: `provision.sh`
  installs the MongoDB *server* only with >= ~2 GB RAM (`OPENVPS_MONGODB_SERVER=1` forces it);
  `Pm2Target` caches/shares `pm2 jlist` (`listCacheMs` 4 s in `buildAgent`, 0 in tests; every
  mutation calls `invalidate()`; never bypass `checked()` for PM2 changes); each PM2 CLI start gets
  `NODE_COMPILE_CACHE`; panel lists root then apps sequentially; UI polls Applications 10 s,
  dashboard processes 30 s; unit files pass `--max-semi-space-size=1 --v8-pool-size=0` and
  `--max-old-space-size` (160 panel / 128 agent); backup tools run under `nice` + probed `ionice`.
  Do not add new recurring subprocesses or timers without checking this page. Still open: read PM2
  state without spawning Node, PM2 log rotation, real-host measurements.
- **Files page / file manager (v0.6.0):** `docs/files.md`, `agent/files-spec.ts`,
  `agent/fileworker.ts` (helper), `agent/files.ts`, `routes/files.ts`, `web/src/pages/FilesPage.tsx`.
  Design rules: file work never runs as root inside the agent; a helper is spawned as the owner of
  the configured root (`files.roots`, Node `spawn` uid/gid, only when the agent is root); uploads are
  raw request bodies streamed panel -> agent socket -> helper stdin (`size` bytes after the request
  line), written to a temp name and renamed; downloads are streamed the other way and always
  attachments. The agent socket handler works on Buffers; a paused socket with unread data never
  closes, so refused uploads are drained (`sock.resume()`). The HTTP server has no `requestTimeout`
  (idle socket timeout 120 s instead). Panel-site Nginx config has a `^~ /api/files/` location
  (no body limit, no buffering). Real-host behaviour (uid drop, ownership, symlinks) is only covered by
  `scripts/ci/files-e2e.sh`, which is wired into `.github/workflows/ci.yml` (after the backups step) but
  had **not been seen passing on a runner or a real host** when 0.6.0 was prepared. Not done: zip/unzip, search,
  copy, chmod/chown, resumable uploads.
- **CI, 2026-12-26 (commit ef25795, v0.7.0):** unit tests (Node 22 and 24), shellcheck and the whole
  install smoke test passed on GitHub runners, including the apps, sites, backups and files
  end-to-end scripts and the reinstall/uninstall steps. Only the dependency audit failed (new Vite
  and semver advisories), fixed by `npm audit fix` in `package-lock.json`. Where older notes below
  say those scripts were not yet seen passing, this supersedes them.
- **Git deployments, web terminal, IP allow list (v0.7.0):** built 2026-12-26;
  `docs/deployments.md`, `docs/terminal.md`, `docs/security.md`. Maintainer's decisions: deploy on
  push by signed webhook (this replaces the earlier "button only" decision), terminal as `ovapps`
  only. Design rules: nothing in `deploy.dir` is written by root (the worker does it as `ovapps`;
  `provision.sh` creates `_deploy` with `runuser`); the webhook is the only route exempt from
  CSRF and the IP list; `/terminal` is the only document allowing inline styles; `@xterm/*` are web
  dependencies only. Tested with real git, npm and a real pty on macOS with the fake PM2, and once
  in headless Chrome. **Not yet tested on a real Ubuntu host**: the uid drop to `ovapps`, SSH with a
  deploy key against a real Git host, a real webhook delivery, the terminal under the agent's
  systemd sandbox, `provision_tools`. No `scripts/ci` end-to-end script for them yet. Not done: static-site builds, monorepo subfolders, submodules/LFS, zero-downtime switch.
- **Static/React site deployments (v0.8.0):** no process; deploy key
  `site:<name>` in the same `app_deploys`/`deployments` tables, folder `<deploy.dir>/_sites/<name>`,
  site root `.../current[/output]`, agent action `deploy.site`. A new site from Git is stored in the
  panel only and reaches Nginx with its first successful deployment (so no certificate before then);
  the agent rewrites the Nginx file only when the root changes. Build variables are sealed in
  `app_deploys.env_sealed`. The worker sets umask 022 (the agent's is 077) so Nginx can read builds.
  Tested with real git/npm, a fake Nginx and headless Chrome on macOS; **not yet with a real Nginx
  on Ubuntu** (www-data reading the release is the thing to verify). No `scripts/ci` script yet.
- Decisions on record: existing root PM2 apps stay under root (control-only); existing Nginx
  sites read-only (adoption later); static files come from a folder on the server; panel can
  be served on its own domain; backups use an S3-compatible client written in-house (no SDK) and
  are not encrypted by OpenVPS yet.
