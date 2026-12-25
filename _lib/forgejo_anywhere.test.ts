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

function box(url: string, names: string[], note?: string) {
  const dir = mkdtempSync(join(tmpdir(), "forgejo-"));
  dirs.push(dir);
  const notePath = join(dir, "hexos/anywhere.json");
  if (note) {
    mkdirSync(join(dir, "hexos"));
    writeFileSync(notePath, JSON.stringify({ url: note }));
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
    note: () => (existsSync(notePath) ? (JSON.parse(readFileSync(notePath, "utf-8")) as { url: string }).url : null),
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

test("an address the owner typed is never written over", async () => {
  for (const step of [useAnywhere, useHome, follow]) {
    for (const [names, note] of [[[NAME], undefined], [[], undefined], [[NAME], AWAY]] as const) {
      const b = box(OWN, [...names], note);
      await step(b.ctx);
      expect([b.url(), b.updates()]).toEqual([OWN, 0]);
    }
  }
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

test("a failed update puts the note back, and keeps it when the address did land", async () => {
  const b = box(HOME, [NAME]);
  b.raw.updateAppValues = async () => {
    throw new Error("app.update failed");
  };
  await expect(useAnywhere(b.ctx)).rejects.toThrow("app.update failed");
  expect(b.note()).toBeNull();

  const landed = box(HOME, [NAME]);
  landed.raw.updateAppValues = async (change) => {
    change(landed.live);
    throw new Error("lost the connection");
  };
  await expect(useAnywhere(landed.ctx)).rejects.toThrow("lost the connection");
  expect(landed.note()).toBe(AWAY);
});

test("an address that changed while the step ran is left alone", async () => {
  const b = box(HOME, [NAME]);
  const update = b.raw.updateAppValues;
  b.raw.updateAppValues = async (change) => {
    b.live.forgejo.root_url = OWN;
    return update(change);
  };
  await expect(useAnywhere(b.ctx)).rejects.toThrow("changed while this ran");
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
