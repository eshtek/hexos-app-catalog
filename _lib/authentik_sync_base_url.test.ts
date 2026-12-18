// Mocked unit tests for authentik/sync_base_url.ts (sync-base-url and resync-base-url).
// Run from the repo root: bun test _lib/authentik_sync_base_url.test.ts
import { describe, expect, test } from "bun:test";

import { ENV_NAME, MARKER_NAME, isHomeAddress, planBaseUrl, run } from "../authentik/sync_base_url";

const LAN = "http://192.168.1.50:30140";
const NAME = "authentik.box.example.net";
const ANYWHERE = `https://${NAME}`;

describe("isHomeAddress", () => {
  test.each([
    ["http://192.168.1.50:30140", true],
    ["http://[fd00::1]:30140", true],
    ["https://auth.mydomain.com", false],
    [ANYWHERE, false],
    ["not a url", false],
  ])("%s -> %p", (url, expected) => expect(isHomeAddress(url)).toBe(expected));
});

describe("planBaseUrl", () => {
  test("moves the LAN default to the Anywhere address once one is on", () => {
    expect(planBaseUrl({ current: LAN, names: [NAME], lanUrl: LAN })).toMatchObject({ target: ANYWHERE, marker: ANYWHERE });
  });

  test("moves an empty Base URL to the Anywhere address", () => {
    expect(planBaseUrl({ current: "", names: [NAME], lanUrl: LAN }).target).toBe(ANYWHERE);
  });

  test("follows a rename of the address HexOS set", () => {
    const old = "https://old.box.example.net";
    expect(planBaseUrl({ current: old, marker: old, names: [NAME], lanUrl: LAN })).toMatchObject({ target: ANYWHERE, marker: ANYWHERE });
  });

  test("moves back home when the address HexOS set is turned off", () => {
    expect(planBaseUrl({ current: ANYWHERE, marker: ANYWHERE, names: [], lanUrl: LAN })).toMatchObject({ target: LAN, marker: null });
  });

  test("treats an Anywhere name the owner typed as HexOS's to follow", () => {
    // Typed by the owner, but it is one of the app's own names, so HexOS may manage it.
    expect(planBaseUrl({ current: ANYWHERE, names: [NAME], lanUrl: LAN }).target).toBe(ANYWHERE);
  });

  test("never writes over the owner's own domain", () => {
    for (const names of [[NAME], []]) {
      const plan = planBaseUrl({ current: "https://auth.mydomain.com", names, lanUrl: LAN });
      expect(plan.target).toBeNull();
      expect(plan.left).toBe(true);
    }
  });

  test("drops a stale marker when the owner has since typed their own domain", () => {
    const plan = planBaseUrl({ current: "https://auth.mydomain.com", marker: ANYWHERE, names: [NAME], lanUrl: LAN });
    expect(plan).toMatchObject({ target: null, marker: null });
  });

  test("leaves everything when there is no address at all", () => {
    expect(planBaseUrl({ current: LAN, names: [], lanUrl: "" })).toMatchObject({ target: null, left: true });
  });

  test("matches addresses with a trailing slash and any case", () => {
    expect(planBaseUrl({ current: `${ANYWHERE.toUpperCase()}/`, names: [NAME], lanUrl: LAN }).target).toBe(ANYWHERE);
  });
});

function makeCtx(opts: {
  envs: Array<{ name: string; value: string }>;
  names?: string[] | Error;
  noRemote?: boolean;
}) {
  const values: Record<string, unknown> = { authentik: { additional_envs: structuredClone(opts.envs) } };
  const emitted: string[] = [];
  const skipped: string[] = [];
  let updates = 0;
  const ctx = {
    baseUrl: LAN,
    async registerCheckpoints() {},
    async emitCheckpoint(_id: string, message?: string) {
      emitted.push(message ?? "");
    },
    async skipCheckpoint(_id: string, message?: string) {
      skipped.push(message ?? "");
    },
    log() {},
    readRemoteAddresses: opts.noRemote
      ? undefined
      : async () => {
          if (opts.names instanceof Error) throw opts.names;
          return { names: opts.names ?? [] };
        },
    async updateAppValues(change: (v: Record<string, unknown>) => void) {
      const before = JSON.stringify(values);
      change(values);
      const changed = JSON.stringify(values) !== before;
      if (changed) updates++;
      return changed;
    },
  };
  const env = (name: string) =>
    ((values.authentik as { additional_envs: Array<{ name: string; value: string }> }).additional_envs.find((e) => e.name === name))?.value;
  return { ctx, env, emitted, skipped, updates: () => updates };
}

describe("run", () => {
  test("sets the Anywhere address and the marker", async () => {
    const t = makeCtx({ envs: [{ name: ENV_NAME, value: LAN }], names: [NAME] });
    await run(t.ctx as any);
    expect(t.env(ENV_NAME)).toBe(ANYWHERE);
    expect(t.env(MARKER_NAME)).toBe(ANYWHERE);
    expect(t.emitted).toEqual([`Base URL set to ${ANYWHERE}`]);
  });

  test("after a script update put the LAN answer back, puts the Anywhere address back", async () => {
    // What a script update leaves: the question's answer, no marker.
    const t = makeCtx({ envs: [{ name: ENV_NAME, value: LAN }], names: [NAME] });
    await run(t.ctx as any);
    expect(t.env(ENV_NAME)).toBe(ANYWHERE);
  });

  test("changes nothing, and so restarts nothing, when already right", async () => {
    const t = makeCtx({
      envs: [
        { name: ENV_NAME, value: ANYWHERE },
        { name: MARKER_NAME, value: ANYWHERE },
      ],
      names: [NAME],
    });
    await run(t.ctx as any);
    expect(t.updates()).toBe(0);
    expect(t.emitted).toEqual([`Base URL already ${ANYWHERE}`]);
  });

  test("moves home and removes the marker when Anywhere is turned off", async () => {
    const t = makeCtx({
      envs: [
        { name: ENV_NAME, value: ANYWHERE },
        { name: MARKER_NAME, value: ANYWHERE },
      ],
      names: [],
    });
    await run(t.ctx as any);
    expect(t.env(ENV_NAME)).toBe(LAN);
    expect(t.env(MARKER_NAME)).toBeUndefined();
  });

  test("keeps the owner's own domain", async () => {
    const t = makeCtx({ envs: [{ name: ENV_NAME, value: "https://auth.mydomain.com" }], names: [NAME] });
    await run(t.ctx as any);
    expect(t.env(ENV_NAME)).toBe("https://auth.mydomain.com");
    expect(t.updates()).toBe(0);
    expect(t.skipped[0]).toContain("left as it is");
  });

  test("changes nothing when the Anywhere names can't be read", async () => {
    const t = makeCtx({
      envs: [
        { name: ENV_NAME, value: ANYWHERE },
        { name: MARKER_NAME, value: ANYWHERE },
      ],
      names: new Error("boom"),
    });
    await run(t.ctx as any);
    expect(t.env(ENV_NAME)).toBe(ANYWHERE);
    expect(t.updates()).toBe(0);
    expect(t.skipped).toHaveLength(1);
  });

  test("skips on a box without readRemoteAddresses", async () => {
    const t = makeCtx({ envs: [{ name: ENV_NAME, value: LAN }], noRemote: true });
    await run(t.ctx as any);
    expect(t.env(ENV_NAME)).toBe(LAN);
    expect(t.skipped).toHaveLength(1);
  });
});
