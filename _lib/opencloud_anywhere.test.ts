import { afterEach, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookContext } from "./hook_context";

// Giving a file to user 568 needs root, so the ownership is checked on a real install
mock.module("node:fs", () => ({ ...require("node:fs"), chownSync: () => {} }));
const { follow, parseState, planFollow, planUseAnywhere, planUseHome, SIGN_IN_SERVICE, useAnywhere, useHome, withOwnName } = await import("../opencloud/anywhere");
const opencloud = (await import("../opencloud.json")).default as {
  requirements: Record<string, unknown>;
  hooks: Array<Record<string, unknown>>;
  installation_questions: Array<{ key: string; type: string }>;
};

// OpenCloud answers at one address only (CS-202): its Anywhere address works only once its Web
// address is that address, and then its home address stops working. So HexOS moves it only on the
// owner's click, follows only what it moved, and never writes over an address the owner typed.

const HOME = "https://10.0.0.5:30134";
const NAME = "opencloud.k7q2m9.relay.hexos.com";
const AWAY = `https://${NAME}`;
const OFFICE_HOME = "https://10.0.0.5:30461";
const OFFICE_NAME = "onlyoffice.k7q2m9.relay.hexos.com";
const OFFICE_AWAY = `https://${OFFICE_NAME}`;
const OWN = "https://cloud.owner.example";

const isSkip = (plan: object): plan is { skip: string } => "skip" in plan;

// ---- the click ----

test("T-C1/T-C2: the click moves a home install to its Anywhere address and remembers the home one", () => {
  const plan = planUseAnywhere({ appUrl: HOME }, [NAME], [], null, HOME);
  expect(isSkip(plan)).toBe(false);
  expect(plan).toMatchObject({ appUrl: AWAY, state: { url: AWAY, previousUrl: HOME } });
  expect((plan as { message: string }).message).toContain("Require sign-in");
});

test("the click with no Anywhere address asks for one first and changes nothing", () => {
  expect(planUseAnywhere({ appUrl: HOME }, [], [], null, HOME)).toEqual({ skip: expect.stringContaining("Turn on HexOS Anywhere") });
});

test("T-C3: the click leaves an owner's own address", () => {
  const plan = planUseAnywhere({ appUrl: OWN }, [NAME], [], null, HOME);
  expect(isSkip(plan) && plan.skip).toContain("address of your own");
});

test("T-C5: with an office that has an Anywhere address, both move in one change", () => {
  const plan = planUseAnywhere({ appUrl: HOME, officeUrl: OFFICE_HOME }, [NAME], [OFFICE_NAME], null, HOME);
  expect(plan).toMatchObject({
    appUrl: AWAY,
    officeUrl: OFFICE_AWAY,
    state: { url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, previousOfficeUrl: OFFICE_HOME },
  });
});

test("T-C5: an office with no Anywhere address stays home, and the owner is told what to do", () => {
  const plan = planUseAnywhere({ appUrl: HOME, officeUrl: OFFICE_HOME }, [NAME], [], null, HOME, "ONLYOFFICE");
  expect(plan).not.toHaveProperty("officeUrl");
  expect((plan as { message: string }).message).toContain("Turn on HexOS Anywhere for ONLYOFFICE");
});

test("T-C16: the click leaves an owner's own office address", () => {
  const plan = planUseAnywhere({ appUrl: HOME, officeUrl: "https://office.owner.example" }, [NAME], [OFFICE_NAME], null, HOME, "ONLYOFFICE");
  expect(plan).not.toHaveProperty("officeUrl");
  expect((plan as { state: { officeUrl?: string } }).state.officeUrl).toBeUndefined();
});

test("T-C12: a name that isn't a hostname is never written", () => {
  expect(isSkip(planUseAnywhere({ appUrl: HOME }, ["bad name/evil"], [], null, HOME))).toBe(true);
  expect(planUseAnywhere({ appUrl: HOME }, ["x.example.com,https://evil.example", NAME], [], null, HOME)).toMatchObject({ appUrl: AWAY });
});

// ---- the follower ----

test("T-C1/T-C2: with no record, the follower leaves a home install alone (no silent switch)", () => {
  expect(isSkip(planFollow({ appUrl: HOME }, [NAME], [], null, HOME, null))).toBe(true);
  expect(isSkip(planFollow({ appUrl: HOME }, [], [], null, HOME, null))).toBe(true);
});

