import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { WidgetContext, WidgetQueryResult } from "./widget_context";

// On a box whose app config predates the pool mounts, the HexOS container can't see an app's own
// dataset, so these four widgets read their credential out of the app's container through Docker.

type Files = Record<string, Uint8Array | string>;
interface Seen {
  docker: string[];
  headers: Headers[];
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restore();
  setSystemTime();
});

const header = (name: string, size: number, type: string) => {
  const block = new Uint8Array(512);
  const put = (text: string, at: number) => block.set(new TextEncoder().encode(text), at);
  put(name, 0);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124);
  put(type, 156);
  return block;
};
const padded = (bytes: Uint8Array) => {
  const body = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
  body.set(bytes);
  return body;
};
const tar = (...blocks: Uint8Array[]) => {
  const all = new Uint8Array(blocks.reduce((sum, block) => sum + block.length, 0) + 1024);
  let at = 0;
  for (const block of blocks) {
    all.set(block, at);
    at += block.length;
  }
  return all;
};
const bytesOf = (content: Uint8Array | string) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;
const tarOf = (name: string, content: Uint8Array | string) => {
  const bytes = bytesOf(content);
  return tar(header(name, bytes.length, "0"), padded(bytes));
};

/** Docker's archive endpoint holding `files` in the app's container, and the app answering everything else. */
function box(
  app: string,
  files: Files,
  appResponse: (url: URL, headers: Headers, signal?: AbortSignal | null) => Response | Promise<Response>,
): Seen {
  const seen: Seen = { docker: [], headers: [] };
  const archive = (requested: URL) => {
    expect(requested.pathname).toBe(`/containers/ix-${app}-${app}-1/archive`);
    const path = requested.searchParams.get("path") ?? "";
    seen.docker.push(path);
    const content = files[path];
    return content === undefined ? null : tarOf(path.split("/").pop() ?? "", content);
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit & { unix?: string }) => {
    const url = new URL(String(input));
    if (url.hostname !== "docker") {
      const headers = new Headers(init?.headers);
      seen.headers.push(headers);
      return appResponse(url, headers, init?.signal);
    }
    expect(init?.unix).toBe("/var/run/docker.sock");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const body = archive(url);
    return body ? new Response(body) : new Response("", { status: 404 });
  }) as typeof fetch;
  dockerOverHttp((options) => {
    expect(options.socketPath).toBe("/var/run/docker.sock");
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const body = archive(new URL(String(options.path), "http://docker"));
    return body ? answer(200, Readable.from([Buffer.from(body)])) : answer(404, Readable.from([]));
  });
  return seen;
}

const answer = (statusCode: number, body: Readable) => Object.assign(body, { statusCode });

