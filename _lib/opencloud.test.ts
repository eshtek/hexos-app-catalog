import { afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Giving a file to user 568 needs root, so the ownership is checked on a real install
mock.module("node:fs", () => ({ ...require("node:fs"), chownSync: () => {} }));
const { appRegistryYaml, seedSettings, webYaml } = await import("../opencloud/seed_settings");
const { configure } = await import("../opencloud/configure");
const { isOutsideAddress } = await import("../opencloud/connect_office");

describe("the office link", () => {
  test("keeps an address with a name", () => {
    expect(isOutsideAddress("https://office.example.com/")).toBe(true);
  });
  test("replaces a local address, or none", () => {
    expect(isOutsideAddress("https://192.168.0.20:30461")).toBe(false);
    expect(isOutsideAddress(undefined)).toBe(false);
    expect(isOutsideAddress("not an address")).toBe(false);
  });
});

/** The extensions OpenCloud would offer, reading the file as its config loader does. */
const creatable = (env: Record<string, string> = {}) =>
  appRegistryYaml()
    .replace(/"\$\{(\w+)\|(\w)\}"/g, (_, name, fallback) => ((env[name] ?? fallback) === "T" ? "true" : "false"))
    .split("    - ")
    .slice(1)
    .filter((entry) => entry.includes("allow_creation: true"))
    .map((entry) => entry.match(/extension: '(\w+)'/)![1]);

function fakeBox() {
  const root = mkdtempSync(join(tmpdir(), "opencloud-"));
  const [config, data, files] = ["config", "data", "files"].map((name) => join(root, name));
  for (const path of [config, data, files]) mkdirSync(path);
  const events: string[] = [];
  const ctx = {
    mounts: [
      { hostPath: "/mnt/tank/Applications/opencloud/config", containerPath: null, localPath: config },
      { hostPath: "/mnt/tank/Applications/opencloud/data", containerPath: null, localPath: data },
      { hostPath: "/mnt/tank/Documents/opencloud", containerPath: "/var/lib/opencloud-files", localPath: files },
    ],
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string) => void events.push(`done:${id}`),
    skipCheckpoint: async (id: string) => void events.push(`skip:${id}`),
    fail: (message: string) => {
      throw new Error(message);
    },
  };
  return { ctx: ctx as never, config, data, files, events };
}

describe("the New menu", () => {
  test("keeps upstream's order", () => {
    const order = [...appRegistryYaml().matchAll(/extension: '(\w+)'/g)].map((match) => match[1]);
    expect(order).toEqual(["pdf", "odt", "ods", "odp", "docx", "docxf", "xlsx", "pptx", "ipynb", "md", "zmd", "ggs"]);
  });
  test.each([
    ["microsoft", { HEXOS_NEW_MICROSOFT: "T", HEXOS_NEW_OPENDOCUMENT: "F" }, ["docx", "xlsx", "pptx", "md"]],
    ["open", { HEXOS_NEW_MICROSOFT: "F", HEXOS_NEW_OPENDOCUMENT: "T" }, ["odt", "ods", "odp", "md"]],
    ["both", { HEXOS_NEW_MICROSOFT: "T", HEXOS_NEW_OPENDOCUMENT: "T" }, ["odt", "ods", "odp", "docx", "xlsx", "pptx", "md"]],
  ])("%s", (_answer, env, expected) => expect(creatable(env)).toEqual(expected));
  test("with the variables missing it falls back to Microsoft", () => expect(creatable()).toEqual(["docx", "xlsx", "pptx", "md"]));
  test("the script's answers set those variables", () => {
    const script = JSON.parse(readFileSync(join(import.meta.dir, "..", "opencloud.json"), "utf8"));
    const value = (name: string) => script.app_values.opencloud.additional_envs.find((env: { name: string }) => env.name === name).value;
    expect(value("HEXOS_NEW_MICROSOFT")).toBe("$IF($QUESTION(new_formats) != open, T, F)");
    expect(value("HEXOS_NEW_OPENDOCUMENT")).toBe("$IF($QUESTION(new_formats) != microsoft, T, F)");
  });
  test("a fresh install gets a private admin password for OpenCloud's first start", () => {
    const script = JSON.parse(readFileSync(join(import.meta.dir, "..", "opencloud.json"), "utf8"));
    expect(script.app_values.opencloud.admin_password).toBe("$RANDOM_STRING(40)");
  });
  test("the Text Editor takes its entries from the variable a link sets", () => {
    expect(webYaml()).not.toMatch(/apps: \[[^\]]*"text-editor"/);
    expect(webYaml()).toContain('primaryExtensions: "${HEXOS_TEXT_EDITOR_NEW_FILES}"');
  });
});

describe("folder names", () => {
  const script = JSON.parse(readFileSync(join(import.meta.dir, "..", "opencloud.json"), "utf8"));
  const value = (name: string): string => script.app_values.opencloud.additional_envs.find((env: { name: string }) => env.name === name).value;
  test("the space template survives HexOS's handling of strings: no backslash, no comma", () => {
    expect(value("STORAGE_USERS_POSIX_GENERAL_SPACE_PATH_TEMPLATE")).not.toMatch(/[\\,]/);
  });
  test("the text to change is sprig's middle argument, not piped in last", () => {
    expect(value("STORAGE_USERS_POSIX_GENERAL_SPACE_PATH_TEMPLATE")).toContain('regexReplaceAll "[[:space:][:punct:][:cntrl:]]+" (lower .SpaceName) "-"');
  });
  test("OpenCloud's posixfs command looks in users and projects", () => {
    expect(value("STORAGE_USERS_POSIX_PERSONAL_SPACE_PATH_TEMPLATE")).toStartWith("users/");
    expect(value("STORAGE_USERS_POSIX_GENERAL_SPACE_PATH_TEMPLATE")).toStartWith("projects/");
  });
});

describe("before the first start", () => {
  test("a fresh install gets both files", async () => {
    const box = fakeBox();
    await seedSettings(box.ctx);
    expect(existsSync(join(box.config, "app-registry.yaml"))).toBe(true);
    expect(existsSync(join(box.config, "web.yaml"))).toBe(true);
    expect(box.events).toEqual(["done:settings"]);
  });
  test("an owner's edits stay", async () => {
    const box = fakeBox();
    writeFileSync(join(box.config, "web.yaml"), "mine");
    await seedSettings(box.ctx);
    expect(readFileSync(join(box.config, "web.yaml"), "utf8")).toBe("mine");
  });
});

