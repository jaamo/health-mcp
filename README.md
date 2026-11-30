# health-mcp

Syncs your Garmin Connect data (activities, daily wellness, sleep, HRV) into a local
SQLite database once a day, and serves it to Claude over MCP.

Uses Garmin's official [Connect Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api/)
(self-service and personal use only). The API key is exchanged for a 24-hour bearer token, which is cached in
the database.

## Setup

1. Create a key at https://connect.garmin.com/app/settings/personalApiToken (it expires after 30 days to 1
   year; Garmin emails you before that).
2. Install and run:

```bash
npm install
npm run build
cp .env.example .env    # set GARMIN_KEY
chmod 600 .env
node dist/cli.js check  # verifies the key
node dist/cli.js sync   # first run backfills INITIAL_SYNC_DAYS (default 365)
```

## Daily sync (systemd user timer)

```bash
mkdir -p ~/.config/systemd/user
cp deploy/health-mcp-sync.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now health-mcp-sync.timer
loginctl enable-linger $USER          # run even when you're not logged in
journalctl --user -u health-mcp-sync  # logs
```

Each run re-fetches the last 7 days of activities and the last 3 days of daily data,
so late uploads and finished sleep data are picked up. `sync --days N` re-fetches a longer window.

When the key expires, the sync fails with a token error, which shows up in `journalctl` and in the
`sync_status` tool. Put a new key in `.env` and the next run picks it up.

## Add to Claude Code

```bash
claude mcp add garmin-health -- node /home/jaamo/Documents/health-mcp/dist/cli.js serve
```

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "garmin-health": { "command": "/home/jaamo/.nvm/versions/node/v26.10.0/bin/node", "args": ["/home/jaamo/Documents/health-mcp/dist/cli.js", "serve"] } } }
```

## MCP tools

| Tool | Purpose |
|---|---|
| `list_activities` | Activities filtered by date range / sport |
| `get_activity` | One activity, optionally with Garmin's full JSON |
| `get_daily_health` | Steps, resting HR, stress, body battery, sleep, naps, HRV, VO2 max per day |
| `get_training_summary` | Volume by day/week/month and sport |
| `sync_status` | Last sync runs and data coverage |
| `query_sql` | Read-only SQL for ad-hoc analysis |

The server opens the database read-only. Only `sync` writes to it.