test("T-C3: with no record, the follower leaves an owner's own address alone", () => {
  expect(isSkip(planFollow({ appUrl: OWN }, [NAME], [], null, HOME, null))).toBe(true);
});

test("T-C4: an install already at its Anywhere address by hand is adopted with no change", () => {
  const plan = planFollow({ appUrl: `${AWAY}/` }, [NAME], [], null, HOME, null);
  expect(plan).toEqual({ state: { url: AWAY, previousUrl: HOME }, message: expect.any(String) });
});

test("T-C10: a rename moves the address once, and the same names change nothing", () => {
  const state = { url: AWAY, previousUrl: HOME };
  const renamed = planFollow({ appUrl: AWAY }, ["files.k7q2m9.relay.hexos.com"], [], state, HOME, null);
  expect(renamed).toMatchObject({ appUrl: "https://files.k7q2m9.relay.hexos.com", state: { url: "https://files.k7q2m9.relay.hexos.com", previousUrl: HOME } });
  expect(isSkip(planFollow({ appUrl: AWAY }, [NAME], [], state, HOME, null))).toBe(true);
});

test("T-C8: names gone, the home address and the office's come back and the record goes", () => {
  const state = { url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, previousOfficeUrl: OFFICE_HOME };
  const plan = planFollow({ appUrl: AWAY, officeUrl: OFFICE_AWAY }, [], [OFFICE_NAME], state, HOME, OFFICE_HOME);
  expect(plan).toMatchObject({ appUrl: HOME, officeUrl: OFFICE_HOME, state: null });
});

test("T-C9: a Web address typed by hand since makes HexOS forget its record and change nothing", () => {
  const plan = planFollow({ appUrl: OWN }, [NAME], [], { url: AWAY, previousUrl: HOME }, HOME, null);
  expect(plan).toEqual({ state: null, message: expect.any(String) });
});

test("the follower moves the office HexOS set when the office's address goes", () => {
  const state = { url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, previousOfficeUrl: OFFICE_HOME };
  const plan = planFollow({ appUrl: AWAY, officeUrl: OFFICE_AWAY }, [NAME], [], state, HOME, OFFICE_HOME);
  expect(plan).toMatchObject({ officeUrl: OFFICE_HOME, state: { url: AWAY, previousUrl: HOME } });
  expect((plan as { state: { officeUrl?: string } }).state.officeUrl).toBeUndefined();
});

// ---- the way home ----

test("T-C13: going home puts back what HexOS replaced, office too, even with the names still there (paused)", () => {
  const state = { url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, previousOfficeUrl: OFFICE_HOME };
  expect(planUseHome({ appUrl: AWAY, officeUrl: OFFICE_AWAY }, [NAME], [OFFICE_NAME], state, HOME, OFFICE_HOME)).toMatchObject({
    appUrl: HOME,
    officeUrl: OFFICE_HOME,
    state: null,
  });
});

test("going home with no record moves an install set to its own Anywhere name by hand", () => {
  expect(planUseHome({ appUrl: AWAY }, [NAME], [], null, HOME, null)).toMatchObject({ appUrl: HOME, state: null });
});

test("T-C14: going home on a home install changes nothing", () => {
  expect(planUseHome({ appUrl: HOME }, [NAME], [], null, HOME, null)).toEqual({ skip: expect.stringContaining("already") });
});

test("T-C15: going home never replaces an owner's own address, with or without a record", () => {
  expect(isSkip(planUseHome({ appUrl: OWN }, [NAME], [], null, HOME, null))).toBe(true);
  expect(isSkip(planUseHome({ appUrl: OWN }, [NAME], [], { url: AWAY, previousUrl: HOME }, HOME, null))).toBe(true);
});

test("T-C16: going home leaves an owner's own office address", () => {
  const plan = planUseHome({ appUrl: AWAY, officeUrl: "https://office.owner.example" }, [NAME], [OFFICE_NAME], { url: AWAY, previousUrl: HOME }, HOME, OFFICE_HOME);
  expect(plan).not.toHaveProperty("officeUrl");
});

test("a broken record is no record", () => {
  expect(parseState("{")).toBeNull();
  expect(parseState(JSON.stringify({ url: 1 }))).toBeNull();
  expect(parseState(JSON.stringify({ url: AWAY, previousUrl: HOME, extra: "x" }))).toEqual({ url: AWAY, previousUrl: HOME });
});

