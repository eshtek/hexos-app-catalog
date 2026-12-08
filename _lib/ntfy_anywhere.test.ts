import { expect, test } from "bun:test";

import ntfy from "../ntfy.json";
import { anywhere, planBaseUrl } from "../ntfy/anywhere";

const HOME = "http://192.168.1.20:30184";

function makeCtx(values: Record<string, unknown>, names: string[]) {
  const emitted: string[] = [];
  const skipped: string[] = [];
  const ctx = {
    baseUrl: HOME,
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string) => {
      emitted.push(id);
    },
    skipCheckpoint: async (id: string) => {
      skipped.push(id);
    },
    fail: (message: string) => {
      throw new Error(message);
    },
    readRemoteAddresses: async () => ({ names }),
    updateAppValues: async (change: (v: Record<string, unknown>) => void) => {
      const before = JSON.stringify(values);
      change(values);
      return JSON.stringify(values) !== before;
    },
  };
  return { ctx, emitted, skipped };
}

test("a fresh install with Anywhere on adopts the Anywhere address", () => {
  const plan = planBaseUrl(HOME, ["ntfy.k7q2m9.example.com"], undefined, HOME);
  expect(plan).toMatchObject({ base_url: "https://ntfy.k7q2m9.example.com", ours: "https://ntfy.k7q2m9.example.com" });
});

test("running it again with the same name changes nothing", () => {
  const plan = planBaseUrl("https://ntfy.k7q2m9.example.com", ["ntfy.k7q2m9.example.com"], "https://ntfy.k7q2m9.example.com", HOME);
  expect(plan.base_url).toBeUndefined();
  expect(plan.ours).toBeUndefined();
});

test("a renamed Anywhere address is followed, since HexOS recognizes the old one as its own", () => {
  const plan = planBaseUrl("https://ntfy.old-name.example.com", ["ntfy.new-name.example.com"], "https://ntfy.old-name.example.com", HOME);
  expect(plan).toMatchObject({ base_url: "https://ntfy.new-name.example.com", ours: "https://ntfy.new-name.example.com" });
});

test("turning Anywhere off puts the home address back, only for what HexOS set", () => {
  const plan = planBaseUrl("https://ntfy.k7q2m9.example.com", [], "https://ntfy.k7q2m9.example.com", HOME);
  expect(plan).toMatchObject({ base_url: HOME, ours: null });
});

test("an address the owner typed themselves is never touched, Anywhere on or off", () => {
  const ownAddress = "https://ntfy.owner-domain.example";
  expect(planBaseUrl(ownAddress, ["ntfy.k7q2m9.example.com"], undefined, HOME).base_url).toBeUndefined();
  expect(planBaseUrl(ownAddress, [], undefined, HOME).base_url).toBeUndefined();
});

test("with no Anywhere address and the default home address, there's nothing to do yet", () => {
  const plan = planBaseUrl(HOME, [], undefined, HOME);
  expect(plan.base_url).toBeUndefined();
  expect(plan.message).toContain("Turn on HexOS Anywhere");
});

test("a name that isn't a plain hostname is never used as the Base URL", () => {
  const plan = planBaseUrl(HOME, ["ntfy.example.com,https://evil.example"], undefined, HOME);
  expect(plan.base_url).toBeUndefined();
});

test("the hook sets ntfy's base_url and remembers it as its own, end to end", async () => {
  const values = { ntfy: { base_url: HOME, additional_envs: [] } };
  const { ctx, emitted } = makeCtx(values, ["ntfy.k7q2m9.example.com"]);

  await anywhere(ctx as any);

  expect((values.ntfy as any).base_url).toBe("https://ntfy.k7q2m9.example.com");
  expect((values.ntfy as any).additional_envs).toContainEqual({ name: "HEXOS_SET_BASE_URL", value: "https://ntfy.k7q2m9.example.com" });
  expect(emitted).toContain("update");
});

test("the hook reverts to home and forgets ownership once Anywhere is off", async () => {
  const values = {
    ntfy: {
      base_url: "https://ntfy.k7q2m9.example.com",
      additional_envs: [{ name: "HEXOS_SET_BASE_URL", value: "https://ntfy.k7q2m9.example.com" }],
    },
  };
  const { ctx, emitted } = makeCtx(values, []);

  await anywhere(ctx as any);

  expect((values.ntfy as any).base_url).toBe(HOME);
  expect((values.ntfy as any).additional_envs).not.toContainEqual(expect.objectContaining({ name: "HEXOS_SET_BASE_URL" }));
  expect(emitted).toContain("update");
});

test("the hook leaves an owner's own Base URL alone and skips", async () => {
  const values = { ntfy: { base_url: "https://ntfy.owner-domain.example", additional_envs: [] } };
  const { ctx, skipped } = makeCtx(values, ["ntfy.k7q2m9.example.com"]);

  await anywhere(ctx as any);

  expect((values.ntfy as any).base_url).toBe("https://ntfy.owner-domain.example");
  expect(skipped).toContain("update");
});

test("the address step is a hook of its own that may run again", () => {
  const hooks = (ntfy as { hooks?: Array<{ id: string; rerunsOn?: string[]; rerun?: string; events?: string[] }> }).hooks ?? [];
  expect(hooks).toHaveLength(1);
  expect(hooks[0]).toMatchObject({ id: "anywhere-address", rerun: "converge", rerunsOn: ["remote-address"], events: ["userAction"] });
});
