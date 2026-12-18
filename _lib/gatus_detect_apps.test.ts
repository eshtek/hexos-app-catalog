// Mocked unit test for the Gatus "Detect installed apps" hook.
// Run from the repo root on the `feature/gatus` branch:
//   bun test _lib/gatus_detect_apps.test.ts
// No network — getInstalledAppUrl is stubbed and the config file is written to a temp dir. The one
// real fetch() this hook makes (resolveScheme's scheme probe) is stubbed too, see beforeEach below.
import { afterEach, beforeEach, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../gatus/detect_apps";

// Defaults to "plain http always answers", matching every app in these fixtures unless a test
// overrides it to exercise resolveScheme's https fallback.
const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function makeCtx(
  dataDir: string,
  urls: Record<string, string>,
  resourceId = "gatus",
  inputs: Record<string, unknown> = {},
  remoteAddresses: Record<string, string[]> = {},
) {
  const emitted: string[] = [];
  const skipped: string[] = [];
  const state = { restarted: false };
  const ctx = {
    resourceId,
    mounts: [
      { containerPath: "/app/data", hostPath: "/mnt/pool/apps/gatus/data", localPath: dataDir },
      { containerPath: null, hostPath: "/mnt/pool/apps/gatus/other", localPath: "/tmp/other" },
    ],
    async getInstalledAppUrl(id: string) {
      return urls[id] ?? null;
    },
    getInput(id: string) {
      return inputs[id];
    },
    async readRemoteAddresses(id: string) {
      return { names: remoteAddresses[id] ?? [] };
    },
    async registerCheckpoints() {},
    async emitCheckpoint(id: string) {
      emitted.push(id);
    },
    async skipCheckpoint(id: string) {
      skipped.push(id);
    },
    fail(message: string): never {
      throw new Error(message);
    },
    log() {},
    async restartApp() {
      state.restarted = true;
    },
  };
  return { ctx, emitted, skipped, state };
}

test("writes detected apps to config.d with HTTP and TCP checks, then restarts Gatus to apply it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const { ctx, emitted, state } = makeCtx(dir, {
    jellyfin: "http://192.168.1.50:8096",
    // minecraft is a TCP candidate -> should become a tcp:// endpoint with a CONNECTED check
    minecraft: "http://192.168.1.50:25565",
  });

  await run(ctx as any);

  const file = join(dir, "config.d", "hexos-detected.yaml");
  expect(existsSync(file)).toBe(true);
  const yaml = readFileSync(file, "utf-8");

  // HTTP app -> real URL, checked for connectivity, status and response time (a fast connection
  // refused satisfies RESPONSE_TIME on its own, so CONNECTED is required too - confirmed live),
  // and doesn't follow a redirect that could land somewhere this hook never meant to check
  // (confirmed live: Nextcloud redirects its own HTTP port straight to "https://" on that same
  // port, which fails outright since nothing there actually speaks TLS).
  const jellyfinBlock = yaml.slice(yaml.indexOf('name: "Jellyfin"'), yaml.indexOf('name: "Minecraft"'));
  expect(jellyfinBlock).toContain('url: "http://192.168.1.50:8096"');
  expect(jellyfinBlock).toContain("client:\n      ignore-redirect: true");
  expect(jellyfinBlock).toContain('"[CONNECTED] == true"');
  expect(jellyfinBlock).toContain('"[STATUS] < 500"');
  expect(jellyfinBlock).toContain('"[RESPONSE_TIME] < 10000"');

  // TCP app -> tcp:// endpoint, CONNECTED only (no HTTP response to time, nothing to redirect)
  const minecraftBlock = yaml.slice(yaml.indexOf('name: "Minecraft"'));
  expect(minecraftBlock).toContain('url: "tcp://192.168.1.50:25565"');
  expect(minecraftBlock).toContain('"[CONNECTED] == true"');
  expect(minecraftBlock).not.toContain("client:");
  expect(minecraftBlock).not.toContain('"[RESPONSE_TIME]');
  expect(minecraftBlock).not.toContain('"[STATUS]');

  // grouped by the same category Homepage files its tile under, not one flat bucket
  expect(jellyfinBlock).toContain('group: "Media"');
  expect(minecraftBlock).toContain('group: "Games"');
  expect(emitted).toContain("scan");

  // Confirmed against a live instance: Gatus only merges config.d/ at startup, so this must
  // restart Gatus itself to apply what it just wrote.
  expect(state.restarted).toBe(true);
  expect(emitted).toContain("apply");

  rmSync(dir, { recursive: true, force: true });
});