// fakeOpenCloud replaces the fetch every later test file in the run would use
const realFetch = globalThis.fetch;
const realNow = Date.now;
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

/** An OpenCloud answering over a mocked fetch: passwords by account, and what was asked of its Graph API. */
function fakeOpenCloud(
  accounts: Record<string, string>,
  signIn?: { username: string; password: string },
  answers?: Record<string, string>,
  adminPassword?: string,
  refuseDelete = false,
  folders: false | FolderState = false,
) {
  const brokenFirstStart = folders === "broken" || folders === "row87" || folders === "row86";
  // Files OpenCloud can't load keep it from starting until they're made again, whoever's accounts it has
  const brokenFiles = folders === "dead-certificate";
  const data = mkdtempSync(join(tmpdir(), "opencloud-data-"));
  if (folders) writeFolders(data, folders);
  const calls: string[] = [];
  const events: string[] = [];
  const asked: string[] = [];
  let pending = "";
  // The hook's waits pass on a clock of their own, so a wait that runs out ends the test at once
  let waited = 0;
  Date.now = () => realNow() + waited;
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    if (url.endsWith("/.well-known/openid-configuration")) {
      // A blank chart password keeps an OpenCloud that never started from starting
      const blank = values.opencloud.admin_password?.trim() === "" && Object.keys(accounts).length === 0;
      // A failed first start's folders keep it from starting whatever its password
      const dead = ((brokenFirstStart && Object.keys(accounts).length === 0) || brokenFiles) && !started;
      if (restarted && !firstStart()) return new Response(null, { status: 502 });
      return blank || dead ? new Response(null, { status: 502 }) : json({ issuer: "https://box:30134" });
    }
    if (url.includes("/identifier/_/logon")) {
      // Without its own sign-in user in its accounts, OpenCloud answers every sign-in with a 500
      const idm = readIfThere(join(data, "idm", "idm.boltdb"));
      if (idm && !idm.includes(IDP_USER)) return new Response(null, { status: 500 });
      const [user, password] = JSON.parse(String(init.body)).params;
      if (accounts[user] !== password) return new Response(null, { status: 204 });
      pending = user;
      return new Response(null, { status: 200, headers: { "set-cookie": "a=b" } });
    }
    if (url.includes("/identifier/_/authorize")) return new Response(null, { status: 302, headers: { location: "https://box/cb?code=x" } });
    if (url.includes("/konnect/v1/token")) return json({ access_token: pending });
    const path = url.split("/graph")[1];
    if (method !== "GET") calls.push(`${method} ${path}`);
    if (method === "POST" && path === "/v1.0/users") {
      const made = JSON.parse(String(init.body));
      accounts[made.onPremisesSamAccountName] = made.passwordProfile.password;
      return json({ id: made.onPremisesSamAccountName, onPremisesSamAccountName: made.onPremisesSamAccountName }, 201);
    }
    if (path.startsWith("/v1.0/users?")) {
      const name = decodeURIComponent(path).match(/"(.+)"/)![1];
      return json({ value: name in accounts ? [{ id: name, onPremisesSamAccountName: name }] : [] });
    }
    if (method === "POST" && path === "/v1.0/me/changePassword") {
      const me = String(new Headers(init.headers).get("Authorization")).replace("Bearer ", "");
      const { currentPassword, newPassword } = JSON.parse(String(init.body));
      if (accounts[me] !== currentPassword) return json({ error: { message: "wrong password" } }, 400);
      accounts[me] = newPassword;
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      if (refuseDelete) return json({ error: { message: "refused" } }, 403);
      delete accounts[path.split("/").pop()!];
      return new Response(null, { status: 204 });
    }
    if (path === "/v1.0/applications") return json({ value: [{ id: "app", appRoles: [{ id: "role", displayName: "Admin" }] }] });
    if (path.endsWith("/appRoleAssignments") && method === "GET") return json({ value: [] });
    return json({}, 201);
  }) as typeof fetch;
  const values: { opencloud: { admin_password?: string } } = {
    opencloud: adminPassword === undefined ? {} : { admin_password: adminPassword },
  };
  const updates: string[] = [];
  const restarts: string[] = [];
  let restarted = false;
  let started = false;
  // OpenCloud's first start after the repair, as the restarting container makes it whenever it can
  const firstStart = () => {
    if (started || !restarted) return true;
    const [search, idm] = [join(data, "search"), join(data, "idm")];
    // It can't make a folder over the empty file holding its place
    if ([search, idm].some((path) => lstatSync(path, { throwIfNoEntry: false })?.isFile())) return false;
    if (!existsSync(search)) writeFolders(data, "healthy", ["search"]);
    if (!existsSync(idm)) {
      writeFolders(data, "healthy", ["idm"]);
      accounts.admin = values.opencloud.admin_password!;
    }
    writeFolders(data, "healthy", ["proxy", "idp"], true);
    started = true;
    return true;
  };
  const ctx = {
    host: "box",
    port: 30134,
    signIn,
    mounts: [{ hostPath: "/mnt/tank/Applications/opencloud/data", containerPath: null, localPath: data }],
    log: () => {},
    getAppValues: async () => structuredClone(values),
    // An OpenCloud that never started takes the new chart password on its first start
    updateAppValues: async (change: (next: Record<string, unknown>) => void) => {
      // The container restarts on the blank password before the update reaches it, and remakes what's missing
      if (brokenFirstStart) {
        try {
          mkdirSync(join(data, "search", "bleve-v5"), { recursive: true });
        } catch {}
      }
      const next = structuredClone(values);
      change(next);
      if (JSON.stringify(next) === JSON.stringify(values)) return false;
      updates.push("update");
      Object.assign(values, next);
      if (Object.keys(accounts).length === 0 && values.opencloud.admin_password) {
        restarted = true;
        firstStart();
      }
      return true;
    },
    restartApp: async () => {
      restarts.push("restart");
      restarted = true;
      started = false;
      firstStart();
    },
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string) => void events.push(`done:${id}`),
    skipCheckpoint: async (id: string) => void events.push(`skip:${id}`),
    sleep: async (ms: number) => void (waited += ms),
    askForInputs: async (_inputs: unknown, prompt: { title: string }) => {
      asked.push(prompt.title);
      if (!answers) throw Object.assign(new Error("no answer"), { name: "HookInputsUnanswered" });
      return answers;
    },
    skip: (message: string) => {
      throw new Error(`skip: ${message}`);
    },
    fail: (message: string) => {
      throw new Error(`fail: ${message}`);
    },
  };
  return { ctx: ctx as never, accounts, calls, events, asked, values, updates, restarts, data };
}