/** Docker's socket as node:http reaches it. `respond` throwing stands for a socket that isn't there. */
function dockerOverHttp(respond: (options: http.RequestOptions) => Readable) {
  const get = (options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => {
    const request = new EventEmitter();
    queueMicrotask(() => {
      try {
        callback(respond(options) as http.IncomingMessage);
      } catch (error) {
        request.emit("error", error);
      }
    });
    return request as http.ClientRequest;
  };
  spyOn(http, "get").mockImplementation(get as unknown as typeof http.get);
}

const scratch = () => mkdtempSync(join(tmpdir(), "media-widget-test-"));
const NOT_MOUNTED = () => join(tmpdir(), "media-widget-not-mounted");

function context(app: string, localPath: string | null, containerPath: string | null = "/config"): WidgetContext {
  const mounts = localPath === null ? [] : [{ hostPath: `/mnt/tank/${app}/config`, containerPath, localPath }];
  return { appId: app, host: "10.0.0.2", port: 8000, mounts, log: () => {} } as unknown as WidgetContext;
}

describe.each([
  {
    app: "plex",
    file: "/config/Library/Application Support/Plex Media Server/Preferences.xml",
    content: '<?xml version="1.0"?><Preferences PlexOnlineToken="plex-token" />',
    reason: "Sign in to Plex to see your library here",
    token: (seen: Seen) => seen.headers[0]?.get("X-Plex-Token"),
    expected: "plex-token",
    answer: () => Response.json({ MediaContainer: {} }),
    load: () => import("../plex/widget_now_playing"),
  },
  {
    app: "tautulli",
    file: "/config/config.ini",
    content: '[General]\napi_key = "tautulli-key"\npms_identifier = abc\n',
    reason: "Tautulli is still starting up",
    token: (seen: Seen) => (seen.headers.length ? "tautulli-key" : null),
    expected: "tautulli-key",
    answer: () => Response.json({ response: { result: "success", data: {} } }),
    load: () => import("../tautulli/widget_overview"),
  },
])("$app, whose credential is in a text file", ({ app, file, content, reason, token, expected, answer, load }) => {
  const onTheDataset = (localFile: string) => {
    const dir = scratch();
    mkdirSync(join(dir, ...localFile.split("/").slice(2, -1)), { recursive: true });
    writeFileSync(join(dir, ...localFile.split("/").slice(2)), content);
    return dir;
  };

  test("with the path missing from the container, it comes through Docker", async () => {
    const { run } = await load();
    const seen = box(app, { [file]: content }, answer);
    const result = await run(context(app, NOT_MOUNTED()));
    expect(result.needsSetup).toBeUndefined();
    expect(seen.docker).toEqual([file]);
    expect(token(seen)).toBe(expected);
  });

  test("an empty folder in the dataset's place reads the same", async () => {
    const { run } = await load();
    const seen = box(app, { [file]: content }, answer);
    expect((await run(context(app, scratch()))).needsSetup).toBeUndefined();
    expect(seen.docker).toEqual([file]);
  });

  test("a chart's config mount, whose container path the catalog isn't told, is /config", async () => {
    const { run } = await load();
    box(app, { [file]: content }, answer);
    expect((await run(context(app, NOT_MOUNTED(), null))).needsSetup).toBeUndefined();
  });

  test("with no mounts known, Docker still has the app's /config", async () => {
    const { run } = await load();
    box(app, { [file]: content }, answer);
    expect((await run(context(app, null))).needsSetup).toBeUndefined();
  });

  test("a file the mount gives is never asked of Docker", async () => {
    const { run } = await load();
    const seen = box(app, { [file]: "the wrong file" }, answer);
    expect((await run(context(app, onTheDataset(file)))).needsSetup).toBeUndefined();
    expect(seen.docker).toEqual([]);
    expect(token(seen)).toBe(expected);
  });

  test("a file Docker doesn't have yet asks for setup, as before", async () => {
    const { run } = await load();
    box(app, {}, answer);
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
  });

  test("an error from Docker is never read as the file", async () => {
    const { run } = await load();
    globalThis.fetch = (async (_input: RequestInfo | URL) =>
      new Response(tarOf("file", content), { status: 500 })) as typeof fetch;
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
  });

  test("a box with no socket yet asks for setup, and doesn't fail the card", async () => {
    const { run } = await load();
    globalThis.fetch = (async (_input: RequestInfo | URL): Promise<Response> => {
      throw new Error("no such socket");
    }) as typeof fetch;
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
  });

  test("a pax header ahead of the file is skipped", async () => {
    const { untar } = await load();
    const pax = padded(new TextEncoder().encode("27 mtime=1761900000.000000\n"));
    const bytes = new TextEncoder().encode(content);
    expect(untar(tar(header("pax", 27, "x"), pax, header("file", bytes.length, "0"), padded(bytes)))).toBe(content);
  });
});

interface Widget {
  run(ctx: WidgetContext): Promise<WidgetQueryResult>;
  tarFile(head: Uint8Array): { start: number; size: number } | null;
}

let imports = 0;
/** A fresh copy of the script: each holds its own token between refreshes, as a box's does. */
const fresh = async (script: string): Promise<Widget> =>
  (await import(`${import.meta.dir}/../${script}?fresh=${++imports}`)) as Widget;

/** The live database's files as a running app holds them: its rows still in the write-ahead log. */
function liveDatabase(schema: string[]): { main: Uint8Array; wal: Uint8Array } {
  const path = join(scratch(), "live.db");
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA wal_autocheckpoint = 0");
  for (const statement of schema) db.run(statement);
  const files = { main: new Uint8Array(readFileSync(path)), wal: new Uint8Array(readFileSync(`${path}-wal`)) };
  db.close();
  return files;
}

/** The same database with everything written back, as an idle app leaves it. */
function checkpointedDatabase(schema: string[]): Uint8Array {
  const path = join(scratch(), "idle.db");
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  for (const statement of schema) db.run(statement);
  db.close();
  return new Uint8Array(readFileSync(path));
}

describe.each([
  {
    app: "jellyfin",
    script: "jellyfin/widget_now_playing.ts",
    file: "/config/data/jellyfin.db",
    localFile: "data/jellyfin.db",
    prefix: "hexos-jellyfin-",
    reason: "Sign in to Jellyfin as an administrator to see what's playing here",
    token: (seen: Seen, at = 0) => seen.headers[at]?.get("Authorization")?.match(/Token="(.*)"/)?.[1],
    schema: (token: string) => [
      "CREATE TABLE ApiKeys (Name TEXT, AccessToken TEXT, DateCreated TEXT)",
      "CREATE TABLE Devices (AccessToken TEXT, UserId TEXT, DeviceId TEXT, IsActive INT, DateLastActivity TEXT)",
      "CREATE TABLE Permissions (UserId TEXT, Kind INT, Value INT)",
      `INSERT INTO ApiKeys VALUES ('HexOS', '${token}', '2026-01-01')`,
    ],
    empty: [
      "CREATE TABLE ApiKeys (Name TEXT, AccessToken TEXT, DateCreated TEXT)",
      "CREATE TABLE Devices (AccessToken TEXT, UserId TEXT, DeviceId TEXT, IsActive INT, DateLastActivity TEXT)",
      "CREATE TABLE Permissions (UserId TEXT, Kind INT, Value INT)",
    ],
  },
  {
    app: "emby",
    script: "emby/widget_now_playing.ts",
    file: "/config/data/authentication.db",
    localFile: "data/authentication.db",
    prefix: "hexos-emby-",
    reason: "Sign in to Emby as an administrator to see what's playing here",
    token: (seen: Seen, at = 0) => seen.headers[at]?.get("X-Emby-Token"),
    schema: (token: string) => [
      "CREATE TABLE Tokens_2 (AccessToken TEXT, DeviceId INT, UserId TEXT, IsActive INT, DateLastActivityInt INT)",
      "CREATE TABLE Devices2 (Id INT, ReportedDeviceId TEXT)",
      `INSERT INTO Tokens_2 VALUES ('${token}', 1, '', 1, 1)`,
    ],
    empty: [
      "CREATE TABLE Tokens_2 (AccessToken TEXT, DeviceId INT, UserId TEXT, IsActive INT, DateLastActivityInt INT)",
      "CREATE TABLE Devices2 (Id INT, ReportedDeviceId TEXT)",
    ],
  },
])("$app, whose credential is in a database", ({ app, script, file, localFile, prefix, reason, token, schema, empty }) => {
  const sessions = () => Response.json([]);
  const WAL = `${file}-wal`;
  const onTheDataset = (statements: string[]) => {
    const dir = scratch();
    mkdirSync(join(dir, "data"));
    const db = new Database(join(dir, localFile));
    for (const statement of statements) db.run(statement);
    db.close();
    return dir;
  };

  test("with the path missing from the container, it comes through Docker", async () => {
    const { run } = await fresh(script);
    const seen = box(app, { [file]: checkpointedDatabase(schema("idle-token")) }, sessions);
    expect((await run(context(app, NOT_MOUNTED()))).needsSetup).toBeUndefined();
    expect(token(seen)).toBe("idle-token");
  });

  test("an empty folder in the dataset's place reads the same", async () => {
    const { run } = await fresh(script);
    const seen = box(app, { [file]: checkpointedDatabase(schema("idle-token")) }, sessions);
    expect((await run(context(app, scratch()))).needsSetup).toBeUndefined();
    expect(token(seen)).toBe("idle-token");
  });

  test("a chart's config mount, whose container path the catalog isn't told, is /config", async () => {
    const { run } = await fresh(script);
    const seen = box(app, { [file]: checkpointedDatabase(schema("idle-token")) }, sessions);
    await run(context(app, NOT_MOUNTED(), null));
    expect(token(seen)).toBe("idle-token");
  });

  test("with no mounts known, Docker still has the app's /config", async () => {
    const { run } = await fresh(script);
    const seen = box(app, { [file]: checkpointedDatabase(schema("idle-token")) }, sessions);
    await run(context(app, null));
    expect(token(seen)).toBe("idle-token");
  });

  test("a row still in the write-ahead log is found, as a running app holds it", async () => {
    const { run } = await fresh(script);
    const { main, wal } = liveDatabase(schema("recent-token"));
    const seen = box(app, { [file]: main, [WAL]: wal }, sessions);
    expect((await run(context(app, NOT_MOUNTED()))).needsSetup).toBeUndefined();
    expect(token(seen)).toBe("recent-token");
  });

  test("an empty write-ahead log, as an idle app leaves one, changes nothing", async () => {
    const { run } = await fresh(script);
    const seen = box(app, { [file]: checkpointedDatabase(schema("idle-token")), [WAL]: new Uint8Array() }, sessions);
    expect((await run(context(app, NOT_MOUNTED()))).needsSetup).toBeUndefined();
    expect(token(seen)).toBe("idle-token");
  });

  test("a database the mount gives is never asked of Docker", async () => {
    const { run } = await fresh(script);
    const seen = box(app, {}, sessions);
    await run(context(app, onTheDataset(schema("mounted-token"))));
    expect(seen.docker).toEqual([]);
    expect(token(seen)).toBe("mounted-token");
  });

  test("the token is kept, so a refresh every five seconds copies the database once", async () => {
    const { run } = await fresh(script);
    const seen = box(app, { [file]: checkpointedDatabase(schema("idle-token")) }, sessions);
    await run(context(app, NOT_MOUNTED()));
    const copies = seen.docker.length;
    await run(context(app, NOT_MOUNTED()));
    await run(context(app, NOT_MOUNTED()));
    expect(seen.docker.length).toBe(copies);
    expect(token(seen, 2)).toBe("idle-token");
  });

  test("a database with no token yet asks for setup, and isn't copied again for a minute", async () => {
    const { run } = await fresh(script);
    setSystemTime(new Date("2026-10-31T12:00:00Z"));
    const seen = box(app, { [file]: checkpointedDatabase([...empty]) }, sessions);
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
    const copies = seen.docker.length;
    setSystemTime(new Date("2026-10-31T12:00:59Z"));
    await run(context(app, NOT_MOUNTED()));
    expect(seen.docker.length).toBe(copies);
    setSystemTime(new Date("2026-10-31T12:01:00Z"));
    await run(context(app, NOT_MOUNTED()));
    expect(seen.docker.length).toBeGreaterThan(copies);
  });

  test("a token the app refuses is dropped, and the next copy finds the new one", async () => {
    const { run } = await fresh(script);
    setSystemTime(new Date("2026-10-31T12:00:00Z"));
    box(app, { [file]: checkpointedDatabase(schema("idle-token")) }, sessions);
    await run(context(app, NOT_MOUNTED()));
    setSystemTime(new Date("2026-10-31T13:00:00Z"));
    box(app, { [file]: checkpointedDatabase(schema("idle-token")) }, () => new Response("", { status: 401 }));
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
    const seen = box(app, { [file]: checkpointedDatabase(schema("new-token")) }, sessions);
    expect((await run(context(app, NOT_MOUNTED()))).needsSetup).toBeUndefined();
    expect(token(seen)).toBe("new-token");
  });

  test("a token still refused after a new copy isn't copied again every five seconds", async () => {
    const { run } = await fresh(script);
    setSystemTime(new Date("2026-10-31T12:00:00Z"));
    const seen = box(app, { [file]: checkpointedDatabase(schema("idle-token")) }, () => new Response("", { status: 401 }));
    await run(context(app, NOT_MOUNTED()));
    const copies = seen.docker.length;
    setSystemTime(new Date("2026-10-31T12:00:05Z"));
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
    expect(seen.docker.length).toBe(copies);
  });

  test("an unreadable copy asks for setup, and doesn't fail the card", async () => {
    const { run } = await fresh(script);
    box(app, { [file]: "not a database" }, sessions);
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
  });

  test("a copy cut off part way asks for setup, and doesn't fail the card", async () => {
    const { run } = await fresh(script);
    dockerOverHttp(() => {
      async function* cutOff() {
        yield Buffer.alloc(1024);
        throw new Error("The operation timed out");
      }
      return answer(200, Readable.from(cutOff()));
    });
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
  });

  test("a copy that never finishes gives up inside the widget's 10 s, and reads as no token", async () => {
    const { run } = await fresh(script);
    const shortly = AbortSignal.timeout.bind(AbortSignal);
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => shortly(20));
    dockerOverHttp(() => answer(200, new Readable({ read() {} })));
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
    expect(timeout.mock.calls[0]?.[0]).toBeLessThan(10_000);
  });

  test("an error from Docker is never read as the database", async () => {
    const { run } = await fresh(script);
    const database = tarOf("file", checkpointedDatabase(schema("idle-token")));
    dockerOverHttp(() => answer(500, Readable.from([Buffer.from(database)])));
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
  });

  test("a box with no socket yet asks for setup, and doesn't fail the card", async () => {
    const { run } = await fresh(script);
    dockerOverHttp(() => {
      throw new Error("no such socket");
    });
    expect(await run(context(app, NOT_MOUNTED()))).toEqual({ needsSetup: true, reason });
  });

  test("no copy of the database is left behind, whichever way it ends", async () => {
    const left = () => readdirSync(tmpdir()).filter((name) => name.startsWith(prefix));
    const before = left();
    const found = await fresh(script);
    box(app, { [file]: checkpointedDatabase(schema("idle-token")) }, sessions);
    await found.run(context(app, NOT_MOUNTED()));
    const unreadable = await fresh(script);
    box(app, { [file]: "not a database" }, sessions);
    await unreadable.run(context(app, NOT_MOUNTED()));
    expect(left()).toEqual(before);
  });

  test("a pax header ahead of the file is skipped, and a tar with no file has none", async () => {
    const { tarFile } = await fresh(script);
    const pax = padded(new TextEncoder().encode("27 mtime=1761900000.000000\n"));
    const withPax = tar(header("pax", 27, "x"), pax, header("file", 9, "0"), padded(new TextEncoder().encode("the bytes")));
    expect(tarFile(withPax)).toEqual({ start: 1536, size: 9 });
    expect(tarFile(new Uint8Array(1024))).toBeNull();
  });
});