test("never monitors itself through its own health-check dashboard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  // Gatus is a candidate now that other apps can detect it too, but it shouldn't add an
  // endpoint for itself - ctx.resourceId says which app this run actually is.
  const { ctx } = makeCtx(dir, { gatus: "http://192.168.1.50:30287", jellyfin: "http://192.168.1.50:8096" }, "gatus");

  await run(ctx as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).not.toContain('name: "Gatus"');
  expect(yaml).toContain('name: "Jellyfin"');

  rmSync(dir, { recursive: true, force: true });
});

test("a stale self-entry from before this was added is cleaned up rather than kept forever", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const configDir = join(dir, "config.d");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "hexos-detected.yaml"),
    '# Written by HexOS\'s "Detect installed apps" hook.\nendpoints:\n  # hexos:id=gatus\n  - name: "Gatus"\n    group: "Infrastructure"\n    url: "http://192.168.1.50:30287"\n    conditions:\n      - "[CONNECTED] == true"\n',
  );
  const { ctx } = makeCtx(dir, { jellyfin: "http://192.168.1.50:8096" }, "gatus");

  await run(ctx as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).not.toContain('name: "Gatus"');
  expect(yaml).toContain('name: "Jellyfin"');

  rmSync(dir, { recursive: true, force: true });
});

test("skips TLS verification for an HTTPS app's self-signed, IP-only certificate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const { ctx } = makeCtx(dir, {
    // eurooffice-document-server is an HTTP candidate (not TCP) served over HTTPS -
    // confirmed against a live instance: its self-signed, IP-only cert fails Gatus's default
    // TLS verification even though the app itself is healthy.
    "eurooffice-document-server": "https://192.168.1.50:30461",
  });

  await run(ctx as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).toContain('url: "https://192.168.1.50:30461"');
  expect(yaml).toContain("client:\n      ignore-redirect: true\n      insecure: true");

  rmSync(dir, { recursive: true, force: true });
});

test("monitors an app by its Anywhere address when prefer_anywhere is on and the app has one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const { ctx } = makeCtx(
    dir,
    { vaultwarden: "http://10.0.0.5:30032" },
    "gatus",
    { prefer_anywhere: true },
    { vaultwarden: ["vaultwarden1.example.relay.hexos.com"] },
  );

  await run(ctx as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).toContain('url: "https://vaultwarden1.example.relay.hexos.com:443"');

  rmSync(dir, { recursive: true, force: true });
});

test("never swaps a TCP candidate to an Anywhere address - the relay is HTTP(S)-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const { ctx } = makeCtx(
    dir,
    { minecraft: "http://10.0.0.5:25565" },
    "gatus",
    { prefer_anywhere: true },
    { minecraft: ["minecraft1.example.relay.hexos.com"] },
  );

  await run(ctx as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).toContain('url: "tcp://10.0.0.5:25565"');
  expect(yaml).not.toContain("relay.hexos.com");

  rmSync(dir, { recursive: true, force: true });
});

test("ignores an app's Anywhere address when prefer_anywhere is off (the default)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const { ctx } = makeCtx(dir, { vaultwarden: "http://10.0.0.5:30032" }, "gatus", {}, { vaultwarden: ["vaultwarden1.example.relay.hexos.com"] });

  await run(ctx as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).toContain('url: "http://10.0.0.5:30032"');
  expect(yaml).not.toContain("relay.hexos.com");

  rmSync(dir, { recursive: true, force: true });
});

test("swaps to https on the same host:port when an app's published port answers only to TLS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  globalThis.fetch = (async (url: string) =>
    String(url).startsWith("https:") ? new Response(null, { status: 200 }) : Promise.reject(new Error("protocol error"))) as unknown as typeof fetch;
  const { ctx } = makeCtx(dir, { vaultwarden: "http://10.0.0.5:30032" });

  await run(ctx as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).toContain('url: "https://10.0.0.5:30032"');

  rmSync(dir, { recursive: true, force: true });
});

