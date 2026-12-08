import { afterEach, expect, test } from "bun:test";

import type { WidgetContext } from "./widget_context";
import { run } from "../scrutiny/widget_disk_health";

// The platform only prints a number over a chart's tallest bar (WidgetChartPoint's own doc:
// "2 to 7 points, the highest labelled"), which made every disk but the hottest look like it had
// no temperature at all. Each bar's own reading now rides in its label instead.

function entry(wwn: string, name: string, temp: number, overrides: Partial<{ archived: boolean; status: number }> = {}) {
  return [
    wwn,
    {
      device: { device_name: name, model_name: `Model ${name}`, capacity: 4_000_000_000_000, archived: overrides.archived ?? false, device_status: overrides.status ?? 0 },
      smart: { temp, power_on_hours: 1000 },
    },
  ] as const;
}

function ctx(summary: Record<string, unknown>): WidgetContext {
  globalThis.fetch = (async () => Response.json({ data: { summary } })) as unknown as typeof fetch;
  return { appId: "scrutiny", host: "10.0.0.5", port: 31054, mounts: [], log: () => {} };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("every disk gets its own temperature on screen, not just the hottest", async () => {
  const summary = Object.fromEntries([
    entry("wwn-1", "/dev/disk/by-id/ata-sda", 34),
    entry("wwn-2", "/dev/disk/by-id/ata-sdb", 41),
    entry("wwn-3", "/dev/disk/by-id/ata-sdc", 29),
  ]);
  const result = await run(ctx(summary));

  const points = (result.fields?.temps as { points: Array<{ label: string; value: number }> }).points;
  expect(points.map((p) => p.label)).toEqual(["ata-sda 34°", "ata-sdb 41°", "ata-sdc 29°"]);
});

test("disks whose shortened names collide get a position tag instead of merging", async () => {
  const summary = Object.fromEntries([entry("wwn-1", "/dev/sda", 30), entry("wwn-2", "/sys/other/sda", 36)]);
  const result = await run(ctx(summary));

  const points = (result.fields?.temps as { points: Array<{ label: string; value: number }> }).points;
  expect(points.map((p) => p.label)).toEqual(["sda#1 36°", "sda#2 30°"]);
  expect(new Set(points.map((p) => p.label)).size).toBe(2);
});

test("a long device name is shortened to its last path segment and still fits the 12-char cap", async () => {
  const summary = Object.fromEntries([entry("wwn-1", "/dev/disk/by-id/wwn-0x5000c500e8f3a2b1", 100), entry("wwn-2", "/dev/sdb", 22)]);
  const result = await run(ctx(summary));

  const points = (result.fields?.temps as { points: Array<{ label: string; value: number }> }).points;
  for (const point of points) expect(point.label.length).toBeLessThanOrEqual(12);
  expect(points.find((p) => p.value === 22)?.label).toBe("sdb 22°");
});

test("a single disk with a temperature is still no comparison, so no chart", async () => {
  const summary = Object.fromEntries([entry("wwn-1", "/dev/sda", 34)]);
  const result = await run(ctx(summary));
  expect(result.fields?.temps).toBeUndefined();
});

test("a disk with no temperature yet is left out of the chart but still listed", async () => {
  const summary = {
    ...Object.fromEntries([entry("wwn-1", "/dev/sda", 34), entry("wwn-2", "/dev/sdb", 29)]),
    "wwn-3": { device: { device_name: "/dev/sdc", model_name: "Model sdc", archived: false, device_status: 0 } },
  };
  const result = await run(ctx(summary));

  const points = (result.fields?.temps as { points: Array<{ label: string; value: number }> }).points;
  expect(points).toHaveLength(2);
  const entries = (result.fields?.disks as { entries: Array<{ meta?: string }> }).entries;
  expect(entries).toHaveLength(3);
});
