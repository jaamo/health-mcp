import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Project root (one level above src/ or dist/). */
export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const envFile = resolve(PROJECT_ROOT, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

export function requireEnv(name: string): string {
  const v = env(name);
  if (!v) throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  return v;
}

export const config = {
  dbPath: resolve(PROJECT_ROOT, env("HEALTH_DB_PATH", "./data/health.db")!),
  initialSyncDays: Number(env("INITIAL_SYNC_DAYS", "365")),
};

/** Log to stderr (stdout is reserved for MCP JSON-RPC when serving). */
export const log = (...args: unknown[]) => console.error(`[${new Date().toISOString()}]`, ...args);