// ---- on a fake box ----

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function box(values: Record<string, unknown>, names: Record<string, string[]>, options: { noUpdate?: boolean; state?: object; service?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "oc-anywhere-"));
  dirs.push(dir);
  if (options.state) {
    mkdirSync(join(dir, "hexos"));
    writeFileSync(join(dir, "hexos/anywhere.json"), JSON.stringify(options.state));
  }
  const configDir = mkdtempSync(join(tmpdir(), "oc-config-"));
  dirs.push(configDir);
  const servicePath = join(configDir, "idp.yaml");
  if (options.service !== undefined) writeFileSync(servicePath, options.service);
  const live = structuredClone(values);
  const updates: unknown[] = [];
  const skipped: string[] = [];
  const ctx = {
    host: "10.0.0.5",
    port: 30134,
    mounts: [{ hostPath: "/mnt/apps/opencloud/data", containerPath: "/var/lib/opencloud", localPath: dir },
      { hostPath: "/mnt/apps/opencloud/config", containerPath: "/etc/opencloud", localPath: configDir }],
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
    readRemoteAddresses: async (appId?: string) => ({ names: names[appId ?? "opencloud"] ?? [] }),
    getInstalledAppUrl: async () => "http://10.0.0.5:30461",
    ...(options.noUpdate
      ? {}
      : {
          updateAppValues: async (change: (v: Record<string, unknown>) => void) => {
            const before = JSON.stringify(live);
            change(live);
            updates.push(structuredClone(live));
            return JSON.stringify(live) !== before;
          },
        }),
  } as unknown as HookContext;
  const statePath = join(dir, "hexos/anywhere.json");
  return { ctx, live, updates, skipped, state: () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf-8")) : null),
    service: () => (existsSync(servicePath) ? readFileSync(servicePath, "utf-8") : null) };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const upAlways = () => {
  globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
};

test("on a box: click, rename, then turn off, with ONLYOFFICE linked, each in one update", async () => {
  upAlways();
  const values = { opencloud: { app_url: HOME, collaboration: { enabled: true, type: "onlyoffice", url: `${OFFICE_HOME}/`, jwt_secret: "s" } } };
  const b = box(values, { opencloud: [NAME], "onlyoffice-document-server": [OFFICE_NAME] });
  await useAnywhere(b.ctx);
  expect(b.updates).toHaveLength(1);
  expect(b.live.opencloud).toMatchObject({ app_url: AWAY, collaboration: { enabled: true, type: "onlyoffice", url: OFFICE_AWAY, jwt_secret: "s" } });
  expect(b.state()).toEqual({ url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, previousOfficeUrl: `${OFFICE_HOME}/` });

  // Same names again: nothing changes, no restart
  await follow(b.ctx);
  expect(b.updates).toHaveLength(1);
});

test("on a box: the follower never touches a home install with Anywhere on (boxes today)", async () => {
  upAlways();
  const b = box({ opencloud: { app_url: HOME, collaboration: { enabled: false } } }, { opencloud: [NAME] });
  await follow(b.ctx);
  expect(b.updates).toHaveLength(0);
  expect(b.state()).toBeNull();
});

test("on a box: going home after a pause restores both addresses and removes the note", async () => {
  upAlways();
  const values = { opencloud: { app_url: AWAY, collaboration: { enabled: true, type: "onlyoffice", url: OFFICE_AWAY } } };
  const b = box(values, { opencloud: [NAME], "onlyoffice-document-server": [OFFICE_NAME] }, {
    state: { url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, previousOfficeUrl: OFFICE_HOME },
  });
  await useHome(b.ctx);
  expect(b.live.opencloud).toMatchObject({ app_url: HOME, collaboration: { url: OFFICE_HOME } });
  expect(b.state()).toBeNull();
});

test("a note that can't be saved stops the run before OpenCloud changes", async () => {
  upAlways();
  const b = box({ opencloud: { app_url: HOME } }, { opencloud: [NAME] });
  // A file where the note's folder should be makes the save fail
  writeFileSync(join((b.ctx.mounts[0] as { localPath: string }).localPath, "hexos"), "not a folder");
  await expect(useAnywhere(b.ctx)).rejects.toThrow("left as it was");
  expect(b.updates).toHaveLength(0);
  expect((b.live.opencloud as { app_url: string }).app_url).toBe(HOME);
});

