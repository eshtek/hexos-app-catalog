import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterInstall } from "../jellyfin/jellyfin_hook";
import type { HookContext } from "./hook_context";

// Pre-configure Jellyfin run from the app's card, where no sign-in comes with the run. A Jellyfin
// HexOS set up at install already has the owner's chosen sign-in as its administrator and HexOS's
// own API key, so the run uses that key and asks nothing. When it does ask, a refused password
// and an account that isn't an administrator each say so. A wizard an earlier run stopped partway
// through (Jellyfin 12.4 answers 403 to a second POST /Startup/User) is finished with that account.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ADMIN = { username: "owner", password: "the-right-password" };

interface Setup {
  /** Rows for Jellyfin's database; none means the app has no config mount the hook can read. */
  rows?: string[];
  wizardDone?: boolean;
  /** The first user already has a password, from a wizard an earlier run didn't finish. */
  firstUserHasPassword?: boolean;
  /** What the owner types when asked, once per question. */
  answers?: Array<{ username: string; password: string }>;
  /** Accounts Jellyfin takes that are not administrators. */
  members?: Array<{ username: string; password: string }>;
  signIn?: { username: string; password: string };
  /** A Jellyfin the owner already had, which a collection brought in. */
  kept?: boolean;
}

function jellyfin(setup: Setup) {
  const mounts = [] as Array<{ hostPath: string; containerPath: string; localPath: string }>;
  if (setup.rows) {
    const config = mkdtempSync(join(tmpdir(), "jellyfin-card-admin-"));
    mkdirSync(join(config, "data"));
    const db = new Database(join(config, "data/jellyfin.db"));
    db.run("CREATE TABLE ApiKeys (Name TEXT, AccessToken TEXT, DateCreated TEXT)");
    db.run("CREATE TABLE Devices (UserId TEXT, AccessToken TEXT, DeviceId TEXT, IsActive INT, DateLastActivity TEXT)");
    db.run("CREATE TABLE Permissions (UserId TEXT, Kind INT, Value INT)");
    for (const row of setup.rows) db.run(row);
    db.close();
    mounts.push({ hostPath: "/mnt/a/jellyfin/config", containerPath: "/config", localPath: config });
  }

  let wizardDone = setup.wizardDone ?? true;
  const seen = { asked: [] as string[], libraryTokens: [] as string[], wizardCompletedWith: [] as string[] };
  const answers = [...(setup.answers ?? [])];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    const token = new Headers(init?.headers).get("Authorization")?.match(/Token="([^"]*)"/)?.[1];
    if (url.pathname === "/System/Info/Public") return Response.json({ StartupWizardCompleted: wizardDone });
    if (url.pathname === "/Startup/User" && method === "GET") return new Response(null, { status: wizardDone ? 401 : 200 });
    if (url.pathname === "/Startup/User") {
      if (wizardDone) return new Response(null, { status: 401 });
      return new Response(null, { status: setup.firstUserHasPassword ? 403 : 204 });
    }
    if (url.pathname === "/Startup/Complete") {
      if (wizardDone && token !== "admin-session") return new Response(null, { status: 401 });
      wizardDone = true;
      seen.wizardCompletedWith.push(token ?? "");
      return new Response(null, { status: 204 });
    }
    if (url.pathname.startsWith("/Startup/")) return new Response(null, { status: 204 });
    if (url.pathname === "/Users/AuthenticateByName") {
      const { Username, Pw } = JSON.parse(String(init?.body)) as { Username: string; Pw: string };
      if (Username === ADMIN.username && Pw === ADMIN.password) {
        return Response.json({ AccessToken: "admin-session", User: { Id: "u1", Policy: { IsAdministrator: true } } });
      }
      if (setup.members?.some((m) => m.username === Username && m.password === Pw)) {
        return Response.json({ AccessToken: "member-session", User: { Id: "u2", Policy: { IsAdministrator: false } } });
      }
      return new Response("Invalid username or password entered.", { status: 401 });
    }
    const admin = token === "admin-session" || token === "hexos-key";
    if (url.pathname === "/Users" && method === "GET") {
      return admin ? Response.json([{ Id: "u1", Name: ADMIN.username }]) : new Response(null, { status: 401 });
    }
    if (url.pathname === "/Library/VirtualFolders" && method === "GET") {
      if (token) seen.libraryTokens.push(token);
      return admin ? Response.json([]) : new Response(null, { status: 401 });
    }
    if (url.pathname.startsWith("/Auth/Keys")) return Response.json({ Items: [{ AppName: "HexOS" }] });
    if (url.pathname.startsWith("/System/Configuration")) return Response.json({});
    return Response.json({});
  }) as typeof fetch;

  const ctx = {
    resourceId: "jellyfin",
    catalogAppId: "jellyfin",
    baseUrl: "http://jellyfin.test",
    event: "action",
    inputs: {},
    ...(setup.signIn ? { signIn: setup.signIn } : {}),
    ...(setup.kept ? { keptApps: ["jellyfin"], existingSignIns: {} } : {}),
    mounts,
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    updateCheckpointMessage: async () => {},
    skipCheckpoint: async () => {},
    awaitCheckpointRetry: async () => "skip",
    askForInputs: async (_inputs: unknown, prompt?: { title?: string; description?: string }) => {
      seen.asked.push(prompt?.description ?? "");
      const answer = answers.shift();
      if (!answer) throw Object.assign(new Error("skipped"), { name: "HookInputsUnanswered" });
      return answer;
    },
    getInstalledAppUrl: async () => null,
    log: () => {},
    sleep: async () => {},
    skip: (message: string) => {
      throw new Error(message);
    },
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
  return { ctx, seen };
}

