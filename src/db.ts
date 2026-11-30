import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS activities (
  id                TEXT PRIMARY KEY,       -- Garmin activityId
  name              TEXT,
  sport_type        TEXT,
  start_time        TEXT NOT NULL,          -- ISO 8601 UTC
  start_time_local  TEXT,                   -- ISO 8601, athlete's local time
  distance_m        REAL,
  moving_time_s     REAL,
  elapsed_time_s    REAL,
  elevation_gain_m  REAL,
  avg_speed_mps     REAL,
  max_speed_mps     REAL,
  avg_hr            REAL,
  max_hr            REAL,
  avg_power_w       REAL,
  avg_cadence       REAL,
  calories          REAL,
  training_load     REAL,                   -- Garmin activityTrainingLoad
  aerobic_te        REAL,                   -- aerobic training effect (0-5)
  anaerobic_te      REAL,                   -- anaerobic training effect (0-5)
  raw               TEXT NOT NULL,          -- full JSON from Garmin
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activities_start ON activities(start_time);
CREATE INDEX IF NOT EXISTS idx_activities_sport ON activities(sport_type);

CREATE TABLE IF NOT EXISTS garmin_daily (
  date                  TEXT NOT NULL PRIMARY KEY,  -- YYYY-MM-DD (local calendar date)
  steps                 INTEGER,
  distance_m            REAL,
  active_kcal           REAL,
  total_kcal            REAL,
  resting_hr            INTEGER,
  min_hr                INTEGER,
  max_hr                INTEGER,
  avg_stress            INTEGER,
  max_stress            INTEGER,
  body_battery_high     INTEGER,
  body_battery_low      INTEGER,
  body_battery_charged  INTEGER,
  body_battery_drained  INTEGER,
  intensity_min_moderate INTEGER,
  intensity_min_vigorous INTEGER,
  floors_climbed        REAL,
  sleep_seconds         INTEGER,
  deep_sleep_seconds    INTEGER,
  light_sleep_seconds   INTEGER,
  rem_sleep_seconds     INTEGER,
  awake_seconds         INTEGER,
  nap_seconds           INTEGER,
  sleep_score           INTEGER,
  sleep_avg_hr          REAL,
  sleep_avg_respiration REAL,
  hrv_last_night_avg    REAL,
  hrv_weekly_avg        REAL,
  hrv_status            TEXT,
  vo2max_running        REAL,
  vo2max_cycling        REAL,
  raw_summary           TEXT,
  raw_sleep             TEXT,
  raw_hrv               TEXT,
  updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tokens (
  provider    TEXT PRIMARY KEY,
  data        TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT NOT NULL,             -- 'running' | 'ok' | 'error'
  items       INTEGER DEFAULT 0,
  message     TEXT
);
`;

export type DB = DatabaseSync;

export function openDb(opts: { readOnly?: boolean } = {}): DB {
  mkdirSync(dirname(config.dbPath), { recursive: true });
  if (opts.readOnly) {
    // Ensure schema exists first so a fresh install doesn't fail.
    openDb().close();
    return new DatabaseSync(config.dbPath, { readOnly: true });
  }
  const db = new DatabaseSync(config.dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

export function getToken<T>(db: DB, provider: string): T | undefined {
  const row = db.prepare("SELECT data FROM tokens WHERE provider = ?").get(provider) as
    | { data: string }
    | undefined;
  return row ? (JSON.parse(row.data) as T) : undefined;
}

export function saveToken(db: DB, provider: string, data: unknown): void {
  db.prepare(
    `INSERT INTO tokens (provider, data, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(provider) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  ).run(provider, JSON.stringify(data));
}

export type ActivityRow = {
  id: string;
  name: string | null;
  sport_type: string | null;
  start_time: string;
  start_time_local: string | null;
  distance_m: number | null;
  moving_time_s: number | null;
  elapsed_time_s: number | null;
  elevation_gain_m: number | null;
  avg_speed_mps: number | null;
  max_speed_mps: number | null;
  avg_hr: number | null;
  max_hr: number | null;
  avg_power_w: number | null;
  avg_cadence: number | null;
  calories: number | null;
  training_load: number | null;
  aerobic_te: number | null;
  anaerobic_te: number | null;
  raw: string;
};

const ACTIVITY_COLS = [
  "id", "name", "sport_type", "start_time", "start_time_local", "distance_m",
  "moving_time_s", "elapsed_time_s", "elevation_gain_m", "avg_speed_mps", "max_speed_mps",
  "avg_hr", "max_hr", "avg_power_w", "avg_cadence", "calories", "training_load", "aerobic_te", "anaerobic_te", "raw",
] as const;

export function upsertActivity(db: DB, a: ActivityRow): void {
  const cols = ACTIVITY_COLS.join(", ");
  const params = ACTIVITY_COLS.map((c) => `:${c}`).join(", ");
  const updates = ACTIVITY_COLS.filter((c) => c !== "id")
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");
  db.prepare(
    `INSERT INTO activities (${cols}) VALUES (${params})
     ON CONFLICT(id) DO UPDATE SET ${updates}, updated_at = datetime('now')`,
  ).run(a as unknown as Record<string, string | number | null>);
}

export function upsertDaily(db: DB, row: Record<string, string | number | null>): void {
  const keys = Object.keys(row);
  db.prepare(
    `INSERT INTO garmin_daily (${keys.join(", ")}) VALUES (${keys.map((k) => `:${k}`).join(", ")})
     ON CONFLICT(date) DO UPDATE SET ${keys
       .filter((k) => k !== "date")
       // Never let a missing value from one endpoint wipe data already stored.
       .map((k) => `${k} = COALESCE(excluded.${k}, ${k})`)
       .join(", ")}, updated_at = datetime('now')`,
  ).run(row);
}

export function startRun(db: DB, source: string): number {
  const r = db
    .prepare("INSERT INTO sync_runs (source, started_at, status) VALUES (?, datetime('now'), 'running')")
    .run(source);
  return Number(r.lastInsertRowid);
}

export function finishRun(db: DB, id: number, status: "ok" | "error", items: number, message?: string) {
  db.prepare(
    "UPDATE sync_runs SET finished_at = datetime('now'), status = ?, items = ?, message = ? WHERE id = ?",
  ).run(status, items, message ?? null, id);
}
