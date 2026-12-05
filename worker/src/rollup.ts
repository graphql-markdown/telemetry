import type { Env } from "./env";
import { canonicalJson, shapeConfig, shapeHash } from "./fingerprint";
import { collapseSection, truncateVersion, VALUE_STRINGS } from "./schema";

/** At most this many `daily_counts` rows (and catalog rows) are written per day. */
export const MAX_ROWS_PER_DAY = 2000;

const MEASURES = ["raw", "debounced_1h", "debounced_1d"] as const;

/**
 * Each package reports its own version (blob5), so a version dimension is
 * bound to one package (blob4).
 */
const VERSION_DIMS: Readonly<Record<string, string>> = {
  pkgVersion: "@graphql-markdown/core",
  createVersion: "create-graphql-markdown-docs",
};

/**
 * Single-blob dimensions: dimension name, its blob column (see `buildBlobs`)
 * and an optional event filter.
 */
const BLOB_DIMS: ReadonlyArray<readonly [string, string, string?]> = [
  ["event", "blob1"],
  ...Object.entries(VERSION_DIMS).map(
    ([dim, pkg]) => [dim, "blob5", ` AND blob4 = '${pkg}'`] as const,
  ),
  // Only config events carry a formatter; generate events would all count as "".
  ["formatter", "blob6", " AND blob1 = 'config'"],
  ["os", "blob8"],
  ["pm", "blob9"],
  ["graphqlMajor", "blob11"],
  ["ci", "blob12"],
  ["ciProvider", "blob13"],
  ["trigger", "blob14"],
  ["container", "blob15"],
];

type Row = Record<string, string | number>;
type Counts = Map<string, number>;
type CountRow = { ci: string; dim: string; value: string; measure: string; n: number };

/** UTC day (YYYY-MM-DD) before the given instant. */
export const previousDay = (now: number): string => {
  return new Date(now - 86_400_000).toISOString().slice(0, 10);
};

const nextDay = (day: string): string => {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);
};

const dayWindow = (day: string): string => {
  return (
    `timestamp >= toDateTime('${day} 00:00:00') ` +
    `AND timestamp < toDateTime('${nextDay(day)} 00:00:00')`
  );
};

/** Not quarantined (blob17 is the quarantined flag). */
const CLEAN = "blob17 = '0'";

/** Integer event weight: the AE weighted quantiles reject a Float64 weight. */
const WEIGHT = "toUInt32(_sample_interval * double1)";

/**
 * The AE SQL API rejects a tuple in count(DISTINCT ...), so the 1 h debounce
 * groups by (fp, hour) in a subquery and counts its rows.
 */
const dimSql = (column: string, day: string, extra = ""): string => {
  return (
    `SELECT value, ci, SUM(raw) AS raw, count() AS debounced_1h, count(DISTINCT fp) AS debounced_1d FROM (` +
    `SELECT ${column} AS value, blob12 AS ci, blob2 AS fp, toStartOfHour(timestamp) AS hour, ` +
    `SUM(_sample_interval * double1) AS raw FROM gqlmd_events ` +
    `WHERE ${dayWindow(day)} AND ${CLEAN}${extra} GROUP BY value, ci, fp, hour) GROUP BY value, ci`
  );
};

/** Colo-sampled events (blob17 = '2'), kept at 1/50 and weighted by double1. */
const coloSql = (column: string, day: string, extra = ""): string => {
  return (
    `SELECT ${column} AS value, blob12 AS ci, SUM(_sample_interval * double1) AS colo_sampled ` +
    `FROM gqlmd_events WHERE ${dayWindow(day)} AND blob17 = '2'${extra} GROUP BY value, ci`
  );
};

/** The create target (blob19) only exists on these events; skip the empty value. */
const TARGET_FILTER = " AND blob1 IN ('create_scaffold', 'create_wire') AND blob19 != ''";

/** The create `from` (blob20, shared with errorType) only counts on create events. */
const FROM_FILTER = " AND blob1 IN ('create_scaffold', 'create_wire') AND blob20 != ''";

