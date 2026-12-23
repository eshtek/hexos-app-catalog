import { expect, test } from "bun:test";

import forgejo from "../forgejo.json";
import { afterUpdate, anywhere, planRootUrl } from "../forgejo/anywhere";

const HOME = "http://192.168.1.20:30142";
const NAME = "forgejo.k7q2m9.example.com";
const TARGET = `https://${NAME}`;
const LAN_ENVS = [
  { name: "FORGEJO__server__DOMAIN", value: "192.168.1.20" },
  { name: "FORGEJO__server__SSH_DOMAIN", value: "192.168.1.20" },
];
const MOVED_ENVS = [{ name: "HEXOS_SET_ROOT_URL", value: TARGET }];
const COOKIE = "FORGEJO__session__COOKIE_SECURE";
const OLD_MARKER = "HEXOS_SET_COOKIE_SECURE";
// What an earlier draft of the hook wrote beside the address marker.
const OLD_PAIR = [
  { name: COOKIE, value: "false" },
  { name: OLD_MARKER, value: "1" },
];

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
    log: () => {},
    readRemoteAddresses: async (): Promise<{ names: string[] }> => ({ names }),
    updateAppValues: async (change: (v: Record<string, unknown>) => void) => {
      const before = JSON.stringify(values);
      change(values);
      return JSON.stringify(values) !== before;
    },
  };
  return { ctx, emitted, skipped };
}

const installed = () => ({ forgejo: { root_url: HOME, additional_envs: LAN_ENVS.map((env) => ({ ...env })) } });

test("an install on the home address adopts the Anywhere address", () => {
  expect(planRootUrl(HOME, [NAME], undefined, HOME)).toMatchObject({ root_url: TARGET, ours: TARGET });
});

test("Forgejo's trailing slash on the home address still counts as home", () => {
  expect(planRootUrl(`${HOME}/`, [NAME], undefined, HOME).root_url).toBe(TARGET);
});

test("running it again with the same name changes nothing", () => {
  const plan = planRootUrl(TARGET, [NAME], TARGET, HOME);
  expect(plan.root_url).toBeUndefined();
  expect(plan.ours).toBeUndefined();
});

test("a renamed Anywhere address is followed, since HexOS knows the old one as its own", () => {
  const old = "https://forgejo.old-name.example.com";
  expect(planRootUrl(old, ["forgejo.new-name.example.com"], old, HOME)).toMatchObject({
    root_url: "https://forgejo.new-name.example.com",
  });
});

test("turning Anywhere off puts the home address back, only for what HexOS set", () => {
  expect(planRootUrl(TARGET, [], TARGET, HOME)).toMatchObject({ root_url: HOME, ours: null });
});

test("an address the owner set themselves is never touched, Anywhere on or off", () => {
  const own = "https://git.owner-domain.example";
  expect(planRootUrl(own, [NAME], undefined, HOME).root_url).toBeUndefined();
  expect(planRootUrl(own, [], undefined, HOME).root_url).toBeUndefined();
});

test("a name that isn't a plain hostname is never used", () => {
  expect(planRootUrl(HOME, ["forgejo.example.com,https://evil.example"], undefined, HOME).root_url).toBeUndefined();
});

test("the hook moves root_url to Anywhere and keeps DOMAIN and SSH_DOMAIN as they were", async () => {
  const values = installed();
  const { ctx, emitted } = makeCtx(values, [NAME]);

  await anywhere(ctx as any);

  expect(values.forgejo.root_url).toBe(TARGET);
  expect(values.forgejo.additional_envs).toEqual([...LAN_ENVS, ...MOVED_ENVS]);
  expect(emitted).toContain("update");
});

test("the hook goes back home and drops only what it added once Anywhere is off", async () => {
  const values = { forgejo: { root_url: TARGET, additional_envs: [...LAN_ENVS, ...MOVED_ENVS] } };
  const { ctx } = makeCtx(values, []);

  await anywhere(ctx as any);

  expect(values.forgejo.root_url).toBe(HOME);
  expect(values.forgejo.additional_envs).toEqual(LAN_ENVS);
});