// Emby shows a token every stream only when it's an administrator's: anyone else's sees just their
// own. Emby's API reference lists the server's devices to an administrator alone (an API key acts
// as one), while its configuration is open to any signed-in user, so the card reads sessions only
// with a token that just listed the devices.
describe("emby, whose card reads sessions as an administrator", () => {
  const script = "emby/widget_now_playing.ts";
  const FILE = "/config/data/authentication.db";
  const REASON = "Sign in to Emby as an administrator to see what's playing here";
  const STREAM = [{ UserName: "sam", DeviceName: "Living room", NowPlayingItem: { Id: "1", Name: "Coco" } }];
  const DEVICES = "/emby/Devices";
  const SESSIONS = "/emby/Sessions";

  /** Sign-ins of other users, each a token and when it was last used. */
  const signIns = (...rows: Array<[token: string, lastUsed: number]>) => [
    "CREATE TABLE Tokens_2 (AccessToken TEXT, DeviceId INT, UserId TEXT, IsActive INT, DateLastActivityInt INT)",
    "CREATE TABLE Devices2 (Id INT, ReportedDeviceId TEXT)",
    ...rows.map(([token, lastUsed], i) => `INSERT INTO Tokens_2 VALUES ('${token}', ${i + 1}, 'user-${token}', 1, ${lastUsed})`),
  ];

  interface Emby {
    admins: Set<string>;
    /** False while Emby can't answer, as while it starts. */
    answering: boolean;
    /** An Emby from before /Devices, which answers it with a 404 for any sign-in it doesn't refuse. */
    noDevices?: boolean;
    asked: Array<{ path: string; token: string | null }>;
    /** Awaited before each answer about the devices, to hold one back. */
    gate?: (signal?: AbortSignal | null) => Promise<void>;
    answer: (url: URL, headers: Headers, signal?: AbortSignal | null) => Promise<Response>;
  }

  /** An Emby whose `admins` list its devices and see the one stream; anyone else reads its configuration, and sees none of theirs. */
  function emby(...admins: string[]): Emby {
    const app: Emby = {
      admins: new Set(admins),
      answering: true,
      asked: [],
      answer: async (url, headers, signal) => {
        const token = headers.get("X-Emby-Token");
        app.asked.push({ path: url.pathname, token });
        if (url.pathname === DEVICES) await app.gate?.(signal);
        if (!app.answering) return new Response("", { status: 503 });
        const admin = app.admins.has(token ?? "");
        if (url.pathname === DEVICES && app.noDevices) return new Response("", { status: token === "signed-out" ? 401 : 404 });
        if (url.pathname === DEVICES) return admin ? Response.json({ Items: [] }) : new Response("", { status: 403 });
        if (url.pathname === "/emby/System/Configuration") return Response.json({ ServerName: "emby" });
        if (url.pathname === SESSIONS) return Response.json(admin ? STREAM : []);
        return new Response("", { status: 404 });
      },
    };
    return app;
  }

  const asked = (app: Emby, path: string) => app.asked.filter((request) => request.path === path).map((request) => request.token);
  const streams = (result: WidgetQueryResult) => {
    const field = result.fields?.streams;
    return field?.type === "stat" ? field.value : undefined;
  };

  const START = new Date("2026-10-31T12:00:00Z").getTime();
  const at = (ms: number) => setSystemTime(new Date(START + ms));
  const aborted = (signal?: AbortSignal | null) =>
    new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));

  const datasetWith = (statements: string[]) => {
    const dir = scratch();
    mkdirSync(join(dir, "data"));
    const db = new Database(join(dir, "data/authentication.db"));
    for (const statement of statements) db.run(statement);
    db.close();
    return dir;
  };

  describe.each([
    {
      place: "copied through Docker",
      open: (statements: string[], app: Emby) => {
        const seen = box("emby", { [FILE]: checkpointedDatabase(statements) }, app.answer);
        return { seen, ctx: context("emby", NOT_MOUNTED()) };
      },
    },
    {
      place: "on the dataset",
      open: (statements: string[], app: Emby) => {
        const seen = box("emby", {}, app.answer);
        return { seen, ctx: context("emby", datasetWith(statements)) };
      },
    },
  ])("with the database $place", ({ open }) => {
    test("a newer sign-in that isn't an administrator's is passed over for an older one that is", async () => {
      const { run } = await fresh(script);
      const app = emby("owner");
      const { ctx } = open(signIns(["member", 200], ["owner", 100]), app);
      const result = await run(ctx);
      expect(streams(result)).toBe("1");
      expect(asked(app, DEVICES)).toEqual(["member", "owner"]);
      expect(asked(app, SESSIONS)).toEqual(["owner"]);
    });

    test("with no administrator's sign-in, the card asks for one and reads no sessions", async () => {
      const { run } = await fresh(script);
      const app = emby();
      const { ctx } = open(signIns(["member", 200], ["guest", 100]), app);
      expect(await run(ctx)).toEqual({ needsSetup: true, reason: REASON });
      expect(asked(app, SESSIONS)).toEqual([]);
    });

    test("only the five sign-ins used last are tried, so a refresh stays inside the widget's time", async () => {
      const { run } = await fresh(script);
      const app = emby("owner");
      const members = [1, 2, 3, 4, 5].map((n): [string, number] => [`member-${n}`, 200 - n]);
      const { ctx } = open(signIns(...members, ["owner", 100]), app);
      expect(await run(ctx)).toEqual({ needsSetup: true, reason: REASON });
      expect(asked(app, DEVICES)).toHaveLength(5);
    });

    test("every sign-in is asked about at once, so slow answers cost one wait, not five", async () => {
      const { run } = await fresh(script);
      const app = emby("owner");
      const members = [1, 2, 3, 4].map((n): [string, number] => [`member-${n}`, 200 - n]);
      const { ctx } = open(signIns(...members, ["owner", 100]), app);
      // Emby answers none until all five are asked: one at a time, the first would wait out its time
      let arrived = 0;
      let allAsked!: () => void;
      const everyone = new Promise<void>((resolve) => (allAsked = resolve));
      app.gate = async (signal) => {
        if (++arrived === 5) allAsked();
        await Promise.race([everyone, aborted(signal)]);
      };
      expect(streams(await run(ctx))).toBe("1");
    });

    test("a refresh between checks asks Emby nothing about the sign-in, for five minutes", async () => {
      const { run } = await fresh(script);
      at(0);
      const app = emby("owner");
      const { ctx } = open(signIns(["member", 200], ["owner", 100]), app);
      await run(ctx);
      app.asked.length = 0;
      for (const later of [5_000, 60_000, 299_000]) {
        at(later);
        expect(streams(await run(ctx))).toBe("1");
      }
      expect(asked(app, DEVICES)).toEqual([]);
      at(300_000);
      expect(streams(await run(ctx))).toBe("1");
      expect(asked(app, DEVICES)).toEqual(["owner"]);
    });

    test("an Emby from before /Devices reads as the card did before, with HexOS's setup sign-in", async () => {
      const { run } = await fresh(script);
      at(0);
      const app = emby("setup");
      app.noDevices = true;
      const { ctx } = open([...signIns(["member", 200], ["setup", 100]), "INSERT INTO Devices2 VALUES (2, 'hexos-emby-setup')"], app);
      expect(streams(await run(ctx))).toBe("1");
      expect(asked(app, SESSIONS)).toEqual(["setup"]);
      app.asked.length = 0;
      at(5_000);
      expect(streams(await run(ctx))).toBe("1");
      expect(asked(app, DEVICES)).toEqual([]);
      // Checked again once five minutes are up, then left for another five
      at(300_000);
      expect(streams(await run(ctx))).toBe("1");
      at(305_000);
      expect(streams(await run(ctx))).toBe("1");
      expect(asked(app, DEVICES)).toEqual(["setup"]);
    });

    test("on an Emby from before /Devices, a sign-in it refuses is never the one read with", async () => {
      const { run } = await fresh(script);
      const app = emby("member");
      app.noDevices = true;
      const { ctx } = open([...signIns(["signed-out", 300], ["member", 200]), "INSERT INTO Devices2 VALUES (1, 'hexos-emby-setup')"], app);
      expect(streams(await run(ctx))).toBe("1");
      expect(asked(app, SESSIONS)).toEqual(["member"]);
    });

    test("a five-minute check Emby doesn't answer keeps the sign-in, and asks again at the next refresh", async () => {
      const { run } = await fresh(script);
      at(0);
      const app = emby("owner");
      const { ctx } = open(signIns(["member", 200], ["owner", 100]), app);
      expect(streams(await run(ctx))).toBe("1");
      app.asked.length = 0;
      at(300_000);
      app.gate = () => Promise.reject(new Error("timed out"));
      expect(streams(await run(ctx))).toBe("1");
      app.gate = undefined;
      at(305_000);
      expect(streams(await run(ctx))).toBe("1");
      expect(asked(app, DEVICES)).toEqual(["owner", "owner"]);
    });

    test("an Emby that doesn't answer is never read as having no administrator", async () => {
      const { run } = await fresh(script);
      setSystemTime(new Date("2026-10-31T12:00:00Z"));
      const app = emby("owner");
      app.answering = false;
      const { ctx } = open(signIns(["member", 200], ["owner", 100]), app);
      await expect(run(ctx)).rejects.toThrow();
      // Five seconds on, inside the minute before another copy, Emby is up
      setSystemTime(new Date("2026-10-31T12:00:05Z"));
      app.answering = true;
      expect(streams(await run(ctx))).toBe("1");
    });
  });

  test("a kept sign-in that stops being an administrator's is replaced, and never read for the card", async () => {
    const { run } = await fresh(script);
    setSystemTime(new Date("2026-10-31T12:00:00Z"));
    const app = emby("owner");
    box("emby", { [FILE]: checkpointedDatabase(signIns(["member", 200], ["owner", 100])) }, app.answer);
    expect(streams(await run(context("emby", NOT_MOUNTED())))).toBe("1");

    // The owner hands the server to a partner, and is no longer an administrator
    setSystemTime(new Date("2026-10-31T13:00:00Z"));
    app.admins = new Set(["partner"]);
    app.asked.length = 0;
    const seen = box("emby", { [FILE]: checkpointedDatabase(signIns(["member", 300], ["partner", 250], ["owner", 100])) }, app.answer);
    expect(await run(context("emby", NOT_MOUNTED()))).toEqual({ needsSetup: true, reason: REASON });
    // Only the administrator's token was kept from the first copy, so only it is asked about
    expect(asked(app, DEVICES)).toEqual(["owner"]);
    expect(seen.docker).toEqual([]);
    expect(streams(await run(context("emby", NOT_MOUNTED())))).toBe("1");
    expect(seen.docker).toContain(FILE);
    expect(asked(app, SESSIONS)).toEqual(["partner"]);
  });

  test("on the dataset, a sign-in that stops being an administrator's is passed over at the next check", async () => {
    const { run } = await fresh(script);
    at(0);
    const app = emby("owner");
    const ctx = context("emby", datasetWith(signIns(["member", 300], ["partner", 250], ["owner", 100])));
    box("emby", {}, app.answer);
    expect(streams(await run(ctx))).toBe("1");
    app.admins = new Set(["partner"]);
    app.asked.length = 0;
    at(300_000);
    expect(streams(await run(ctx))).toBe("1");
    expect(asked(app, SESSIONS)).toEqual(["partner"]);
  });

  test("the checks share what's left of the refresh after a slow copy, so it ends inside the widget's 10 s", async () => {
    const { run } = await fresh(script);
    at(0);
    const app = emby("owner");
    const database = checkpointedDatabase(signIns(["member", 200], ["owner", 100]));
    box("emby", { [FILE]: database }, app.answer);
    // The copy takes eight and a half seconds
    dockerOverHttp((options) => {
      at(8_500);
      return String(options.path).endsWith(encodeURIComponent(FILE))
        ? answer(200, Readable.from([Buffer.from(tarOf("authentication.db", database))]))
        : answer(404, Readable.from([]));
    });
    const timeouts: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      timeouts.push(ms);
      return timeout(ms);
    });
    expect(streams(await run(context("emby", NOT_MOUNTED())))).toBe("1");
    // The copy's own, then one the checks share, ending nine seconds into the refresh
    expect(timeouts).toHaveLength(2);
    expect(timeouts[1]).toBeLessThanOrEqual(500);
  });

  test("a sign-in Emby refuses between checks is dropped at once, and the next copy finds another", async () => {
    const { run } = await fresh(script);
    at(0);
    const owner = emby("owner");
    box("emby", { [FILE]: checkpointedDatabase(signIns(["owner", 100])) }, owner.answer);
    expect(streams(await run(context("emby", NOT_MOUNTED())))).toBe("1");
    // The owner signs out on that device, and Emby refuses its token
    at(5_000);
    box("emby", { [FILE]: checkpointedDatabase(signIns(["owner", 100])) }, () => new Response("", { status: 401 }));
    expect(await run(context("emby", NOT_MOUNTED()))).toEqual({ needsSetup: true, reason: REASON });
    at(65_000);
    const partner = emby("partner");
    box("emby", { [FILE]: checkpointedDatabase(signIns(["partner", 300])) }, partner.answer);
    expect(streams(await run(context("emby", NOT_MOUNTED())))).toBe("1");
    expect(asked(partner, SESSIONS)).toEqual(["partner"]);
  });

  test("on the dataset, sign-ins with no administrator among them aren't asked about again for a minute", async () => {
    const { run } = await fresh(script);
    at(0);
    const app = emby();
    const ctx = context("emby", datasetWith(signIns(["member", 200], ["guest", 100])));
    box("emby", {}, app.answer);
    expect(await run(ctx)).toEqual({ needsSetup: true, reason: REASON });
    expect(asked(app, DEVICES)).toHaveLength(2);
    at(59_000);
    expect(await run(ctx)).toEqual({ needsSetup: true, reason: REASON });
    expect(asked(app, DEVICES)).toHaveLength(2);
    at(60_000);
    await run(ctx);
    expect(asked(app, DEVICES)).toHaveLength(4);
  });

  test("on the dataset, the administrator's sign-in is kept when five newer ones push it out of those asked about", async () => {
    const { run } = await fresh(script);
    at(0);
    const app = emby("owner");
    const dir = datasetWith(signIns(["member", 200], ["owner", 100]));
    box("emby", {}, app.answer);
    expect(streams(await run(context("emby", dir)))).toBe("1");
    const db = new Database(join(dir, "data/authentication.db"));
    for (const n of [1, 2, 3, 4, 5]) db.run(`INSERT INTO Tokens_2 VALUES ('guest-${n}', ${10 + n}, 'user-guest-${n}', 1, ${300 + n})`);
    db.close();
    app.asked.length = 0;
    at(5_000);
    expect(streams(await run(context("emby", dir)))).toBe("1");
    expect(asked(app, DEVICES)).toEqual([]);
    at(300_000);
    expect(streams(await run(context("emby", dir)))).toBe("1");
    expect(asked(app, DEVICES)).toEqual(["owner"]);
  });

  test("on the dataset, a kept sign-in that's signed out is dropped at once", async () => {
    const { run } = await fresh(script);
    at(0);
    const app = emby("owner", "partner");
    const dir = datasetWith(signIns(["owner", 200], ["partner", 100]));
    box("emby", {}, app.answer);
    expect(streams(await run(context("emby", dir)))).toBe("1");
    const db = new Database(join(dir, "data/authentication.db"));
    db.run("UPDATE Tokens_2 SET IsActive = 0 WHERE AccessToken = 'owner'");
    db.close();
    app.admins.delete("owner");
    app.asked.length = 0;
    at(5_000);
    expect(streams(await run(context("emby", dir)))).toBe("1");
    expect(asked(app, SESSIONS)).toEqual(["partner"]);
  });

  test("on the dataset, a new sign-in is asked about at once, so signing in shows the streams", async () => {
    const { run } = await fresh(script);
    at(0);
    const app = emby("owner");
    const dir = datasetWith(signIns(["member", 200]));
    box("emby", {}, app.answer);
    expect(await run(context("emby", dir))).toEqual({ needsSetup: true, reason: REASON });
    const db = new Database(join(dir, "data/authentication.db"));
    db.run("INSERT INTO Tokens_2 VALUES ('owner', 9, 'user-owner', 1, 300)");
    db.close();
    at(5_000);
    expect(streams(await run(context("emby", dir)))).toBe("1");
  });
});