test("an update that fails puts the note back as it was", async () => {
  upAlways();
  const b = box({ opencloud: { app_url: HOME } }, { opencloud: [NAME] });
  (b.ctx as unknown as { updateAppValues: () => Promise<boolean> }).updateAppValues = async () => {
    throw new Error("app.update failed");
  };
  await expect(useAnywhere(b.ctx)).rejects.toThrow("app.update failed");
  expect(b.state()).toBeNull();
});

test("T-C7: a box without the newer hook methods fails cleanly and writes nothing", async () => {
  const b = box({ opencloud: { app_url: HOME } }, { opencloud: [NAME] }, { noUpdate: true });
  await expect(useAnywhere(b.ctx)).rejects.toThrow("needs an update");
  expect(b.state()).toBeNull();
});

// ---- OpenCloud reaches its own sign-in service at its Anywhere name (TASK-5371) ----

const own = (hostname: string) => ({ hostname, ip_address: "127.0.0.1" });
const LAN_ENTRY = { hostname: "ldap.lan", ip_address: "10.0.0.9" };
const chart = (over: object = {}) => ({ opencloud: { app_url: HOME, insecure: true, extra_hosts: [LAN_ENTRY], additional_envs: [], ...over } });

test("the click points the Anywhere name at OpenCloud itself, in the same update, and home takes it back", async () => {
  upAlways();
  const b = box(chart(), { opencloud: [NAME] });
  await useAnywhere(b.ctx);
  expect(b.updates).toHaveLength(1);
  expect(b.live.opencloud).toMatchObject({ app_url: AWAY, extra_hosts: [LAN_ENTRY, own(NAME)], additional_envs: [] });
  expect(b.service()).toBe(SIGN_IN_SERVICE);
  expect(SIGN_IN_SERVICE).toContain("addr: 127.0.0.1:443");

  await useAnywhere(b.ctx);
  await follow(b.ctx);
  expect(b.updates).toHaveLength(1);

  await useHome(b.ctx);
  expect(b.live.opencloud).toMatchObject({ app_url: HOME, extra_hosts: [LAN_ENTRY] });
  expect(b.service()).toBeNull();
});

test("OpenCloud moved before this: the follower leaves it, the click adds the name with one restart", async () => {
  upAlways();
  const b = box(chart({ app_url: AWAY }), { opencloud: [NAME] }, { state: { url: AWAY, previousUrl: HOME } });
  await follow(b.ctx);
  expect(b.updates).toHaveLength(0);
  expect(b.service()).toBeNull();
  await useAnywhere(b.ctx);
  expect(b.updates).toHaveLength(1);
  expect(b.live.opencloud).toMatchObject({ app_url: AWAY, extra_hosts: [LAN_ENTRY, own(NAME)] });
});

test("a new Anywhere name or a custom domain replaces the old name, and turning Anywhere off removes it", async () => {
  upAlways();
  const names: Record<string, string[]> = { opencloud: [NAME] };
  const b = box(chart(), names);
  await useAnywhere(b.ctx);
  names.opencloud = ["cloud.owner.example"];
  await follow(b.ctx);
  expect(b.live.opencloud).toMatchObject({ app_url: "https://cloud.owner.example", extra_hosts: [LAN_ENTRY, own("cloud.owner.example")] });
  names.opencloud = [];
  await follow(b.ctx);
  expect(b.live.opencloud).toMatchObject({ app_url: HOME, extra_hosts: [LAN_ENTRY] });
  expect(b.service()).toBeNull();
});

test("a follow that only moves the office keeps the name where the click set it, and adds none where it didn't", async () => {
  upAlways();
  for (const clicked of [true, false]) {
    const hosts = clicked ? [LAN_ENTRY, own(NAME)] : [LAN_ENTRY];
    const b = box(
      chart({ app_url: AWAY, extra_hosts: hosts, collaboration: { enabled: true, type: "onlyoffice", url: OFFICE_AWAY } }),
      { opencloud: [NAME], "onlyoffice-document-server": [] },
      { state: { url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, previousOfficeUrl: OFFICE_HOME }, service: clicked ? SIGN_IN_SERVICE : undefined },
    );
    await follow(b.ctx);
    expect(b.live.opencloud).toMatchObject({ app_url: AWAY, extra_hosts: hosts, collaboration: { url: OFFICE_HOME } });
    expect(b.service()).toBe(clicked ? SIGN_IN_SERVICE : null);
  }
});