const quarantinedSql = (day: string): string => {
  return (
    `SELECT blob1 AS value, blob12 AS ci, SUM(_sample_interval * double1) AS n ` +
    `FROM gqlmd_events WHERE ${dayWindow(day)} AND blob17 = '1' GROUP BY value, ci`
  );
};

const catalogSql = (day: string): string => {
  return (
    `SELECT ci, version, config, loader, formatter, SUM(events) AS events, count() AS debounced FROM (` +
    `SELECT blob12 AS ci, blob5 AS version, blob18 AS config, blob7 AS loader, blob6 AS formatter, ` +
    `blob2 AS fp, toStartOfHour(timestamp) AS hour, SUM(_sample_interval * double1) AS events ` +
    `FROM gqlmd_events WHERE ${dayWindow(day)} AND ${CLEAN} ` +
    `AND blob1 = 'config' GROUP BY ci, version, config, loader, formatter, fp, hour) ` +
    `GROUP BY ci, version, config, loader, formatter`
  );
};

/** Generate runs and failures per version, trigger and ci. */
const generateSql = (day: string): string => {
  return (
    `SELECT blob5 AS version, blob14 AS trigger, blob12 AS ci, ` +
    `SUM(_sample_interval * double1) AS runs, ` +
    `sumIf(_sample_interval * double1, blob20 != '') AS failures ` +
    `FROM gqlmd_events WHERE ${dayWindow(day)} AND ${CLEAN} AND blob1 = 'generate' ` +
    `GROUP BY version, trigger, ci`
  );
};

/**
 * Quantiles of successful generate runs only: a failed run stops early, so its
 * pages and duration would drag the percentiles down.
 */
const generateQuantilesSql = (day: string): string => {
  return (
    `SELECT blob5 AS version, blob14 AS trigger, blob12 AS ci, ` +
    `quantileExactWeighted(0.5)(double2, ${WEIGHT}) AS pages_p50, ` +
    `quantileExactWeighted(0.95)(double2, ${WEIGHT}) AS pages_p95, ` +
    `quantileExactWeighted(0.5)(double3, ${WEIGHT}) AS duration_p50, ` +
    `quantileExactWeighted(0.95)(double3, ${WEIGHT}) AS duration_p95 ` +
    `FROM gqlmd_events WHERE ${dayWindow(day)} AND ${CLEAN} AND blob1 = 'generate' ` +
    `AND blob20 = '' GROUP BY version, trigger, ci`
  );
};

const generateErrorsSql = (day: string): string => {
  return (
    `SELECT blob5 AS version, blob12 AS ci, blob20 AS error_type, SUM(_sample_interval * double1) AS runs ` +
    `FROM gqlmd_events WHERE ${dayWindow(day)} AND ${CLEAN} AND blob1 = 'generate' ` +
    `AND blob20 != '' GROUP BY version, ci, error_type`
  );
};

const rejectsSql = (day: string): string => {
  return (
    `SELECT blob1 AS reason, SUM(_sample_interval * double1) AS n ` +
    `FROM gqlmd_rejects WHERE ${dayWindow(day)} GROUP BY reason`
  );
};

const query = async (env: Env, sql: string): Promise<Row[]> => {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/analytics_engine/sql`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${env.AE_SQL_TOKEN}` },
      body: sql,
    },
  );
  if (!response.ok) {
    throw new Error(`Analytics Engine SQL API answered ${response.status}`);
  }
  const body = (await response.json()) as { data?: Row[] };
  return body.data ?? [];
};

const KEY_SEP = "\u0000";

const add = (counts: Counts, key: string, n: number): void => {
  counts.set(key, (counts.get(key) ?? 0) + n);
};

const addMeasures = (counts: Counts, dim: string, value: string, row: Row): void => {
  for (const measure of MEASURES) {
    add(counts, [String(row.ci), dim, value, measure].join(KEY_SEP), Number(row[measure] ?? 0));
  }
};

const addColo = (counts: Counts, dim: string, value: string, row: Row): void => {
  add(counts, [String(row.ci), dim, value, "colo_sampled"].join(KEY_SEP), Number(row.colo_sampled ?? 0));
};

/** Config JSON in its stored form (blob18 rows written before key sorting or the section collapse). */
const normalizeConfig = (config: string): string => {
  try {
    return canonicalJson(collapseSection(JSON.parse(config)));
  } catch {
    return config;
  }
};