describe.each([
  { place: "on the dataset", docker: false },
  { place: "copied through Docker", docker: true },
])("jellyfin's signed-in administrators, with the database $place", ({ docker }) => {
  const script = "jellyfin/widget_now_playing.ts";
  const REASON = "Sign in to Jellyfin as an administrator to see what's playing here";
  // The columns Jellyfin 12.4 has; Jellyfin never sets IsActive, so a real sign-in carries 0
  const SCHEMA = [
    "CREATE TABLE ApiKeys (Id INTEGER PRIMARY KEY, DateCreated TEXT, DateLastActivity TEXT, Name TEXT, AccessToken TEXT)",
    "CREATE TABLE Devices (Id INTEGER PRIMARY KEY, UserId TEXT, AccessToken TEXT, DeviceId TEXT, IsActive INTEGER, DateLastActivity TEXT)",
    "CREATE TABLE Permissions (Id INTEGER PRIMARY KEY, Kind INTEGER, UserId TEXT, Value INTEGER)",
  ];
  const admin = (user: string) => `INSERT INTO Permissions (Kind, UserId, Value) VALUES (0, '${user}', 1)`;
  const member = (user: string) => `INSERT INTO Permissions (Kind, UserId, Value) VALUES (0, '${user}', 0)`;
  const disabled = (user: string) => `INSERT INTO Permissions (Kind, UserId, Value) VALUES (2, '${user}', 1)`;
  const signIn = (user: string, token: string, at: string, device = `device-${token}`) =>
    `INSERT INTO Devices (UserId, AccessToken, DeviceId, IsActive, DateLastActivity) VALUES ('${user}', '${token}', '${device}', 0, '${at}')`;
  const key = (name: string, token: string, at: string) =>
    `INSERT INTO ApiKeys (DateCreated, Name, AccessToken) VALUES ('${at}', '${name}', '${token}')`;

  /** One refresh of a box whose Jellyfin holds `rows`, and the token the card read sessions with. */
  async function refresh(rows: string[]): Promise<{ result: WidgetQueryResult; token: string | undefined }> {
    const { run } = await fresh(script);
    const statements = [...SCHEMA, ...rows];
    let ctx: WidgetContext;
    let seen: Seen;
    if (docker) {
      seen = box("jellyfin", { "/config/data/jellyfin.db": checkpointedDatabase(statements) }, () => Response.json([]));
      ctx = context("jellyfin", NOT_MOUNTED());
    } else {
      const dir = scratch();
      mkdirSync(join(dir, "data"));
      const db = new Database(join(dir, "data/jellyfin.db"));
      for (const statement of statements) db.run(statement);
      db.close();
      seen = box("jellyfin", {}, () => Response.json([]));
      ctx = context("jellyfin", dir);
    }
    const result = await run(ctx);
    return { result, token: seen.headers[0]?.get("Authorization")?.match(/Token="(.*)"/)?.[1] };
  }

  test("an administrator's sign-in reads sessions with no API key, IsActive 0 as Jellyfin leaves it", async () => {
    const { result, token } = await refresh([admin("owner"), signIn("owner", "owner-web", "2026-11-12T18:00:00Z")]);
    expect(result.needsSetup).toBeUndefined();
    expect(token).toBe("owner-web");
  });

  test("a sign-in that isn't an administrator's is never used, and Jellyfin is asked nothing", async () => {
    const { result, token } = await refresh([member("kid"), signIn("kid", "kid-tv", "2026-11-12T19:00:00Z")]);
    expect(result).toEqual({ needsSetup: true, reason: REASON });
    expect(token).toBeUndefined();
  });

  test("a newer member's sign-in is passed over for an older administrator's", async () => {
    const { token } = await refresh([
      member("kid"),
      signIn("kid", "kid-tv", "2026-11-12T20:00:00Z"),
      admin("owner"),
      signIn("owner", "owner-web", "2026-11-10T08:00:00Z"),
    ]);
    expect(token).toBe("owner-web");
  });

  test("a disabled administrator's sign-in is passed over, and alone asks for a sign-in", async () => {
    const off = [admin("old"), disabled("old"), signIn("old", "old-web", "2026-11-12T20:00:00Z")];
    expect((await refresh([...off, admin("owner"), signIn("owner", "owner-web", "2026-11-01T00:00:00Z")])).token).toBe("owner-web");
    expect((await refresh(off)).result).toEqual({ needsSetup: true, reason: REASON });
  });

  test("a sign-in with no token is skipped", async () => {
    const { token } = await refresh([
      admin("owner"),
      signIn("owner", "", "2026-11-12T20:00:00Z"),
      signIn("owner", "owner-web", "2026-11-01T00:00:00Z"),
    ]);
    expect(token).toBe("owner-web");
  });

  test("HexOS's key, then any key, then HexOS's setup sign-in, then the newest administrator's sign-in", async () => {
    const rows = [
      admin("owner"),
      signIn("owner", "owner-old", "2026-11-01T00:00:00Z"),
      signIn("owner", "owner-new", "2026-11-12T00:00:00Z"),
    ];
    expect((await refresh(rows)).token).toBe("owner-new");
    rows.push(signIn("owner", "owner-setup", "2026-10-01T00:00:00Z", "hexos-jellyfin-setup"));
    expect((await refresh(rows)).token).toBe("owner-setup");
    rows.push(key("ThirdParty", "other-key", "2026-11-12T00:00:00Z"));
    expect((await refresh(rows)).token).toBe("other-key");
    rows.push(key("HexOS", "hexos-key", "2026-10-09T00:00:00Z"));
    expect((await refresh(rows)).token).toBe("hexos-key");
  });
});