test("a restore that brought the folders back without the file: the click writes it and restarts OpenCloud once", async () => {
  upAlways();
  const b = box(chart({ app_url: AWAY, extra_hosts: [own(NAME)] }), { opencloud: [NAME] });
  let restarts = 0;
  (b.ctx as { restartApp?: () => Promise<void> }).restartApp = async () => {
    expect(b.service()).toBe(SIGN_IN_SERVICE);
    restarts++;
  };
  await useAnywhere(b.ctx);
  expect(restarts).toBe(1);
  await useAnywhere(b.ctx);
  expect(restarts).toBe(1);
  expect(b.live.opencloud).toMatchObject({ app_url: AWAY, extra_hosts: [own(NAME)] });
});

const OTHER = "files.k7q2m9.relay.hexos.com";
const moved = (hosts: object[] = [own(NAME)]) => chart({ app_url: AWAY, extra_hosts: hosts });

test("the follower keeps the entry and the file when the note is missing or names an old address", async () => {
  upAlways();
  for (const state of [undefined, { url: `https://${OTHER}`, previousUrl: HOME }]) {
    const b = box(moved([LAN_ENTRY, own(NAME)]), { opencloud: [NAME] }, { state, service: SIGN_IN_SERVICE });
    await follow(b.ctx);
    await follow(b.ctx);
    expect(b.live.opencloud).toMatchObject({ app_url: AWAY, extra_hosts: [LAN_ENTRY, own(NAME)] });
    expect(b.service()).toBe(SIGN_IN_SERVICE);
  }
});

test("a follow never takes the file while another name still leads to the container", async () => {
  upAlways();
  const b = box(chart({ app_url: OWN, extra_hosts: [own(OTHER)] }), { opencloud: [NAME] }, { state: { url: AWAY, previousUrl: HOME }, service: SIGN_IN_SERVICE });
  await follow(b.ctx);
  expect(b.service()).toBe(SIGN_IN_SERVICE);
});

test("a restart that fails is tried again on the next click, and a box that can't restart says what to do", async () => {
  upAlways();
  const b = box(moved(), { opencloud: [NAME] });
  let restarts = 0;
  const ctx = b.ctx as { restartApp?: () => Promise<void> };
  ctx.restartApp = async () => {
    if (++restarts === 1) throw new Error("restart failed");
  };
  await expect(useAnywhere(b.ctx)).rejects.toThrow("restart failed");
  await useAnywhere(b.ctx);
  expect(restarts).toBe(2);
  expect(b.service()).toBe(SIGN_IN_SERVICE);

  const old = box(moved(), { opencloud: [NAME] });
  await expect(useAnywhere(old.ctx)).rejects.toThrow("Stop OpenCloud and start it again");
  expect(old.service()).toBe(SIGN_IN_SERVICE);
});

test("a step that fails takes back the note and the file it wrote", async () => {
  upAlways();
  const failing = box(chart(), { opencloud: [NAME] });
  (failing.ctx as unknown as { updateAppValues: () => Promise<boolean> }).updateAppValues = async () => {
    throw new Error("app.update failed");
  };
  await expect(useAnywhere(failing.ctx)).rejects.toThrow("app.update failed");
  expect([failing.state(), failing.service()]).toEqual([null, null]);

  const blocked = box(chart(), { opencloud: [NAME] });
  // A folder where the temporary file goes makes the write fail
  mkdirSync(join((blocked.ctx.mounts[1] as { localPath: string }).localPath, "idp.yaml.hexos-tmp"));
  await expect(useAnywhere(blocked.ctx)).rejects.toThrow("left as it was");
  expect(blocked.updates).toHaveLength(0);
  expect([blocked.state(), blocked.service()]).toEqual([null, null]);
});

test("going home without a note takes the entry and the file too", async () => {
  upAlways();
  const b = box(moved([LAN_ENTRY, own(NAME)]), { opencloud: [NAME] }, { service: SIGN_IN_SERVICE });
  await useHome(b.ctx);
  expect(b.live.opencloud).toMatchObject({ app_url: HOME, extra_hosts: [LAN_ENTRY] });
  expect(b.service()).toBeNull();
});

