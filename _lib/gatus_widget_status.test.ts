// Mocked unit tests for the Gatus dashboard widget. fetch is stubbed; no network.
// Run from the repo root: bun test _lib/gatus_widget_status.test.ts
import { afterEach, describe, expect, test } from "bun:test";

import gatus from "../gatus.json";
import { ago, downSince, percent, run, stateOf, type GatusStatus } from "../gatus/widget_status";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const NOW = Date.now();
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

const ctx = { appId: "gatus", host: "127.0.0.1", port: 30287, mounts: [], log() {} };

/** Gatus as the widget sees it: the statuses list, then plain-text raw numbers per key. */
function mockGatus(statuses: GatusStatus[] | number, raw: Record<string, Record<string, string>> = {}) {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/api/v1/endpoints/statuses")) {
      if (typeof statuses === "number") return new Response("nope", { status: statuses });
      return new Response(JSON.stringify(statuses), { status: 200 });
    }
    const m = url.match(/\/api\/v1\/endpoints\/([^/]+)\/(uptimes|response-times)\/(\w+)$/);
    if (m) {
      const value = raw[decodeURIComponent(m[1])]?.[`${m[2]}/${m[3]}`];
      return value === undefined ? new Response("not found", { status: 404 }) : new Response(value, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return urls;
}

const upSite: GatusStatus = {
  name: "Jellyfin",
  group: "Media",
  key: "media_jellyfin",
  // Out of order on purpose: the widget goes by timestamp, not position.
  results: [
    { success: true, timestamp: at(1) },
    { success: false, timestamp: at(3) },
  ],
};
const downSite: GatusStatus = {
  name: "Nextcloud",
  group: "Files",
  key: "files_nextcloud",
  results: [
    { success: true, timestamp: at(30) },
    { success: false, timestamp: at(12), errors: ["dial tcp 192.168.1.20:30027: connect: connection refused"] },
    { success: false, timestamp: at(1), errors: ["dial tcp 192.168.1.20:30027: connect: connection refused"] },
  ],
};
const newSite: GatusStatus = { name: "Immich", group: "Media", key: "media_immich", results: [] };

describe("helpers", () => {
  test("state comes from the newest result", () => {
    expect(stateOf(upSite)).toBe("up");
    expect(stateOf(downSite)).toBe("down");
    expect(stateOf(newSite)).toBe("pending");
  });

  test("down since is the start of the current run of failures", () => {
    expect(downSince(downSite)).toBe(Date.parse(at(12)));
    expect(downSince(upSite)).toBeUndefined();
  });

  test.each([
    [30_000, "30s"],
    [12 * 60_000, "12m"],
    [3 * 3_600_000, "3h"],
    [2 * 86_400_000, "2d"],
  ])("ago(%p) is %p", (ms, text) => expect(ago(NOW - ms, NOW)).toBe(text));

  test.each([
    [1, "100%"],
    [0.99996, "99.99%"],
    [0.9985, "99.85%"],
    [0.95, "95%"],
    [0, "0%"],
  ])("percent(%p) is %p", (fraction, text) => expect(percent(fraction)).toBe(text));
});

describe("run", () => {
  test("counts sites up and down and averages uptime and response time", async () => {
    mockGatus([upSite, downSite, newSite], {
      media_jellyfin: { "uptimes/24h": "1.000000", "uptimes/7d": "0.999000", "uptimes/30d": "0.998000", "response-times/24h": "120" },
      files_nextcloud: { "uptimes/24h": "0.900000", "uptimes/7d": "0.980000", "uptimes/30d": "0.990000", "response-times/24h": "80" },
    });

    const res: any = await run(ctx as any);

    expect(res.fields.up).toEqual({ type: "stat", label: "Sites up", value: "1" });
    expect(res.fields.down).toEqual({ type: "stat", label: "Sites down", value: "1" });
    expect(res.fields.uptime.value).toBe("95%");
    expect(res.fields.uptime7d.value).toBe("98.95%");
    expect(res.fields.uptime30d.value).toBe("99.4%");
    expect(res.fields.response.value).toBe("100 ms");
    expect(res.fields.status.text).toBe("1 of 3 sites down");
  });

  test("lists down sites first, with how long and why, then waiting, then up by response time", async () => {
    mockGatus([upSite, newSite, downSite], { media_jellyfin: { "response-times/24h": "120" } });

    const res: any = await run(ctx as any);
    const entries = res.fields.endpoints.entries;

    expect(entries.map((e: any) => e.title)).toEqual(["Nextcloud", "Immich", "Jellyfin"]);
    expect(entries[0]).toMatchObject({ subtitle: "Files", meta: "Down 12m" });
    expect(entries[0].note).toContain("connection refused");
    expect(entries[1].meta).toBe("Waiting");
    expect(entries[2].meta).toBe("120 ms");
  });

  test("charts 24h uptime per group, worst first, when there are at least two groups", async () => {
    mockGatus([upSite, downSite], {
      media_jellyfin: { "uptimes/24h": "1.000000" },
      files_nextcloud: { "uptimes/24h": "0.874400" },
    });

    const res: any = await run(ctx as any);

    expect(res.fields.groups).toMatchObject({ type: "chart", unit: "%" });
    expect(res.fields.groups.points).toEqual([
      { label: "Files", value: 87.4 },
      { label: "Media", value: 100 },
    ]);
  });

  test("leaves the chart out with only one group", async () => {
    mockGatus([upSite], { media_jellyfin: { "uptimes/24h": "1.000000" } });
    const res: any = await run(ctx as any);
    expect(res.fields.groups).toBeUndefined();
    expect(res.fields.status.text).toBe("All 1 site up");
  });

  test("shows dashes, not errors, when the raw numbers can't be read", async () => {
    mockGatus([upSite]);
    const res: any = await run(ctx as any);
    expect(res.fields.uptime.value).toBe("—");
    expect(res.fields.response.value).toBe("—");
    expect(res.fields.up.value).toBe("1");
  });

  test("says so when nothing is monitored yet", async () => {
    mockGatus([]);
    const res: any = await run(ctx as any);
    expect(res.fields.up.value).toBe("0");
    expect(res.fields.status.text).toContain("Detect installed apps");
  });

  test("asks for setup when Gatus requires a sign-in", async () => {
    mockGatus(401);
    const res: any = await run(ctx as any);
    expect(res.needsSetup).toBe(true);
  });

  test("encodes each endpoint's key in the raw-data URL", async () => {
    const urls = mockGatus([{ ...upSite, key: "media_jelly fin" }]);
    await run(ctx as any);
    expect(urls.some((u) => u.endsWith("/api/v1/endpoints/media_jelly%20fin/uptimes/24h"))).toBe(true);
  });

  test("never lists more than 20 entries", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ...upSite, name: `Site ${i}`, key: `g_site-${i}` }));
    mockGatus(many);
    const res: any = await run(ctx as any);
    expect(res.fields.endpoints.entries).toHaveLength(20);
    expect(res.fields.up.value).toBe("30");
  });
});

test("the card's slots and slides only name fields the widget returns", async () => {
  mockGatus([upSite, downSite], { media_jellyfin: { "uptimes/24h": "1" }, files_nextcloud: { "uptimes/24h": "0.9" } });
  const res: any = await run(ctx as any);
  const widget = (gatus as any).widgets[0];
  const named = [...widget.slots, ...widget.slides.flatMap((s: any) => s.slots)].map((s: any) => s.field);
  for (const field of named) expect(res.fields).toHaveProperty(field);
});