describe("jellyfin on the host's network, where it answers on 8096 and not on the port HexOS knows", () => {
  const REFUSED = "Unable to connect";
  const SOCKET_GONE = () => {
    throw new Error("no such socket");
  };
  const playing = [{ UserName: "sam", NowPlayingItem: { Id: "film", Name: "Heat", ImageTags: { Primary: "tag" } } }];
  const OUR_ID = "0f3a5c7e9b1d4f6080a2c4e6f8091b3d";
  /** The app's id file, which Jellyfin starts with a byte order mark. */
  const ID_FILE = `\uFEFF${OUR_ID}`;
  const INFO = "/System/Info/Public";
  const ours = { [INFO]: () => Response.json({ Id: OUR_ID }) };
  const sessions = { ...ours, "/Sessions": () => Response.json(playing) };
  const SCHEMA = [
    "CREATE TABLE ApiKeys (Name TEXT, AccessToken TEXT, DateCreated TEXT)",
    "INSERT INTO ApiKeys VALUES ('HexOS', 'the-key', '2026-01-01')",
  ];

  /** Docker's answer about one container. Running is also true while Docker keeps restarting it, as Docker reports it. */
  const container = (status: string, network: string) => () =>
    answer(200, Readable.from([JSON.stringify({
      State: { Status: status, Running: status !== "exited" },
      HostConfig: { NetworkMode: network },
    })]));

  /** One refresh of a card given port 30013, with `answers` by port and path. A port with none refuses the connection. */
  async function refresh(
    answers: Record<string, Record<string, () => Response>>,
    docker: () => Readable,
    idFile: string | null = ID_FILE,
  ) {
    const { run } = await fresh("jellyfin/widget_now_playing.ts");
    const dir = scratch();
    mkdirSync(join(dir, "data"));
    const db = new Database(join(dir, "data/jellyfin.db"));
    for (const statement of SCHEMA) db.run(statement);
    db.close();
    if (idFile !== null) writeFileSync(join(dir, "data/device.txt"), idFile);
    const asked: string[] = [];
    box("jellyfin", {}, (url, headers) => {
      const withKey = headers.get("Authorization")?.includes("the-key") ? " with the key" : "";
      asked.push(`${url.port}${url.pathname}${withKey}`);
      const port = answers[url.port];
      if (!port) throw new Error(REFUSED);
      return port[url.pathname]?.() ?? new Response("", { status: 404 });
    });
    dockerOverHttp((options) => {
      asked.push(`docker ${options.path}`);
      return String(options.path).endsWith("/json") ? docker() : answer(404, Readable.from([]));
    });
    const result = run({ ...context("jellyfin", dir), port: 30013 });
    return { result, asked };
  }
  const INSPECT = "docker /containers/ix-jellyfin-jellyfin-1/json";

  test("the card shows what's playing, artwork included, once Docker says the app is on the host's network", async () => {
    const art = () => new Response("art", { headers: { "content-type": "image/jpeg" } });
    const { result, asked } = await refresh(
      { 8096: { ...sessions, "/Items/film/Images/Primary": art } },
      container("running", "host"),
    );
    expect((await result).fields?.sessions).toMatchObject({
      entries: [{ title: "Heat", image: expect.stringContaining("data:image/jpeg") }],
    });
    expect(asked).toEqual([
      "30013/Sessions with the key",
      INSPECT,
      `8096${INFO}`,
      "8096/Sessions with the key",
      "8096/Items/film/Images/Primary with the key",
    ]);
  });

  test.each([
    ["the app is stopped", container("exited", "host")],
    ["the app can't start and Docker keeps restarting it", container("restarting", "host")],
    ["the app isn't on the host's network", container("running", "ix-jellyfin_default")],
    ["Docker knows no such container", () => answer(404, Readable.from([JSON.stringify({ message: "No such container" })]))],
    ["Docker doesn't answer", SOCKET_GONE],
  ])("another Jellyfin on 8096 gets no request when %s, and the card fails as before", async (_what, docker) => {
    const { result, asked } = await refresh({ 8096: sessions }, docker);
    await expect(result).rejects.toThrow(REFUSED);
    expect(asked).toEqual(["30013/Sessions with the key", INSPECT]);
  });

  const noAnswer = () => {
    throw new Error(REFUSED);
  };
  test.each([
    ["it gives another server's id", () => Response.json({ Id: "another-server" }), ID_FILE],
    ["it gives no id", () => Response.json({}), ID_FILE],
    ["its info page isn't Jellyfin's", () => new Response("<html>"), ID_FILE],
    ["its info page doesn't answer", noAnswer, ID_FILE],
    ["the app's own data has no id", () => Response.json({ Id: null }), null],
    ["the app's own id file is empty", () => Response.json({ Id: "" }), ""],
  ])("a server on 8096 never gets the key when %s, though Docker says ours is running", async (_what, info, idFile) => {
    const { result, asked } = await refresh({ 8096: { ...sessions, [INFO]: info } }, container("running", "host"), idFile);
    await expect(result).rejects.toThrow(REFUSED);
    expect(asked.filter((request) => request.includes("with the key"))).toEqual(["30013/Sessions with the key"]);
  });

  test("the app's own id is read through Docker when its dataset can't be seen", async () => {
    const { run } = await fresh("jellyfin/widget_now_playing.ts");
    const files: Files = { "jellyfin.db": checkpointedDatabase(SCHEMA), "device.txt": ID_FILE };
    box("jellyfin", {}, (url) => {
      if (url.port !== "8096") throw new Error(REFUSED);
      return url.pathname === INFO ? ours[INFO]() : Response.json(playing);
    });
    dockerOverHttp((options) => {
      const url = new URL(String(options.path), "http://docker");
      if (url.pathname.endsWith("/json")) return container("running", "host")();
      const name = url.searchParams.get("path")?.replace("/config/data/", "") ?? "";
      const content = files[name];
      return content ? answer(200, Readable.from([Buffer.from(tarOf(name, content))])) : answer(404, Readable.from([]));
    });
    const result = await run({ ...context("jellyfin", NOT_MOUNTED()), port: 30013 });
    expect(result.fields?.streams).toMatchObject({ value: "1" });
  });

  test("a Jellyfin that answers on its own port is asked nothing more, whatever it answers", async () => {
    const onHost = container("running", "host");
    const normal = await refresh({ 30013: { "/Sessions": () => Response.json([]) }, 8096: sessions }, onHost);
    expect((await normal.result).fields?.streams).toMatchObject({ value: "0" });
    expect(normal.asked).toEqual(["30013/Sessions with the key"]);
    const failing = await refresh({ 30013: { "/Sessions": () => new Response("", { status: 500 }) }, 8096: sessions }, onHost);
    await expect(failing.result).rejects.toThrow("Jellyfin sessions query failed (500)");
    expect(failing.asked).toEqual(["30013/Sessions with the key"]);
  });

  test("a key Jellyfin refuses on 8096 asks for a sign-in", async () => {
    const refused = { ...ours, "/Sessions": () => new Response("", { status: 401 }) };
    const { result } = await refresh({ 8096: refused }, container("running", "host"));
    expect((await result).needsSetup).toBe(true);
  });

  /** The waits a refresh asks for, in order. */
  function waits(): number[] {
    const asked: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      asked.push(ms);
      return timeout(ms);
    });
    return asked;
  }

  test("a first port that never answers leaves two seconds for Docker and 8096, inside the widget's 10 s", async () => {
    setSystemTime(0);
    const asked = waits();
    const silent = () => {
      setSystemTime(7000);
      throw new Error("The operation timed out");
    };
    const { result } = await refresh({ 30013: { "/Sessions": silent }, 8096: sessions }, container("running", "host"));
    expect((await result).fields?.streams).toMatchObject({ value: "1" });
    expect(asked).toEqual([7000, 2000]);
  });

  test("after a slow copy of the database the first port waits only for what's left", async () => {
    const { run } = await fresh("jellyfin/widget_now_playing.ts");
    setSystemTime(0);
    const asked = waits();
    box("jellyfin", {}, () => Response.json(playing));
    const database = checkpointedDatabase(SCHEMA);
    dockerOverHttp((options) => {
      setSystemTime(7500);
      return String(options.path).endsWith(encodeURIComponent("jellyfin.db"))
        ? answer(200, Readable.from([Buffer.from(tarOf("jellyfin.db", database))]))
        : answer(404, Readable.from([]));
    });
    expect((await run(context("jellyfin", NOT_MOUNTED()))).fields?.streams).toMatchObject({ value: "1" });
    expect(asked).toEqual([8000, 1500]);
  });
});
