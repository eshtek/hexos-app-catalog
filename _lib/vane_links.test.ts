import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HookContext } from "./hook_context";
import * as links from "../vane/connect_ollama";

const connectOllama = links.run;

// Vane's link to Ollama against a fake Vane, read at Vane 1.12.2 (src/app/api/config/route.ts,
// src/app/api/providers/route.ts, src/app/api/providers/[id]/route.ts). Vane has no sign-in and
// keeps a list of connections: the link adds or moves only this box's Ollama, and leaves every
// other connection as it is.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const VANE = "box.test:30421";
const OLLAMA = "http://box.test:30068";

interface Provider {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  chatModels: unknown[];
  embeddingModels: unknown[];
  hash: string;
}

const provider = (id: string, type: string, config: Record<string, unknown>, name = "Ollama"): Provider => ({
  id,
  name,
  type,
  config,
  chatModels: [],
  embeddingModels: [],
  hash: `hash-${id}`,
});

const TRANSFORMERS = provider("builtin", "transformers", {}, "Transformers");
const OPENAI = provider("openai-1", "openai", { apiKey: "sk-owner", baseURL: "https://api.openai.com/v1" }, "OpenAI");

interface Options {
  /** Vane's connections before the run. */
  providers?: Provider[];
  /** Where HexOS finds this box's Ollama, or null when it isn't installed. */
  ollamaUrl?: string | null;
  /** Addresses where an Ollama answers now, by "host:port". */
  answering?: string[];
  /**
   * What goes wrong: Vane doesn't answer at all; its connections list never answers in time (it asks
   * every connection for its models); reading its settings, which asks them too, runs out of time, or
   * gets no answer, a 500, or no list of connections; the write gets no answer; or Vane refuses the change.
   */
  outage?: "down" | "slowProviders" | "slowRead" | "readDown" | "readError" | "noList" | "writeDown" | "refuse";
}

function vane(options: Options = {}) {
  const checkpoints: string[] = [];
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  const providers = structuredClone(options.providers ?? [TRANSFORMERS]);
  const answering = new Set(options.answering ?? ["box.test:30068"]);
  const json = (value: unknown, status = 200) => Response.json(value, { status });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    if (url.host !== VANE) {
      if (url.pathname === "/api/version" && answering.has(url.host)) return json({ version: "0.12.0" });
      throw new TypeError("fetch failed");
    }
    if (options.outage === "down") throw new TypeError("fetch failed");
    // Its page reads only the settings Vane holds, and answers with or without setup finished
    if (url.pathname === "/" && method === "GET") return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
    if (url.pathname === "/api/providers" && method === "GET") {
      if (options.outage === "slowProviders") throw new DOMException("The operation timed out.", "TimeoutError");
      // Only these four fields of each connection: no type and no address
      return json({ providers: providers.map(({ id, name, chatModels, embeddingModels }) => ({ id, name, chatModels, embeddingModels })) });
    }
    if (url.pathname === "/api/config" && method === "GET") {
      if (options.outage === "slowRead") throw new DOMException("The operation timed out.", "TimeoutError");
      if (options.outage === "readDown") throw new TypeError("fetch failed");
      if (options.outage === "readError") return json({ message: "An error has occurred." }, 500);
      if (options.outage === "noList") return json({ values: { search: { searxngURL: "" } }, fields: {} });
      return json({ values: { modelProviders: providers, search: { searxngURL: "" } }, fields: {} });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    writes.push({ method, path: url.pathname, body });
    if (options.outage === "writeDown") throw new TypeError("fetch failed");
    if (options.outage === "refuse") return json({ message: "An error has occurred." }, 500);
    const missing = () => json({ message: "Missing required fields." }, 400);
    if (url.pathname === "/api/providers" && method === "POST") {
      if (!body.type || !body.name || !body.config) return missing();
      const added = provider(`new-${providers.length}`, String(body.type), body.config as Record<string, unknown>, String(body.name));
      providers.push(added);
      return json({ provider: added });
    }
    const id = url.pathname.match(/^\/api\/providers\/([^/]+)$/)?.[1];
    if (id && method === "PATCH") {
      if (!body.name || !body.config) return missing();
      const found = providers.find((each) => each.id === decodeURIComponent(id));
      if (!found) return json({ message: "An error has occurred." }, 500);
      found.name = String(body.name);
      found.config = body.config as Record<string, unknown>;
      return json({ provider: found });
    }
    throw new Error(`Unexpected request: ${method} ${url.host}${url.pathname}`);
  }) as typeof fetch;

  const context = {
    baseUrl: `http://${VANE}`,
    host: "box.test",
    getInstalledAppUrl: async (id: string) => (id === "ollama" ? (options.ollamaUrl === undefined ? OLLAMA : options.ollamaUrl) : null),
    waitForApp: async (path: string) => {
      const response = await fetch(`http://${VANE}${path}`).catch(() => undefined);
      if (!response?.ok) throw new Error(`App did not respond at ${path}`);
      return response;
    },
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string) => {
      checkpoints.push(id);
    },
    skipCheckpoint: async (id: string, message?: string) => {
      checkpoints.push(`skipped:${id}:${message}`);
    },
    sleep: async () => {},
    log: () => {},
    fail: (message: string, context?: Array<{ label: string; value: string }>) => {
      throw new Error(context?.length ? `${message} (${context.map((each) => each.value).join("; ")})` : message);
    },
  } as unknown as HookContext;
  return { context, providers, writes, checkpoints };
}