/** Loader blob as a payload value: distinct kinds, unwrapped when one is left. */
const loaderOf = (blob: string): string | string[] | null => {
  const kinds = [...new Set(blob.split(",").filter((kind) => kind !== ""))];
  if (kinds.length === 0) {
    return null;
  }
  return kinds.length === 1 ? kinds[0] : kinds;
};

/**
 * Catalog id of a config event, from its stored form. blob3 is not used: rows
 * written before the section collapse hash the lists that the collapse removes,
 * so configs that are now identical would stay apart.
 */
export const catalogId = (
  config: string,
  loader: string,
  formatter: string,
): Promise<string> => {
  let parsed: unknown = config;
  try {
    parsed = JSON.parse(config);
  } catch {
    // Kept as a string, like normalizeConfig.
  }
  return shapeHash({ config: shapeConfig(parsed), loader: loaderOf(loader), formatter });
};

/** Top-level config keys whose value is an enum or mask token (or a boolean). */
const settingsOf = (config: string): Array<[string, string]> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalizeConfig(config));
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "boolean") {
      out.push([key, String(value)]);
    } else if (typeof value === "string" && VALUE_STRINGS.has(value)) {
      out.push([key, value]);
    }
  }
  return out;
};

type Shape = {
  config: string;
  versions: Set<string>;
  events: number;
  debounced: number;
};

const mergeVersions = (previous: string, added: Iterable<string>): string => {
  const all = new Set(previous === "" ? [] : previous.split(",").map(truncateVersion));
  for (const version of added) {
    all.add(version);
  }
  return [...all].sort().join(",");
};

const CHUNK = 50;

const QUANTILES = ["pages_p50", "pages_p95", "duration_p50", "duration_p95"] as const;

/**
 * Truncate each row's version and merge rows that now share a key: `sum`
 * columns are added, quantiles are averages weighted by successful runs
 * (runs - failures; max when none).
 */
const mergeRows = (
  rows: Row[],
  keys: string[],
  sum: string[],
  quantiles: readonly string[] = [],
): Row[] => {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const next: Row = { ...row, version: truncateVersion(row.version) };
    const key = keys.map((k) => String(next[k])).join(KEY_SEP);
    groups.set(key, [...(groups.get(key) ?? []), next]);
  }
  return [...groups.values()].map((group) => {
    const out: Row = { ...group[0] };
    for (const column of sum) {
      out[column] = group.reduce((total, row) => total + Number(row[column] ?? 0), 0);
    }
    const ok = (row: Row): number => Number(row.runs) - Number(row.failures ?? 0);
    const runs = group.reduce((total, row) => total + ok(row), 0);
    for (const q of quantiles) {
      out[q] =
        runs > 0
          ? group.reduce((total, row) => total + Number(row[q] ?? 0) * ok(row), 0) / runs
          : Math.max(...group.map((row) => Number(row[q] ?? 0)));
    }
    return out;
  });
};

/**
 * Roll up one UTC day from Analytics Engine into D1. Idempotent: the day's
 * `daily_counts` and `rejects_daily` rows are deleted and re-inserted in one
 * batch, and the catalog skips a day it already applied. Returns the number of
 * non-quarantined `config` events (for the alert).
 */
