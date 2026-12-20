import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HookContext } from "./hook_context";
import { anywhere, parseState, plan } from "../vaultwarden/anywhere";
import vaultwarden from "../vaultwarden.json";

// Vaultwarden answers at one address only: its Domain setting. A passkey or push notification set up
// at one address doesn't work at the other, but that's still less disruptive than OpenCloud's "wrong
// address shows an error" - so, like ntfy, this follows automatically with no owner's click to opt in.

const HOME = "https://10.0.0.5:30032";
const NAME = "vaultwarden.k7q2m9.relay.hexos.com";
const AWAY = `https://${NAME}`;
const OWN = "https://vault.owner.example";

// ---- the pure plan ----

test("an Anywhere address with no state adopts it, remembering the given home address", () => {
  expect(plan(HOME, [NAME], null, HOME)).toEqual({ domain: AWAY, state: { domain: AWAY, previousDomain: HOME }, message: expect.stringContaining(AWAY) });
});

test("already at the Anywhere address changes nothing", () => {
  const result = plan(AWAY, [NAME], { domain: AWAY, previousDomain: HOME }, HOME);
  expect(result.domain).toBeUndefined();
  expect(result.state).toEqual({ domain: AWAY, previousDomain: HOME });
});

test("a renamed Anywhere address replaces the old one and keeps the original home address", () => {
  const renamed = "https://vault.second.relay.hexos.com";
  const result = plan(AWAY, [renamed.replace("https://", "")], { domain: AWAY, previousDomain: HOME }, HOME);
  expect(result).toEqual({ domain: renamed, state: { domain: renamed, previousDomain: HOME }, message: expect.any(String) });
});

test("no Anywhere address left puts the remembered home address back and drops the state", () => {
  const result = plan(AWAY, [], { domain: AWAY, previousDomain: HOME }, HOME);
  expect(result).toEqual({ domain: HOME, state: null, message: expect.stringContaining(HOME) });
});

test("an owner's own address, typed by hand, is left alone even with an Anywhere address available", () => {
  const result = plan(OWN, [NAME], null, HOME);
  expect(result.domain).toBeUndefined();
  expect(result.message).toContain("address of your own");
});

test("an address that is still the plain home IP is adopted, even with no state yet", () => {
  const result = plan(HOME, [NAME], null, HOME);
  expect(result.domain).toBe(AWAY);
});

test("no Anywhere address and no state does nothing", () => {
  const result = plan(HOME, [], null, HOME);
  expect(result.domain).toBeUndefined();
  expect(result.state).toBeNull();
});

test("parseState rejects anything that isn't a well-formed state", () => {
  expect(parseState(undefined)).toBeNull();
  expect(parseState("not json")).toBeNull();
  expect(parseState(JSON.stringify({ domain: AWAY }))).toBeNull();
  expect(parseState(JSON.stringify({ domain: AWAY, previousDomain: HOME }))).toEqual({ domain: AWAY, previousDomain: HOME });
});

// ---- on a fake box ----

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function box(domain: string, names: string[], state?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "vw-anywhere-"));
  dirs.push(dir);
  if (state) {
    mkdirSync(join(dir, "hexos"));
    writeFileSync(join(dir, "hexos/anywhere.json"), JSON.stringify(state));
  }
  const live: { vaultwarden: { network: { domain: string } } } = { vaultwarden: { network: { domain } } };
  const updates: unknown[] = [];
  const skipped: string[] = [];
  const ctx = {
    host: "10.0.0.5",
    port: 30032,
    mounts: [{ hostPath: "/mnt/apps/vaultwarden/data", containerPath: "/data", localPath: dir }],
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async (_id: string, message?: string) => {
      if (message) skipped.push(message);
    },
    sleep: async () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
    getAppValues: async () => structuredClone(live),
    readRemoteAddresses: async () => ({ names }),
    updateAppValues: async (change: (v: Record<string, unknown>) => void) => {
      const before = JSON.stringify(live);
      change(live);
      updates.push(structuredClone(live));
      return JSON.stringify(live) !== before;
    },
  } as unknown as HookContext;
  const statePath = join(dir, "hexos/anywhere.json");
  return { ctx, live, updates, skipped, state: () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf-8")) : null) };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const upAlways = () => {
  globalThis.fetch = (async () => new Response("2024-01-01T00:00:00Z", { status: 200 })) as unknown as typeof fetch;
};

test("on a box: turning Anywhere on moves Domain there in one update and remembers the home address", async () => {
  upAlways();
  const b = box(HOME, [NAME]);
  await anywhere(b.ctx);
  expect(b.updates).toHaveLength(1);
  expect(b.live.vaultwarden.network.domain).toBe(AWAY);
  expect(b.state()).toEqual({ domain: AWAY, previousDomain: HOME });
});

test("on a box: running it again with the same address updates nothing", async () => {
  const b = box(AWAY, [NAME], { domain: AWAY, previousDomain: HOME });
  await anywhere(b.ctx);
  expect(b.updates).toHaveLength(0);
});

test("on a box: turning Anywhere off restores the home address and removes the note", async () => {
  upAlways();
  const b = box(AWAY, [], { domain: AWAY, previousDomain: HOME });
  await anywhere(b.ctx);
  expect(b.live.vaultwarden.network.domain).toBe(HOME);
  expect(b.state()).toBeNull();
});

test("on a box: an address the owner typed by hand is never overwritten", async () => {
  const b = box(OWN, [NAME]);
  await anywhere(b.ctx);
  expect(b.updates).toHaveLength(0);
  expect(b.skipped.some((m) => m.includes("address of your own"))).toBe(true);
});

test("a note that can't be saved stops the run before Vaultwarden changes", async () => {
  const b = box(HOME, [NAME]);
  // A file where the note's folder should be makes the save fail
  writeFileSync(join((b.ctx.mounts[0] as { localPath: string }).localPath, "hexos"), "not a folder");
  await expect(anywhere(b.ctx)).rejects.toThrow("left as it was");
  expect(b.updates).toHaveLength(0);
});

test("an update that fails puts the note back as it was", async () => {
  const b = box(HOME, [NAME]);
  (b.ctx as unknown as { updateAppValues: () => Promise<boolean> }).updateAppValues = async () => {
    throw new Error("app.update failed");
  };
  await expect(anywhere(b.ctx)).rejects.toThrow("app.update failed");
  expect(b.state()).toBeNull();
});

test("a box without the newer hook methods fails cleanly and writes nothing", async () => {
  const b = box(HOME, [NAME]);
  delete (b.ctx as { updateAppValues?: unknown }).updateAppValues;
  await expect(anywhere(b.ctx)).rejects.toThrow("needs an update");
  expect(b.state()).toBeNull();
});

test("one_address names the Domain question", () => {
  expect((vaultwarden as { requirements: { one_address?: string } }).requirements.one_address).toBe("domain");
  expect(vaultwarden.installation_questions.find((q) => q.key === "domain")?.type).toBe("text");
});

test("the address step is a hook of its own that may run again", () => {
  const hooks = (vaultwarden as { hooks?: Array<{ id: string; rerunsOn?: string[]; rerun?: string; events?: string[] }> }).hooks ?? [];
  expect(hooks).toHaveLength(1);
  expect(hooks[0]).toMatchObject({ id: "anywhere-address", rerun: "converge", rerunsOn: ["remote-address"], events: ["userAction"] });
});
