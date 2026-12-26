# OpenVPS

**A lightweight, open-source, self-hosted control panel for your VPS.**

OpenVPS gives you a secure web dashboard for the server it runs on, so you can stop
repeating the same SSH commands. It is built for developers, freelancers and small
teams running Node.js applications on Ubuntu.

> **Status: early development.** Installation, secure sign-in, live server monitoring,
> **Node.js application management with PM2**, **domains with free HTTPS certificates** for
> apps, React/static sites and the panel itself, and **scheduled backups** of folders and
> MongoDB to this server and S3-compatible storage work today. **Git deployments**, a **web
> terminal** and an **IP allow list** are new and not yet proven on many servers
> (see the [roadmap](docs/roadmap.md)).

## What works today

- **One-command install** on Ubuntu 24.04 LTS with preflight checks, a checksum-verified
  download, and automatic rollback if anything fails part-way.
- **Secure first-run setup.** Claiming the panel needs a one-time token that only
  someone with shell access to the server can read.
- **Sign-in and sessions.** scrypt password hashing, HttpOnly/SameSite=Strict
  session cookies, idle and absolute timeouts, per-IP rate limits, account lockout,
  CSRF protection, a strict Content-Security-Policy, and session management.
- **Live server dashboard.** CPU (per core), load, memory, swap, disks, network
  throughput, uptime, OS details and systemd service status, with "last updated"
  and stale-data indicators.
- **Git deployments (CI/CD)** for Node.js apps and React/static sites. Deploy a branch by button or on every push (signed webhook): build
  as an unprivileged user, health check, automatic and manual rollback. See [docs](docs/deployments.md).
- **Web terminal.** A shell as the unprivileged apps user, never root. See [docs](docs/terminal.md).
- **Allowed IP addresses.** Open the panel only from the addresses you choose.
- **Applications (PM2).** See and control the apps root already runs with PM2 (start, stop,
  restart, reload, logs) without changing their configuration. Add new Node.js apps that run as an
  unprivileged user with their own PM2, encrypted write-only environment variables, cluster
  mode, memory limits and live logs.
- **Sites, domains and SSL.** Put a domain in front of an app (reverse proxy with WebSockets),
  a single-page app build such as a React admin panel, a static website, or the panel itself.
  Configs are generated from validated settings, checked with `nginx -t` and rolled back on
  failure; DNS and port 80 are checked before asking Let's Encrypt for a certificate, which
  Certbot then renews automatically. Hand-made Nginx sites are shown read-only and never changed.
- **Backups.** Schedule backups of app folders and MongoDB (`mongodump`) to this server and to
  any S3-compatible storage (Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO...), with
  retention, checksum verification and a guided restore that warns before overwriting anything.
- **MongoDB browser.** Look at databases, collections and documents from the panel, a bit like
  Compass: filter and sort with shell-style queries, page through results, see types, indexes and
  sizes. Read-only, with no npm dependency (the MongoDB protocol is implemented in-house).
- **Activity log.** Sign-ins and administrative actions, with secrets redacted.
- **Local recovery CLI.** `openvps reset-password`, `unlock`, `revoke-sessions`,
  `setup-token`, `backup-db` and more.
- **Safe upgrades.** `sudo openvps upgrade` snapshots the database, switches
  releases atomically, health-checks the new version and rolls back on failure.

## Design principles

- **Small attack surface.** The server has **zero runtime npm dependencies**: it
  uses only Node.js built-ins (`http`, `sqlite`, `crypto`). There is no
  "run any command" API; external programs come from a short allowlist, called
  without a shell.
- **Least privilege.** The panel runs as an unprivileged `openvps` user inside a
  hardened systemd sandbox. The only root component is a small agent that accepts a fixed
  list of validated actions over a local socket only the panel can reach. Apps you add run as
  the unprivileged `ovapps` user.
- **Doesn't fight your server.** OpenVPS uses its own private Node.js runtime and
  never modifies your system Node.js, Nginx, PM2 or firewall policy unless you ask.
- **Self-hosted, private by default.** No external account and no telemetry. Your
  data stays on your server.

## Install

Requirements: a fresh or existing **Ubuntu 24.04 LTS** server (x86-64), root access,
512 MB+ RAM, 400 MB free disk.

```bash
curl -fsSL https://raw.githubusercontent.com/delowardhushor/openvps/main/scripts/install.sh -o install.sh
less install.sh                      # it runs as root, so read it first
sudo bash install.sh
```

The installer prints the panel URL (`https://<server-ip>:7443`) and a **setup token**.
Open the URL, accept the self-signed certificate after checking that its fingerprint
matches the one printed, then create your administrator account.

See [docs/installation.md](docs/installation.md) for options, firewall advice and
how to put the panel behind a real domain.

## Everyday commands

```bash
sudo openvps status                 # version, config, accounts
sudo openvps setup-token            # show the first-run token again
sudo openvps reset-password admin   # forgot your password
sudo openvps upgrade                # update to the latest release
sudo openvps provision              # set up / repair application management
sudo openvps uninstall              # remove (keeps data unless --purge)
journalctl -u openvps -f            # logs
```

## Documentation

| Topic | |
|---|---|
| [Installation](docs/installation.md) | Requirements, options, first login, firewall |
| [Applications](docs/applications.md) | Managing Node.js apps with PM2 |
| [Sites & SSL](docs/sites.md) | Domains, static sites and SPAs, HTTPS certificates |
| [Files](docs/files.md) | Browse, upload (drag and drop), download and edit files of apps and sites |
| [Databases](docs/databases.md) | Browse MongoDB databases, collections and documents (read-only) |
| [Backups](docs/backups.md) | Scheduled folder and MongoDB backups, cloud storage, restore |
| [Resource footprint](docs/performance.md) | CPU, memory and disk use, and advice for small servers |
| [Configuration](docs/configuration.md) | Every setting in `/etc/openvps/config.json` |
| [Upgrading](docs/upgrading.md) | Upgrade procedure and automatic rollback |
| [Uninstalling](docs/uninstalling.md) | What is removed and what is kept |
| [Recovery](docs/recovery.md) | Lost password, broken upgrade, restoring the database |
| [Architecture](docs/architecture.md) | How the pieces fit and where future modules go |
| [Security model](docs/security.md) | Threat model and the controls in place |
| [Development](docs/development.md) | Running locally, tests, building releases |
| [Roadmap](docs/roadmap.md) | Phases 2–6 |

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) to get set up, and
report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
