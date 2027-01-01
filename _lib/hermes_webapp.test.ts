import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
let clock: ReturnType<typeof spyOn>;
let now: number;
let folder: string;
const note = () => join(folder, ".hexos-webapp.json");

const ctx = (overrides: Partial<HookContext> = {}): HookContext =>
  ({
    host: "10.0.0.5",
    mounts: [{ hostPath: "/mnt/fast/hermes-agent/data", containerPath: null, localPath: folder }],
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    log: () => {},
    sleep: async (ms: number) => void (now += ms),
    readRemoteAddresses: async () => ({ names: [] }),
    getAppValues: async () => structuredClone(values),
    updateAppValues: async (change: (next: Record<string, unknown>) => void) => {
      const next = structuredClone(values);
      change(next);
      if (Bun.deepEquals(next, values)) return false;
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
  now = 0;
  folder = mkdtempSync(join(tmpdir(), "hermes-webapp-"));
  clock = spyOn(Date, "now").mockImplementation(() => now);
  web = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    asked.push(String(url));
    if (!answers) throw new Error("refused");
    return new Response("", { status: 401 });
  }) as unknown as typeof fetch);
});
afterEach(() => {
  web.mockRestore();
  clock.mockRestore();
  rmSync(folder, { recursive: true, force: true });
});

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
  expect(existsSync(note())).toBe(false);
});

test("the Webapp listens on the addresses the owner gave the dashboard", () => {
  values.network.dashboard_port.host_ips = ["10.0.0.5"];
  toWebapp(values);
  expect(values.network.webapp_port.host_ips).toEqual(["10.0.0.5"]);
});

test("the dashboard comes back when the Webapp doesn't answer for five minutes", async () => {
  answers = false;
  await expect(afterUpdate(ctx())).rejects.toThrow("back on its old dashboard");
  // A closed port refuses at once, and a page that hangs costs three seconds a try: both get the same time
  expect(now).toBe(300_000);
  expect(values).toEqual(installedBefore());
  expect(updates).toBe(2);
  expect(existsSync(note())).toBe(false);
  now = 0;
  web.mockImplementation((async () => {
    now += 3_000;
    throw new Error("timed out");
  }) as unknown as typeof fetch);
  await expect(afterUpdate(ctx())).rejects.toThrow("back on its old dashboard");
  expect(now).toBeLessThan(310_000);
});

test("an app with a public address stays on the page that address opens", async () => {
  for (const readRemoteAddresses of [async () => ({ names: ["hermes.example.com"] }), undefined]) {
    await afterUpdate(ctx({ readRemoteAddresses }));
    toWebapp(values);
    answers = false;
    await afterUpdate(ctx({ readRemoteAddresses }));
    expect(values.network.webapp_port.bind_mode).toBe("published");
    values = installedBefore();
  }
  expect(updates).toBe(0);
  expect(asked).toEqual([]);
});

/** A run that stops while it waits for the page: its settings are in, and nothing after them ran. */
async function cutShort() {
  answers = false;
  const stop = async () => {
    throw new Error("HexOS restarted");
  };
  await expect(afterUpdate(ctx({ sleep: stop }))).rejects.toThrow("HexOS restarted");
  expect(values.network.webapp_port.bind_mode).toBe("published");
  asked = [];
  updates = 0;
}

test("an app on the Webapp without a note keeps it, however long it takes to start", async () => {
  // A new install, and an app that moved at an earlier update
  toWebapp(values);
  const moved = structuredClone(values);
  answers = false;
  await afterUpdate(ctx());
  expect(values).toEqual(moved);
  expect(updates).toBe(0);
  expect(asked).toEqual([]);
});

test("a run cut short after the switch goes back at the next run when the page is dead", async () => {
  values.network.dashboard_port.host_ips = ["10.0.0.9"];
  const before = structuredClone(values);
  await cutShort();
  // The note says nothing about the sign-in
  expect(readFileSync(note(), "utf-8")).not.toMatch(/kept|password|admin/);
  await expect(afterUpdate(ctx())).rejects.toThrow("back on its old dashboard");
  expect(asked[0]).toBe("http://10.0.0.9:30629/");
  expect(values).toEqual(before);
  expect(existsSync(note())).toBe(false);
});

