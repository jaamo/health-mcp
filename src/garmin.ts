import { createHash } from "node:crypto";
import { config, log, requireEnv } from "./config.js";
import { type DB, finishRun, getToken, saveToken, startRun, upsertActivity, upsertDaily } from "./db.js";

/**
 * Garmin Connect Personal API client.
 * Docs: https://developer.garmin.com/gc-developer-program/personal/personal-api/
 * Reference client: https://github.com/garmin/connect-personal-api-python
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
const BASE = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
/** Days per request for range endpoints. */
const CHUNK_DAYS = 28;
const DAY_MS = 86400_000;

type CachedToken = { access_token: string; expires_at: number; key_fingerprint: string };

const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);

function jwtExp(jwt: string): number {
  const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
  if (typeof payload.exp !== "number") throw new Error("Garmin token has no exp claim");
  return payload.exp;
}

export class GarminClient {
  private token?: string;
  constructor(private db: DB) {}

  /** Exchange the Personal API key for a 24h bearer token (no refresh tokens; cached in DB). */
  async getAccessToken(force = false): Promise<string> {
    const key = requireEnv("GARMIN_KEY").trim();
    const fp = fingerprint(key);
    const cached = getToken<CachedToken>(this.db, "garmin");
    if (!force && cached && cached.key_fingerprint === fp && cached.expires_at - 3600 > Date.now() / 1000) {
      return (this.token = cached.access_token);
    }
    const res = await fetch(BASE + TOKEN_PATH, {
      method: "POST",
      headers: { Accept: "*/*", Authorization: `ApiKey ${key}` },
    });
    const body = (await res.text()).trim();
    if (!res.ok) {
      throw new Error(
        `Garmin token exchange failed (${res.status}). Is GARMIN_KEY valid and not expired? ` +
          `Create one at https://connect.garmin.com/app/settings/personalApiToken. ${body.slice(0, 200)}`,
      );
    }
    saveToken(this.db, "garmin", { access_token: body, expires_at: jwtExp(body), key_fingerprint: fp });
    return (this.token = body);
  }

