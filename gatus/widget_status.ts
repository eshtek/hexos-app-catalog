// Type imports only — each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { WidgetChartPoint, WidgetContext, WidgetListEntry, WidgetQueryResult } from "../_lib/widget_context";

// Gatus's API is unauthenticated on its web port unless the owner turns on security.basic or
// security.oidc (then it answers 401, and the card says so). Checked against Gatus v5.38's source:
// - GET /api/v1/endpoints/statuses?pageSize=N: every endpoint with its last N results.
// - GET /api/v1/endpoints/{key}/uptimes/{24h|7d|30d}: a plain-text fraction, e.g. "0.998611".
// - GET /api/v1/endpoints/{key}/response-times/24h: a plain-text average in milliseconds.

interface GatusResult {
  success?: boolean;
  timestamp?: string;
  errors?: string[];
  /** Nanoseconds. */
  duration?: number;
}

export interface GatusStatus {
  name?: string;
  group?: string;
  key?: string;
  results?: GatusResult[];
}

/** How many recent results to ask for per endpoint: enough to tell how long a site has been down. */
const RESULTS = 20;
/** Raw-data requests run a few at a time, so a long endpoint list can't flood Gatus. */
const CONCURRENCY = 8;
const REQUEST_TIMEOUT_MS = 4000;

async function getText(url: string): Promise<string | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) return undefined;
    return (await res.text()).trim();
  } catch {
    return undefined;
  }
}

async function getNumber(url: string): Promise<number | undefined> {
  const text = await getText(url);
  if (text === undefined || text === "") return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

/** Runs `task` over `items`, at most `limit` at a time, keeping their order. */
async function mapLimit<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await task(items[index]);
    }
  });
  await Promise.all(workers);
  return out;
}

const time = (result: GatusResult) => (result.timestamp ? Date.parse(result.timestamp) : NaN);

/** The endpoint's results, newest first, ignoring any without a usable timestamp. */
function newestFirst(status: GatusStatus): GatusResult[] {
  return (status.results ?? []).filter((r) => Number.isFinite(time(r))).sort((a, b) => time(b) - time(a));
}

export type State = "up" | "down" | "pending";

export function stateOf(status: GatusStatus): State {
  const latest = newestFirst(status)[0];
  if (!latest) return "pending";
  return latest.success ? "up" : "down";
}

/** When the current run of failures began, as far back as the fetched results go. */
export function downSince(status: GatusStatus): number | undefined {
  let since: number | undefined;
  for (const result of newestFirst(status)) {
    if (result.success) break;
    since = time(result);
  }
  return since;
}

