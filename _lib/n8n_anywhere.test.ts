import { expect, test } from "bun:test";

import n8n from "../n8n.json";
import { follow, useAnywhere, useHome } from "../n8n/anywhere";
import type { HookContext } from "./hook_context";

// n8n's webhook links and redirect addresses held the home address, so nothing outside could use them.
// HexOS moves them on the owner's click only, and then follows only the address it set.

const NAME = "n8n.k7q2m9.example.net";
const AWAY = `https://${NAME}`;
const RENAMED = "flows.k7q2m9.example.net";
const OWN = "https://flows.owner.example";
const MAIL = { name: "N8N_EMAIL_MODE", value: "smtp" };
const env = (name: string, value: string) => ({ name, value });
const moved = (url: string) => [env("N8N_WEBHOOK_URL", url), env("HEXOS_ANYWHERE_URL", url)];

function box(names: string[], additional_envs: object[] | undefined = [MAIL]) {
  const values = {
    n8n: { web_host: "10.0.0.5", encryption_key: "kept", db_password: "kept", ...(additional_envs ? { additional_envs } : {}) },
    postgres: { password: "kept" },
    storage: { data: { host_path: "/mnt/apps/n8n/data" } },
  };
  const b = { values, names, updates: 0, said: "" };
  const say = async (_id: string, message?: string) => void (message && (b.said = message));
  const ctx = {
    registerCheckpoints: async () => {},
    emitCheckpoint: say,
    skipCheckpoint: say,
    fail: (message: string) => {
      throw new Error(message);
    },
    readRemoteAddresses: async () => ({ names: b.names }),
    updateAppValues: async (change: (v: Record<string, unknown>) => void) => {
      const next = structuredClone(b.values);
      change(next);
      if (Bun.deepEquals(next, b.values)) return false;
      b.values = next;
      b.updates++;
      return true;
    },
  } as unknown as HookContext;
  return Object.assign(b, { ctx });
}

test("the click moves n8n's links in one update and changes nothing else", async () => {
  const b = box([NAME]);
  const before = structuredClone(b.values);
  await useAnywhere(b.ctx);
  expect(b.values).toEqual({ ...before, n8n: { ...before.n8n, additional_envs: [MAIL, ...moved(AWAY)] } });
  expect(b.said).toContain(AWAY);
  await useAnywhere(b.ctx);
  await follow(b.ctx);
  expect(b.updates).toBe(1);
});

test("the click works on an install with no env list yet", async () => {
  const b = box([NAME]);
  delete (b.values.n8n as { additional_envs?: object[] }).additional_envs;
  await useAnywhere(b.ctx);
  expect(b.values.n8n).toMatchObject({ additional_envs: moved(AWAY) });
});

test("without a click, turning Anywhere on, renaming it or turning it off changes nothing", async () => {
  for (const envs of [[MAIL], [env("N8N_WEBHOOK_URL", OWN)], [env("N8N_WEBHOOK_URL", AWAY)]]) {
    for (const names of [[NAME], [RENAMED], []]) {
      const b = box(names, envs);
      await follow(b.ctx);
      expect(b.updates).toBe(0);
    }
  }
});

test("moved links follow a rename, and go home when Anywhere is turned off", async () => {
  const b = box([NAME]);
  await useAnywhere(b.ctx);
  b.names = [RENAMED];
  await follow(b.ctx);
  expect(b.values.n8n).toMatchObject({ additional_envs: [MAIL, ...moved(`https://${RENAMED}`)] });
  b.names = [];
  await follow(b.ctx);
  expect(b.values.n8n).toMatchObject({ additional_envs: [MAIL] });
  expect(b.updates).toBe(3);
});

test("a setting the owner adds after the click causes no update until the address changes", async () => {
  const b = box([NAME]);
  await useAnywhere(b.ctx);
  const LATER = env("N8N_LOG_LEVEL", "debug");
  b.values.n8n.additional_envs = [MAIL, ...moved(AWAY), LATER];
  await follow(b.ctx);
  await useAnywhere(b.ctx);
  expect(b.updates).toBe(1);
  b.names = [RENAMED];
  await follow(b.ctx);
  expect(b.updates).toBe(2);
  expect(b.values.n8n.additional_envs).toEqual([MAIL, LATER, ...moved(`https://${RENAMED}`)]);
});

test("Use its home address takes the links back while the Anywhere address is still on, and they stay there", async () => {
  const b = box([NAME]);
  const before = structuredClone(b.values);
  await useAnywhere(b.ctx);
  await useHome(b.ctx);
  expect(b.values).toEqual(before);
  await follow(b.ctx);
  await useHome(b.ctx);
  expect(b.updates).toBe(2);
});

test("an address the owner set is left alone by every hook, also when it is the Anywhere address", async () => {
  for (const name of ["N8N_WEBHOOK_URL", "WEBHOOK_URL", "N8N_EDITOR_BASE_URL"]) {
    for (const url of [OWN, AWAY]) {
      const b = box([NAME], [env(name, url)]);
      await useAnywhere(b.ctx);
      expect(b.said).toContain("you set yourself");
      await useHome(b.ctx);
      expect(b.updates).toBe(0);
    }
  }
});

test("a link address the owner changed after the click stays theirs", async () => {
  const b = box([RENAMED], [env("N8N_WEBHOOK_URL", OWN), env("HEXOS_ANYWHERE_URL", AWAY)]);
  await follow(b.ctx);
  b.names = [];
  await follow(b.ctx);
  await useHome(b.ctx);
  expect(b.updates).toBe(0);
});

test("with no Anywhere address, or only a name that isn't a hostname, the click changes nothing", async () => {
  for (const names of [[], ["bad name/evil"]]) {
    const b = box(names);
    await useAnywhere(b.ctx);
    expect(b.updates).toBe(0);
    expect(b.said).toContain("Turn on HexOS Anywhere");
  }
});

test("a server whose HexOS is too old is told so, and nothing changes", async () => {
  const b = box([NAME]);
  (b.ctx as { updateAppValues?: unknown }).updateAppValues = undefined;
  await expect(useAnywhere(b.ctx)).rejects.toThrow("needs an update");
});

test("the script has no env list, which a script update would write back over the links", () => {
  expect(n8n.app_values.n8n).not.toHaveProperty("additional_envs");
});

test("only the hook that follows runs by itself, and the click's row names Require sign-in", () => {
  const rows = n8n.hooks.filter((hook) => hook.script === "n8n/anywhere.ts");
  expect(Object.fromEntries(rows.map((hook) => [hook.entrypoint, [hook.events, hook.rerunsOn]]))).toEqual({
    useAnywhere: [["userAction"], undefined],
    follow: [["userAction"], ["remote-address"]],
    useHome: [["userAction"], undefined],
  });
  expect(rows.find((hook) => hook.entrypoint === "useAnywhere")?.summary).toContain("Require sign-in off");
});
