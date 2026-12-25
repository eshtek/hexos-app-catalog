import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import forgejo from "../forgejo.json";
import { follow, useAnywhere, useHome } from "../forgejo/anywhere";
import type { HookContext } from "./hook_context";

// Forgejo at an https address drops sign-in at its http home address, so HexOS moves it only on the
// owner's click, follows only what was moved, and never writes over an address the owner typed.

const HOME = "http://192.168.1.20:30142";
const NAME = "forgejo.k7q2m9.example.com";
const RENAMED = "git.k7q2m9.example.com";
const AWAY = `https://${NAME}`;
const OWN = "https://git.owner-domain.example";
const LAN_ENVS = [{ name: "FORGEJO__server__SSH_DOMAIN", value: "192.168.1.20" }];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function box(url: string, names: string[], ...note: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "forgejo-"));
  dirs.push(dir);
  const notePath = join(dir, "hexos/anywhere.json");
  if (note.length) {
    mkdirSync(join(dir, "hexos"));
    writeFileSync(notePath, JSON.stringify({ urls: note }));
  }
  const live = { forgejo: { root_url: url, additional_envs: structuredClone(LAN_ENVS) } };
  const remote = { names };
  const said: string[] = [];
  let updates = 0;
  const ctx = {
    baseUrl: HOME,
    mounts: [{ hostPath: "/mnt/apps/forgejo/data", containerPath: "/var/lib/gitea", localPath: dir }],
    registerCheckpoints: async () => {},
    emitCheckpoint: async (_id: string, message?: string) => void said.push(message ?? ""),
    skipCheckpoint: async (_id: string, message?: string) => void said.push(message ?? ""),
    fail: (message: string) => {
      throw new Error(message);
    },
    readRemoteAddresses: async () => ({ names: remote.names }),
    getAppValues: async () => structuredClone(live) as Record<string, unknown>,
    updateAppValues: async (change: (values: Record<string, unknown>) => void) => {
      change(live);
      updates++;
      return true;
    },
  };
  return {
    ctx: ctx as unknown as HookContext,
    raw: ctx,
    dir,
    live,
    remote,
    said,
    url: () => live.forgejo.root_url,
    updates: () => updates,
    note: () => (existsSync(notePath) ? (JSON.parse(readFileSync(notePath, "utf-8")) as { urls: string[] }).urls.join(" ") : null),
  };
}

test("turning Anywhere on moves nothing: only the click does, and the way home puts it back", async () => {
  const b = box(`${HOME}/`, [NAME]);
  await follow(b.ctx);
  expect([b.url(), b.note(), b.updates()]).toEqual([`${HOME}/`, null, 0]);

  await useAnywhere(b.ctx);
  expect([b.url(), b.note()]).toEqual([AWAY, AWAY]);
  await useAnywhere(b.ctx);
  await follow(b.ctx);
  expect(b.updates()).toBe(1);

  await useHome(b.ctx);
  expect([b.url(), b.note()]).toEqual([HOME, null]);
  await follow(b.ctx);
  expect(b.url()).toBe(HOME);
  // Cookies stay protected and the owner's settings stay as they are all the way
  expect(b.live.forgejo.additional_envs).toEqual(LAN_ENVS);
});

test("a moved Forgejo follows a rename, and goes home when Anywhere is off", async () => {
  const b = box(AWAY, [RENAMED], AWAY);
  await follow(b.ctx);
  expect([b.url(), b.note()]).toEqual([`https://${RENAMED}`, `https://${RENAMED}`]);
  b.remote.names = [];
  await follow(b.ctx);
  expect([b.url(), b.note()]).toEqual([HOME, null]);
});

test("without the note, the settings show Forgejo was moved", async () => {
  const b = box(AWAY, [NAME]);
  await follow(b.ctx);
  expect([b.note(), b.updates()]).toEqual([AWAY, 0]);

  const home = box(AWAY, [NAME]);
  await useHome(home.ctx);
  expect(home.url()).toBe(HOME);
});

test("an old note doesn't move or lose a Forgejo at its current Anywhere address", async () => {
  const b = box(AWAY, [NAME], `https://${RENAMED}`);
  await follow(b.ctx);
  expect([b.url(), b.note(), b.updates()]).toEqual([AWAY, AWAY, 0]);
});

test("an address the owner typed is never written over, unless they click the way home", async () => {
  for (const step of [useAnywhere, follow]) {
    for (const [names, note] of [[[NAME], []], [[], []], [[NAME], [AWAY]]] as const) {
      const b = box(OWN, [...names], ...note);
      await step(b.ctx);
      expect([b.url(), b.updates()]).toEqual([OWN, 0]);
    }
  }
});

