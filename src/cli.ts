#!/usr/bin/env node
import { parseArgs } from "node:util";
import { config, log } from "./config.js";
import { openDb } from "./db.js";
import { GarminClient, syncGarmin } from "./garmin.js";
import { serve } from "./server.js";

const USAGE = `Usage: health-mcp <command>

Commands:
  check              Verify GARMIN_KEY works (exchanges it for a token, reads your profile)
  sync [--days N]    Fetch new data from Garmin Connect into SQLite.
                     Without --days: incremental (first run backfills INITIAL_SYNC_DAYS).
                     With --days N: re-fetch the last N days.
  serve              Start the MCP server on stdio
`;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { days: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  const cmd = positionals[0];

  switch (cmd) {
    case "serve":
      await serve();
      return;
    case "check": {
      const gc = new GarminClient(openDb());
      const profile = await gc.get("/userprofile-service/userprofile/settings");
      console.error(`Garmin Personal API OK (user: ${profile?.displayName ?? "unknown"}).`);
      return;
    }
    case "sync": {
      const db = openDb();
      const days = values.days ? Number(values.days) : undefined;
      log(`sync started (db: ${config.dbPath})`);
      const n = await syncGarmin(db, { days });
      log(`sync finished: ${n} items`);
      return;
    }
    default:
      console.error(USAGE);
      process.exit(values.help ? 0 : 1);
  }
}

main().catch((e) => {
  log("fatal:", e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