describe("Vane's link to Ollama", () => {
  test("with no Ollama connection yet, this box's Ollama is added under the name Ollama", async () => {
    const { context, writes, checkpoints } = vane();
    await connectOllama(context);
    expect(writes).toEqual([{ method: "POST", path: "/api/providers", body: { type: "ollama", name: "Ollama", config: { baseURL: OLLAMA } } }]);
    expect(checkpoints).toEqual(["locate", "configure"]);
  });

  test("a Vane that already reaches this Ollama is left as it is", async () => {
    const { context, writes, checkpoints } = vane({ providers: [TRANSFORMERS, provider("ours", "ollama", { baseURL: OLLAMA })] });
    await connectOllama(context);
    expect(writes).toHaveLength(0);
    expect(checkpoints).toEqual(["locate", "skipped:configure:Vane already uses this Ollama"]);
  });

  test("the same address written with a trailing slash counts as this Ollama", async () => {
    const { context, writes, checkpoints } = vane({ providers: [provider("ours", "ollama", { baseURL: `${OLLAMA}/` })] });
    await connectOllama(context);
    expect(writes).toHaveLength(0);
    expect(checkpoints).toEqual(["locate", "skipped:configure:Vane already uses this Ollama"]);
  });

  test("Ollama on a new port moves this box's old connection, which keeps its name and other settings", async () => {
    const old = provider("ours", "ollama", { baseURL: "http://box.test:30050", extra: "kept" }, "My Ollama");
    const { context, writes, providers, checkpoints } = vane({ providers: [TRANSFORMERS, old] });
    await connectOllama(context);
    expect(writes).toEqual([{ method: "PATCH", path: "/api/providers/ours", body: { name: "My Ollama", config: { baseURL: OLLAMA, extra: "kept" } } }]);
    expect(providers).toHaveLength(2);
    expect(checkpoints).toEqual(["locate", "configure"]);
  });

  test("a connection with no name gets the name Ollama when it moves, since Vane needs one", async () => {
    const { context, writes } = vane({ providers: [provider("ours", "ollama", { baseURL: "http://box.test:30050" }, "")] });
    await connectOllama(context);
    expect(writes).toEqual([{ method: "PATCH", path: "/api/providers/ours", body: { name: "Ollama", config: { baseURL: OLLAMA } } }]);
  });

  test("another Ollama on this box that still answers is kept, and this one is added", async () => {
    const mine = provider("mine", "ollama", { baseURL: "http://box.test:11434" }, "Mine");
    const { context, writes } = vane({ providers: [mine], answering: ["box.test:30068", "box.test:11434"] });
    await connectOllama(context);
    expect(writes).toEqual([{ method: "POST", path: "/api/providers", body: { type: "ollama", name: "Ollama", config: { baseURL: OLLAMA } } }]);
  });

  test("a connection to another computer that's switched off is kept, and this one is added", async () => {
    const remote = provider("remote", "ollama", { baseURL: "http://remote.test:11434" }, "Remote");
    const { context, writes } = vane({ providers: [remote] });
    await connectOllama(context);
    expect(writes).toEqual([{ method: "POST", path: "/api/providers", body: { type: "ollama", name: "Ollama", config: { baseURL: OLLAMA } } }]);
  });

  test("other kinds of connection are never written to, even one on this box", async () => {
    const local = provider("lmstudio", "lmstudio", { baseURL: "http://box.test:1234" }, "LM Studio");
    const { context, writes } = vane({ providers: [TRANSFORMERS, OPENAI, local] });
    await connectOllama(context);
    expect(writes.map((write) => [write.method, write.path])).toEqual([["POST", "/api/providers"]]);
  });

  test("an Ollama connection with no address is never taken for this one", async () => {
    const odd = provider("odd", "ollama", {});
    const { context, writes } = vane({ providers: [odd] });
    await connectOllama(context);
    expect(writes.map((write) => [write.method, write.path])).toEqual([["POST", "/api/providers"]]);
  });

  test("with no Ollama installed, the link stops and sends Vane nothing", async () => {
    const { context, writes } = vane({ ollamaUrl: null });
    await expect(connectOllama(context)).rejects.toThrow("Ollama isn't installed, or HexOS can't find its port");
    expect(writes).toHaveLength(0);
  });

  test("a Vane that isn't answering asks the owner to wait for it", async () => {
    const { context, writes } = vane({ outage: "down" });
    await expect(connectOllama(context)).rejects.toThrow("Vane isn't answering yet. Wait a minute for it to start, then run this again.");
    expect(writes).toHaveLength(0);
  });

  test("a Vane that refuses the change says so, with its reason", async () => {
    const { context } = vane({ outage: "refuse" });
    await expect(connectOllama(context)).rejects.toThrow("Vane didn't take Ollama's address (500 {\"message\":\"An error has occurred.\"})");
  });

  test("a connection that's switched off and holds up Vane's list of connections doesn't stop the link", async () => {
    const remote = provider("remote", "ollama", { baseURL: "http://remote.test:11434" }, "Remote");
    const { context, writes, checkpoints } = vane({ providers: [remote], outage: "slowProviders" });
    await connectOllama(context);
    expect(writes).toEqual([{ method: "POST", path: "/api/providers", body: { type: "ollama", name: "Ollama", config: { baseURL: OLLAMA } } }]);
    expect(checkpoints).toEqual(["locate", "configure"]);
  });

  test("settings held up past the link's patience by a connection point the owner at Vane's connections, and nothing is written", async () => {
    const remote = provider("remote", "ollama", { baseURL: "http://remote.test:11434" }, "Remote");
    const { context, writes } = vane({ providers: [remote], outage: "slowRead" });
    await expect(connectOllama(context)).rejects.toThrow("Vane took too long to list its connections. One of them may not be answering: check them in Vane's settings, then run this again.");
    expect(writes).toHaveLength(0);
  });

  test("settings Vane can't read stop the link with the status, and nothing is written", async () => {
    const { context, writes } = vane({ outage: "readError" });
    await expect(connectOllama(context)).rejects.toThrow("HexOS couldn't read Vane's connections (500 ");
    expect(writes).toHaveLength(0);
  });

  test("settings with no list of connections stop the link, and nothing is written", async () => {
    const { context, writes } = vane({ outage: "noList" });
    await expect(connectOllama(context)).rejects.toThrow("HexOS couldn't read Vane's connections (Vane gave no list of connections)");
    expect(writes).toHaveLength(0);
  });

  test("a Vane that stops answering before its settings are read asks for another run, and nothing is written", async () => {
    const { context, writes } = vane({ outage: "readDown" });
    await expect(connectOllama(context)).rejects.toThrow("Vane stopped answering. Run this again. (fetch failed)");
    expect(writes).toHaveLength(0);
  });

  test("a Vane that stops answering during the change asks for another run, and keeps its connections", async () => {
    const { context, providers } = vane({ outage: "writeDown" });
    await expect(connectOllama(context)).rejects.toThrow("Vane stopped answering. Run this again. (fetch failed)");
    expect(providers).toEqual([TRANSFORMERS]);
  });
});