export const rollupDay = async (env: Env, day: string): Promise<number> => {
  const counts: Counts = new Map();
  let configEvents = 0;

  for (const [dim, column, extra = ""] of BLOB_DIMS) {
    for (const row of await query(env, dimSql(column, day, extra))) {
      const value = dim in VERSION_DIMS ? truncateVersion(row.value) : String(row.value);
      addMeasures(counts, dim, value, row);
      if (dim === "event" && value === "config") {
        configEvents += Number(row.raw ?? 0);
      }
    }
    for (const row of await query(env, coloSql(column, day, extra))) {
      addColo(counts, dim, dim in VERSION_DIMS ? truncateVersion(row.value) : String(row.value), row);
      if (dim === "event" && String(row.value) === "config") {
        configEvents += Number(row.colo_sampled ?? 0);
      }
    }
  }
  // Loader kinds: split the comma list. Each fp has one list, so the
  // distinct counts of different lists are disjoint and can be summed.
  const kindsOf = (value: string): Set<string> =>
    new Set(
      value
        .split(",")
        .filter((kind) => kind !== ""),
    );
  for (const row of await query(env, dimSql("blob7", day))) {
    for (const kind of kindsOf(String(row.value))) {
      addMeasures(counts, "loader.kind", kind, row);
    }
  }
  for (const row of await query(env, coloSql("blob7", day))) {
    for (const kind of kindsOf(String(row.value))) {
      addColo(counts, "loader.kind", kind, row);
    }
  }
  for (const row of await query(env, dimSql("blob18", day))) {
    for (const [key, value] of settingsOf(String(row.value))) {
      addMeasures(counts, `setting.${key}`, value, row);
    }
  }
  for (const row of await query(env, coloSql("blob18", day))) {
    for (const [key, value] of settingsOf(String(row.value))) {
      addColo(counts, `setting.${key}`, value, row);
    }
  }
  for (const row of await query(env, dimSql("blob19", day, TARGET_FILTER))) {
    if (String(row.value) !== "") {
      addMeasures(counts, "target", String(row.value), row);
    }
  }
  for (const row of await query(env, coloSql("blob19", day, TARGET_FILTER))) {
    if (String(row.value) !== "") {
      addColo(counts, "target", String(row.value), row);
    }
  }
  for (const row of await query(env, dimSql("blob20", day, FROM_FILTER))) {
    if (String(row.value) !== "") {
      addMeasures(counts, "from", String(row.value), row);
    }
  }
  for (const row of await query(env, coloSql("blob20", day, FROM_FILTER))) {
    if (String(row.value) !== "") {
      addColo(counts, "from", String(row.value), row);
    }
  }
  for (const row of await query(env, quarantinedSql(day))) {
    add(counts, [String(row.ci), "event", String(row.value), "quarantined"].join(KEY_SEP), Number(row.n));
  }

  const shapes = new Map<string, Shape>();
  const dailyShapes = new Map<string, { events: number; debounced: number }>();
  for (const row of await query(env, catalogSql(day))) {
    const config = normalizeConfig(String(row.config));
    const id = await catalogId(config, String(row.loader ?? ""), String(row.formatter ?? ""));
    const shape = shapes.get(id) ?? {
      config,
      versions: new Set<string>(),
      events: 0,
      debounced: 0,
    };
    const dailyKey = [id, String(row.ci)].join(KEY_SEP);
    const daily = dailyShapes.get(dailyKey) ?? { events: 0, debounced: 0 };
    daily.events += Number(row.events);
    daily.debounced += Number(row.debounced);
    dailyShapes.set(dailyKey, daily);
    shape.versions.add(truncateVersion(row.version));
    shape.events += Number(row.events);
    shape.debounced += Number(row.debounced);
    shapes.set(id, shape);
  }
  const rejects = await query(env, rejectsSql(day));
  const successQuantiles = new Map<string, Row>();
  for (const row of await query(env, generateQuantilesSql(day))) {
    successQuantiles.set([row.version, row.trigger, row.ci].join(KEY_SEP), row);
  }
  const generateRows = mergeRows(
    (await query(env, generateSql(day))).map((row) => {
      const q = successQuantiles.get([row.version, row.trigger, row.ci].join(KEY_SEP));
      return { ...row, ...Object.fromEntries(QUANTILES.map((c) => [c, Number(q?.[c] ?? 0)])) };
    }),
    ["version", "trigger", "ci"],
    ["runs", "failures"],
    QUANTILES,
  );
  const generateErrors = mergeRows(
    await query(env, generateErrorsSql(day)),
    ["version", "ci", "error_type"],
    ["runs"],
  );

  // Cardinality guard: keep the largest rows.
  const rows: CountRow[] = [...counts].map(([key, n]) => {
    const [ci, dim, value, measure] = key.split(KEY_SEP);
    return { ci, dim, value, measure, n };
  });
  rows.sort((a, b) => b.n - a.n);
  const kept = rows.slice(0, MAX_ROWS_PER_DAY);
  const keptShapes = [...shapes]
    .sort((a, b) => b[1].events - a[1].events)
    .slice(0, MAX_ROWS_PER_DAY);

  const db = env.DB;
  const existing = new Map<string, string>();
  for (let i = 0; i < keptShapes.length; i += CHUNK) {
    const ids = keptShapes.slice(i, i + CHUNK).map(([id]) => id);
    const { results } = await db
      .prepare(
        `SELECT fp_shape, versions_seen FROM config_catalog WHERE fp_shape IN (${ids
          .map(() => "?")
          .join(",")})`,
      )
      .bind(...ids)
      .all<{ fp_shape: string; versions_seen: string }>();
    for (const row of results) {
      existing.set(row.fp_shape, row.versions_seen);
    }
  }

  const statements: D1PreparedStatement[] = [
    db.prepare("DELETE FROM daily_counts WHERE day = ?").bind(day),
    db.prepare("DELETE FROM rejects_daily WHERE day = ?").bind(day),
    db.prepare("DELETE FROM config_catalog_daily WHERE day = ?").bind(day),
    db.prepare("DELETE FROM generate_daily WHERE day = ?").bind(day),
    db.prepare("DELETE FROM generate_errors_ci_daily WHERE day = ?").bind(day),
  ];
  const keptDaily = [...dailyShapes]
    .sort((a, b) => b[1].events - a[1].events)
    .slice(0, MAX_ROWS_PER_DAY);
  for (const [key, daily] of keptDaily) {
    const [id, ci] = key.split(KEY_SEP);
    statements.push(
      db
        .prepare(
          "INSERT INTO config_catalog_daily (day, fp_shape, ci, events, debounced_events) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(day, id, ci, daily.events, daily.debounced),
    );
  }
  for (const row of kept) {
    statements.push(
      db
        .prepare(
          "INSERT INTO daily_counts (day, ci, dim, value, measure, n) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(day, row.ci, row.dim, row.value, row.measure, row.n),
    );
  }
  for (const row of rejects) {
    statements.push(
      db
        .prepare("INSERT INTO rejects_daily (day, reason, n) VALUES (?, ?, ?)")
        .bind(day, String(row.reason), Number(row.n)),
    );
  }
  for (const row of generateRows.slice(0, MAX_ROWS_PER_DAY)) {
    statements.push(
      db
        .prepare(
          "INSERT INTO generate_daily (day, pkg_version, trigger, ci, runs, failures, pages_p50, pages_p95, duration_p50, duration_p95) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          day,
          String(row.version),
          String(row.trigger),
          String(row.ci),
          Number(row.runs),
          Number(row.failures ?? 0),
          Number(row.pages_p50 ?? 0),
          Number(row.pages_p95 ?? 0),
          Number(row.duration_p50 ?? 0),
          Number(row.duration_p95 ?? 0),
        ),
    );
  }
  for (const row of generateErrors.slice(0, MAX_ROWS_PER_DAY)) {
    statements.push(
      db
        .prepare(
          "INSERT INTO generate_errors_ci_daily (day, pkg_version, ci, error_type, runs) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(day, String(row.version), String(row.ci), String(row.error_type), Number(row.runs)),
    );
  }
  // Additive upsert, applied once per day: the WHERE skips a day that was
  // already rolled (or an older one), so re-runs do not double count.
  for (const [id, shape] of keptShapes) {
    statements.push(
      db
        .prepare(
          `INSERT INTO config_catalog (fp_shape, masked_config_json, versions_seen, first_seen, last_seen, events, debounced_events, last_rolled_day)
           VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?4)
           ON CONFLICT(fp_shape) DO UPDATE SET
             masked_config_json = excluded.masked_config_json,
             versions_seen = excluded.versions_seen,
             last_seen = excluded.last_seen,
             events = config_catalog.events + excluded.events,
             debounced_events = config_catalog.debounced_events + excluded.debounced_events,
             last_rolled_day = excluded.last_rolled_day
           WHERE config_catalog.last_rolled_day < excluded.last_rolled_day`,
        )
        .bind(
          id,
          shape.config,
          mergeVersions(existing.get(id) ?? "", shape.versions),
          day,
          shape.events,
          shape.debounced,
        ),
    );
  }
  await db.batch(statements);
  return configEvents;
};
