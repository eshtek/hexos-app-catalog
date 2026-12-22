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
const MOVED_ENVS = [
  { name: "HEXOS_SET_ROOT_URL", value: TARGET },
  { name: "FORGEJO__session__COOKIE_SECURE", value: "false" },
  { name: "HEXOS_SET_COOKIE_SECURE", value: "1" },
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

test("sign-in at the home address keeps working: the session cookie is not marked Secure after the move", async () => {
  const values = installed();
  const { ctx } = makeCtx(values, [NAME]);

  await anywhere(ctx as any);

  expect(values.forgejo.additional_envs).toContainEqual({ name: "FORGEJO__session__COOKIE_SECURE", value: "false" });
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

test("a rename keeps exactly one cookie setting", async () => {
  const values = { forgejo: { root_url: TARGET, additional_envs: [...LAN_ENVS, ...MOVED_ENVS] } };

  await anywhere(makeCtx(values, ["forgejo.new-name.example.com"]).ctx as any);

  expect(values.forgejo.root_url).toBe("https://forgejo.new-name.example.com");
  expect(values.forgejo.additional_envs.filter((env) => env.name === "FORGEJO__session__COOKIE_SECURE")).toHaveLength(1);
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