  async get<T = any>(path: string, params?: Record<string, string | number>): Promise<T | null> {
    const url = BASE + path + (params ? `?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}` : "");
    for (let attempt = 0; ; attempt++) {
      const token = this.token ?? (await this.getAccessToken());
      const res = await fetch(url, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      });
      if (res.status === 401 && attempt === 0) {
        await this.getAccessToken(true); // revoked or expired early
        continue;
      }
      if (res.status === 429 && attempt < 3) {
        const wait = Number(res.headers.get("retry-after") ?? 30) * 1000;
        log(`garmin: rate limited, waiting ${wait / 1000}s`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      if (res.status === 204) return null;
      if (!res.ok) throw new Error(`Garmin GET ${path} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
      return (await res.json()) as T;
    }
  }
}

/** Garmin GMT strings look like "2024-05-01 06:30:12". */
const gmtToIso = (s?: string | null) => (s ? `${s.replace(" ", "T")}Z` : null);
const localToIso = (s?: string | null) => (s ? s.replace(" ", "T") : null);
const isoDate = (d: Date) => d.toISOString().slice(0, 10);

function mapActivity(a: any) {
  return {
    id: String(a.activityId),
    name: a.activityName ?? null,
    sport_type: a.activityType?.typeKey ?? null,
    start_time: gmtToIso(a.startTimeGMT)!,
    start_time_local: localToIso(a.startTimeLocal),
    distance_m: a.distance ?? null,
    moving_time_s: a.movingDuration ?? null,
    elapsed_time_s: a.elapsedDuration ?? a.duration ?? null,
    elevation_gain_m: a.elevationGain ?? null,
    avg_speed_mps: a.averageSpeed ?? null,
    max_speed_mps: a.maxSpeed ?? null,
    avg_hr: a.averageHR ?? null,
    max_hr: a.maxHR ?? null,
    avg_power_w: a.avgPower ?? null,
    avg_cadence:
      a.averageRunningCadenceInStepsPerMinute ?? a.averageBikingCadenceInRevPerMinute ?? null,
    calories: a.calories ?? null,
    training_load: a.activityTrainingLoad ?? null,
    aerobic_te: a.aerobicTrainingEffect ?? null,
    anaerobic_te: a.anaerobicTrainingEffect ?? null,
    raw: JSON.stringify(a),
  };
}

async function syncActivities(gc: GarminClient, db: DB, from: string, to: string): Promise<number> {
  let count = 0;
  const limit = 100;
  for (let start = 0; ; start += limit) {
    const batch =
      (await gc.get<any[]>("/activitylist-service/activities/search/activities", {
        start,
        limit,
        startDate: from,
        endDate: to,
      })) ?? [];
    for (const a of batch) upsertActivity(db, mapActivity(a));
    count += batch.length;
    if (batch.length < limit) break;
  }
  return count;
}

/** Fetch one chunk of daily data from the range endpoints and merge per calendar date. */
async function syncDailyChunk(gc: GarminClient, db: DB, from: string, to: string): Promise<number> {
  const [summaries, sleeps, hrv, vo2] = await Promise.all([
    gc.get("/usersummary-service/v2/dailysummaries", { startDate: from, endDate: to }),
    gc.get<any[]>("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: from, endDate: to }),
    gc.get(`/hrv-service/hrv/daily/${from}/${to}`),
    gc.get<any[]>(`/metrics-service/metrics/maxmet/daily/${from}/${to}`),
  ]);

  const days = new Map<string, { s?: any; sl?: any; h?: any; v?: any }>();
  const at = (d: string) => days.get(d) ?? (days.set(d, {}), days.get(d)!);
  for (const s of summaries?.data ?? []) at(s.calendarDate).s = s;
  for (const sl of sleeps ?? []) {
    // Nap-only days come back with calendarDate null; the date is on the nap record.
    const d = sl.calendarDate ?? sl.dailyNapDTOS?.[0]?.calendarDate;
    if (d && !at(d).sl?.calendarDate) at(d).sl = sl;
  }
  for (const h of hrv?.hrvSummaries ?? []) at(h.calendarDate).h = h;
  for (const v of vo2 ?? []) {
    const d = v.generic?.calendarDate ?? v.cycling?.calendarDate;
    if (d) at(d).v = v;
  }

  for (const [date, { s, sl, h, v }] of days) {
    if (date < from || date > to) continue; // some endpoints return neighbouring days
    upsertDaily(db, {
      date,
      steps: s?.movement?.steps?.value ?? null,
      distance_m: s?.movement?.steps?.distanceInMeters ?? null,
      floors_climbed: s?.movement?.floorsAscended?.value ?? null,
      active_kcal: s?.calories?.burnedActive ?? null,
      total_kcal: s?.calories?.burnedTotal ?? null,
      resting_hr: s?.heartRate?.restingValue ?? null,
      min_hr: s?.heartRate?.minValue ?? null,
      max_hr: s?.heartRate?.maxValue ?? null,
      avg_stress: s?.stress?.avgLevel ?? null,
      max_stress: s?.stress?.maxLevel ?? null,
      body_battery_high: s?.bodyBattery?.maxValue ?? null,
      body_battery_low: s?.bodyBattery?.minValue ?? null,
      body_battery_charged: s?.bodyBattery?.chargedValue ?? null,
      body_battery_drained: s?.bodyBattery?.drainedValue ?? null,
      intensity_min_moderate: s?.intensityMinutes?.moderate ?? null,
      intensity_min_vigorous: s?.intensityMinutes?.vigorous ?? null,
      sleep_seconds: sl?.sleepTimeSeconds ?? null,
      deep_sleep_seconds: sl?.deepSleepSeconds ?? null,
      light_sleep_seconds: sl?.lightSleepSeconds ?? null,
      rem_sleep_seconds: sl?.remSleepSeconds ?? null,
      awake_seconds: sl?.awakeSleepSeconds ?? null,
      nap_seconds: sl?.napTimeSeconds ?? null,
      sleep_score: sl?.sleepScores?.overall?.value ?? null,
      sleep_avg_hr: sl?.avgHeartRate ?? null,
      sleep_avg_respiration: sl?.averageRespirationValue ?? null,
      hrv_last_night_avg: h?.lastNightAvg ?? null,
      hrv_weekly_avg: h?.weeklyAvg ?? null,
      hrv_status: h?.status ?? null,
      vo2max_running: v?.generic?.vo2MaxPreciseValue ?? null,
      vo2max_cycling: v?.cycling?.vo2MaxPreciseValue ?? null,
      raw_summary: s ? JSON.stringify(s) : null,
      raw_sleep: sl ? JSON.stringify(sl) : null,
      raw_hrv: h ? JSON.stringify(h) : null,
    });
  }
  return [...days.keys()].filter((d) => d >= from && d <= to).length;
}

/**
 * Incremental sync. Each run re-fetches the last 7 days of activities and 3 days of
 * daily data, so late uploads, edits and last night's sleep/HRV are picked up.
 */
export async function syncGarmin(db: DB, opts: { days?: number } = {}): Promise<number> {
  const runId = startRun(db, "garmin");
  let count = 0;
  try {
    const gc = new GarminClient(db);
    const now = Date.now();
    const today = isoDate(new Date(now + DAY_MS)); // +1 day: tolerate timezones ahead of UTC

    const startFor = (lastIso: string | null, overlapDays: number) =>
      opts.days
        ? isoDate(new Date(now - opts.days * DAY_MS))
        : lastIso
          ? isoDate(new Date(new Date(lastIso).getTime() - overlapDays * DAY_MS))
          : isoDate(new Date(now - config.initialSyncDays * DAY_MS));

    const lastAct = (db.prepare("SELECT MAX(start_time) AS v FROM activities").get() as { v: string | null }).v;
    const lastDay = (db.prepare("SELECT MAX(date) AS v FROM garmin_daily").get() as { v: string | null }).v;
    const actFrom = startFor(lastAct, 7);
    const dayFrom = startFor(lastDay, 2);

    const acts = await syncActivities(gc, db, actFrom, today);
    log(`garmin: ${acts} activities (${actFrom}..${today})`);
    count += acts;

    for (let s = new Date(dayFrom).getTime(); isoDate(new Date(s)) <= today; s += CHUNK_DAYS * DAY_MS) {
      const from = isoDate(new Date(s));
      const toMs = Math.min(s + (CHUNK_DAYS - 1) * DAY_MS, new Date(today).getTime());
      const to = isoDate(new Date(toMs));
      const n = await syncDailyChunk(gc, db, from, to);
      log(`garmin: ${n} days (${from}..${to})`);
      count += n;
    }

    finishRun(db, runId, "ok", count);
    return count;
  } catch (e) {
    finishRun(db, runId, "error", count, e instanceof Error ? e.message : String(e));
    throw e;
  }
}