test("the way home leaves an https address HexOS doesn't know, and names it", async () => {
  // The note is gone and so is the name: a restored data folder, then Anywhere off
  for (const url of [AWAY, "https://10.0.0.8:8443"]) {
    const b = box(url, []);
    await follow(b.ctx);
    expect(b.url()).toBe(url);
    await useHome(b.ctx);
    expect([b.url(), b.note()]).toEqual([HOME, null]);
    expect(b.said.at(-1)).toContain(url);
  }
  // Plain http with a name isn't an address the click left Forgejo at
  const http = box("http://git.lan:3000", []);
  await useHome(http.ctx);
  expect([http.url(), http.updates()]).toEqual(["http://git.lan:3000", 0]);
});

test("a way home that fails doesn't claim the owner's address", async () => {
  const b = box(OWN, []);
  const update = b.raw.updateAppValues;
  b.raw.updateAppValues = async () => {
    throw new Error("app.update failed");
  };
  await expect(useHome(b.ctx)).rejects.toThrow("app.update failed");
  expect(b.note()).toBeNull();
  b.raw.updateAppValues = update;
  b.remote.names = [NAME];
  await follow(b.ctx);
  expect(b.url()).toBe(OWN);
});

test("the way home brings a server's old address up to date", async () => {
  const b = box("http://192.168.1.99:30142", [NAME]);
  await useHome(b.ctx);
  expect([b.url(), b.note()]).toEqual([HOME, null]);
  await useHome(b.ctx);
  expect(b.updates()).toBe(1);
});

test("a home address from before the server's address changed still counts as home", async () => {
  const b = box("http://192.168.1.99:30142/", [NAME]);
  await useAnywhere(b.ctx);
  expect(b.url()).toBe(AWAY);
});

test("the click without an Anywhere address, or with a name that isn't a hostname, says what to do", async () => {
  for (const names of [[], ["forgejo.example.com,https://evil.example"]]) {
    const b = box(HOME, names);
    await useAnywhere(b.ctx);
    expect([b.url(), b.note()]).toEqual([HOME, null]);
    expect(b.said.join(" ")).toContain("Turn on HexOS Anywhere");
  }
});

/** Runs `step` until the server stops at its update, before or after the change lands. */
async function stopAtUpdate(b: ReturnType<typeof box>, step: typeof follow, landed: boolean) {
  const update = b.raw.updateAppValues;
  await new Promise<void>((stopped) => {
    b.raw.updateAppValues = async (change) => {
      if (landed) await update(change);
      stopped();
      return new Promise<boolean>(() => {});
    };
    void step(b.ctx);
  });
  b.raw.updateAppValues = update;
}

test("a stop during a rename, before or after it lands, leaves Forgejo followed", async () => {
  for (const landed of [false, true]) {
    const b = box(AWAY, [RENAMED], AWAY);
    await stopAtUpdate(b, follow, landed);
    expect(b.note()).toBe(`https://${RENAMED} ${AWAY}`);
    b.remote.names = ["third.k7q2m9.example.com"];
    await follow(b.ctx);
    expect([b.url(), b.note()]).toEqual(["https://third.k7q2m9.example.com", "https://third.k7q2m9.example.com"]);
  }
});

test("an update that lands after its run stopped, and after another run, is still followed", async () => {
  // From home, with a run in between that finds Forgejo at home
  const click = box(HOME, [NAME]);
  await stopAtUpdate(click, useAnywhere, false);
  await follow(click.ctx);
  click.live.forgejo.root_url = AWAY;
  click.remote.names = [];
  await follow(click.ctx);
  expect(click.url()).toBe(HOME);

  // From one name to the next, twice, with no note to start with
  const b = box(AWAY, [RENAMED, NAME]);
  await stopAtUpdate(b, follow, false);
  b.remote.names = ["third.k7q2m9.example.com"];
  await stopAtUpdate(b, follow, false);
  expect(b.note()?.split(" ").sort()).toEqual([AWAY, `https://${RENAMED}`, "https://third.k7q2m9.example.com"].sort());
});

test("a stop on the way home, before or after it lands, still ends at home", async () => {
  for (const landed of [false, true]) {
    const b = box(AWAY, [], AWAY);
    await stopAtUpdate(b, follow, landed);
    await follow(b.ctx);
    expect(b.url()).toBe(HOME);
  }
});

test("an update that landed without an answer is still followed", async () => {
  for (const [from, to] of [[HOME, AWAY], [`https://${RENAMED}`, AWAY]] as const) {
    const b = box(from, [NAME], ...(from === HOME ? [] : [from]));
    const { updateAppValues, getAppValues } = b.raw;
    b.raw.updateAppValues = async (change) => {
      await updateAppValues(change);
      b.raw.getAppValues = async () => {
        throw new Error("no connection");
      };
      throw new Error("lost the connection");
    };
    await expect(useAnywhere(b.ctx)).rejects.toThrow("lost the connection");
    expect(b.url()).toBe(to);
    Object.assign(b.raw, { updateAppValues, getAppValues });
    b.remote.names = [];
    await follow(b.ctx);
    expect(b.url()).toBe(HOME);
  }
});