describe("Vane's script", () => {
  interface Script {
    requirements: { ports: number[] };
    ensure_directories_exists: Array<{ path: string; owner?: unknown; snapshot?: unknown }>;
    app_values: { vane: { searxng_api_url: string }; storage: { data: string; additional_storage?: string[] } };
    hooks: Array<Record<string, unknown>>;
  }
  const read = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, "..", name), "utf-8")) as Script;
  const script = read("vane.json");

  test("declares the link this file serves, which doesn't run again when Ollama's model changes", () => {
    const hook = script.hooks.find((each) => each.script === "vane/connect_ollama.ts");
    expect(hook).toMatchObject({ id: "connect-ollama", kind: "connect", rerun: "converge", entrypoint: "run" });
    expect(hook).not.toHaveProperty("rerunsOn");
    // The validator checks only that the entrypoint is text, not that the file exports it
    expect(typeof (links as Record<string, unknown>)[String(hook?.entrypoint)]).toBe("function");
  });

  // Vane takes SearXNG's address from the chart only while it holds none, so a new Vane must look where
  // SearXNG's own script puts SearXNG; if SearXNG's port changes, new installs would search a dead address
  test("Vane's search address is where SearXNG's own script puts SearXNG", () => {
    const searxngPort = read("searxng.json").requirements.ports[0];
    expect(script.app_values.vane.searxng_api_url).toBe(`http://$SERVER_LAN_IP:${searxngPort}`);
  });

  // The chart runs Vane as 568 (apps) with every capability dropped, and with a host path its
  // permissions step does nothing, so a folder made with default ownership couldn't be written
  test("Vane's data folder belongs to apps, is snapshotted, and is the folder Vane mounts", () => {
    const data = script.ensure_directories_exists.find((entry) => entry.path.endsWith("/vane/data"));
    expect(data).toEqual({ path: "$LOCATION(ApplicationsPerformance)/vane/data", owner: { user: "apps" }, snapshot: { id: "data" } });
    expect(script.app_values.storage.data).toBe(`$HOST_PATH(${data?.path})`);
  });

  // Vane's default embedding model (Transformers) downloads from Hugging Face into its package's own
  // folder, which belongs to root in the image, so as 568 it kept nothing: every start fetched the
  // model again (90 MB) and every search fetched its tokenizer. Read at Vane 1.12.2 (transformers.js 3.8.1).
  test("the embedding model Vane downloads is kept in a folder of its own that apps can write", () => {
    const models = script.ensure_directories_exists.find((entry) => entry.path.endsWith("/vane/models"));
    expect(models).toEqual({ path: "$LOCATION(ApplicationsPerformance)/vane/models", owner: { user: "apps" } });
    expect(script.app_values.storage.additional_storage).toEqual([
      `$MOUNTED_HOST_PATH(${models?.path}, /home/vane/node_modules/@huggingface/transformers/.cache)`,
    ]);
  });
});