test("the move never turns the Secure cookie off for the https address", async () => {
  for (const names of [[NAME], ["forgejo.new-name.example.com"], []]) {
    const values = installed();
    await anywhere(makeCtx(values, [NAME]).ctx as any);
    await anywhere(makeCtx(values, names).ctx as any);
    expect(values.forgejo.additional_envs.map((env) => env.name)).not.toContain(COOKIE);
    expect(values.forgejo.additional_envs.map((env) => env.name)).not.toContain(OLD_MARKER);
  }
});

test("the moved message tells the owner where to sign in", () => {
  expect(planRootUrl(HOME, [NAME], undefined, HOME).message).toContain("Sign in to Forgejo there");
});

test("an earlier draft's exact cookie pair is taken out on any run, and nothing else is", async () => {
  for (const [names, root] of [
    [[NAME], TARGET],
    [["forgejo.new-name.example.com"], "https://forgejo.new-name.example.com"],
    [[], HOME],
  ] as const) {
    const values = { forgejo: { root_url: TARGET, additional_envs: [...LAN_ENVS, ...MOVED_ENVS, ...OLD_PAIR] } };
    await anywhere(makeCtx(values, [...names]).ctx as any);
    expect(values.forgejo.root_url).toBe(root);
    expect(values.forgejo.additional_envs.filter((env) => env.name.includes("COOKIE"))).toEqual([]);
    expect(values.forgejo.additional_envs.slice(0, 2)).toEqual(LAN_ENVS);
  }
});

test("the earlier draft's pair is taken out after a script update too, and on an owner's own address", async () => {
  const own = "https://git.owner-domain.example";
  const values = { forgejo: { root_url: own, additional_envs: [...LAN_ENVS, ...OLD_PAIR] } };
  await afterUpdate(makeCtx(values, [NAME]).ctx as any);
  expect(values.forgejo.root_url).toBe(own);
  expect(values.forgejo.additional_envs).toEqual(LAN_ENVS);
});

test("an edited, doubled or lone cookie entry is the owner's and is left exactly as it is", async () => {
  const cases: { name: string; value: string }[][] = [
    [{ name: COOKIE, value: "true" }, { name: OLD_MARKER, value: "1" }],
    [{ name: COOKIE, value: "False" }, { name: OLD_MARKER, value: "1" }],
    [{ name: COOKIE, value: "false" }, { name: OLD_MARKER, value: "0" }],
    [{ name: COOKIE, value: "false" }, { name: OLD_MARKER, value: "yes" }],
    [{ name: COOKIE, value: "false" }, { name: OLD_MARKER, value: "1" }, { name: OLD_MARKER, value: "1" }],
    [{ name: COOKIE, value: "false" }, { name: COOKIE, value: "false" }, { name: OLD_MARKER, value: "1" }],
    [{ name: OLD_MARKER, value: "1" }],
    [{ name: COOKIE, value: "false" }],
  ];
  for (const extra of cases) {
    for (const names of [[NAME], []]) {
      const values = { forgejo: { root_url: TARGET, additional_envs: [...LAN_ENVS, ...MOVED_ENVS, ...extra] } };
      await anywhere(makeCtx(values, names).ctx as any);
      expect(values.forgejo.additional_envs.filter((env) => env.name === COOKIE || env.name === OLD_MARKER)).toEqual(extra);
    }
  }
});

test("a COOKIE_SECURE the owner set is kept through the move, a rename and the way back", async () => {
  const own = { name: "FORGEJO__session__COOKIE_SECURE", value: "true" };
  const values = { forgejo: { root_url: HOME, additional_envs: [...LAN_ENVS, { ...own }] } };

  await anywhere(makeCtx(values, [NAME]).ctx as any);
  expect(values.forgejo.additional_envs).toEqual([...LAN_ENVS, own, { name: "HEXOS_SET_ROOT_URL", value: TARGET }]);

  await anywhere(makeCtx(values, ["forgejo.new-name.example.com"]).ctx as any);
  expect(values.forgejo.additional_envs.filter((env) => env.name === own.name)).toEqual([own]);

  await anywhere(makeCtx(values, []).ctx as any);
  expect(values.forgejo.root_url).toBe(HOME);
  expect(values.forgejo.additional_envs).toEqual([...LAN_ENVS, own]);
});

