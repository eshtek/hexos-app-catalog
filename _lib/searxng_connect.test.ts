import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as links from "../searxng/connect";
import type { HookContext } from "./hook_context";

const { anythingLlm, openWebui, vane } = links;

// SearXNG gives a chat app private web search: it first lets SearXNG answer json, which it reads
// only at its start, then points the app's search at it. AnythingLLM takes its search address and
// engine without a sign-in on a fresh install, and refuses both once it has a password. Vane takes
// SearXNG's address through its config API, which has no sign-in (read at Vane 1.12.2).

const SEARXNG = "http://10.0.0.5:30053";
const ANYTHING = "http://10.0.0.5:30239";
const OPEN_WEBUI = "http://10.0.0.5:30080";
const VANE = "http://10.0.0.5:30421";

let folder: string;
let restarts: number;
let calls: Array<{ url: string; body?: unknown }>;
let status: Record<string, number>;
let installed: Record<string, string>;
let checkpoints: string[];
/** Paths where the fetch gets no answer at all. */
let down: string[];

function ctx(): HookContext {
  return {
    baseUrl: SEARXNG,
    mounts: [{ hostPath: "/mnt/pool/searxng/config", containerPath: "/etc/searxng", localPath: folder }],
    signIn: { username: "admin", password: "correct horse", email: "owner@example.com" },
    getInstalledAppUrl: async (app: string) => installed[app] ?? null,
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string) => {
      checkpoints.push(id);
    },
    skipCheckpoint: async (id: string) => {
      checkpoints.push(`skipped:${id}`);
    },
    sleep: async () => {},
    restartApp: async () => {
      restarts++;
    },
    waitForApp: async () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "searxng-"));
  writeFileSync(join(folder, "settings.yml"), "use_default_settings: true\nserver:\n  secret_key: abc\n");
  restarts = 0;
  calls = [];
  status = {};
  installed = { "anything-llm": ANYTHING, "open-webui": OPEN_WEBUI, vane: VANE };
  checkpoints = [];
  down = [];
  spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (down.includes(path)) throw new TypeError("fetch failed");
    if (path === "/api/v1/auths/signin") return Response.json({ token: "t" });
    if (path === "/api/v1/retrieval/config") return Response.json({ web: { RESULT_COUNT: 3 } });
    return new Response("{}", { status: status[path] ?? 200, statusText: status[path] ? "Unauthorized" : "OK" });
  }) as typeof fetch);
});
afterEach(() => {
  (globalThis.fetch as unknown as { mockRestore: () => void }).mockRestore();
  rmSync(folder, { recursive: true, force: true });
});

const settings = () => readFileSync(join(folder, "settings.yml"), "utf-8");

describe("SearXNG's link to AnythingLLM", () => {
  test("lets SearXNG answer json, then gives AnythingLLM its search address before choosing it", async () => {
    await anythingLlm(ctx());
    expect(settings()).toContain("search:\n  formats:\n    - html\n    - json\n");
    expect(settings()).toStartWith("use_default_settings: true\n");
    expect(restarts).toBe(1);
    expect(calls.map((call) => [call.url, call.body])).toEqual([
      [`${ANYTHING}/api/system/update-env`, { AgentSearXNGApiUrl: `${SEARXNG}/search` }],
      [`${ANYTHING}/api/admin/system-preferences`, { agent_search_provider: "searxng-engine" }],
    ]);
  });

  test("leaves SearXNG alone when it already answers json, so a second run doesn't restart it", async () => {
    await anythingLlm(ctx());
    await anythingLlm(ctx());
    expect(restarts).toBe(1);
    expect(settings().match(/- json/g)).toHaveLength(1);
  });

  test("doesn't add a second search section to settings the owner wrote", async () => {
    writeFileSync(join(folder, "settings.yml"), "search:\n  safe_search: 1\n");
    await expect(anythingLlm(ctx())).rejects.toThrow("already have a search section");
    expect(settings()).toBe("search:\n  safe_search: 1\n");
    expect(calls).toHaveLength(0);
  });

  test("tells the owner where to choose SearXNG when AnythingLLM has a password, and chooses nothing", async () => {
    status["/api/system/update-env"] = 401;
    await expect(anythingLlm(ctx())).rejects.toThrow(`choose SearXNG and enter ${SEARXNG}/search`);
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/system/update-env"]);
  });
});

describe("SearXNG's link to Open WebUI", () => {
  test("lets SearXNG answer json, then turns on Open WebUI's web search, keeping its other settings", async () => {
    await openWebui(ctx());
    expect(restarts).toBe(1);
    const update = calls.find((call) => call.url.endsWith("/api/v1/retrieval/config/update"));
    expect(update?.body).toEqual({
      web: { RESULT_COUNT: 3, ENABLE_WEB_SEARCH: true, WEB_SEARCH_ENGINE: "searxng", SEARXNG_QUERY_URL: `${SEARXNG}/search?q=<query>` },
    });
  });
});