const IDP_USER = "uid=idp,ou=sysusers,o=libregraph-idm";

function readIfThere(path: string): Buffer | undefined {
  return existsSync(path) ? readFileSync(path) : undefined;
}

/** A certificate and its key as OpenCloud makes them, made once per run (OpenSSL, as on the CI runner). */
let made: { cert: Buffer; key: Buffer } | undefined;
function certificate() {
  if (made) return made;
  const dir = mkdtempSync(join(tmpdir(), "opencloud-tls-"));
  const run = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key"), "-out", join(dir, "cert"), "-days", "1", "-subj", "/CN=localhost"]);
  if (run.exitCode !== 0) throw new Error(`openssl: ${run.stderr}`);
  return (made = { cert: readFileSync(join(dir, "cert")), key: readFileSync(join(dir, "key")) });
}

/**
 * - healthy: a working install
 * - broken: what a first start that died on a blank password leaves (row 88 on 25.10.8)
 * - row87: that, then a password and another start that died: a certificate with an empty key (row 87)
 * - no-idp-user: OpenCloud answers, but its accounts were made without its own sign-in user (row 87, after the proxy was moved by hand)
 * - row86: a blank first start that left an empty certificate and no key (row 86 on TrueNAS 27), then a password
 * - dead-certificate: a working install whose certificate's key is empty
 */
type FolderState = "broken" | "healthy" | "row87" | "row86" | "no-idp-user" | "dead-certificate";

/**
 * The data folder as OpenCloud 9.2 leaves it, reduced to what tells the states apart (read off real ones):
 * a working install's search index holds its mapping, its accounts OpenCloud's own sign-in user, and its
 * keys load. A first start that died on a blank password leaves an index without a mapping, accounts
 * without that user and an empty signing key, which OpenCloud makes again by itself.
 */
function writeFolders(data: string, state: FolderState, parts = ["search", "idm", "proxy", "idp", "ocm"], onlyMissing = false) {
  const write = (path: string, bytes: string | Buffer) => {
    if (onlyMissing && existsSync(join(data, path))) return;
    mkdirSync(join(data, path, ".."), { recursive: true });
    writeFileSync(join(data, path), bytes);
  };
  const bolt = (text: string) => Buffer.concat([Buffer.alloc(4096), Buffer.from(text), Buffer.alloc(4096)]);
  const started = state !== "broken" && state !== "row87" && state !== "row86";
  if (parts.includes("search")) {
    write("search/bleve-v5/index_meta.json", '{"storage":"boltdb","index_type":"scorch"}\0\0\0\0');
    write("search/bleve-v5/store/root.bolt", bolt(started ? '_mapping{"default_mapping":{}}' : "internal"));
  }
  if (parts.includes("idm") && state !== "row86") write("idm/idm.boltdb", bolt(started && state !== "no-idp-user" ? `dn2id${IDP_USER}uid=admin,ou=users,o=libregraph-idm` : "dn2id"));
  if (parts.includes("proxy") && state === "row86") write("proxy/server.crt", "");
  if (parts.includes("proxy") && state !== "broken" && state !== "row86") {
    write("proxy/server.crt", certificate().cert);
    write("proxy/server.key", state === "row87" || state === "dead-certificate" ? "" : certificate().key);
  }
  if (parts.includes("idp")) {
    write("idp/encryption.key", Buffer.alloc(32, 7));
    write("idp/private-key.pem", started ? certificate().key : "");
    write("idp/tmp/identifier-registration.yaml", "clients: []\n");
  }
  if (parts.includes("ocm")) {
    write("storage/ocm/ocminvites.json", "{}");
    write("storage/ocm/ocmshares.json", "{}");
  }
}

/** The search index and accounts folders and what was moved aside from them. */
const folders = (data: string) => readdirSync(data).filter((name) => /^(search|idm)(\.|$)/.test(name)).sort();

/** Everything anywhere in the data folder that was moved aside. */
const movedAside = (data: string): string[] =>
  readdirSync(data, { recursive: true, encoding: "utf8" }).filter((path) => path.split("/").pop()!.includes(".broken-")).sort();

/** Every file in the data folder with its bytes, to show a run changed none of them. */
const snapshot = (data: string) =>
  Object.fromEntries(
    readdirSync(data, { recursive: true, encoding: "utf8" })
      .filter((path) => lstatSync(join(data, path)).isFile())
      .map((path) => [path, readFileSync(join(data, path)).toString("base64")]),
  );

