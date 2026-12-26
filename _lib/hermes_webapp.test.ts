import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterUpdate, toWebapp, wantsWebapp } from "../hermes-agent/open_webapp";
import type { HookContext } from "./hook_context";

// Hermes opens its Webapp. An app installed on the old dashboard moves after an update, and goes
// back when the Webapp doesn't answer.

type Values = { hermes_agent: Record<string, unknown>; network: Record<string, any> };

const installedBefore = (): Values => ({
  hermes_agent: { enable_basic_auth: true, basic_auth_username: "admin", basic_auth_password: "kept" },
  network: {
    dashboard_port: { bind_mode: "published", port_number: 30433, host_ips: [] },
    webapp_port: { bind_mode: "", port_number: 30629, host_ips: [] },
    gateway_port: { bind_mode: "published", port_number: 30432, host_ips: [] },
  },
});

let values: Values;
let updates: number;
let asked: string[];
let answers: boolean;
let web: ReturnType<typeof spyOn>;

const ctx = (overrides: Partial<HookContext> = {}): HookContext =>
  ({
    host: "10.0.0.5",
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    log: () => {},
    sleep: async () => {},
    getAppValues: async () => structuredClone(values),
    updateAppValues: async (change: (next: Record<string, unknown>) => void) => {
      const next = structuredClone(values);
      change(next);
      updates++;
      values = next;
      return true;
    },
    fail: (message: string) => {
      throw new Error(message);
    },
    ...overrides,
  }) as unknown as HookContext;

beforeEach(() => {
  values = installedBefore();
  updates = 0;
  asked = [];
  answers = true;
  web = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    asked.push(String(url));
    if (!answers) throw new Error("refused");
    return new Response("", { status: 401 });
  }) as unknown as typeof fetch);
});
afterEach(() => web.mockRestore());

test("a new install publishes the Webapp first, behind the sign-in, and not the dashboard", () => {
  const script = JSON.parse(readFileSync(join(import.meta.dir, "../hermes-agent.json"), "utf-8"));
  const { network, hermes_agent } = script.app_values;
  expect(network.webapp_port).toEqual({ bind_mode: "published", port_number: `$PORT(${script.requirements.ports[0]})` });
  expect(network.dashboard_port.bind_mode).toBe("");
  expect(hermes_agent.enable_basic_auth).toBe(true);
  expect(script.requirements.local_only).toBe(true);
});

test("an app on the dashboard moves to the Webapp and keeps its sign-in and other ports", async () => {
  await afterUpdate(ctx());
  expect(values.network.webapp_port).toEqual({ bind_mode: "published", port_number: 30629, host_ips: [] });
  expect(values.network.dashboard_port.bind_mode).toBe("");
  expect(values.network.gateway_port).toEqual(installedBefore().network.gateway_port);
  expect(values.hermes_agent).toEqual(installedBefore().hermes_agent);
  expect(asked).toEqual(["http://10.0.0.5:30629/"]);
});

test("the Webapp listens on the addresses the owner gave the dashboard", () => {
  values.network.dashboard_port.host_ips = ["10.0.0.5"];
  toWebapp(values);
  expect(values.network.webapp_port.host_ips).toEqual(["10.0.0.5"]);
});

test("the dashboard comes back when the Webapp doesn't answer", async () => {
  answers = false;
  let waited = 0;
  const sleep = async (ms: number) => void (waited += ms);
  const patience = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    waited += ms;
    return new AbortController().signal;
  });
  await expect(afterUpdate(ctx({ sleep }))).rejects.toThrow("back on its old dashboard");
  patience.mockRestore();
  expect(waited).toBeLessThanOrEqual(300_000);
  expect(values).toEqual(installedBefore());
  expect(updates).toBe(2);
});

test("settings TrueNAS saved with a change it refused go back", async () => {
  const save = ctx().updateAppValues!;
  let calls = 0;
  const updateAppValues = async (change: (next: Record<string, unknown>) => void) => {
    await save(change);
    if (++calls === 1) throw new Error("port 30629 is used by another app");
    return true;
  };
  await expect(afterUpdate(ctx({ updateAppValues }))).rejects.toThrow("stays on its old dashboard");
  expect(values).toEqual(installedBefore());
  expect(asked).toEqual([]);
});

test("an app already moved, without a sign-in, or on an older chart stays as it is", async () => {
  const moved = installedBefore();
  toWebapp(moved);
  const open = installedBefore();
  open.hermes_agent.enable_basic_auth = false;
  const older = installedBefore();
  delete older.network.webapp_port;
  for (const app of [moved, open, older]) {
    expect(wantsWebapp(app)).toBe(false);
    values = structuredClone(app);
    await afterUpdate(ctx());
    expect(values).toEqual(app);
  }
  expect(updates).toBe(0);
});

test("a server whose HexOS can't change an app's settings leaves it as it is", async () => {
  await afterUpdate(ctx({ updateAppValues: undefined }));
  expect(values).toEqual(installedBefore());
});
