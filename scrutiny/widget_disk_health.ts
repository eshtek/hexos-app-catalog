// Type imports only — each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { WidgetContext, WidgetQueryResult } from "../_lib/widget_context";

// Scrutiny's summary API is unauthenticated on the LAN port: one GET carries
// every device's identity, S.M.A.R.T. verdict, and live temperature.
interface ScrutinySummaryEntry {
  device?: {
    device_name?: string;
    model_name?: string;
    capacity?: number;
    archived?: boolean;
    /** 0 = passed; bit 1 = failed S.M.A.R.T., bit 2 = failed Scrutiny thresholds. */
    device_status?: number;
  };
  smart?: {
    temp?: number;
    power_on_hours?: number;
  };
}

function capacityText(bytes: number | undefined): string | undefined {
  if (!bytes) return undefined;
  const tb = bytes / 1_000_000_000_000;
  if (tb >= 1) return `${tb >= 10 ? Math.round(tb) : Math.round(tb * 10) / 10} TB`;
  return `${Math.round(bytes / 1_000_000_000)} GB`;
}

/** A device name's last path segment ("sda" from "/dev/disk/by-id/..."), or "disk" when there isn't one. */
function shortDeviceName(deviceName: string | undefined): string {
  return (deviceName || "disk").split("/").filter(Boolean).pop() || "disk";
}

/**
 * The chart's bar labels, each carrying its own reading ("sda 34°"). The platform only prints a
 * number over the chart's tallest bar (see WidgetChartPoint's doc), so a bar relying on that alone
 * shows no number at all unless it happens to be the hottest disk - this bakes every disk's own
 * temperature into its label instead. Two disks whose shortened names collide get a position tag
 * ("sda#1", "sda#2") so their bars don't read as the same disk.
 */
function tempChartPoints(disks: Array<{ name: string; temp: number }>): Array<{ label: string; value: number }> {
  const nameCounts = new Map<string, number>();
  for (const disk of disks) nameCounts.set(disk.name, (nameCounts.get(disk.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return disks.map((disk) => {
    const duplicate = (nameCounts.get(disk.name) ?? 1) > 1;
    const tag = duplicate ? `#${(seen.get(disk.name) ?? 0) + 1}` : "";
    if (duplicate) seen.set(disk.name, (seen.get(disk.name) ?? 0) + 1);
    const suffix = ` ${disk.temp}°`;
    const budget = Math.max(1, 12 - suffix.length - tag.length);
    return { label: `${disk.name.slice(0, budget)}${tag}${suffix}`, value: disk.temp };
  });
}

export async function run(ctx: WidgetContext): Promise<WidgetQueryResult> {
  const base = `http://${ctx.host}:${ctx.port ?? 31054}`;

  const response = await fetch(`${base}/api/summary`, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`Scrutiny summary query failed (${response.status})`);
  const body = (await response.json()) as { data?: { summary?: Record<string, ScrutinySummaryEntry> } };

  const devices = Object.values(body.data?.summary ?? {}).filter((entry) => !entry.device?.archived);
  const failing = devices.filter((entry) => (entry.device?.device_status ?? 0) !== 0);

  // Failing disks lead the list — the whole point of the glance.
  const ordered = [...failing, ...devices.filter((entry) => !failing.includes(entry))];

  // A bar per disk that reports a temperature, by device name. A card holds seven, so with more
  // disks the hottest seven are the ones worth seeing; a single disk is no comparison, so no chart.
  const hottest = devices
    .filter((entry) => (entry.smart?.temp ?? 0) > 0)
    .sort((a, b) => (b.smart?.temp ?? 0) - (a.smart?.temp ?? 0))
    .slice(0, 7)
    .map((entry) => ({ name: shortDeviceName(entry.device?.device_name), temp: entry.smart?.temp ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const temps = tempChartPoints(hottest);

  return {
    fields: {
      passing: {
        type: "stat",
        label: "Disks passing",
        value: `${devices.length - failing.length}/${devices.length}`,
      },
      disks: {
        type: "list",
        // Cap at the platform's per-list ceiling (20) so a large array can't
        // fail result validation; failing disks sort first, so the cap never
        // hides a problem, and only the top few actually render.
        entries: ordered.slice(0, 20).map((entry) => ({
          title: entry.device?.model_name || entry.device?.device_name || "Unknown disk",
          subtitle: [entry.device?.device_name, capacityText(entry.device?.capacity)]
            .filter(Boolean)
            .join(" · ") || undefined,
          meta: [
            (entry.device?.device_status ?? 0) !== 0 ? "FAILING" : undefined,
            entry.smart?.temp !== undefined ? `${entry.smart.temp}°C` : undefined,
          ]
            .filter(Boolean)
            .join(" · ") || undefined,
        })),
      },
      ...(temps.length >= 2 ? { temps: { type: "chart" as const, points: temps, unit: "°C", tone: { good: 30, bad: 100 } } } : {}),
      status: {
        type: "text",
        text:
          devices.length === 0
            ? "Waiting for the first disk report"
            : failing.length === 0
              ? `All ${devices.length} disks passing`
              : `${failing.length} of ${devices.length} disks FAILING`,
      },
    },
  };
}
