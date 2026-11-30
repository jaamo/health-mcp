import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { openDb } from "./db.js";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

const json = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

const ACTIVITY_SUMMARY_COLS = `id, name, sport_type, start_time, start_time_local,
  ROUND(distance_m / 1000.0, 2) AS distance_km,
  ROUND(moving_time_s / 60.0, 1) AS moving_min,
  ROUND(elapsed_time_s / 60.0, 1) AS elapsed_min,
  elevation_gain_m, ROUND(avg_speed_mps, 2) AS avg_speed_mps,
  CASE WHEN avg_speed_mps > 0 THEN ROUND(1000.0 / avg_speed_mps / 60.0, 2) END AS pace_min_per_km,
  avg_hr, max_hr, avg_power_w, avg_cadence, calories, training_load, aerobic_te, anaerobic_te`;

export async function serve(): Promise<void> {
  // Read-only: the MCP server never writes; the daily sync job does.
  const db = openDb({ readOnly: true });
  const server = new McpServer({ name: "garmin-health", version: "1.0.0" });

  server.registerTool(
    "list_activities",
    {
      title: "List activities",
      description:
        "List Garmin Connect activities (runs, rides, swims, strength, etc.), newest first. " +
        "Dates are inclusive and compared against the activity's local start date.",
      inputSchema: {
        from: date.optional().describe("Start date YYYY-MM-DD"),
        to: date.optional().describe("End date YYYY-MM-DD"),
        sport_type: z
          .string()
          .optional()
          .describe("Garmin type key, e.g. running, cycling, trail_running, lap_swimming, strength_training. Partial match."),
        limit: z.number().int().min(1).max(500).default(50),
      },
    },
    async ({ from, to, sport_type, limit }) => {
      const where: string[] = [];
      const params: Record<string, string | number> = { limit };
      if (from) (where.push("date(start_time_local) >= :from"), (params.from = from));
      if (to) (where.push("date(start_time_local) <= :to"), (params.to = to));
      if (sport_type) (where.push("sport_type LIKE :sport"), (params.sport = `%${sport_type}%`));
      const rows = db
        .prepare(
          `SELECT ${ACTIVITY_SUMMARY_COLS} FROM activities
           ${where.length ? "WHERE " + where.join(" AND ") : ""}
           ORDER BY start_time DESC LIMIT :limit`,
        )
        .all(params);
      return json(rows);
    },
  );

  server.registerTool(
    "get_activity",
    {
      title: "Get activity details",
      description:
        "Get one activity by id. With include_raw, returns Garmin's full JSON (laps summary, " +
        "training effect, VO2max, HR zones, etc.).",
      inputSchema: {
        id: z.string(),
        include_raw: z.boolean().default(false),
      },
    },
    async ({ id, include_raw }) => {
      const row = db
        .prepare(`SELECT ${ACTIVITY_SUMMARY_COLS}, raw FROM activities WHERE id = ?`)
        .get(id) as Record<string, unknown> | undefined;
      if (!row) return { ...json({ error: `No activity ${id}` }), isError: true };
      const { raw, ...rest } = row;
      return json(include_raw ? { ...rest, raw: JSON.parse(raw as string) } : rest);
    },
  );

  server.registerTool(
    "get_daily_health",
    {
      title: "Daily health metrics",
      description:
        "Daily Garmin wellness data per calendar date: steps, calories, resting HR, stress, " +
        "body battery, intensity minutes, sleep (duration, stages, score, HR, respiration), overnight HRV and VO2 max. " +
        "Sleep/HRV on a date refer to the night ending that morning.",
      inputSchema: {
        from: date,
        to: date,
        include_raw: z.boolean().default(false).describe("Include full raw JSON (large)"),
      },
    },
    async ({ from, to, include_raw }) => {
      const cols = include_raw
        ? "*"
        : `date, steps, ROUND(distance_m / 1000.0, 2) AS distance_km, active_kcal, total_kcal,
           resting_hr, min_hr, max_hr, avg_stress, max_stress, body_battery_high, body_battery_low,
           body_battery_charged, body_battery_drained,
           intensity_min_moderate, intensity_min_vigorous, floors_climbed,
           ROUND(sleep_seconds / 3600.0, 2) AS sleep_hours,
           ROUND(deep_sleep_seconds / 3600.0, 2) AS deep_sleep_hours,
           ROUND(light_sleep_seconds / 3600.0, 2) AS light_sleep_hours,
           ROUND(rem_sleep_seconds / 3600.0, 2) AS rem_sleep_hours,
           ROUND(awake_seconds / 60.0, 0) AS awake_min, ROUND(nap_seconds / 60.0, 0) AS nap_min, sleep_score, sleep_avg_hr, sleep_avg_respiration,
           hrv_last_night_avg, hrv_weekly_avg, hrv_status, vo2max_running, vo2max_cycling`;
      const rows = db
        .prepare(`SELECT ${cols} FROM garmin_daily WHERE date BETWEEN ? AND ? ORDER BY date`)
        .all(from, to);
      return json(rows);
    },
  );

  server.registerTool(
    "get_training_summary",
    {
      title: "Training volume summary",
      description: "Aggregate activity volume (count, distance, time, elevation, load) by day, week or month, optionally per sport.",
      inputSchema: {
        from: date,
        to: date,
        group_by: z.enum(["day", "week", "month"]).default("week"),
        by_sport: z.boolean().default(true),
        sport_type: z.string().optional().describe("Filter by sport (partial match)"),
      },
    },
    async ({ from, to, group_by, by_sport, sport_type }) => {
      const period = {
        day: "date(start_time_local)",
        // ISO-ish week starting Monday
        week: "date(start_time_local, '-' || ((CAST(strftime('%w', start_time_local) AS INTEGER) + 6) % 7) || ' days')",
        month: "strftime('%Y-%m', start_time_local)",
      }[group_by];
      const rows = db
        .prepare(
          `SELECT ${period} AS period, ${by_sport ? "sport_type," : ""}
             COUNT(*) AS activities,
             ROUND(SUM(distance_m) / 1000.0, 1) AS distance_km,
             ROUND(SUM(moving_time_s) / 3600.0, 2) AS moving_hours,
             ROUND(SUM(elevation_gain_m)) AS elevation_m,
             ROUND(SUM(calories)) AS calories,
             ROUND(SUM(training_load)) AS training_load,
             ROUND(AVG(avg_hr)) AS avg_hr
           FROM activities
           WHERE date(start_time_local) BETWEEN :from AND :to
             ${sport_type ? "AND sport_type LIKE :sport" : ""}
           GROUP BY period${by_sport ? ", sport_type" : ""}
           ORDER BY period${by_sport ? ", sport_type" : ""}`,
        )
        .all({ from, to, ...(sport_type ? { sport: `%${sport_type}%` } : {}) });
      return json(rows);
    },
  );

  server.registerTool(
    "sync_status",
    {
      title: "Sync status",
      description: "When data was last synced from Garmin Connect and how much is stored.",
      inputSchema: {},
    },
    async () =>
      json({
        recent_runs: db.prepare("SELECT * FROM sync_runs ORDER BY id DESC LIMIT 5").all(),
        activities: db
          .prepare("SELECT COUNT(*) AS count, MIN(start_time) AS first, MAX(start_time) AS last FROM activities")
          .get(),
        daily: db
          .prepare("SELECT COUNT(*) AS count, MIN(date) AS first, MAX(date) AS last FROM garmin_daily")
          .get(),
      }),
  );

  server.registerTool(
    "query_sql",
    {
      title: "Run read-only SQL",
      description:
        "Run a read-only SQLite SELECT for ad-hoc analysis. Tables: activities(id, name, sport_type, " +
        "start_time, start_time_local, distance_m, moving_time_s, elapsed_time_s, elevation_gain_m, " +
        "avg_speed_mps, max_speed_mps, avg_hr, max_hr, avg_power_w, avg_cadence, calories, training_load, aerobic_te, " +
        "anaerobic_te, raw JSON), " +
        "garmin_daily(date, steps, distance_m, active_kcal, total_kcal, resting_hr, min_hr, max_hr, avg_stress, " +
        "max_stress, body_battery_high, body_battery_low, body_battery_charged, body_battery_drained, " +
        "intensity_min_moderate, intensity_min_vigorous, floors_climbed, sleep_seconds, deep_sleep_seconds, " +
        "light_sleep_seconds, rem_sleep_seconds, awake_seconds, nap_seconds, sleep_score, sleep_avg_hr, sleep_avg_respiration, " +
        "hrv_last_night_avg, hrv_weekly_avg, hrv_status, vo2max_running, vo2max_cycling, raw_summary, raw_sleep, raw_hrv), " +
        "sync_runs. Use json_extract(raw, '$.field') for fields not in columns (e.g. '$.hrTimeInZone_2', " +
        "'$.avgGroundContactTime', '$.splitSummaries').",
      inputSchema: {
        sql: z.string(),
        max_rows: z.number().int().min(1).max(5000).default(500),
      },
    },
    async ({ sql, max_rows }) => {
      try {
        const rows = db.prepare(sql).all().slice(0, max_rows);
        return json(rows);
      } catch (e) {
        return { ...json({ error: e instanceof Error ? e.message : String(e) }), isError: true };
      }
    },
  );

  await server.connect(new StdioServerTransport());
}
