# VPS deployment (Node.js + systemd)

This deployment runs the Node app directly on the VPS with systemd. No Docker / Caddy required.
The EMOS token is stored in `data/auth-token.json` (never in `server/config.json`), and `/api/config` no longer returns it.

## Requirements

- A Linux VPS (Debian/Ubuntu recommended)
- Node.js 20+ and npm
- aria2 (optional, for the built-in download queue)
- Reverse proxy (e.g. Nginx/OpenResty) if you need HTTPS + Basic Auth in front of port 3000

## 1. Copy the project

Copy this directory to the VPS, for example `/opt/EMOS_on`.
Do not commit or upload `server/config.json` or `data/auth-token.json` to a public repository; the token belongs in the latter file.

```bash
scp -r ./EMOS_on root@<vps>:/opt/EMOS_on
cd /opt/EMOS_on
npm ci --omit=dev
```

## 2. Review EMOS configuration

Edit `server/config.json` and keep at least:

```json
{
  "baseUrl": "https://emos.best",
  "uploadApiBaseUrl": "https://api.emos.best",
  "port": 3000,
  "aria2DownloadDir": "data/aria2-downloads",
  "aria2RpcUrl": "http://127.0.0.1:6800/jsonrpc",
  "aria2AutoStart": true,
  "aria2Executable": "aria2c"
}
```

After first login, the token is written to `data/auth-token.json` (keep the `data/` directory writable).

## 3. Run as a systemd service

Create `/etc/systemd/system/emos-on.service`:

```ini
[Unit]
Description=EMOS on - EMOS web upload tool (local Express server)
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/EMOS_on
Environment=NODE_ENV=production
# Set HOST=127.0.0.1 when using a reverse proxy; HOST=0.0.0.0 for direct access
Environment=HOST=0.0.0.0
ExecStart=/usr/local/bin/node server/index.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Start and enable it:

```bash
systemctl daemon-reload
systemctl enable --now emos-on
systemctl status emos-on
```

## 4. Update

After replacing the project files (keep `server/config.json` and `data/`):

```bash
cd /opt/EMOS_on
npm ci --omit=dev
systemctl restart emos-on
```

## 5. Backup

Back up these paths:

- `server/config.json`
- `data/`

## Troubleshooting

- If the site is behind a reverse proxy with HTTPS, Express must trust the proxy headers for correct login callbacks (already enabled via `trust proxy`).
- Large uploads are sent in 8 MiB chunks through the local TUS proxy; make sure your reverse proxy does not impose a small body limit.
- If aria2 is not installed, disable `aria2AutoStart` in `server/config.json` or install it: `apt install aria2`.