/** "45s", "12m", "3h", "2d": how long ago `from` was. */
export function ago(from: number, now: number): string {
  const s = Math.max(0, Math.round((now - from) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** A 0..1 fraction as a percentage, rounded down so 99.996% never shows as 100%. */
export function percent(fraction: number): string {
  if (fraction >= 1) return "100%";
  const floored = Math.floor(fraction * 10000) / 100;
  return `${floored.toFixed(2).replace(/\.?0+$/, "")}%`;
}

function mean(values: Array<number | undefined>): number | undefined {
  const known = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : undefined;
}

const DASH = "—";

export async function run(ctx: WidgetContext): Promise<WidgetQueryResult> {
  const base = `http://${ctx.host}:${ctx.port ?? 30287}`;

  const res = await fetch(`${base}/api/v1/endpoints/statuses?pageSize=${RESULTS}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) {
    return { needsSetup: true, reason: "Gatus asks for a sign-in, so HexOS can't read its statuses." };
  }
  if (!res.ok) throw new Error(`Gatus status query failed (${res.status})`);
  const statuses = ((await res.json()) as GatusStatus[] | null) ?? [];

  if (statuses.length === 0) {
    return {
      fields: {
        up: { type: "stat", label: "Sites up", value: "0" },
        down: { type: "stat", label: "Sites down", value: "0" },
        uptime: { type: "stat", label: "Uptime (24h)", value: DASH },
        status: { type: "text", text: "Nothing monitored yet. Run Detect installed apps, or add endpoints to Gatus." },
      },
    };
  }

  const now = Date.now();
  const states = statuses.map(stateOf);
  const up = states.filter((s) => s === "up").length;
  const down = states.filter((s) => s === "down").length;
  const pending = states.filter((s) => s === "pending").length;

  // Per-endpoint numbers from Gatus's raw-data API. An endpoint without a key, or a request that
  // fails, just drops out of the averages rather than failing the whole card.
  const raw = await mapLimit(statuses, CONCURRENCY, async (status) => {
    if (!status.key) return { day: undefined, week: undefined, month: undefined, ms: undefined };
    const key = encodeURIComponent(status.key);
    const [day, week, month, ms] = await Promise.all([
      getNumber(`${base}/api/v1/endpoints/${key}/uptimes/24h`),
      getNumber(`${base}/api/v1/endpoints/${key}/uptimes/7d`),
      getNumber(`${base}/api/v1/endpoints/${key}/uptimes/30d`),
      getNumber(`${base}/api/v1/endpoints/${key}/response-times/24h`),
    ]);
    return { day, week, month, ms };
  });

  const uptimeDay = mean(raw.map((r) => r.day));
  const uptimeWeek = mean(raw.map((r) => r.week));
  const uptimeMonth = mean(raw.map((r) => r.month));
  const responseMs = mean(raw.map((r) => (r.ms && r.ms > 0 ? r.ms : undefined)));

  // Down endpoints lead, longest outage first; then the rest, slowest first, so the list is
  // always the endpoints most worth a look.
  const rows = statuses.map((status, i) => ({ status, state: states[i], since: downSince(status), ms: raw[i].ms }));
  const ordered = [
    ...rows.filter((r) => r.state === "down").sort((a, b) => (a.since ?? now) - (b.since ?? now)),
    ...rows.filter((r) => r.state === "pending"),
    ...rows.filter((r) => r.state === "up").sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0)),
  ];
  const entries: WidgetListEntry[] = ordered.slice(0, 20).map(({ status, state, since, ms }) => {
    const error = state === "down" ? newestFirst(status)[0]?.errors?.[0] : undefined;
    return {
      title: (status.name || status.key || "Endpoint").slice(0, 80),
      ...(status.group ? { subtitle: status.group.slice(0, 80) } : {}),
      meta:
        state === "down"
          ? since !== undefined
            ? `Down ${ago(since, now)}`
            : "Down"
          : state === "pending"
            ? "Waiting"
            : ms !== undefined && ms > 0
              ? `${ms} ms`
              : "Up",
      ...(error ? { note: error.slice(0, 120) } : {}),
    };
  });

  // 24h uptime per group, worst first: a chart needs two to seven points to say anything.
  const groups = new Map<string, number[]>();
  statuses.forEach((status, i) => {
    const day = raw[i].day;
    if (typeof day !== "number") return;
    const name = status.group || "Ungrouped";
    groups.set(name, [...(groups.get(name) ?? []), day]);
  });
  const groupPoints: WidgetChartPoint[] = [...groups.entries()]
    .map(([name, values]) => ({ label: name.slice(0, 12), value: Math.floor((mean(values) ?? 0) * 1000) / 10 }))
    .sort((a, b) => a.value - b.value)
    .slice(0, 7);

  const summary =
    down > 0
      ? `${down} of ${statuses.length} ${statuses.length === 1 ? "site" : "sites"} down`
      : pending === statuses.length
        ? "Waiting for the first checks"
        : `All ${up} ${up === 1 ? "site" : "sites"} up`;

  return {
    fields: {
      up: { type: "stat", label: "Sites up", value: String(up) },
      down: { type: "stat", label: "Sites down", value: String(down) },
      uptime: { type: "stat", label: "Uptime (24h)", value: uptimeDay !== undefined ? percent(uptimeDay) : DASH },
      uptime7d: { type: "stat", label: "Uptime (7 days)", value: uptimeWeek !== undefined ? percent(uptimeWeek) : DASH },
      uptime30d: { type: "stat", label: "Uptime (30 days)", value: uptimeMonth !== undefined ? percent(uptimeMonth) : DASH },
      response: {
        type: "stat",
        label: "Avg response (24h)",
        value: responseMs !== undefined ? `${Math.round(responseMs)} ms` : DASH,
      },
      endpoints: { type: "list", entries },
      ...(groupPoints.length >= 2
        ? { groups: { type: "chart" as const, points: groupPoints, unit: "%", tone: { good: 99, bad: 90 } } }
        : {}),
      status: { type: "text", text: summary },
    },
  };
}