test("a run cut short is finished whatever TrueNAS keeps for a port that was off", async () => {
  delete values.network.webapp_port.bind_mode;
  const before = structuredClone(values);
  await cutShort();
  // TrueNAS drops the addresses of a port that isn't published
  delete values.network.dashboard_port.host_ips;
  await expect(afterUpdate(ctx())).rejects.toThrow("back on its old dashboard");
  expect(values).toEqual(before);
});

test("a note whose Webapp answers now is removed and nothing else changes", async () => {
  await cutShort();
  const moved = structuredClone(values);
  answers = true;
  await afterUpdate(ctx());
  expect(asked).toEqual(["http://10.0.0.5:30629/"]);
  expect(existsSync(note())).toBe(false);
  expect(values).toEqual(moved);
  expect(updates).toBe(0);
});

test("a note doesn't undo ports or a sign-in the owner changed since", async () => {
  for (const change of [
    () => (values.network.webapp_port.host_ips = ["10.0.0.9"]),
    () => (values.network.webapp_port.port_number = 31000),
    () => (values.hermes_agent.enable_basic_auth = false),
  ]) {
    values = installedBefore();
    await cutShort();
    change();
    const chosen = structuredClone(values);
    await afterUpdate(ctx());
    expect(values).toEqual(chosen);
    expect(updates).toBe(0);
    expect(existsSync(note())).toBe(false);
  }
});

test("a note this step didn't leave counts as none, and a planted link isn't written through", async () => {
  toWebapp(values);
  answers = false;
  const real = join(folder, "real.json");
  const { dashboard_port, webapp_port } = values.network;
  const wrote = { dashboard_port, webapp_port };
  writeFileSync(real, JSON.stringify({ before: installedBefore().network, wrote }));
  symlinkSync(real, note());
  await afterUpdate(ctx());
  rmSync(note());
  for (const text of ["{", "null", JSON.stringify({ before: { dashboard_port: { bind_mode: "published", port_number: "22" }, webapp_port }, wrote })]) {
    writeFileSync(note(), text);
    await afterUpdate(ctx());
    rmSync(note(), { force: true });
  }
  expect(updates).toBe(0);
  values = installedBefore();
  answers = true;
  writeFileSync(real, "mine");
  symlinkSync(real, `${note()}.tmp`);
  await afterUpdate(ctx());
  expect(values.network.webapp_port.bind_mode).toBe("published");
  expect(readFileSync(real, "utf-8")).toBe("mine");
});

test("a note can't make the step publish another port or turn both pages off", async () => {
  await cutShort();
  const left = JSON.parse(readFileSync(note(), "utf-8"));
  const moved = structuredClone(values);
  for (const forge of [
    (port: Record<string, unknown>) => (port.port_number = 80),
    (port: Record<string, unknown>) => (port.port_number = 2222),
    (port: Record<string, unknown>) => (port.bind_mode = ""),
  ]) {
    const forged = structuredClone(left);
    forge(forged.before.dashboard_port);
    writeFileSync(note(), JSON.stringify(forged));
    await afterUpdate(ctx());
    expect(values).toEqual(moved);
  }
  // Another setting that agrees on both sides stays out of what goes back
  const extra = structuredClone(left);
  extra.before.gateway_port = extra.wrote.gateway_port = { bind_mode: "published", port_number: 2222 };
  writeFileSync(note(), JSON.stringify(extra));
  await expect(afterUpdate(ctx())).rejects.toThrow("back on its old dashboard");
  expect(values).toEqual(installedBefore());
  values = structuredClone(moved);
  updates = 0;
  // A low port that agrees on both sides
  left.before.dashboard_port.port_number = left.wrote.dashboard_port.port_number = 80;
  values.network.dashboard_port.port_number = 80;
  writeFileSync(note(), JSON.stringify(left));
  await afterUpdate(ctx());
  expect(updates).toBe(0);
});