describe("the sign-in", () => {
  const owner = { username: "Anna", password: "a-long-password" };
  test("a fresh install: the owner's account replaces the built-in admin", async () => {
    const box = fakeOpenCloud({ admin: "generated-chart-password" }, owner, undefined, "generated-chart-password");
    await configure(box.ctx);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
    expect(box.events).toEqual(["done:up", "done:admin"]);
    expect(box.asked).toEqual([]);
  });
  test("choosing admin as the name only changes its password", async () => {
    const box = fakeOpenCloud({ admin: "admin" }, { username: "admin", password: "a-long-password" });
    await configure(box.ctx);
    expect(box.calls).toEqual(["POST /v1.0/me/changePassword"]);
  });
  test("choosing admin as the name on a fresh install changes the chart's password", async () => {
    const box = fakeOpenCloud({ admin: "generated-chart-password" }, { username: "admin", password: "a-long-password" }, undefined, "generated-chart-password");
    await configure(box.ctx);
    expect(box.accounts).toEqual({ admin: "a-long-password" });
  });
  test("a refused delete still takes the chart's password from the built-in admin", async () => {
    const box = fakeOpenCloud({ admin: "generated-chart-password" }, owner, undefined, "generated-chart-password", true);
    await configure(box.ctx);
    expect(box.accounts.anna).toBe("a-long-password");
    expect(box.accounts.admin).not.toBe("generated-chart-password");
    expect(box.accounts.admin).toHaveLength(40);
  });
  test("a failed read of the chart values is tried again, not taken for an older install", async () => {
    const box = fakeOpenCloud({ admin: "generated-chart-password" }, owner, undefined, "generated-chart-password");
    const ctx = box.ctx as unknown as { getAppValues: () => Promise<unknown> };
    const read = ctx.getAppValues;
    let reads = 0;
    ctx.getAppValues = async () => {
      if (reads++ === 0) throw new Error("middleware busy");
      return read();
    };
    await configure(box.ctx);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
    expect(box.asked).toEqual([]);
  });
  test("an older install without a chart password still uses its admin/admin default", async () => {
    const box = fakeOpenCloud({ admin: "admin" }, owner);
    await configure(box.ctx);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  for (const [name, blank] of [["an empty", ""], ["a whitespace-only", "   "]]) {
    test(`${name} chart password gets a random one, and OpenCloud starts with it`, async () => {
      const box = fakeOpenCloud({}, owner, undefined, blank);
      await configure(box.ctx);
      const password = box.values.opencloud.admin_password!;
      expect(password).toHaveLength(40);
      expect(password.trim()).toBe(password);
      expect(box.updates).toEqual(["update"]);
      expect(box.accounts).toEqual({ anna: "a-long-password" });
    });
  }
  test("after a repair, a built-in admin that comes a little after the sign-in page is waited for", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "");
    const ctx = box.ctx as unknown as { updateAppValues: (c: (v: Record<string, unknown>) => void) => Promise<boolean> };
    const update = ctx.updateAppValues;
    let held = "";
    ctx.updateAppValues = async (change) => {
      const changed = await update(change);
      held = box.accounts.admin;
      delete box.accounts.admin;
      return changed;
    };
    const fakeFetch = globalThis.fetch;
    let logons = 0;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (String(input).includes("/identifier/_/logon") && ++logons === 3) box.accounts.admin = held;
      return fakeFetch(input, init);
    }) as typeof fetch;
    await configure(box.ctx);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
    expect(box.asked).toEqual([]);
  });
  test("a blank password's failed first start is moved aside, not deleted, before OpenCloud starts again", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "", false, "broken");
    await configure(box.ctx);
    const listed = folders(box.data);
    expect(listed).toHaveLength(4);
    expect(listed[0]).toBe("idm");
    expect(listed[1]).toMatch(/^idm\.broken-\d{8}T\d{6}Z$/);
    expect(listed[2]).toBe("search");
    expect(listed[3]).toMatch(/^search\.broken-\d{8}T\d{6}Z$/);
    expect(readFileSync(join(box.data, listed[1], "idm.boltdb"), "utf8")).toContain("dn2id");
    expect(existsSync(join(box.data, listed[3], "bleve-v5", "store", "root.bolt"))).toBe(true);
    expect(box.values.opencloud.admin_password).toHaveLength(40);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("an empty password OpenCloud answers with after a restart keeps its search index and accounts", async () => {
    const box = fakeOpenCloud({ anna: "a-long-password" }, owner, undefined, "", false, "broken");
    // anna signs in, so OpenCloud made its accounts
    writeFolders(box.data, "healthy", ["idm"]);
    const fakeFetch = globalThis.fetch;
    let probes = 0;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      String(input).endsWith("/.well-known/openid-configuration") && ++probes < 3 ? new Response(null, { status: 502 }) : fakeFetch(input, init)) as typeof fetch;
    await configure(box.ctx);
    expect(folders(box.data)).toEqual(["idm", "search"]);
    expect(box.updates).toEqual([]);
  });
  test("a whitespace password whose first start failed gets a new one and a clean start", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "   ", false, "broken");
    await configure(box.ctx);
    expect(box.values.opencloud.admin_password).toHaveLength(40);
    expect(folders(box.data).filter((name) => name.includes(".broken-"))).toHaveLength(2);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("a password a script update already wrote over a failed first start: the folders are moved aside and OpenCloud restarted", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "broken");
    await configure(box.ctx);
    const listed = folders(box.data);
    expect(listed.filter((name) => name.includes(".broken-"))).toHaveLength(2);
    expect(listed).toContain("idm");
    expect(listed).toContain("search");
    expect(box.values.opencloud.admin_password).toBe("generated-chart-password");
    expect(box.updates).toEqual([]);
    expect(box.restarts).toEqual(["restart"]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("a password the owner typed in TrueNAS over a failed first start recovers the same way", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "Owner-Typed-This-1", false, "broken");
    await configure(box.ctx);
    expect(box.restarts).toEqual(["restart"]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("a failed first start on a box that can't restart apps fails and moves nothing", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "broken");
    (box.ctx as unknown as { restartApp?: unknown }).restartApp = undefined;
    await expect(configure(box.ctx)).rejects.toThrow("fail: OpenCloud's first start failed, and this server can't restart it yet");
    expect(folders(box.data)).toEqual(["idm", "search"]);
  });
  test("row 87: a certificate a start that died left without its key goes aside with the folders, and the password stays", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "row87");
    const cert = readFileSync(join(box.data, "proxy", "server.crt"));
    await configure(box.ctx);
    const moved = movedAside(box.data);
    expect(moved.map((path) => path.replace(/\.broken-\d{8}T\d{6}Z$/, ".broken"))).toEqual([
      "idm.broken",
      "proxy/server.crt.broken",
      "proxy/server.key.broken",
      "search.broken",
    ]);
    expect(readFileSync(join(box.data, moved[1]))).toEqual(cert);
    // OpenCloud makes an empty signing key again by itself, so it stays where it is
    expect(readFileSync(join(box.data, "idp", "private-key.pem"))).toHaveLength(0);
    expect(box.values.opencloud.admin_password).toBe("generated-chart-password");
    expect(box.updates).toEqual([]);
    expect(box.restarts).toEqual(["restart"]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("row 86: an empty certificate with no key goes aside with the search index in the same pass, before the one restart", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "row86");
    await configure(box.ctx);
    expect(movedAside(box.data).map((path) => path.replace(/\.broken-\d{8}T\d{6}Z$/, ".broken"))).toEqual(["proxy/server.crt.broken", "search.broken"]);
    expect(box.restarts).toEqual(["restart"]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("a repaired start that dies too and leaves broken files gets them moved aside once more", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "row87");
    const fakeFetch = globalThis.fetch;
    let poisoned = false;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const probe = String(input).endsWith("/.well-known/openid-configuration");
      if (probe && box.restarts.length === 1) {
        if (!poisoned && existsSync(join(box.data, "proxy", "server.key"))) {
          // Killed while it made its files: an empty certificate, no key, an index without its mapping, accounts without the idp user
          poisoned = true;
          writeFileSync(join(box.data, "proxy", "server.crt"), "");
          rmSync(join(box.data, "proxy", "server.key"));
          writeFileSync(join(box.data, "search", "bleve-v5", "store", "root.bolt"), "internal");
          writeFileSync(join(box.data, "idm", "idm.boltdb"), "dn2id");
          delete box.accounts.admin;
          setSystemTime(new Date(realNow() + 600_000));
        }
        if (poisoned) return new Response(null, { status: 502 });
      }
      return fakeFetch(input, init);
    }) as typeof fetch;
    try {
      await configure(box.ctx);
    } finally {
      setSystemTime();
    }
    expect(poisoned).toBe(true);
    expect(box.restarts).toEqual(["restart", "restart"]);
    const moved = movedAside(box.data).map((path) => path.replace(/\.broken-\d{8}T\d{6}Z$/, ".broken"));
    expect(moved.filter((path) => path === "search.broken")).toHaveLength(2);
    expect(moved.filter((path) => path === "idm.broken")).toHaveLength(2);
    expect(moved.filter((path) => path === "proxy/server.crt.broken")).toHaveLength(2);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("a key OpenCloud is still writing when the hook looks is left alone", async () => {
    const box = fakeOpenCloud({ anna: "a-long-password" }, owner, undefined, "generated-chart-password", false, "healthy");
    const key = readFileSync(join(box.data, "proxy", "server.key"));
    writeFileSync(join(box.data, "proxy", "server.key"), "");
    const ctx = box.ctx as unknown as { sleep: (ms: number) => Promise<void> };
    const sleep = ctx.sleep;
    let sleeps = 0;
    // Down for the minute, then the key is written during the hook's second look
    ctx.sleep = async (ms) => {
      await sleep(ms);
      if (++sleeps === 6) writeFileSync(join(box.data, "proxy", "server.key"), key);
    };
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      String(input).endsWith("/.well-known/openid-configuration") && sleeps < 6 ? new Response(null, { status: 502 }) : fakeFetch(input, init)) as typeof fetch;
    await configure(box.ctx);
    expect(movedAside(box.data)).toEqual([]);
    expect(box.restarts).toEqual([]);
  });
  test("a certificate that doesn't load on an install with its accounts: only the certificate goes aside", async () => {
    const box = fakeOpenCloud({ anna: "a-long-password" }, owner, undefined, "generated-chart-password", false, "dead-certificate");
    const before = snapshot(box.data);
    await configure(box.ctx);
    expect(movedAside(box.data).map((path) => path.replace(/\.broken-\d{8}T\d{6}Z$/, ".broken"))).toEqual(["proxy/server.crt.broken", "proxy/server.key.broken"]);
    const after = snapshot(box.data);
    for (const path of Object.keys(before).filter((path) => !path.startsWith("proxy/"))) expect(after[path]).toBe(before[path]);
    expect(box.restarts).toEqual(["restart"]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("accounts made without OpenCloud's own sign-in user go aside even while OpenCloud answers", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "no-idp-user");
    const before = snapshot(box.data);
    await configure(box.ctx);
    const moved = movedAside(box.data);
    expect(moved.map((path) => path.replace(/\.broken-\d{8}T\d{6}Z$/, ".broken"))).toEqual(["idm.broken"]);
    expect(readFileSync(join(box.data, moved[0], "idm.boltdb")).includes(IDP_USER)).toBe(false);
    const after = snapshot(box.data);
    for (const path of Object.keys(before).filter((path) => !path.startsWith("idm/"))) expect(after[path]).toBe(before[path]);
    expect(box.restarts).toEqual(["restart"]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("a repaired start that dies while it makes the accounts gets them moved aside once more in the same run", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "row87");
    const fakeFetch = globalThis.fetch;
    let died = false;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const idm = join(box.data, "idm", "idm.boltdb");
      // The first accounts after the repair are cut short before OpenCloud's own sign-in user and the built-in admin
      if (!died && box.restarts.length === 1 && readIfThere(idm)?.includes(IDP_USER)) {
        died = true;
        writeFileSync(idm, "dn2id");
        delete box.accounts.admin;
        // The second move comes at least a minute after the first, as the hook waits on a real box
        setSystemTime(new Date(realNow() + 120_000));
      }
      return fakeFetch(input, init);
    }) as typeof fetch;
    try {
      await configure(box.ctx);
    } finally {
      setSystemTime();
    }
    expect(died).toBe(true);
    expect(box.restarts).toEqual(["restart", "restart"]);
    expect(movedAside(box.data).filter((path) => path.startsWith("idm."))).toHaveLength(2);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("accounts a repaired start makes without OpenCloud's own sign-in user after it answers are caught too", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "row87");
    const fakeFetch = globalThis.fetch;
    // The repaired start answers before its accounts are on disk, then makes them without the idp user
    let stage: "before" | "answered" | "made" = "before";
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const answer = await fakeFetch(input, init);
      if (stage === "before" && box.restarts.length === 1 && String(input).endsWith("/.well-known/openid-configuration") && answer.ok) {
        rmSync(join(box.data, "idm"), { recursive: true });
        delete box.accounts.admin;
        stage = "answered";
      }
      return answer;
    }) as typeof fetch;
    const ctx = box.ctx as unknown as { sleep: (ms: number) => Promise<void> };
    const sleep = ctx.sleep;
    ctx.sleep = async (ms) => {
      await sleep(ms);
      if (stage === "answered") {
        mkdirSync(join(box.data, "idm"));
        writeFileSync(join(box.data, "idm", "idm.boltdb"), "dn2id");
        stage = "made";
        setSystemTime(new Date(realNow() + 120_000));
      }
    };
    try {
      await configure(box.ctx);
    } finally {
      setSystemTime();
    }
    expect(stage as string).toBe("made");
    expect(box.restarts).toEqual(["restart", "restart"]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("repairing the accounts of an OpenCloud that answers leaves no empty file in the folder's place", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "no-idp-user");
    const ctx = box.ctx as unknown as { restartApp: () => Promise<void> };
    const restart = ctx.restartApp;
    let placeholder = true;
    ctx.restartApp = async () => {
      placeholder = !!lstatSync(join(box.data, "idm"), { throwIfNoEntry: false })?.isFile();
      await restart();
    };
    await configure(box.ctx);
    expect(placeholder).toBe(false);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("a first start that adds OpenCloud's own sign-in user within the minute is left alone", async () => {
    const box = fakeOpenCloud({ admin: "generated-chart-password" }, owner, undefined, "generated-chart-password", false, "no-idp-user");
    const ctx = box.ctx as unknown as { sleep: (ms: number) => Promise<void> };
    const sleep = ctx.sleep;
    ctx.sleep = async (ms) => {
      await sleep(ms);
      writeFolders(box.data, "healthy", ["idm"]);
    };
    await configure(box.ctx);
    expect(movedAside(box.data)).toEqual([]);
    expect(box.restarts).toEqual([]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("accounts without OpenCloud's own sign-in user on a box that can't restart apps: it fails and moves nothing", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "no-idp-user");
    (box.ctx as unknown as { restartApp?: unknown }).restartApp = undefined;
    await expect(configure(box.ctx)).rejects.toThrow("fail: OpenCloud's first start failed, and this server can't restart it yet");
    expect(movedAside(box.data)).toEqual([]);
  });
  test("an empty password on an install that has its accounts gets a new one, and its folders stay", async () => {
    const box = fakeOpenCloud({ anna: "a-long-password" }, owner, undefined, "", false, "healthy");
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      String(input).endsWith("/.well-known/openid-configuration") && box.updates.length === 0 ? new Response(null, { status: 502 }) : fakeFetch(input, init)) as typeof fetch;
    await configure(box.ctx);
    expect(folders(box.data)).toEqual(["idm", "search"]);
    expect(box.values.opencloud.admin_password).toHaveLength(40);
    expect(box.restarts).toEqual([]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("a whitespace password replaced on an install whose built-in admin is gone goes on to the owner's sign-in", async () => {
    const box = fakeOpenCloud({ anna: "a-long-password" }, owner, undefined, "   ", false, "healthy");
    const fakeFetch = globalThis.fetch;
    let logons = 0;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (String(input).endsWith("/.well-known/openid-configuration") && box.updates.length === 0) return new Response(null, { status: 502 });
      if (String(input).includes("/identifier/_/logon")) logons++;
      return fakeFetch(input, init);
    }) as typeof fetch;
    await configure(box.ctx);
    expect(box.events).toEqual(["done:up", "done:admin"]);
    expect(logons).toBe(4);
    expect(folders(box.data)).toEqual(["idm", "search"]);
  });
  test("empty files a stopped repair left in place of the folders are removed", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password");
    for (const name of ["search", "idm"]) writeFileSync(join(box.data, name), "");
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (String(input).endsWith("/.well-known/openid-configuration")) {
        if (existsSync(join(box.data, "search"))) return new Response(null, { status: 502 });
        box.accounts.admin ??= "generated-chart-password";
      }
      return fakeFetch(input, init);
    }) as typeof fetch;
    await configure(box.ctx);
    expect(folders(box.data)).toEqual([]);
    expect(box.restarts).toEqual([]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("after an upgrade, the clean start a stopped repair left behind still gets the owner's sign-in", async () => {
    const box = fakeOpenCloud({}, undefined, owner, "generated-chart-password");
    (box.ctx as unknown as { event: string }).event = "onAfterUpgrade";
    for (const name of ["search", "idm"]) writeFileSync(join(box.data, name), "");
    const fakeFetch = globalThis.fetch;
    let logons = 0;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (String(input).endsWith("/.well-known/openid-configuration") && existsSync(join(box.data, "search"))) return new Response(null, { status: 502 });
      // The sign-in page answers before the built-in admin is made
      if (String(input).includes("/identifier/_/logon") && ++logons === 3) box.accounts.admin = "generated-chart-password";
      return fakeFetch(input, init);
    }) as typeof fetch;
    await configure(box.ctx);
    expect(box.events).toEqual(["done:up", "done:admin"]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("the failed first start's marks are read from the files themselves", async () => {
    const { failedFirstStart } = await import("../opencloud/configure");
    const root = mkdtempSync(join(tmpdir(), "opencloud-marks-"));
    const [broken, healthy, unstarted, noAccounts] = ["broken", "healthy", "unstarted", "no-accounts"].map((name) => join(root, name));
    writeFolders(broken, "broken");
    writeFolders(healthy, "healthy");
    mkdirSync(unstarted);
    writeFolders(noAccounts, "broken");
    rmSync(join(noAccounts, "idm"), { recursive: true });
    expect(failedFirstStart(broken)).toBe(true);
    expect(failedFirstStart(noAccounts)).toBe(true);
    expect(failedFirstStart(healthy)).toBe(false);
    expect(failedFirstStart(unstarted)).toBe(false);
    // Either mark of a working OpenCloud is enough to leave it alone
    writeFolders(join(root, "mapping"), "broken");
    writeFileSync(join(root, "mapping", "search", "bleve-v5", "store", "root.bolt"), '_mapping{"default_mapping":{}}');
    expect(failedFirstStart(join(root, "mapping"))).toBe(false);
    writeFolders(join(root, "accounts"), "broken");
    writeFileSync(join(root, "accounts", "idm", "idm.boltdb"), IDP_USER);
    expect(failedFirstStart(join(root, "accounts"))).toBe(false);
  });
  test("what a failed start left is read from the files themselves, and a working install lists nothing", async () => {
    const { leftBroken } = await import("../opencloud/configure");
    const root = mkdtempSync(join(tmpdir(), "opencloud-left-"));
    let n = 0;
    const listed = (state: FolderState, change?: (data: string) => void) => {
      const data = join(root, String(n++));
      mkdirSync(data);
      writeFolders(data, state);
      change?.(data);
      return leftBroken(data).map((path) => path.slice(data.length + 1));
    };
    expect(listed("healthy")).toEqual([]);
    expect(listed("no-idp-user")).toEqual([]);
    expect(listed("broken")).toEqual(["search", "idm"]);
    expect(listed("row87")).toEqual(["search", "idm", "proxy/server.crt", "proxy/server.key"]);
    // An install never started, or one whose search index OpenCloud makes on its next start
    expect(leftBroken(mkdtempSync(join(tmpdir(), "opencloud-empty-")))).toEqual([]);
    expect(listed("healthy", (data) => rmSync(join(data, "search", "bleve-v5"), { recursive: true }))).toEqual([]);
    // A search index without its mapping alone isn't taken for a failed start while the accounts have their user
    expect(listed("healthy", (data) => writeFileSync(join(data, "search", "bleve-v5", "store", "root.bolt"), "internal"))).toEqual([]);
    const certificate = (change: (data: string) => void) => listed("healthy", change);
    expect(certificate((data) => writeFileSync(join(data, "proxy", "server.key"), ""))).toEqual(["proxy/server.crt", "proxy/server.key"]);
    expect(certificate((data) => rmSync(join(data, "proxy", "server.key")))).toEqual(["proxy/server.crt"]);
    expect(certificate((data) => writeFileSync(join(data, "proxy", "server.crt"), readFileSync(join(data, "proxy", "server.crt")).subarray(0, 223)))).toEqual([
      "proxy/server.crt",
      "proxy/server.key",
    ]);
    expect(certificate((data) => writeFileSync(join(data, "proxy", "server.key"), readFileSync(join(data, "proxy", "server.key")).subarray(0, 900)))).toEqual([
      "proxy/server.crt",
      "proxy/server.key",
    ]);
    // A key that isn't the certificate's
    expect(certificate((data) => writeFileSync(join(data, "proxy", "server.key"), generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" })))).toEqual([
      "proxy/server.crt",
      "proxy/server.key",
    ]);
    expect(certificate((data) => rmSync(join(data, "proxy"), { recursive: true }))).toEqual([]);
    expect(certificate((data) => writeFileSync(join(data, "idp", "server.key"), ""))).toEqual(["idp/server.key"]);
    expect(certificate((data) => writeFileSync(join(data, "idp", "encryption.key"), ""))).toEqual(["idp/encryption.key"]);
    expect(certificate((data) => writeFileSync(join(data, "idp", "encryption.key"), Buffer.alloc(31)))).toEqual(["idp/encryption.key"]);
    expect(certificate((data) => writeFileSync(join(data, "idp", "private-key.pem"), "-----BEGIN RSA PRIVATE KEY-----\nMIIJ"))).toEqual(["idp/private-key.pem"]);
    // OpenCloud makes an empty or missing signing key and a missing secret again
    expect(certificate((data) => writeFileSync(join(data, "idp", "private-key.pem"), ""))).toEqual([]);
    expect(certificate((data) => rmSync(join(data, "idp"), { recursive: true }))).toEqual([]);
    expect(certificate((data) => writeFileSync(join(data, "storage", "ocm", "ocminvites.json"), ""))).toEqual(["storage/ocm/ocminvites.json"]);
    expect(certificate((data) => writeFileSync(join(data, "storage", "ocm", "ocmshares.json"), ""))).toEqual([]);
    expect(certificate((data) => writeFileSync(join(data, "storage", "ocm", "ocmshares.json"), '{"shares":'))).toEqual(["storage/ocm/ocmshares.json"]);
    // With a file to move, or a restart for a new password, the accounts without their user and the index without its mapping go too
    expect(listed("no-idp-user", (data) => writeFileSync(join(data, "idp", "encryption.key"), ""))).toEqual(["idm", "idp/encryption.key"]);
    expect(leftBroken(join(root, "1"), true).map((path) => path.slice(join(root, "1").length + 1))).toEqual(["idm"]);
    expect(leftBroken(join(root, "0"), true)).toEqual([]);
  });
  test.skipIf(process.getuid?.() === 0)("a key that can't be read fails the run instead of counting as broken", async () => {
    const { leftBroken } = await import("../opencloud/configure");
    const data = mkdtempSync(join(tmpdir(), "opencloud-unreadable-"));
    writeFolders(data, "healthy");
    chmodSync(join(data, "proxy", "server.key"), 0);
    try {
      expect(() => leftBroken(data)).toThrow("EACCES");
    } finally {
      chmodSync(join(data, "proxy", "server.key"), 0o600);
    }
  });
  test("after an upgrade a working OpenCloud is left alone and nothing is asked", async () => {
    const box = fakeOpenCloud({ admin: "generated-chart-password" }, undefined, undefined, "generated-chart-password", false, "healthy");
    (box.ctx as unknown as { event: string }).event = "onAfterUpgrade";
    const before = snapshot(box.data);
    await configure(box.ctx);
    expect(snapshot(box.data)).toEqual(before);
    expect(box.events).toEqual(["skip:up", "skip:admin"]);
    expect(box.asked).toEqual([]);
    expect(box.calls).toEqual([]);
  });
  test("after an upgrade a failed first start is repaired without a click", async () => {
    const box = fakeOpenCloud({}, undefined, owner, "", false, "broken");
    (box.ctx as unknown as { event: string }).event = "onAfterUpgrade";
    await configure(box.ctx);
    expect(box.values.opencloud.admin_password).toHaveLength(40);
    expect(folders(box.data).filter((name) => name.includes(".broken-"))).toHaveLength(2);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("without the box's address it fails and says so", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "");
    (box.ctx as unknown as { host?: string }).host = undefined;
    await expect(configure(box.ctx)).rejects.toThrow("fail: HexOS couldn't find OpenCloud's address");
    expect(box.updates).toEqual([]);
  });
  test("without its data folder a blank password is left for the next run", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "", false, "broken");
    (box.ctx as unknown as { mounts: unknown[] }).mounts = [];
    await expect(configure(box.ctx)).rejects.toThrow("fail: HexOS couldn't find OpenCloud's data folder");
    expect(box.values.opencloud.admin_password).toBe("");
    expect(box.updates).toEqual([]);
  });
  test("a folder that can't be moved fails the run and leaves the password blank", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "", false, "broken");
    for (const second of [0, 1, 2]) {
      const stamp = new Date(new Date().getTime() + second * 1000).toISOString().replace(/[-:]|\.\d+/g, "");
      mkdirSync(join(box.data, `idm.broken-${stamp}`, "taken"), { recursive: true });
    }
    await expect(configure(box.ctx)).rejects.toThrow("fail: HexOS couldn't move OpenCloud's failed first start aside");
    expect(box.values.opencloud.admin_password).toBe("");
    expect(existsSync(join(box.data, "idm", "idm.boltdb"))).toBe(true);
    // The search index moved first goes back, so the next run still finds the failed start
    expect(existsSync(join(box.data, "search", "bleve-v5", "store", "root.bolt"))).toBe(true);
    expect(folders(box.data).filter((name) => name.startsWith("search."))).toEqual([]);
  });
  test("an update that changed nothing on a box that can't restart apps puts the folders back", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "", false, "broken");
    const ctx = box.ctx as unknown as { restartApp?: unknown; updateAppValues: (c: (v: Record<string, unknown>) => void) => Promise<boolean> };
    ctx.restartApp = undefined;
    // Someone else set the password between the hook's read and its update
    ctx.updateAppValues = async () => {
      box.values.opencloud.admin_password = "set-by-someone-else";
      return false;
    };
    await expect(configure(box.ctx)).rejects.toThrow("fail: OpenCloud's first start failed, and this server can't restart it yet");
    expect(folders(box.data)).toEqual(["idm", "search"]);
    expect(existsSync(join(box.data, "idm", "idm.boltdb"))).toBe(true);
  });
  for (const [name, live, accounts] of [
    ["a running install with a chart password", "generated-chart-password", { anna: "a-long-password", admin: "generated-chart-password" }],
    ["a running install with a whitespace password", "   ", { admin: "   " }],
    ["a running install from before the chart password", undefined, { admin: "admin" }],
  ] as const) {
    test(`${name} keeps its search index and accounts`, async () => {
      const box = fakeOpenCloud({ ...accounts }, owner, undefined, live, false, "healthy");
      const before = snapshot(box.data);
      await configure(box.ctx);
      expect(snapshot(box.data)).toEqual(before);
      expect(box.restarts).toEqual([]);
      expect(box.updates).toEqual([]);
    });
  }
  test("a non-blank password OpenCloud doesn't answer with keeps a working install's search index and accounts", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "healthy");
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      String(input).endsWith("/.well-known/openid-configuration") ? new Response(null, { status: 502 }) : fakeFetch(input, init)) as typeof fetch;
    const before = snapshot(box.data);
    await expect(configure(box.ctx)).rejects.toThrow("fail: OpenCloud didn't start in time");
    expect(snapshot(box.data)).toEqual(before);
    expect(box.updates).toEqual([]);
    expect(box.restarts).toEqual([]);
  });
  test("a whitespace password OpenCloud started with stays and still signs in", async () => {
    const box = fakeOpenCloud({ admin: "   " }, owner, undefined, "   ");
    await configure(box.ctx);
    expect(box.values.opencloud.admin_password).toBe("   ");
    expect(box.updates).toEqual([]);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  for (const [name, live] of [["the admin a chart migration wrote", "admin"], ["a generated", "generated-chart-password"]]) {
    test(`${name} chart password stays as it is`, async () => {
      const box = fakeOpenCloud({ admin: live }, owner, undefined, live);
      await configure(box.ctx);
      expect(box.values.opencloud.admin_password).toBe(live);
      expect(box.updates).toEqual([]);
      expect(box.accounts).toEqual({ anna: "a-long-password" });
    });
  }
  test("a chart without the password setting gets none written", async () => {
    const box = fakeOpenCloud({ admin: "admin" }, owner);
    await configure(box.ctx);
    expect(box.values.opencloud).toEqual({});
    expect(box.updates).toEqual([]);
  });
  test("a box that can't change app values leaves a blank password as it is", async () => {
    const box = fakeOpenCloud({ admin: "admin" }, owner, undefined, "");
    (box.ctx as unknown as { updateAppValues?: unknown }).updateAppValues = undefined;
    await configure(box.ctx);
    expect(box.values.opencloud.admin_password).toBe("");
  });
  test("no sign-in on a fresh install: it asks, and says so when nobody answers", async () => {
    const box = fakeOpenCloud({ admin: "admin" });
    await expect(configure(box.ctx)).rejects.toThrow("skip: OpenCloud has no sign-in chosen yet");
    expect(box.asked).toEqual(["Choose your OpenCloud sign-in"]);
    expect(box.accounts.admin).toBe("admin");
  });
  test("a run from the card leaves a chosen administrator alone and asks nothing", async () => {
    const box = fakeOpenCloud({ anna: "secret-secret" });
    await configure(box.ctx);
    expect(box.events).toEqual(["done:up", "skip:admin"]);
    expect(box.asked).toEqual([]);
    expect(box.calls).toEqual([]);
  });
  test("an install with the sign-in it already knows changes nothing", async () => {
    const box = fakeOpenCloud({ anna: "a-long-password" }, owner);
    await configure(box.ctx);
    expect(box.calls).toEqual([]);
    expect(box.asked).toEqual([]);
  });
  test("accounts from before and a new sign-in: an administrator's answer adds it", async () => {
    const box = fakeOpenCloud({ sam: "old-password-1" }, owner, { username: "sam", password: "old-password-1" });
    await configure(box.ctx);
    expect(box.accounts).toEqual({ sam: "old-password-1", anna: "a-long-password" });
    expect(box.asked).toEqual(["Sign in to OpenCloud"]);
  });
  test("accounts from before and no answer: it steps aside and changes nothing", async () => {
    const box = fakeOpenCloud({ sam: "old-password-1" }, owner);
    await expect(configure(box.ctx)).rejects.toThrow("skip: OpenCloud already has accounts");
    expect(box.accounts).toEqual({ sam: "old-password-1" });
  });
});