test("strips the chart's own dummy placeholder endpoint from config.yaml", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const configDir = join(dir, "config.d");
  mkdirSync(configDir, { recursive: true });
  // Exactly what the TrueNAS chart's own init container writes on first install - confirmed
  // against two live instances, byte-identical, and never rewritten afterward.
  writeFileSync(
    join(configDir, "config.yaml"),
    "web:\n  address: 0.0.0.0\n  port: 30287\nstorage:\n  type: sqlite\n  path: /app/data/gatus.db\nendpoints:\n  - conditions:\n      - '[STATUS] == 200'\n    name: dummy\n    url: http://127.0.0.1:30287/health\n",
  );
  const { ctx } = makeCtx(dir, { jellyfin: "http://192.168.1.50:8096" });

  await run(ctx as any);

  const configYaml = readFileSync(join(configDir, "config.yaml"), "utf-8");
  expect(configYaml).not.toContain("dummy");
  expect(configYaml).toContain("web:");
  expect(configYaml).toContain("storage:");

  rmSync(dir, { recursive: true, force: true });
});

test("leaves config.yaml alone when the owner replaced the dummy with their own endpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const configDir = join(dir, "config.d");
  mkdirSync(configDir, { recursive: true });
  const ownConfig = "web:\n  address: 0.0.0.0\n  port: 30287\nendpoints:\n  - name: my-own-check\n    url: https://example.com\n";
  writeFileSync(join(configDir, "config.yaml"), ownConfig);
  const { ctx } = makeCtx(dir, { jellyfin: "http://192.168.1.50:8096" });

  await run(ctx as any);

  expect(readFileSync(join(configDir, "config.yaml"), "utf-8")).toBe(ownConfig);

  rmSync(dir, { recursive: true, force: true });
});

test("an app that goes temporarily unreachable keeps its last-known endpoint instead of disappearing", async () => {
  // Confirmed against a live instance: stopping an app makes getInstalledAppUrl start answering
  // null for it, indistinguishable from never having been installed - a naive re-run would
  // silently drop its endpoint the moment it happens to be stopped when "Detect installed apps"
  // runs, defeating the whole point of monitoring it.
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const { ctx: ctx1 } = makeCtx(dir, { jellyfin: "http://192.168.1.50:8096", scrutiny: "http://192.168.1.50:31054" });
  await run(ctx1 as any);

  const { ctx: ctx2 } = makeCtx(dir, { jellyfin: "http://192.168.1.50:8096" }); // scrutiny now stopped
  await run(ctx2 as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).toContain('name: "Scrutiny"');
  expect(yaml).toContain('url: "http://192.168.1.50:31054"');
  expect(yaml).toContain('name: "Jellyfin"');

  rmSync(dir, { recursive: true, force: true });
});

test("a kept endpoint's URL refreshes once it's reachable again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const { ctx: ctx1 } = makeCtx(dir, { scrutiny: "http://192.168.1.50:31054" });
  await run(ctx1 as any);
  const { ctx: ctx2 } = makeCtx(dir, {}); // stopped - kept with its old URL
  await run(ctx2 as any);
  const { ctx: ctx3 } = makeCtx(dir, { scrutiny: "http://192.168.1.50:31099" }); // back up, different port
  await run(ctx3 as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).toContain('url: "http://192.168.1.50:31099"');
  expect(yaml).not.toContain("31054");

  rmSync(dir, { recursive: true, force: true });
});

test("a stray or outdated hexos:id comment that no longer matches a candidate is dropped, not kept forever", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  mkdirSync(join(dir, "config.d"), { recursive: true });
  writeFileSync(
    join(dir, "config.d", "hexos-detected.yaml"),
    'endpoints:\n  # hexos:id=some-removed-app\n  - name: "Old App"\n    url: "http://old"\n    conditions:\n      - "[CONNECTED] == true"\n',
  );
  const { ctx } = makeCtx(dir, { jellyfin: "http://192.168.1.50:8096" });
  await run(ctx as any);

  const yaml = readFileSync(join(dir, "config.d", "hexos-detected.yaml"), "utf-8");
  expect(yaml).not.toContain("Old App");
  expect(yaml).toContain('name: "Jellyfin"');

  rmSync(dir, { recursive: true, force: true });
});

test("skips and writes nothing when no other apps are found", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gatus-"));
  const { ctx, skipped, state } = makeCtx(dir, {});

  await run(ctx as any);

  expect(existsSync(join(dir, "config.d", "hexos-detected.yaml"))).toBe(false);
  expect(skipped).toContain("scan");
  expect(skipped).toContain("apply");
  expect(state.restarted).toBe(false);

  rmSync(dir, { recursive: true, force: true });
});