test("an app whose note can't be kept stays on the dashboard", async () => {
  await afterUpdate(ctx({ mounts: [] }));
  const mounts = [{ hostPath: "/x", containerPath: "/opt/data", localPath: join(folder, "missing") }] as HookContext["mounts"];
  await expect(afterUpdate(ctx({ mounts }))).rejects.toThrow("stays on its old dashboard");
  expect(values).toEqual(installedBefore());
  expect(updates).toBe(0);
});

test("the owner is told what to do when the dashboard can't come back either", async () => {
  answers = false;
  const save = ctx().updateAppValues!;
  let calls = 0;
  const updateAppValues = async (change: (next: Record<string, unknown>) => void) => {
    if (++calls === 2) throw new Error("TrueNAS is busy");
    return save(change);
  };
  await expect(afterUpdate(ctx({ updateAppValues }))).rejects.toThrow("set Dashboard Port to Publish");
  // The next update tries again
  await expect(afterUpdate(ctx())).rejects.toThrow("back on its old dashboard");
  expect(values).toEqual(installedBefore());
});

test("settings the owner changes during the step are left as they are", async () => {
  const save = ctx().updateAppValues!;
  // Before the switch: the sign-in goes off between the read and the change
  const early = async (change: (next: Record<string, unknown>) => void) => {
    values.hermes_agent.enable_basic_auth = false;
    return save(change);
  };
  await afterUpdate(ctx({ updateAppValues: early }));
  expect(updates).toBe(0);
  expect(asked).toEqual([]);
  expect(values.network).toEqual(installedBefore().network);
  // The dashboard moves to another address then: the page is checked where the update put it
  values = installedBefore();
  const moved = async (change: (next: Record<string, unknown>) => void) => {
    values.network.dashboard_port.host_ips = ["10.0.0.9"];
    return save(change);
  };
  await afterUpdate(ctx({ updateAppValues: moved }));
  expect(asked).toEqual(["http://10.0.0.9:30629/"]);
  // After it: the owner moves the Webapp to another address while HexOS waits
  values = installedBefore();
  answers = false;
  const sleep = async (ms: number) => {
    now += ms;
    values.network.webapp_port.host_ips = ["10.0.0.7"];
  };
  await expect(afterUpdate(ctx({ sleep }))).rejects.toThrow("HexOS left them");
  expect(values.network.webapp_port).toMatchObject({ bind_mode: "published", host_ips: ["10.0.0.7"] });
  expect(values.network.dashboard_port.bind_mode).toBe("");
});

test("the page is checked at an address the port is bound to", async () => {
  const at = async (host_ips: string[], host: string | undefined = "10.0.0.5") => {
    values = installedBefore();
    values.network.dashboard_port.host_ips = host_ips;
    asked = [];
    await afterUpdate(ctx({ host }));
    return asked;
  };
  expect(await at(["10.0.0.9"])).toEqual(["http://10.0.0.9:30629/"]);
  expect(await at(["10.0.0.9", "10.0.0.5"])).toEqual(["http://10.0.0.5:30629/"]);
  expect(await at(["0.0.0.0"])).toEqual(["http://10.0.0.5:30629/"]);
  expect(await at(["fd00::9"])).toEqual(["http://[fd00::9]:30629/"]);
  // Nowhere HexOS can look: the app stays on the dashboard
  expect(await at(["127.0.0.1"])).toEqual([]);
  expect(values.network.dashboard_port.bind_mode).toBe("published");
  values = installedBefore();
  const nowhere = ctx();
  delete (nowhere as { host?: string }).host;
  await afterUpdate(nowhere);
  expect(values).toEqual(installedBefore());
});

test("settings TrueNAS saved with a change it refused go back", async () => {
  const save = ctx().updateAppValues!;
  let calls = 0;
  const updateAppValues = async (change: (next: Record<string, unknown>) => void) => {
    const changed = await save(change);
    if (++calls === 1) throw new Error("port 30629 is used by another app");
    return changed;
  };
  await expect(afterUpdate(ctx({ updateAppValues }))).rejects.toThrow("stays on its old dashboard");
  expect(values).toEqual(installedBefore());
  expect(asked).toEqual([]);
});

test("an app already moved with a page that answers, without a sign-in, or on an older chart stays as it is", async () => {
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