describe("OpenCloud's install questions", () => {
  const script = JSON.parse(readFileSync(join(import.meta.dir, "..", "opencloud.json"), "utf8"));
  const questions = script.installation_questions as Array<{ key: string; default?: unknown; type: string; group?: string }>;
  const asked = (key: string) => questions.find((question) => question.key === key)!;

  test("calendars start on, search and every web app start off", () => {
    expect(asked("calendars").default).toBe(true);
    expect(asked("search").default).toBe(false);
    for (const question of questions.filter((question) => question.key.startsWith("app_"))) {
      expect(question.type).toBe("boolean");
      expect(question.default).toBe(false);
      expect(question.group).toBe("OpenCloud / Web apps");
    }
  });

  test("every web app follows its own question", () => {
    const apps = Object.entries(script.app_values.opencloud.apps);
    expect(apps.length).toBeGreaterThan(0);
    for (const [app, value] of apps) {
      expect(value).toBe(`$QUESTION(app_${app})`);
      expect(asked(`app_${app}`)).toBeDefined();
    }
  });

  test("the choices reach the chart", () => {
    expect(script.app_values.opencloud.radicale.enabled).toBe("$QUESTION(calendars)");
    expect(script.app_values.opencloud.full_text_search.enabled).toBe("$QUESTION(search)");
  });
});
