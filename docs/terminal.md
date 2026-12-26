# Web terminal

**Terminal** in the sidebar opens a shell on the server, in `/srv/apps`, as the `ovapps` user
(the user your OpenVPS apps run as). Use it for `npm`, `git`, `pm2 logs`, looking at files.

It is **not** a root shell: `sudo` and `apt` do not work, and root's PM2 apps are not visible.
Use SSH for server administration.

## Security

- Opening a terminal asks for your password again.
- Signing out, revoking the session or removing your IP from the allowed list closes it. It also
  closes after 30 minutes without input or output (`terminal.idleMinutes`), and when you leave
  the page. At most three can be open.
- Opening and closing are in the activity log. What you type and see is **not** recorded.
- Whoever has the terminal can read everything `ovapps` can, including the environment
  variables PM2 holds for running apps (which the Environment tab never shows).
- To turn it off, set this in `/etc/openvps/config.json` and restart both services:

  ```json
  { "terminal": { "enabled": false } }
  ```

  ```bash
  sudo systemctl restart openvps openvps-agent
  ```

## How it works

The agent starts a small Python program (standard library only) that holds a pseudo-terminal
and runs `bash` as `ovapps`. Output reaches the browser as server-sent events and keys are sent
as ordinary requests, so it works through the panel's Nginx site without extra settings.
`/tmp` in the terminal is private to the agent service.