test("an owner's own entry for the name on another address gets no file", async () => {
  upAlways();
  const theirs = { hostname: NAME, ip_address: "10.0.0.7" };
  const b = box(chart({ extra_hosts: [theirs] }), { opencloud: [NAME] });
  await useAnywhere(b.ctx);
  expect(b.live.opencloud).toMatchObject({ app_url: AWAY, extra_hosts: [theirs] });
  expect(b.service()).toBeNull();
});

test("the file is there before the name, so no start finds the name with nothing behind it", async () => {
  upAlways();
  const b = box(chart(), { opencloud: [NAME] });
  const update = b.ctx.updateAppValues!;
  const seen: Array<string | null> = [];
  (b.ctx as { updateAppValues: typeof update }).updateAppValues = (change) => {
    seen.push(b.service());
    return update(change);
  };
  await useAnywhere(b.ctx);
  expect(seen).toEqual([SIGN_IN_SERVICE]);
});

test("a chart without host entries, a checked certificate and the owner's own idp.yaml keep today's behavior", async () => {
  upAlways();
  for (const [over, service] of [[{ extra_hosts: undefined }, undefined], [{ insecure: false }, undefined], [{}, "http:\n  addr: 0.0.0.0:9130\n"]] as const) {
    const b = box(chart(over), { opencloud: [NAME] }, { service });
    await useAnywhere(b.ctx);
    expect(b.live.opencloud).toMatchObject({ app_url: AWAY });
    expect(JSON.stringify(b.live)).not.toContain("127.0.0.1");
    expect(b.service()).toBe(service ?? null);
  }
});

test("an entry the owner made for the name stays, and only HexOS's own old name goes", () => {
  const theirs = { hostname: NAME, ip_address: "10.0.0.7" };
  expect(withOwnName([theirs], NAME, [])).toEqual([theirs]);
  expect(withOwnName([theirs], undefined, [NAME])).toEqual([theirs]);
  expect(withOwnName([own("old.example"), own("other.example")], NAME, ["old.example"])).toEqual([own("other.example"), own(NAME)]);
});

// ---- the script ----

test("T-C11: three hooks of their own; only the follower reruns on the address, and none rides on it", () => {
  const byId = new Map(opencloud.hooks.map((hook) => [hook.id, hook]));
  for (const id of ["use-anywhere-address", "anywhere-address", "use-home-address"]) {
    expect(byId.get(id)).toMatchObject({ events: ["userAction"], rerun: "converge", script: "opencloud/anywhere.ts" });
  }
  expect(byId.get("anywhere-address")?.rerunsOn).toEqual(["remote-address"]);
  expect(byId.get("use-anywhere-address")?.rerunsOn).toBeUndefined();
  expect(byId.get("use-home-address")?.rerunsOn).toBeUndefined();
  for (const hook of opencloud.hooks) expect((hook.requiresHooks as string[] | undefined) ?? []).not.toContain("anywhere-address");
});

test("one_address names the Web address question", () => {
  expect(opencloud.requirements.one_address).toBe("address");
  expect(opencloud.installation_questions.find((q) => q.key === "address")?.type).toBe("text");
});

test("existing Anywhere install opts in to local editing, follows the LAN IP, and restores the chart default", async () => {
  upAlways();
  const names = { opencloud: [NAME], "onlyoffice-document-server": [OFFICE_NAME] };
  const values = { opencloud: { app_url: AWAY, collaboration: { enabled: true, type: "onlyoffice", url: OFFICE_AWAY, wopi_src: "", jwt_secret: "original" } } };
  const b = box(values, names);
  await follow(b.ctx);
  expect(b.updates).toHaveLength(0);
  await useAnywhere(b.ctx);
  expect(b.live.opencloud).toMatchObject({ app_url: AWAY, collaboration: { url: OFFICE_AWAY, wopi_src: HOME, jwt_secret: "original" } });
  await useAnywhere(b.ctx);
  expect(b.updates).toHaveLength(1);
  Object.assign(b.ctx, { host: "10.0.0.6" });
  await follow(b.ctx);
  expect(b.state().editorCallback).toBe("https://10.0.0.6:30134");
  await useHome(b.ctx);
  expect(b.live.opencloud).toMatchObject({ collaboration: { wopi_src: "", jwt_secret: "original" } });
});

