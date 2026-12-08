import { afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  folders: false | "broken" | "healthy" = false,
) {
  const brokenFirstStart = folders === "broken";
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
      const dead = brokenFirstStart && Object.keys(accounts).length === 0 && !started;
      if (restarted && !firstStart()) return new Response(null, { status: 502 });
      return blank || dead ? new Response(null, { status: 502 }) : json({ issuer: "https://box:30134" });
    }
    if (url.includes("/identifier/_/logon")) {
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
    if (existsSync(search) || existsSync(idm)) return false;
    mkdirSync(join(search, "bleve-v5"), { recursive: true });
    mkdirSync(idm);
    accounts.admin = values.opencloud.admin_password!;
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

/**
 * The folders as OpenCloud 9.2 leaves them, reduced to what tells them apart (read off real ones): a working
 * install's search index holds its mapping and its accounts OpenCloud's own sign-in user; a first start that
 * died on a blank password leaves an index without a mapping and accounts without that user.
 */
function writeFolders(data: string, state: "broken" | "healthy") {
  mkdirSync(join(data, "search", "bleve-v5", "store"), { recursive: true });
  mkdirSync(join(data, "idm"));
  writeFileSync(join(data, "search", "bleve-v5", "index_meta.json"), '{"storage":"boltdb","index_type":"scorch"}');
  const bolt = (text: string) => Buffer.concat([Buffer.alloc(4096), Buffer.from(text), Buffer.alloc(4096)]);
  writeFileSync(join(data, "search", "bleve-v5", "store", "root.bolt"), bolt(state === "healthy" ? '_mapping{"default_mapping":{}}' : "internal"));
  writeFileSync(join(data, "idm", "idm.boltdb"), bolt(state === "healthy" ? `dn2id${IDP_USER}uid=admin,ou=users,o=libregraph-idm` : "dn2id"));
}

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
    const folders = readdirSync(box.data).sort();
    expect(folders).toHaveLength(4);
    expect(folders[0]).toBe("idm");
    expect(folders[1]).toMatch(/^idm\.broken-\d{8}T\d{6}Z$/);
    expect(folders[2]).toBe("search");
    expect(folders[3]).toMatch(/^search\.broken-\d{8}T\d{6}Z$/);
    expect(readFileSync(join(box.data, folders[1], "idm.boltdb"), "utf8")).toContain("dn2id");
    expect(existsSync(join(box.data, folders[3], "bleve-v5", "store", "root.bolt"))).toBe(true);
    expect(box.values.opencloud.admin_password).toHaveLength(40);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("an empty password OpenCloud answers with after a restart keeps its search index and accounts", async () => {
    const box = fakeOpenCloud({ anna: "a-long-password" }, owner, undefined, "", false, "broken");
    const fakeFetch = globalThis.fetch;
    let probes = 0;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      String(input).endsWith("/.well-known/openid-configuration") && ++probes < 3 ? new Response(null, { status: 502 }) : fakeFetch(input, init)) as typeof fetch;
    await configure(box.ctx);
    expect(readdirSync(box.data).sort()).toEqual(["idm", "search"]);
    expect(box.updates).toEqual([]);
  });
  test("a whitespace password whose first start failed gets a new one and a clean start", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "   ", false, "broken");
    await configure(box.ctx);
    expect(box.values.opencloud.admin_password).toHaveLength(40);
    expect(readdirSync(box.data).filter((name) => name.includes(".broken-"))).toHaveLength(2);
    expect(box.accounts).toEqual({ anna: "a-long-password" });
  });
  test("a password a script update already wrote over a failed first start: the folders are moved aside and OpenCloud restarted", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "broken");
    await configure(box.ctx);
    const folders = readdirSync(box.data).sort();
    expect(folders.filter((name) => name.includes(".broken-"))).toHaveLength(2);
    expect(folders).toContain("idm");
    expect(folders).toContain("search");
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
    expect(readdirSync(box.data).sort()).toEqual(["idm", "search"]);
  });
  test("an empty password on an install that has its accounts gets a new one, and its folders stay", async () => {
    const box = fakeOpenCloud({ anna: "a-long-password" }, owner, undefined, "", false, "healthy");
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      String(input).endsWith("/.well-known/openid-configuration") && box.updates.length === 0 ? new Response(null, { status: 502 }) : fakeFetch(input, init)) as typeof fetch;
    await configure(box.ctx);
    expect(readdirSync(box.data).sort()).toEqual(["idm", "search"]);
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
    expect(readdirSync(box.data).sort()).toEqual(["idm", "search"]);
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
    expect(readdirSync(box.data)).toEqual([]);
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
  test("after an upgrade a working OpenCloud is left alone and nothing is asked", async () => {
    const box = fakeOpenCloud({ admin: "generated-chart-password" }, undefined, undefined, "generated-chart-password", false, "healthy");
    (box.ctx as unknown as { event: string }).event = "onAfterUpgrade";
    await configure(box.ctx);
    expect(box.events).toEqual(["skip:up", "skip:admin"]);
    expect(box.asked).toEqual([]);
    expect(box.calls).toEqual([]);
  });
  test("after an upgrade a failed first start is repaired without a click", async () => {
    const box = fakeOpenCloud({}, undefined, owner, "", false, "broken");
    (box.ctx as unknown as { event: string }).event = "onAfterUpgrade";
    await configure(box.ctx);
    expect(box.values.opencloud.admin_password).toHaveLength(40);
    expect(readdirSync(box.data).filter((name) => name.includes(".broken-"))).toHaveLength(2);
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
    expect(readdirSync(box.data).filter((name) => name.startsWith("search."))).toEqual([]);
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
    expect(readdirSync(box.data).sort()).toEqual(["idm", "search"]);
    expect(existsSync(join(box.data, "idm", "idm.boltdb"))).toBe(true);
  });
  for (const [name, live, accounts] of [
    ["a running install with a chart password", "generated-chart-password", { anna: "a-long-password", admin: "generated-chart-password" }],
    ["a running install with a whitespace password", "   ", { admin: "   " }],
    ["a running install from before the chart password", undefined, { admin: "admin" }],
  ] as const) {
    test(`${name} keeps its search index and accounts`, async () => {
      const box = fakeOpenCloud({ ...accounts }, owner, undefined, live, false, "healthy");
      await configure(box.ctx);
      expect(readdirSync(box.data).sort()).toEqual(["idm", "search"]);
      expect(box.updates).toEqual([]);
    });
  }
  test("a non-blank password OpenCloud doesn't answer with keeps a working install's search index and accounts", async () => {
    const box = fakeOpenCloud({}, owner, undefined, "generated-chart-password", false, "healthy");
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      String(input).endsWith("/.well-known/openid-configuration") ? new Response(null, { status: 502 }) : fakeFetch(input, init)) as typeof fetch;
    await expect(configure(box.ctx)).rejects.toThrow("fail: OpenCloud didn't start in time");
    expect(readdirSync(box.data).sort()).toEqual(["idm", "search"]);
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