test("a Jellyfin HexOS set up is set up again with HexOS's own API key, and nobody is asked", async () => {
  const { ctx, seen } = jellyfin({
    rows: ["INSERT INTO ApiKeys VALUES ('HexOS', 'hexos-key', '2026-12-10')"],
  });
  await afterInstall(ctx);
  expect(seen.asked).toEqual([]);
  expect(seen.libraryTokens.every((token) => token === "hexos-key")).toBe(true);
});

test("a key Jellyfin no longer takes is passed over, and the question says whose sign-in it is", async () => {
  const { ctx, seen } = jellyfin({
    rows: ["INSERT INTO ApiKeys VALUES ('HexOS', 'revoked-key', '2026-12-10')"],
    answers: [ADMIN],
  });
  await afterInstall(ctx);
  expect(seen.asked).toHaveLength(1);
  expect(seen.asked[0]).toContain("use the sign-in you chose then. HexOS made that account Jellyfin's administrator.");
  expect(seen.libraryTokens.every((token) => token === "admin-session")).toBe(true);
});

test("another app's API key is not used: the owner is asked", async () => {
  const { ctx, seen } = jellyfin({
    rows: ["INSERT INTO ApiKeys VALUES ('Other app', 'hexos-key', '2026-12-10')"],
    answers: [ADMIN],
  });
  await afterInstall(ctx);
  expect(seen.asked).toHaveLength(1);
  expect(seen.libraryTokens.every((token) => token === "admin-session")).toBe(true);
});

test("a Jellyfin the owner already had is never changed with HexOS's key", async () => {
  const { ctx, seen } = jellyfin({
    rows: ["INSERT INTO ApiKeys VALUES ('HexOS', 'hexos-key', '2026-12-10')"],
    answers: [ADMIN],
    kept: true,
  });
  await afterInstall(ctx);
  expect(seen.asked).toHaveLength(1);
  expect(seen.libraryTokens.every((token) => token === "admin-session")).toBe(true);
});

test("a question left unanswered says no sign-in was entered", async () => {
  const { ctx, seen } = jellyfin({});
  await expect(afterInstall(ctx)).rejects.toThrow("No sign-in was entered, so HexOS left Jellyfin as it is.");
  expect(seen.asked).toHaveLength(1);
});

test("a wrong password says Jellyfin refused it", async () => {
  const { ctx, seen } = jellyfin({ answers: [{ username: "owner", password: "a-guess" }] });
  await expect(afterInstall(ctx)).rejects.toThrow("Jellyfin refused that username and password.");
  expect(seen.asked).toHaveLength(1);
});

test("an account that isn't an administrator says so", async () => {
  const kid = { username: "kid", password: "kid-password" };
  const { ctx } = jellyfin({ answers: [kid], members: [kid] });
  await expect(afterInstall(ctx)).rejects.toThrow("That Jellyfin account isn't an administrator.");
});

test("a wrong password for the administrator the chosen account needs says Jellyfin refused it", async () => {
  const { ctx } = jellyfin({
    signIn: { username: "newowner", password: "a-new-password" },
    answers: [{ username: "owner", password: "a-guess" }],
  });
  await expect(afterInstall(ctx)).rejects.toThrow("Jellyfin refused that username and password.");
});

test("a wizard an earlier run stopped partway through is finished with the account it set", async () => {
  const { ctx, seen } = jellyfin({ rows: [], wizardDone: false, firstUserHasPassword: true, signIn: ADMIN });
  await afterInstall(ctx);
  expect(seen.wizardCompletedWith).toEqual(["admin-session"]);
});

test("a wizard an earlier run stopped partway through, with another password, says Jellyfin already has an administrator", async () => {
  const { ctx, seen } = jellyfin({
    wizardDone: false,
    firstUserHasPassword: true,
    signIn: { username: "owner", password: "another-password" },
  });
  await expect(afterInstall(ctx)).rejects.toThrow("Jellyfin already has an administrator");
  expect(seen.wizardCompletedWith).toEqual([]);
});