test("owner callback and external editor are preserved", async () => {
  upAlways();
  for (const [url, callback] of [[OFFICE_AWAY, "https://owner.example"], ["https://external.example", ""]]) {
    const b = box({ opencloud: { app_url: AWAY, collaboration: { enabled: true, type: "onlyoffice", url, wopi_src: callback } } },
      { opencloud: [NAME], "onlyoffice-document-server": [OFFICE_NAME] });
    await useAnywhere(b.ctx);
    expect(b.live.opencloud).toMatchObject({ collaboration: { url, wopi_src: callback } });
    expect(b.state().editorCallback).toBeUndefined();
  }
});

test("changing a managed callback by hand releases ownership without restarting either app", async () => {
  upAlways();
  const values = { opencloud: { app_url: AWAY, collaboration: { enabled: true, type: "onlyoffice", url: OFFICE_AWAY, wopi_src: "https://owner.example" } } };
  const b = box(values, { opencloud: [NAME], "onlyoffice-document-server": [OFFICE_NAME] }, {
    state: { url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, editorCallback: HOME },
  });
  await follow(b.ctx);
  expect(b.updates).toHaveLength(0);
  expect(b.state().editorCallback).toBeUndefined();
  await useHome(b.ctx);
  expect(b.live.opencloud).toMatchObject({ collaboration: { wopi_src: "https://owner.example" } });
});

test("a callback the chart stores with a trailing slash stays HexOS's", async () => {
  upAlways();
  const values = { opencloud: { app_url: AWAY, collaboration: { enabled: true, type: "onlyoffice", url: OFFICE_AWAY, wopi_src: `${HOME}/` } } };
  const b = box(values, { opencloud: [NAME], "onlyoffice-document-server": [OFFICE_NAME] }, {
    state: { url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, editorCallback: HOME },
  });
  await follow(b.ctx);
  expect(b.updates).toHaveLength(0);
  expect(b.state().editorCallback).toBe(HOME);
  await useHome(b.ctx);
  expect(b.live.opencloud).toMatchObject({ collaboration: { wopi_src: "" } });
});

test("Enable Anywhere that skips claims no callback", async () => {
  upAlways();
  const b = box({ opencloud: { app_url: "https://own.example", collaboration: { enabled: true, type: "onlyoffice", url: OFFICE_AWAY, wopi_src: "" } } },
    { opencloud: [NAME], "onlyoffice-document-server": [OFFICE_NAME] });
  await useAnywhere(b.ctx);
  expect(b.updates).toHaveLength(0);
  expect(b.state()).toBeNull();
});

test("a run that loses a race leaves the winner's note", async () => {
  upAlways();
  const values = { opencloud: { app_url: AWAY, collaboration: { enabled: true, type: "onlyoffice", url: OFFICE_AWAY, wopi_src: "" } } };
  const b = box(values, { opencloud: [NAME], "onlyoffice-document-server": [OFFICE_NAME] });
  const ctx = b.ctx as unknown as { getAppValues: () => Promise<unknown>; updateAppValues: (c: (v: Record<string, unknown>) => void) => Promise<boolean> };
  const read = ctx.getAppValues;
  const stale = await read();
  let reads = 0;
  ctx.getAppValues = async () => (reads++ === 0 ? structuredClone(stale) : read());
  const update = ctx.updateAppValues;
  ctx.updateAppValues = async (change) => {
    // Another run committed its callback and note while this one was between read and write
    const winner = { url: AWAY, previousUrl: HOME, officeUrl: OFFICE_AWAY, editorCallback: HOME };
    (b.live.opencloud as { collaboration: { wopi_src: string } }).collaboration.wopi_src = HOME;
    writeFileSync(join(b.ctx.mounts[0].localPath, "hexos/anywhere.json"), JSON.stringify(winner));
    return update(change);
  };
  await expect(useAnywhere(b.ctx)).rejects.toThrow("The editor settings changed");
  expect(b.state().editorCallback).toBe(HOME);
});

test("a run that fails before anything changed takes its note back", async () => {
  upAlways();
  const values = { opencloud: { app_url: AWAY, collaboration: { enabled: true, type: "onlyoffice", url: OFFICE_AWAY, wopi_src: "" } } };
  const b = box(values, { opencloud: [NAME], "onlyoffice-document-server": [OFFICE_NAME] });
  const ctx = b.ctx as unknown as { updateAppValues: () => Promise<boolean> };
  ctx.updateAppValues = async () => {
    throw new Error("middleware down");
  };
  await expect(useAnywhere(b.ctx)).rejects.toThrow("middleware down");
  expect(b.state()).toBeNull();
});