test("a rename moves the marker and keeps the owner's other envs in place", async () => {
  const other = { name: "FORGEJO__mailer__ENABLED", value: "true" };
  const values = { forgejo: { root_url: TARGET, additional_envs: [...LAN_ENVS, other, ...MOVED_ENVS] } };

  await anywhere(makeCtx(values, ["forgejo.new-name.example.com"]).ctx as any);

  expect(values.forgejo.root_url).toBe("https://forgejo.new-name.example.com");
  expect(values.forgejo.additional_envs).toEqual([
    ...LAN_ENVS,
    other,
    { name: "HEXOS_SET_ROOT_URL", value: "https://forgejo.new-name.example.com" },
  ]);
});

test("the hook leaves an owner's own address alone and skips", async () => {
  const values = { forgejo: { root_url: "https://git.owner-domain.example", additional_envs: [] } };
  const { ctx, skipped } = makeCtx(values, [NAME]);

  await anywhere(ctx as any);

  expect(values.forgejo.root_url).toBe("https://git.owner-domain.example");
  expect(skipped).toContain("update");
});

test("after a script update put the home address back, the Anywhere address comes back", async () => {
  const values = installed();
  const { ctx, emitted } = makeCtx(values, [NAME]);

  await afterUpdate(ctx as any);

  expect(values.forgejo.root_url).toBe(TARGET);
  expect(emitted).toContain("update");
});

test("after a script update with Anywhere off, nothing changes and nothing asks the owner to act", async () => {
  const values = installed();
  const messages: string[] = [];
  const { ctx } = makeCtx(values, []);
  ctx.skipCheckpoint = async (_id: string, message?: string) => {
    messages.push(message ?? "");
  };

  await afterUpdate(ctx as any);

  expect(values.forgejo.root_url).toBe(HOME);
  expect(messages.join(" ")).not.toContain("Turn on");
});

test("after a script update, a box without the methods skips instead of failing the update", async () => {
  const values = installed();
  const { ctx, skipped } = makeCtx(values, [NAME]);
  (ctx as any).readRemoteAddresses = undefined;

  await afterUpdate(ctx as any);

  expect(values.forgejo.root_url).toBe(HOME);
  expect(skipped).toEqual(["names", "update"]);
});

test("after a script update, names that can't be read change nothing", async () => {
  const values = installed();
  const { ctx, skipped } = makeCtx(values, []);
  ctx.readRemoteAddresses = async () => {
    throw new Error("boom");
  };

  await afterUpdate(ctx as any);

  expect(values.forgejo.root_url).toBe(HOME);
  expect(skipped).toEqual(["names", "update"]);
});

test("from the card, a box without the methods fails with a clear message", async () => {
  const { ctx } = makeCtx(installed(), []);
  (ctx as any).updateAppValues = undefined;

  await expect(anywhere(ctx as any)).rejects.toThrow("needs an update");
});

type Hook = { id: string; rerunsOn?: string[]; rerun?: string; events?: string[]; entrypoint?: string; optional?: boolean };
const hooks = (forgejo as { hooks?: Hook[] }).hooks ?? [];

test("the address step is a hook of its own that may run again", () => {
  const following = hooks.filter((hook) => hook.rerunsOn?.includes("remote-address"));
  expect(following).toHaveLength(1);
  expect(following[0]).toMatchObject({ id: "anywhere-address", rerun: "converge", events: ["userAction"] });
});

test("a separate, optional hook puts the address back after a script update", () => {
  const restore = hooks.find((hook) => hook.id === "restore-anywhere-address");
  expect(restore).toMatchObject({ events: ["onAfterUpgrade"], entrypoint: "afterUpdate", optional: true });
  expect(restore?.rerunsOn).toBeUndefined();
});

test("the install still points root_url and SSH at the LAN address", () => {
  const values = (forgejo as any).app_values.forgejo;
  expect(values.root_url).toBe("http://$SERVER_LAN_IP:$PORT(30142)");
  expect(values.additional_envs).toContainEqual({ name: "FORGEJO__server__SSH_DOMAIN", value: "$SERVER_LAN_IP" });
});
