import { expect, test } from "bun:test";

import planka from "../planka.json";
import { anywhere, withAnywhereOrigins } from "../planka/anywhere";
import type { HookContext } from "./hook_context";

// At its Anywhere address Planka took the sign-in, then refused the connection its boards come over

const ALLOWED = "sails_sockets__onlyAllowOrigins";
const OURS = "HEXOS_ANYWHERE_ORIGINS";
const home = "http://192.168.1.20:30024";
const name = "planka.k7q2m9.example.com";
const smtp = { name: "SMTP_HOST", value: "mail.owner.example" };

type Env = { name: string; value: string };
const app = (additional_envs: Env[] = [{ ...smtp }]) => ({ planka: { base_url: home, additional_envs } });
const allowed = (values: ReturnType<typeof app>): string[] | undefined => {
  const value = values.planka.additional_envs.find((env) => env.name === ALLOWED)?.value;
  return value === undefined ? undefined : JSON.parse(value);
};

test("an Anywhere name is allowed beside the home address, and the owner's envs stay", () => {
  const values = app();
  withAnywhereOrigins(values, [name]);
  expect(allowed(values)).toEqual([home, `https://${name}`]);
  expect(values.planka.additional_envs[0]).toEqual(smtp);
  expect(values.planka.base_url).toBe(home);
});

test("the script sets no envs, so the first name makes the list", () => {
  const values: Record<string, unknown> = { planka: { base_url: home } };
  withAnywhereOrigins(values, [name]);
  expect(allowed(values as ReturnType<typeof app>)).toEqual([home, `https://${name}`]);
});

test("running it again with the same names changes nothing", () => {
  const values = app();
  withAnywhereOrigins(values, [name]);
  const once = structuredClone(values);
  withAnywhereOrigins(values, [name]);
  expect(values).toEqual(once);
});

test("a renamed address replaces the old one", () => {
  const values = app();
  withAnywhereOrigins(values, [name]);
  withAnywhereOrigins(values, ["boards.k7q2m9.example.com", "boards.second.example"]);
  expect(allowed(values)).toEqual([home, "https://boards.k7q2m9.example.com", "https://boards.second.example"]);
});

test("a moved home address replaces the old one", () => {
  const values = app();
  withAnywhereOrigins(values, [name]);
  values.planka.base_url = "http://192.168.1.77:30025/";
  withAnywhereOrigins(values, [name]);
  expect(allowed(values)).toEqual(["http://192.168.1.77:30025", `https://${name}`]);
});

test("with the address turned off, the setting goes", () => {
  const values = app();
  withAnywhereOrigins(values, [name]);
  withAnywhereOrigins(values, []);
  expect(values).toEqual(app());
});

test("an address the owner added stays through a rename and after the address is turned off", () => {
  const values = app([{ name: ALLOWED, value: '["https://boards.owner.example"]' }]);
  withAnywhereOrigins(values, [name]);
  withAnywhereOrigins(values, ["boards.k7q2m9.example.com"]);
  expect(allowed(values)).toEqual([home, "https://boards.k7q2m9.example.com", "https://boards.owner.example"]);
  withAnywhereOrigins(values, []);
  expect(allowed(values)).toEqual([home, "https://boards.owner.example"]);
  expect(values.planka.additional_envs).toContainEqual({ name: OURS, value: JSON.stringify([home]) });
});

test("an address the owner already listed stays theirs when Anywhere uses it too", () => {
  const values = app([{ name: ALLOWED, value: JSON.stringify([home, `https://${name}`]) }]);
  const before = structuredClone(values);
  withAnywhereOrigins(values, [name]);
  withAnywhereOrigins(values, []);
  expect(values).toEqual(before);
  withAnywhereOrigins(values, [name]);
  withAnywhereOrigins(values, ["boards.k7q2m9.example.com"]);
  expect(allowed(values)).toEqual([home, "https://boards.k7q2m9.example.com", `https://${name}`]);
  withAnywhereOrigins(values, []);
  expect(values).toEqual(before);
});

test("a home address left beside the owner's own is replaced when it moves", () => {
  const owners = "https://boards.owner.example";
  const values = app([{ name: ALLOWED, value: JSON.stringify([owners]) }]);
  withAnywhereOrigins(values, [name]);
  withAnywhereOrigins(values, []);
  expect(allowed(values)).toEqual([home, owners]);
  values.planka.base_url = "http://192.168.1.77:30025";
  withAnywhereOrigins(values, []);
  expect(allowed(values)).toEqual(["http://192.168.1.77:30025", owners]);
  withAnywhereOrigins(values, [name]);
  expect(allowed(values)).toEqual(["http://192.168.1.77:30025", `https://${name}`, owners]);
});

test("without an Anywhere address, a list of the owner's own is never touched", () => {
  const values = app([{ name: ALLOWED, value: '["https://boards.owner.example"]' }]);
  const before = structuredClone(values);
  withAnywhereOrigins(values, []);
  expect(values).toEqual(before);
});

test("anything that isn't a hostname is never allowed", () => {
  const values = app();
  withAnywhereOrigins(values, ['x.example.com","https://evil.example', "relay:udp/1=203.0.113.9:2", name]);
  expect(allowed(values)).toEqual([home, `https://${name}`]);
});

test("the hook writes the app's names, and says when there was nothing to change", async () => {
  let values: Record<string, unknown> = app();
  const steps: string[] = [];
  const ctx = {
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string) => void steps.push(id),
    skipCheckpoint: async (id: string) => void steps.push(`skip ${id}`),
    readRemoteAddresses: async () => ({ names: [name] }),
    updateAppValues: async (change: (values: Record<string, unknown>) => void) => {
      const next = structuredClone(values);
      change(next);
      const changed = !Bun.deepEquals(next, values);
      values = next;
      return changed;
    },
  } as unknown as HookContext;
  await anywhere(ctx);
  await anywhere(ctx);
  expect(steps).toEqual(["names", "update", "names", "skip update"]);
  expect(allowed(values as ReturnType<typeof app>)).toContain(`https://${name}`);
});

test("a server whose HexOS can't read the names is told to update, and nothing is changed", async () => {
  const ctx = {
    registerCheckpoints: async () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
  await expect(anywhere(ctx)).rejects.toThrow("needs an update before Planka can open");
});

test("the address step is a hook of its own that runs again when the names change", () => {
  const hooks = (planka as { hooks?: Array<Record<string, unknown>> }).hooks ?? [];
  expect(hooks).toHaveLength(1);
  expect(hooks[0]).toMatchObject({ id: "anywhere-address", rerun: "converge", rerunsOn: ["remote-address"], events: ["userAction"], script: "planka/anywhere.ts" });
});
