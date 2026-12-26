# Git deployments (CI/CD)

OpenVPS can fetch an application, or a static / React site, from a Git repository, build it on the
server and switch to it, by button or automatically on every push. It works with GitHub, GitLab, Gitea, Forgejo and
other hosts that can send a signed webhook.

## Set it up

**A new application:** Applications → New application → **Git repository**. Fill in the
repository, branch and build steps, then the name and how to start it. Nothing runs yet.

**An existing application:** open it → **Deploy** tab → fill in the repository → Save. The app
keeps running from its current folder until the first deployment succeeds. That folder is left
as it is.

Then, on the Deploy tab:

1. **Private repository:** copy the deploy key and add it on the Git host (GitHub: repository →
   Settings → Deploy keys; read access is enough). Use the SSH address,
   `git@github.com:you/app.git`. Public repositories can use `https://` and need no key.
2. Press **Deploy now** and follow the log.
3. **Deploy on push:** add a webhook on the Git host with the URL and secret shown. Content type
   `application/json`, push events only.

The webhook URL is the panel's address, so the Git host must be able to reach it. GitHub and
GitLab check the certificate: serve the panel on a domain (Sites → Panel), or turn that check
off on the Git host if you keep the self-signed certificate. The webhook is exempt from the
[allowed IP list](security.md#allowed-ip-addresses); it accepts only calls signed with the
app's secret.

## Static and React sites

A site that is only files (React, Vue, Angular, Vite, or plain HTML) needs no app and no process:
OpenVPS builds it and Nginx serves the result.

**A new site:** Sites & domains → New site → **Git repository**, pick **Single-page app** or
**Static website**, enter the domains, then:

| Field | Vite (React, Vue) | Create React App | Plain HTML |
|---|---|---|---|
| Install dependencies | on | on | off |
| Build steps | `build` | `build` | empty |
| Output folder | `dist` | `build` | empty, or the folder with `index.html` |

**An existing static or single-page site:** open it → **Deploy** tab. It keeps serving its current
folder until the first deployment succeeds.

A new site is not in Nginx until that first deployment. After it, click **Get certificate** on the
site's Overview tab. Deploy keys and webhooks work as described above.

- **Build variables** (`VITE_API_URL`, `REACT_APP_API_URL`) are set while building. Anything a build
  puts into the pages is public, so never put a secret there. A change takes effect with the next
  deployment.
- The new release must contain `index.html` in the output folder, or the deployment fails and the
  old one stays online.
- The switch is one rename, so the site has no downtime. There is no health check.
- Releases are in `/srv/apps/_deploy/_sites/<site>/`. The repository itself is never served unless
  the output folder is empty; `.git` and other dot files are refused by Nginx.

## What a deployment does to an app

1. Clones the newest commit of the branch into a new folder under
   `/srv/apps/_deploy/<app>/releases/`.
2. `npm ci` (or `npm install` without a lockfile), with development dependencies.
3. Runs your build steps (`npm run <script>`, `NODE_ENV=production`). The app's environment
   variables are available, and their values are replaced by `[hidden]` in the log.
4. Points `/srv/apps/_deploy/<app>/current` at the new release and restarts the app.
5. Health check: the app must stay online without restarting. With a health check port set, it
   must also answer `http://127.0.0.1:<port><path>` with a status below 500 within a minute.

If step 1–3 fails, nothing changes. If step 4 or 5 fails, OpenVPS goes back to the previous
release (or, on the first deployment of an existing app, to its old folder).

All of this runs as the unprivileged `ovapps` user. One deployment runs at a time; a push that
arrives meanwhile is deployed afterwards.

## Rolling back

The last three successful releases are kept (`deploy.keepReleases`). Deploy tab → Releases →
**Roll back to this**.

## Things to know

- **Files the app writes** (uploads, a SQLite database) must live outside the release folder,
  for example `/srv/apps/<app>-data`. Each release is a fresh copy.
- A restart takes a moment during the switch; this is not a zero-downtime deployment.
- Deleting an app or a site deletes its releases.
- Builds need memory. On a 1 GB server a large front-end build may fail; add swap.
- "Keeps running" is all the health check can tell without a port. Set the port.
- Not supported yet: monorepo subfolders, Git submodules and LFS, private npm registries via
  `.npmrc` outside the repository, server-side rendering as a static site (run Next.js and the like
  as an app), and tokens in
  HTTPS addresses (use a deploy key).

## Testing before the panel deploys

OpenVPS does not run your tests unless you ask: add `test` to the build steps
(`test, build`) and a failing test stops the deployment.