describe("SearXNG's link to Vane", () => {
  const sentToVane = () => calls.filter((call) => call.url.startsWith(VANE) && call.body !== undefined).map((call) => [call.url, call.body]);

  test("lets SearXNG answer json, then gives Vane SearXNG's address", async () => {
    await vane(ctx());
    expect(settings()).toContain("search:\n  formats:\n    - html\n    - json\n");
    expect(restarts).toBe(1);
    expect(sentToVane()).toEqual([[`${VANE}/api/config`, { key: "search.searxngURL", value: SEARXNG }]]);
    expect(checkpoints).toEqual(["formats", "configure"]);
  });

  test("still gives Vane the address when SearXNG already answers json, without restarting it", async () => {
    writeFileSync(join(folder, "settings.yml"), "use_default_settings: true\nsearch:\n  formats:\n    - html\n    - json\n");
    await vane(ctx());
    expect(restarts).toBe(0);
    expect(checkpoints).toEqual(["skipped:formats", "configure"]);
    expect(sentToVane()).toEqual([[`${VANE}/api/config`, { key: "search.searxngURL", value: SEARXNG }]]);
  });

  test.each([
    ["a one-line list", "search:\n  formats: [html, json]\n"],
    ["a quoted item", 'search:\n  formats:\n    - html\n    - "json"\n'],
    ["an item with a note after it", "search:\n  formats:\n    - html\n    - json # for Vane\n"],
  ])("takes json the owner allowed as %s, and leaves their settings as they wrote them", async (_, section) => {
    const written = `use_default_settings: true\n${section}`;
    writeFileSync(join(folder, "settings.yml"), written);
    await vane(ctx());
    expect(settings()).toBe(written);
    expect(restarts).toBe(0);
    expect(checkpoints).toEqual(["skipped:formats", "configure"]);
  });

  test("a search section whose formats leave json out still stops the link", async () => {
    writeFileSync(join(folder, "settings.yml"), "use_default_settings: true\nsearch:\n  formats: [html, csv]\n  # json is off\n");
    await expect(vane(ctx())).rejects.toThrow("already have a search section");
    expect(restarts).toBe(0);
  });

  test("with no Vane installed, the link stops before it changes SearXNG", async () => {
    delete installed.vane;
    const before = readFileSync(join(folder, "settings.yml"));
    await expect(vane(ctx())).rejects.toThrow("Vane isn't installed, or HexOS can't find its port");
    expect(readFileSync(join(folder, "settings.yml")).equals(before)).toBe(true);
    expect(restarts).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("a Vane that refuses the address says so", async () => {
    status["/api/config"] = 500;
    await expect(vane(ctx())).rejects.toThrow("Vane didn't take SearXNG's address");
  });

  test("a Vane that isn't answering asks the owner to wait for it, and is sent nothing", async () => {
    status["/"] = 503;
    await expect(vane(ctx())).rejects.toThrow("Vane isn't answering yet. Wait a minute for it to start, then run this again.");
    expect(calls.filter((call) => call.url === `${VANE}/`)).toHaveLength(10);
    expect(sentToVane()).toHaveLength(0);
  });

  test("a list of connections that doesn't answer, as when one is switched off, doesn't stop the link", async () => {
    status["/api/providers"] = 503;
    await vane(ctx());
    expect(sentToVane()).toEqual([[`${VANE}/api/config`, { key: "search.searxngURL", value: SEARXNG }]]);
  });

  test("a Vane that stops answering while it's given the address asks for another run", async () => {
    down.push("/api/config");
    await expect(vane(ctx())).rejects.toThrow("Vane stopped answering. Run this again.");
    expect(checkpoints).not.toContain("configure");
  });

  // The validator checks only that a hook's entrypoint is text, not that its file exports it
  test("searxng.json declares the link to Vane, served by a function of that name", () => {
    const script = JSON.parse(readFileSync(join(import.meta.dir, "..", "searxng.json"), "utf-8")) as { hooks: Array<Record<string, unknown>> };
    const hook = script.hooks.find((each) => each.id === "connect-vane");
    expect(hook).toMatchObject({ script: "searxng/connect.ts", entrypoint: "vane", kind: "connect", rerun: "converge" });
    expect(hook).not.toHaveProperty("rerunsOn");
    expect(typeof (links as Record<string, unknown>)[String(hook?.entrypoint)]).toBe("function");
    const apps = (hook?.conditions as Array<{ app: string }>).map((condition) => condition.app);
    expect(apps).toContain("vane");
    expect(apps).toContain("searxng");
  });
});