test("a click that failed leaves Forgejo at home until the owner clicks again", async () => {
  const b = box(HOME, [NAME]);
  const update = b.raw.updateAppValues;
  b.raw.updateAppValues = async () => {
    throw new Error("app.update failed");
  };
  await expect(useAnywhere(b.ctx)).rejects.toThrow("app.update failed");
  b.raw.updateAppValues = update;
  await follow(b.ctx);
  expect([b.url(), b.updates()]).toEqual([HOME, 0]);
  await useAnywhere(b.ctx);
  expect(b.url()).toBe(AWAY);
});

test("Anywhere going off or renamed during the click is caught, once", async () => {
  for (const [names, end] of [[[], HOME], [[RENAMED], `https://${RENAMED}`]] as const) {
    const b = box(HOME, [NAME]);
    const update = b.raw.updateAppValues;
    b.raw.updateAppValues = async (change) => {
      b.remote.names = [...names];
      return update(change);
    };
    await useAnywhere(b.ctx);
    expect([b.url(), b.note(), b.updates()]).toEqual([end, end === HOME ? null : end, 2]);
    expect(b.said.at(-1)).toContain(end);
  }

  // Names that keep changing don't keep it running
  const b = box(HOME, [NAME]);
  let reads = 0;
  b.raw.readRemoteAddresses = async () => ({ names: [`n${++reads}.k7q2m9.example.com`] });
  await useAnywhere(b.ctx);
  expect(b.updates()).toBe(2);
});

test("the owner's own https address with an IP isn't home", async () => {
  for (const step of [useAnywhere, follow]) {
    const b = box("https://10.0.0.8:8443", [NAME]);
    await step(b.ctx);
    expect([b.url(), b.updates()]).toEqual(["https://10.0.0.8:8443", 0]);
  }
});

test("an address that changed while the step ran is left alone", async () => {
  const b = box(HOME, [NAME]);
  const update = b.raw.updateAppValues;
  b.raw.updateAppValues = async (change) => {
    b.live.forgejo.root_url = OWN;
    return update(change);
  };
  await expect(useAnywhere(b.ctx)).rejects.toThrow("changed while this ran");
  expect(b.url()).toBe(OWN);
  b.raw.updateAppValues = update;
  await follow(b.ctx);
  expect([b.url(), b.note()]).toEqual([OWN, null]);
});

test("a note that can't be saved stops the step before Forgejo changes", async () => {
  const b = box(HOME, [NAME]);
  writeFileSync(join(b.dir, "hexos"), "not a folder");
  await expect(useAnywhere(b.ctx)).rejects.toThrow("left as it was");
  expect(b.updates()).toBe(0);
});

test("the data folder is found by its place on the server when its path inside the app isn't known", async () => {
  const b = box(HOME, [NAME]);
  b.raw.mounts[0]!.containerPath = "";
  await useAnywhere(b.ctx);
  expect([b.url(), b.note()]).toEqual([AWAY, AWAY]);
});

test("a box without the newer methods says so", async () => {
  const b = box(HOME, [NAME]);
  (b.raw as { updateAppValues?: unknown }).updateAppValues = undefined;
  await expect(useAnywhere(b.ctx)).rejects.toThrow("needs an update");
  expect(b.url()).toBe(HOME);
});

type Hook = { id: string; rerunsOn?: string[]; entrypoint?: string; summary?: string };
const hooks = forgejo.hooks as Hook[];

test("only the follower reruns on the address, and the click says home sign-in stops", () => {
  expect(hooks.filter((hook) => hook.rerunsOn).map((hook) => [hook.id, hook.entrypoint])).toEqual([["anywhere-address", "follow"]]);
  expect(hooks.find((hook) => hook.entrypoint === "useAnywhere")?.summary).toContain("Sign-in at the home address then stops working");
});

test("the address is a setting an update keeps, home at first, and nothing turns the Secure cookie off", () => {
  expect(forgejo.app_values.forgejo.root_url).toBe("$QUESTION(address)");
  expect(forgejo.installation_questions.find((question) => question.key === "address")?.default).toBe("http://$SERVER_LAN_IP:$PORT(30142)");
  expect(forgejo.requirements.one_address).toBe("address");
  expect(JSON.stringify(forgejo)).not.toContain("COOKIE_SECURE");
});

test("a names change while the click is still running doesn't lose the note", async () => {
  const b = box(HOME, [NAME]);
  const update = b.raw.updateAppValues;
  b.raw.updateAppValues = async (change) => {
    b.raw.updateAppValues = update;
    await follow(b.ctx);
    return update(change);
  };
  await useAnywhere(b.ctx);
  expect([b.url(), b.note()]).toEqual([AWAY, AWAY]);

  b.remote.names = [];
  await follow(b.ctx);
  expect([b.url(), b.note()]).toEqual([HOME, null]);
});
