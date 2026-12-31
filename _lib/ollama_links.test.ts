import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextMount, HookContext } from "./hook_context";

// The Ollama links of OpenClaw, OpenCode, AnythingLLM and Hermes against a fake Ollama and
// AnythingLLM, read at OpenClaw 2026.10 and 2026.11, OpenCode 1.19.5, AnythingLLM 1.19 and Hermes
// 0.22.7. The settings files are the owner's: one HexOS can't read as plain JSON stays byte for byte,
// every key HexOS doesn't set survives, the old file is copied beside the new one first, and a run
// that changes nothing writes nothing and doesn't restart the app. Each app gets the context Ollama
// runs at, and a box that doesn't say it leaves the app's context settings as they are.

const real = { ...fs };
/** Owner changes need root, so the test only records them. */
const owned: string[] = [];
/** When set, a save (or only one to a path with this in it) writes half the file and then fails, as a full disk would. */
let failingWrites: boolean | string = false;
mock.module("node:fs", () => ({
  ...real,
  chownSync: (path: string) => {
    owned.push(path);
  },
  writeFileSync: (path: string, data: string, options?: fs.WriteFileOptions) => {
    if (typeof failingWrites === "string" ? !path.includes(failingWrites) : !failingWrites) return real.writeFileSync(path, data, options);
    real.writeFileSync(path, String(data).slice(0, String(data).length / 2), options);
    throw new Error("ENOSPC: no space left on device");
  },
}));
const { run: connectOpenClaw, withOllama: openClawWithOllama } = await import("../openclaw/connect_ollama");
const { run: connectOpenCode } = await import("../opencode/connect_ollama");
const { run: connectAnythingLlm } = await import("../anything-llm/connect_ollama");
const { run: connectHermes } = await import("../hermes-agent/connect_ollama");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  failingWrites = false;
  owned.length = 0;
});
afterAll(() => {
  mock.module("node:fs", () => real);
});

const OLLAMA = "http://ollama.test:30068";
const MODEL = "llama3.2:3b";

class Skipped extends Error {}

/** The ids of running containers, or "unreadable" when Docker can't be read. */
type Containers = string[] | "unreadable";

interface Options {
  mounts?: ContextMount[];
  /** What Ollama lists, or "down" when it doesn't answer. */
  tags?: Array<{ name: string }> | "down";
  /** The model the owner chose with Ollama's Choose a model, which may still be downloading. */
  wanted?: string;
  /** The context Ollama runs at, which a box from before it doesn't say. */
  contextLength?: number;
  baseUrl?: string;
  /** The app's running containers, ["a"] unless given, or what each read answers in turn, the last from then on. "missing" is a server from before they could be read. */
  containers?: Containers | "missing" | { reads: Containers[] };
  /** Refuses the app's restart. */
  refuseRestart?: boolean;
  /** Another app's API, by host. */
  apps?: Record<string, (path: string, init?: RequestInit) => Response>;
}

function harness(options: Options = {}) {
  const checkpoints: string[] = [];
  let restarts = 0;
  const { containers = ["a"] } = options;
  const reads = typeof containers === "object" && "reads" in containers ? [...containers.reads] : [containers as Containers];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === "ollama.test:30068") {
      if (options.tags === "down") throw new TypeError("fetch failed");
      if (url.pathname === "/api/tags") return Response.json({ models: options.tags ?? [{ name: MODEL }] });
    }
    const app = options.apps?.[url.host];
    if (app) return app(url.pathname, init);
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.host}${url.pathname}`);
  }) as typeof fetch;
  const ctx = {
    baseUrl: options.baseUrl ?? "",
    host: "box.test",
    mounts: options.mounts ?? [],
    getInstalledAppUrl: async (id: string) => (id === "ollama" ? OLLAMA : null),
    readLocalAiHardware: async () => ({
      cards: [],
      ollama: {
        models: [],
        ...(options.wanted ? { wanted: options.wanted } : {}),
        ...(options.contextLength !== undefined ? { contextLength: options.contextLength } : {}),
      },
    }),
    waitForApp: async () => new Response("ok"),
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string) => {
      checkpoints.push(id);
    },
    skipCheckpoint: async (id: string) => {
      checkpoints.push(`skipped:${id}`);
    },
    restartApp: async () => {
      if (options.refuseRestart) throw new Error("This app can't restart right now");
      restarts++;
    },
    ...(containers === "missing"
      ? {}
      : {
          appContainers: async () => {
            const read = reads.length > 1 ? reads.shift() : reads[0];
            if (!Array.isArray(read)) throw new Error("Docker answered 500");
            return read.map((id) => ({ id }));
          },
        }),
    sleep: async () => {},
    log: () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
    skip: (message: string) => {
      throw new Skipped(message);
    },
  } as unknown as HookContext;
  return { ctx, checkpoints, restarts: () => restarts };
}

const folderFiles = (folder: string) => (real.existsSync(folder) ? real.readdirSync(folder).sort() : []);
const modeOf = (path: string) => real.statSync(path).mode & 0o777;

describe("OpenClaw's link to Ollama", () => {
  /** OpenClaw's home folder, with its settings file when given. */
  function openClaw(text?: string, mode = 0o600) {
    const home = real.mkdtempSync(join(tmpdir(), "openclaw-home-"));
    const folder = join(home, ".openclaw");
    const path = join(folder, "openclaw.json");
    if (text !== undefined) {
      real.mkdirSync(folder);
      real.writeFileSync(path, text);
      real.chmodSync(path, mode);
    }
    const mounts = [{ containerPath: "/home/node", hostPath: "/mnt/apps/openclaw/config", localPath: home }];
    return { folder, path, mounts };
  }

  test("a missing settings file is made with Ollama as the provider and default model, and OpenClaw restarts", async () => {
    const { folder, path, mounts } = openClaw();
    const { ctx, checkpoints, restarts } = harness({ mounts });
    await connectOpenClaw(ctx);
    expect(JSON.parse(real.readFileSync(path, "utf-8"))).toEqual({
      models: { providers: { ollama: { baseUrl: OLLAMA, apiKey: "ollama-local", api: "ollama", models: [{ id: MODEL, name: MODEL }] } } },
      agents: { defaults: { model: { primary: `ollama/${MODEL}` } } },
    });
    expect(modeOf(path)).toBe(0o600);
    expect(folderFiles(folder)).toEqual(["openclaw.json"]);
    expect(owned).toContain(folder);
    expect(restarts()).toBe(1);
    expect(checkpoints).toEqual(["locate", "configure"]);
  });

  test("a file with comments, as JSON5 allows, is left byte for byte and nothing restarts", async () => {
    const text = '{\n  // my gateway\n  gateway: { mode: "local" },\n  agents: { defaults: { model: "anthropic/claude" } },\n}\n';
    const { folder, path, mounts } = openClaw(text);
    const { ctx, restarts } = harness({ mounts });
    const run = connectOpenClaw(ctx);
    await expect(run).rejects.toBeInstanceOf(Skipped);
    await expect(run).rejects.toThrow("OpenClaw's settings file has comments or isn't plain JSON, so HexOS won't rewrite it");
    expect(real.readFileSync(path, "utf-8")).toBe(text);
    expect(folderFiles(folder)).toEqual(["openclaw.json"]);
    expect(restarts()).toBe(0);
  });

  test.skipIf(process.getuid?.() === 0)("a file HexOS can't read is left as it is and nothing restarts", async () => {
    const { path, mounts } = openClaw('{ "gateway": { "mode": "local" } }\n', 0o000);
    const { ctx, restarts } = harness({ mounts });
    try {
      const run = connectOpenClaw(ctx);
      await expect(run).rejects.toBeInstanceOf(Skipped);
      await expect(run).rejects.toThrow("HexOS couldn't read OpenClaw's settings file");
      expect(restarts()).toBe(0);
    } finally {
      real.chmodSync(path, 0o600);
    }
    expect(real.readFileSync(path, "utf-8")).toBe('{ "gateway": { "mode": "local" } }\n');
  });

  test("the owner's settings survive, the old file is kept beside the new one, and its permissions stay", async () => {
    const owner = {
      meta: { lastTouchedVersion: "2026.10.10" },
      gateway: { mode: "local", auth: { mode: "token" } },
      models: {
        mode: "merge",
        providers: {
          anthropic: { baseUrl: "https://api.anthropic.com", apiKey: "sk-owner", models: [{ id: "claude", name: "Claude" }] },
          ollama: { baseUrl: "http://old.test:11434", apiKey: "owner-key", api: "ollama", models: [{ id: "qwen3:8b", name: "Qwen", contextWindow: 32768 }] },
        },
      },
      agents: { defaults: { workspace: "~/work", model: { primary: "anthropic/claude", fallbacks: ["ollama/qwen3:8b"] } }, list: [{ id: "main" }] },
    };
    const text = `${JSON.stringify(owner, null, 2)}\n`;
    const { folder, path, mounts } = openClaw(text, 0o640);
    const { ctx, restarts } = harness({ mounts });
    await connectOpenClaw(ctx);
    const saved = JSON.parse(real.readFileSync(path, "utf-8"));
    expect(saved.meta).toEqual(owner.meta);
    expect(saved.gateway).toEqual(owner.gateway);
    expect(saved.models.mode).toBe("merge");
    expect(saved.models.providers.anthropic).toEqual(owner.models.providers.anthropic);
    expect(saved.models.providers.ollama).toEqual({
      baseUrl: OLLAMA,
      api: "ollama",
      apiKey: "owner-key",
      models: [
        { id: "qwen3:8b", name: "Qwen", contextWindow: 32768 },
        { id: MODEL, name: MODEL },
      ],
    });
    expect(saved.agents).toEqual({ defaults: { workspace: "~/work", model: { primary: `ollama/${MODEL}`, fallbacks: ["ollama/qwen3:8b"] } }, list: [{ id: "main" }] });
    expect(real.readFileSync(`${path}.hexos-bak`, "utf-8")).toBe(text);
    expect(modeOf(path)).toBe(0o640);
    expect(folderFiles(folder)).toEqual(["openclaw.json", "openclaw.json.hexos-bak"]);
    expect(restarts()).toBe(1);
  });

  test("a default model written as one provider/model string becomes this one", () => {
    const next = openClawWithOllama({ agents: { defaults: { model: "anthropic/claude" } } }, OLLAMA, MODEL) as {
      agents: { defaults: { model: unknown } };
    };
    expect(next.agents.defaults.model).toEqual({ primary: `ollama/${MODEL}` });
  });

  test("the model's entry gets the context Ollama runs at as its contextTokens, which OpenClaw sends Ollama", async () => {
    const { path, mounts } = openClaw();
    await connectOpenClaw(harness({ mounts, contextLength: 65536 }).ctx);
    const saved = JSON.parse(real.readFileSync(path, "utf-8"));
    expect(saved.models.providers.ollama.models).toEqual([{ id: MODEL, name: MODEL, contextTokens: 65536 }]);
  });

  test("an entry the owner made for this model keeps its other fields and takes the context, and their other models stay as they were", () => {
    const owner = {
      models: {
        providers: {
          ollama: {
            baseUrl: OLLAMA,
            models: [
              { id: "qwen3:8b", name: "Qwen", contextWindow: 32768, contextTokens: 8192 },
              { id: MODEL, name: "Mine", contextWindow: 131072, contextTokens: 8192, reasoning: false },
            ],
          },
        },
      },
    };
    const next = openClawWithOllama(owner, OLLAMA, MODEL, 65536) as { models: { providers: { ollama: { models: unknown[] } } } };
    expect(next.models.providers.ollama.models).toEqual([
      { id: "qwen3:8b", name: "Qwen", contextWindow: 32768, contextTokens: 8192 },
      { id: MODEL, name: "Mine", contextWindow: 131072, contextTokens: 65536, reasoning: false },
    ]);
  });

  test("a box that doesn't say Ollama's context leaves the entry's context as the owner set it", () => {
    const listed = [{ id: MODEL, name: MODEL, contextTokens: 8192 }];
    const next = openClawWithOllama({ models: { providers: { ollama: { models: listed } } } }, OLLAMA, MODEL) as {
      models: { providers: { ollama: { models: unknown[] } } };
    };
    expect(next.models.providers.ollama.models).toEqual(listed);
  });

  test.each([0, -1, 65536.5])("a context that isn't a whole number of tokens (%d) is left out", async (contextLength) => {
    const { path, mounts } = openClaw();
    await connectOpenClaw(harness({ mounts, contextLength }).ctx);
    expect(JSON.parse(real.readFileSync(path, "utf-8")).models.providers.ollama.models).toEqual([{ id: MODEL, name: MODEL }]);
  });

  test("the model the owner chose on Ollama, still downloading, gets the context too", async () => {
    const { path, mounts } = openClaw();
    await connectOpenClaw(harness({ mounts, tags: [], wanted: "qwen3:8b", contextLength: 32768 }).ctx);
    expect(JSON.parse(real.readFileSync(path, "utf-8")).models.providers.ollama.models).toEqual([{ id: "qwen3:8b", name: "qwen3:8b", contextTokens: 32768 }]);
  });

  test("a run with the same context writes nothing, and a new context is written and OpenClaw restarts", async () => {
    const { path, mounts } = openClaw();
    await connectOpenClaw(harness({ mounts, contextLength: 32768 }).ctx);
    const written = real.statSync(path).mtimeMs;
    const same = harness({ mounts, contextLength: 32768 });
    await connectOpenClaw(same.ctx);
    expect(real.statSync(path).mtimeMs).toBe(written);
    expect(same.restarts()).toBe(0);
    const larger = harness({ mounts, contextLength: 65536 });
    await connectOpenClaw(larger.ctx);
    expect(JSON.parse(real.readFileSync(path, "utf-8")).models.providers.ollama.models).toEqual([{ id: MODEL, name: MODEL, contextTokens: 65536 }]);
    expect(larger.restarts()).toBe(1);
  });

  test("a run that changes nothing writes nothing and doesn't restart OpenClaw", async () => {
    const { folder, path, mounts } = openClaw();
    const first = harness({ mounts });
    await connectOpenClaw(first.ctx);
    const text = real.readFileSync(path, "utf-8");
    const written = real.statSync(path).mtimeMs;
    const second = harness({ mounts });
    await connectOpenClaw(second.ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(text);
    expect(real.statSync(path).mtimeMs).toBe(written);
    expect(folderFiles(folder)).toEqual(["openclaw.json"]);
    expect(second.restarts()).toBe(0);
    expect(second.checkpoints).toEqual(["locate", "skipped:configure"]);
  });

  test("a save that fails partway leaves the settings as they were and nothing restarts", async () => {
    const text = `${JSON.stringify({ gateway: { mode: "local" } }, null, 2)}\n`;
    const { folder, path, mounts } = openClaw(text);
    const { ctx, restarts } = harness({ mounts });
    failingWrites = true;
    await expect(connectOpenClaw(ctx)).rejects.toThrow("HexOS couldn't save OpenClaw's settings, so they're as they were");
    expect(real.readFileSync(path, "utf-8")).toBe(text);
    expect(folderFiles(folder)).not.toContain("openclaw.json.hexos-tmp");
    expect(restarts()).toBe(0);
  });

  test("an Ollama that doesn't answer fails with what to do, and nothing is written", async () => {
    const { folder, mounts } = openClaw();
    const { ctx, restarts } = harness({ mounts, tags: "down" });
    await expect(connectOpenClaw(ctx)).rejects.toThrow("Ollama didn't answer. Wait a minute for it to start, then run this again.");
    expect(folderFiles(folder)).toEqual([]);
    expect(restarts()).toBe(0);
  });

  test("a box that can't restart OpenClaw fails before anything is written", async () => {
    const { folder, mounts } = openClaw();
    const { ctx } = harness({ mounts });
    (ctx as { restartApp?: unknown }).restartApp = undefined;
    await expect(connectOpenClaw(ctx)).rejects.toThrow("This server's HexOS needs an update first");
    expect(folderFiles(folder)).toEqual([]);
  });
});

describe("OpenCode's link to Ollama", () => {
  /** OpenCode's data folder, with these settings files in its config folder. */
  function openCode(files: Record<string, string> = {}) {
    const data = real.mkdtempSync(join(tmpdir(), "opencode-data-"));
    const folder = join(data, ".config", "opencode");
    if (Object.keys(files).length > 0) real.mkdirSync(folder, { recursive: true });
    for (const [name, text] of Object.entries(files)) real.writeFileSync(join(folder, name), text);
    const mounts = [{ containerPath: "/data", hostPath: "/mnt/apps/opencode/data", localPath: data }];
    return { folder, mounts };
  }
  const ours = {
    npm: "@ai-sdk/openai-compatible",
    name: "Ollama",
    options: { baseURL: `${OLLAMA}/v1` },
    models: { [MODEL]: { name: MODEL, options: { reasoningEffort: "none" } } },
  };
  /** What OpenCode 1.19.5 writes on its first start when its config folder has no settings file. */
  const SEEDED = JSON.stringify({ $schema: "https://opencode.ai/config.json" }, null, 2);

  test("the opencode.jsonc OpenCode makes on its first start gets Ollama, and no second file is made", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const { ctx, restarts } = harness({ mounts });
    await connectOpenCode(ctx);
    expect(JSON.parse(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8"))).toEqual({
      $schema: "https://opencode.ai/config.json",
      provider: { ollama: ours },
      model: `ollama/${MODEL}`,
    });
    expect(folderFiles(folder)).toEqual(["opencode.jsonc", "opencode.jsonc.hexos-bak"]);
    expect(restarts()).toBe(1);
  });

  test("an opencode.jsonc with comments is left byte for byte, with no opencode.json made beside it", async () => {
    const text = '{\n  // the owner\'s theme\n  "theme": "tokyonight",\n}\n';
    const { folder, mounts } = openCode({ "opencode.jsonc": text });
    const { ctx, restarts } = harness({ mounts });
    const run = connectOpenCode(ctx);
    await expect(run).rejects.toBeInstanceOf(Skipped);
    await expect(run).rejects.toThrow("OpenCode's settings file has comments or isn't plain JSON, so HexOS won't rewrite it");
    expect(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8")).toBe(text);
    expect(folderFiles(folder)).toEqual(["opencode.jsonc"]);
    expect(restarts()).toBe(0);
  });

  test("with opencode.json and opencode.jsonc both there, the one that wins gets Ollama and the other stays as it is", async () => {
    const old = JSON.stringify({ provider: { ollama: { options: { baseURL: "http://old.test:11434/v1" } } }, model: "ollama/old" }, null, 2);
    const { folder, mounts } = openCode({ "opencode.json": old, "opencode.jsonc": SEEDED });
    await connectOpenCode(harness({ mounts }).ctx);
    expect(real.readFileSync(join(folder, "opencode.json"), "utf-8")).toBe(old);
    expect(JSON.parse(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8")).model).toBe(`ollama/${MODEL}`);
  });

  test.skipIf(process.getuid?.() === 0)("a file HexOS can't read is left as it is and nothing restarts", async () => {
    const { folder, mounts } = openCode({ "opencode.json": "{}\n" });
    const path = join(folder, "opencode.json");
    real.chmodSync(path, 0o000);
    const { ctx, restarts } = harness({ mounts });
    try {
      const run = connectOpenCode(ctx);
      await expect(run).rejects.toBeInstanceOf(Skipped);
      await expect(run).rejects.toThrow("HexOS couldn't read OpenCode's settings file");
      expect(restarts()).toBe(0);
    } finally {
      real.chmodSync(path, 0o644);
    }
    expect(folderFiles(folder)).toEqual(["opencode.json"]);
  });

  test("a box that can't restart OpenCode fails before anything is written", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const { ctx } = harness({ mounts });
    (ctx as { restartApp?: unknown }).restartApp = undefined;
    await expect(connectOpenCode(ctx)).rejects.toThrow("This server's HexOS needs an update first");
    expect(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8")).toBe(SEEDED);
    expect(folderFiles(folder)).toEqual(["opencode.jsonc"]);
  });

  test("an opencode.json with a comment is left byte for byte and nothing restarts", async () => {
    const text = '{\n  "theme": "tokyonight" // the owner\'s\n}\n';
    const { folder, mounts } = openCode({ "opencode.json": text });
    const { ctx, restarts } = harness({ mounts });
    await expect(connectOpenCode(ctx)).rejects.toBeInstanceOf(Skipped);
    expect(real.readFileSync(join(folder, "opencode.json"), "utf-8")).toBe(text);
    expect(folderFiles(folder)).toEqual(["opencode.json"]);
    expect(restarts()).toBe(0);
  });

  test("with no settings file yet, opencode.json is made and OpenCode restarts", async () => {
    const { folder, mounts } = openCode();
    const { ctx, checkpoints, restarts } = harness({ mounts });
    await connectOpenCode(ctx);
    expect(JSON.parse(real.readFileSync(join(folder, "opencode.json"), "utf-8"))).toEqual({ provider: { ollama: ours }, model: `ollama/${MODEL}` });
    expect(modeOf(join(folder, "opencode.json"))).toBe(0o644);
    expect(folderFiles(folder)).toEqual(["opencode.json"]);
    expect(owned).toEqual(expect.arrayContaining([folder, join(folder, "..")]));
    expect(restarts()).toBe(1);
    expect(checkpoints).toEqual(["locate", "configure"]);
  });

  test("the owner's settings survive, the old file is kept beside the new one, and its permissions stay", async () => {
    const owner = {
      $schema: "https://opencode.ai/config.json",
      theme: "tokyonight",
      provider: {
        anthropic: { options: { apiKey: "{env:ANTHROPIC_API_KEY}" } },
        ollama: { npm: "@ai-sdk/openai-compatible", name: "My Ollama", options: { baseURL: "http://old.test:11434/v1", timeout: 600000 }, models: { "qwen3:8b": { name: "Qwen", limit: { context: 32768 } } } },
      },
      model: "anthropic/claude-sonnet",
      small_model: "ollama/qwen3:8b",
    };
    const text = JSON.stringify(owner, null, 2);
    const { folder, mounts } = openCode({ "opencode.json": text });
    real.chmodSync(join(folder, "opencode.json"), 0o640);
    const { ctx } = harness({ mounts });
    await connectOpenCode(ctx);
    const saved = JSON.parse(real.readFileSync(join(folder, "opencode.json"), "utf-8"));
    expect(saved).toEqual({
      ...owner,
      provider: {
        anthropic: owner.provider.anthropic,
        ollama: {
          npm: "@ai-sdk/openai-compatible",
          name: "My Ollama",
          options: { baseURL: `${OLLAMA}/v1`, timeout: 600000 },
          models: { "qwen3:8b": { name: "Qwen", limit: { context: 32768 } }, [MODEL]: { name: MODEL, options: { reasoningEffort: "none" } } },
        },
      },
      model: `ollama/${MODEL}`,
    });
    expect(real.readFileSync(join(folder, "opencode.json.hexos-bak"), "utf-8")).toBe(text);
    expect(modeOf(join(folder, "opencode.json"))).toBe(0o640);
  });

  test("the model gets the context Ollama runs at as its limit, with a quarter of it kept for the reply", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    await connectOpenCode(harness({ mounts, contextLength: 65536 }).ctx);
    const saved = JSON.parse(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8"));
    expect(saved.provider.ollama.models).toEqual({ [MODEL]: { name: MODEL, options: { reasoningEffort: "none" }, limit: { context: 65536, output: 16384 } } });
  });

  test("the reply's share stops at OpenCode's own 32,000 on a large window", async () => {
    const { folder, mounts } = openCode();
    await connectOpenCode(harness({ mounts, contextLength: 262144 }).ctx);
    const saved = JSON.parse(real.readFileSync(join(folder, "opencode.json"), "utf-8"));
    expect(saved.provider.ollama.models[MODEL].limit).toEqual({ context: 262144, output: 32000 });
  });

  test("an entry the owner made for this model keeps its other settings and takes the context, and their other models stay as they were", async () => {
    const owner = {
      provider: {
        ollama: {
          models: {
            "qwen3:8b": { name: "Qwen", limit: { context: 32768, output: 4096 } },
            [MODEL]: { name: "Mine", tool_call: true, limit: { context: 8192, input: 6000, output: 1024 } },
          },
        },
      },
    };
    const { folder, mounts } = openCode({ "opencode.json": JSON.stringify(owner, null, 2) });
    await connectOpenCode(harness({ mounts, contextLength: 32768 }).ctx);
    const saved = JSON.parse(real.readFileSync(join(folder, "opencode.json"), "utf-8"));
    expect(saved.provider.ollama.models).toEqual({
      "qwen3:8b": { name: "Qwen", limit: { context: 32768, output: 4096 } },
      [MODEL]: { name: "Mine", tool_call: true, options: { reasoningEffort: "none" }, limit: { context: 32768, input: 6000, output: 8192 } },
    });
  });

  test("a box that doesn't say Ollama's context leaves the model's limit as the owner set it", async () => {
    const mine = { name: "Mine", limit: { context: 8192, output: 1024 } };
    const { folder, mounts } = openCode({ "opencode.json": JSON.stringify({ provider: { ollama: { models: { [MODEL]: mine } } } }, null, 2) });
    await connectOpenCode(harness({ mounts }).ctx);
    expect(JSON.parse(real.readFileSync(join(folder, "opencode.json"), "utf-8")).provider.ollama.models[MODEL].limit).toEqual(mine.limit);
  });

  test.each([0, -1, 65536.5])("a context that isn't a whole number of tokens (%d) is left out", async (contextLength) => {
    const { folder, mounts } = openCode();
    await connectOpenCode(harness({ mounts, contextLength }).ctx);
    expect(JSON.parse(real.readFileSync(join(folder, "opencode.json"), "utf-8")).provider.ollama.models).toEqual({ [MODEL]: { name: MODEL, options: { reasoningEffort: "none" } } });
  });

  test("the model the owner chose on Ollama, still downloading, gets the context too", async () => {
    const { folder, mounts } = openCode();
    await connectOpenCode(harness({ mounts, tags: [], wanted: "qwen3:8b", contextLength: 32768 }).ctx);
    expect(JSON.parse(real.readFileSync(join(folder, "opencode.json"), "utf-8")).provider.ollama.models).toEqual({
      "qwen3:8b": { name: "qwen3:8b", options: { reasoningEffort: "none" }, limit: { context: 32768, output: 8192 } },
    });
  });

  test("how much the owner has the model think stays, beside its other options", async () => {
    const mine = { name: "Mine", options: { reasoningEffort: "medium", temperature: 0.2 } };
    const { folder, mounts } = openCode({ "opencode.json": JSON.stringify({ provider: { ollama: { models: { [MODEL]: mine } } } }, null, 2) });
    await connectOpenCode(harness({ mounts }).ctx);
    expect(JSON.parse(real.readFileSync(join(folder, "opencode.json"), "utf-8")).provider.ollama.models[MODEL]).toEqual(mine);
  });

  /** Settings with this model's options. */
  const thinks = (options: Record<string, unknown>) => JSON.stringify({ provider: { ollama: { models: { [MODEL]: { name: "Mine", options } } } } }, null, 2);
  const optionsIn = (path: string) => JSON.parse(real.readFileSync(path, "utf-8")).provider.ollama.models[MODEL].options;

  // OpenCode 1.19.5 merges config.json, opencode.json and opencode.jsonc key by key, a later one winning (loadGlobal in packages/opencode/src/config/config.ts).
  const PAIRS = [
    ["opencode.json", "opencode.jsonc"],
    ["config.json", "opencode.jsonc"],
    ["config.json", "opencode.json"],
  ] as const;

  test.each(PAIRS)("how much the model thinks, set in %s, isn't hidden by a default in %s", async (lower, higher) => {
    const text = thinks({ reasoningEffort: "medium" });
    const { folder, mounts } = openCode({ [lower]: text, [higher]: SEEDED });
    await connectOpenCode(harness({ mounts }).ctx);
    expect(JSON.parse(real.readFileSync(join(folder, higher), "utf-8")).model).toBe(`ollama/${MODEL}`);
    expect(optionsIn(join(folder, higher))).toBeUndefined();
    expect(real.readFileSync(join(folder, lower), "utf-8")).toBe(text);
  });

  test("a lower file HexOS can't read as plain JSON may hold a choice, so no default is added", async () => {
    const text = `{ // the owner's\n${thinks({ reasoningEffort: "medium" }).slice(1)}`;
    const { folder, mounts } = openCode({ "opencode.json": text, "opencode.jsonc": SEEDED });
    await connectOpenCode(harness({ mounts }).ctx);
    expect(optionsIn(join(folder, "opencode.jsonc"))).toBeUndefined();
    expect(real.readFileSync(join(folder, "opencode.json"), "utf-8")).toBe(text);
  });

  test("a lower file that doesn't say how much the model thinks leaves the default in", async () => {
    const { folder, mounts } = openCode({ "opencode.json": thinks({ temperature: 0.2 }), "opencode.jsonc": SEEDED });
    await connectOpenCode(harness({ mounts }).ctx);
    expect(optionsIn(join(folder, "opencode.jsonc"))).toEqual({ reasoningEffort: "none" });
  });

  test.each([
    [{ temperature: 0.2, reasoningEffort: "medium" }],
    [{ reasoningEffort: "medium", temperature: 0.2 }],
  ])("options the owner set, in the order %j, cause no rewrite or restart, and a new context does", async (options) => {
    const { folder, mounts } = openCode({ "opencode.json": thinks(options) });
    const path = join(folder, "opencode.json");
    // Linked once by hand, so only the options can differ from what the link writes
    const linked = JSON.parse(thinks(options));
    linked.provider.ollama = { models: linked.provider.ollama.models, npm: ours.npm, name: ours.name, options: ours.options };
    linked.model = `ollama/${MODEL}`;
    const text = JSON.stringify(linked, null, 2);
    real.writeFileSync(path, text);
    const same = harness({ mounts });
    await connectOpenCode(same.ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(text);
    expect(same.restarts()).toBe(0);
    const changed = harness({ mounts, contextLength: 32768 });
    await connectOpenCode(changed.ctx);
    expect(JSON.stringify(optionsIn(path))).toBe(JSON.stringify(options));
    expect(changed.restarts()).toBe(1);
  });

  test("a run with the same context writes nothing and doesn't restart OpenCode", async () => {
    const { folder, mounts } = openCode();
    await connectOpenCode(harness({ mounts, contextLength: 32768 }).ctx);
    const path = join(folder, "opencode.json");
    const written = real.statSync(path).mtimeMs;
    const second = harness({ mounts, contextLength: 32768 });
    await connectOpenCode(second.ctx);
    expect(real.statSync(path).mtimeMs).toBe(written);
    expect(second.restarts()).toBe(0);
    expect(second.checkpoints).toEqual(["locate", "skipped:configure"]);
  });

  test("a run that changes nothing writes nothing and doesn't restart OpenCode", async () => {
    const { folder, mounts } = openCode();
    await connectOpenCode(harness({ mounts }).ctx);
    const path = join(folder, "opencode.json");
    const text = real.readFileSync(path, "utf-8");
    const written = real.statSync(path).mtimeMs;
    const second = harness({ mounts });
    await connectOpenCode(second.ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(text);
    expect(real.statSync(path).mtimeMs).toBe(written);
    expect(folderFiles(folder)).toEqual(["opencode.json"]);
    expect(second.restarts()).toBe(0);
    expect(second.checkpoints).toEqual(["locate", "skipped:configure"]);
  });

  test("a save that fails partway leaves the settings as they were and nothing restarts", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const { ctx, restarts } = harness({ mounts });
    failingWrites = true;
    await expect(connectOpenCode(ctx)).rejects.toThrow("HexOS couldn't save OpenCode's settings, so they're as they were");
    expect(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8")).toBe(SEEDED);
    expect(folderFiles(folder)).not.toContain("opencode.jsonc.hexos-tmp");
    expect(restarts()).toBe(0);
  });

  const NOTE = ".hexos-restart.json";
  const RESTART_IT = "OpenCode's settings are saved, but it hasn't restarted to use them. Stop and start OpenCode in HexOS, then run this again.";
  const UNREADABLE = "HexOS couldn't check whether OpenCode is running, so it changed nothing. Run this again.";

  describe("a restart that was refused after the save", () => {

    /** OpenCode with new settings saved while container "a" ran, and its restart refused. */
    async function refused(containers: Options["containers"] = ["a"]) {
      const made = openCode({ "opencode.jsonc": SEEDED });
      await expect(connectOpenCode(harness({ mounts: made.mounts, containers, refuseRestart: true }).ctx)).rejects.toThrow("This app can't restart right now");
      expect(folderFiles(made.folder)).toContain(NOTE);
      return { ...made, path: join(made.folder, "opencode.jsonc") };
    }

    test("a later run, the owner's or HexOS's own, restarts nothing and says to restart OpenCode until it has", async () => {
      const { folder, path, mounts } = await refused();
      const text = real.readFileSync(path, "utf-8");
      for (let run = 0; run < 2; run++) {
        const again = harness({ mounts, containers: ["a"] });
        await expect(connectOpenCode(again.ctx)).rejects.toThrow(RESTART_IT);
        expect(again.restarts()).toBe(0);
      }
      expect(real.readFileSync(path, "utf-8")).toBe(text);
      expect(folderFiles(folder)).toContain(NOTE);
    });

    test.each([
      ["restarted since", ["b"]],
      ["stopped", []],
    ])("once OpenCode has %s, the next run restarts nothing and drops the note", async (_, containers) => {
      const { folder, mounts } = await refused();
      const { ctx, checkpoints, restarts } = harness({ mounts, containers });
      await connectOpenCode(ctx);
      expect(restarts()).toBe(0);
      expect(checkpoints).toEqual(["locate", "skipped:configure"]);
      expect(folderFiles(folder)).not.toContain(NOTE);
    });

    test("containers that can't be read restart nothing and keep the note", async () => {
      const { folder, mounts } = await refused();
      const { ctx, restarts } = harness({ mounts, containers: "unreadable" });
      await expect(connectOpenCode(ctx)).rejects.toThrow(RESTART_IT);
      expect(restarts()).toBe(0);
      expect(folderFiles(folder)).toContain(NOTE);
    });

    test("a container that started on the old settings just before the save isn't taken for a restart", async () => {
      const { folder, mounts } = await refused({ reads: [["a"], ["b"]] });
      const again = harness({ mounts, containers: ["b"] });
      await expect(connectOpenCode(again.ctx)).rejects.toThrow(RESTART_IT);
      expect(again.restarts()).toBe(0);
      const restarted = harness({ mounts, containers: ["c"] });
      await connectOpenCode(restarted.ctx);
      expect(restarted.restarts()).toBe(0);
      expect(folderFiles(folder)).not.toContain(NOTE);
    });

    test("new settings while the containers can't be read change nothing, restart nothing and keep the note", async () => {
      const { folder, path, mounts } = await refused();
      const [text, note] = [real.readFileSync(path, "utf-8"), real.readFileSync(join(folder, NOTE), "utf-8")];
      const { ctx, restarts } = harness({ mounts, wanted: "gemma4:12b", containers: "unreadable" });
      await expect(connectOpenCode(ctx)).rejects.toThrow(UNREADABLE);
      expect(restarts()).toBe(0);
      expect(real.readFileSync(path, "utf-8")).toBe(text);
      expect(real.readFileSync(join(folder, NOTE), "utf-8")).toBe(note);
    });

    test("what the owner changed in the settings since stays", async () => {
      const { path, mounts } = await refused();
      const text = JSON.stringify({ ...JSON.parse(real.readFileSync(path, "utf-8")), theme: "tokyonight" }, null, 2);
      real.writeFileSync(path, text);
      await expect(connectOpenCode(harness({ mounts, containers: ["a"] }).ctx)).rejects.toThrow(RESTART_IT);
      expect(real.readFileSync(path, "utf-8")).toBe(text);
    });

    test("a save that fails keeps the note from before", async () => {
      const { folder, path, mounts } = await refused();
      const [text, note] = [real.readFileSync(path, "utf-8"), real.readFileSync(join(folder, NOTE), "utf-8")];
      failingWrites = "opencode.jsonc";
      await expect(connectOpenCode(harness({ mounts, containers: ["a", "b"], contextLength: 32768 }).ctx)).rejects.toThrow("so they're as they were");
      expect(real.readFileSync(path, "utf-8")).toBe(text);
      expect(real.readFileSync(join(folder, NOTE), "utf-8")).toBe(note);
    });
  });

  test("a restart that worked leaves no note, and a run that changes nothing after it is a no-op", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const first = harness({ mounts, containers: ["a"] });
    await connectOpenCode(first.ctx);
    expect(first.restarts()).toBe(1);
    expect(folderFiles(folder)).toEqual(["opencode.jsonc", "opencode.jsonc.hexos-bak"]);
    const second = harness({ mounts, containers: ["b"] });
    await connectOpenCode(second.ctx);
    expect(second.restarts()).toBe(0);
    expect(second.checkpoints).toEqual(["locate", "skipped:configure"]);
  });

  test("an OpenCode the owner stopped gets the settings and isn't started", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const { ctx, checkpoints, restarts } = harness({ mounts, containers: [] });
    await connectOpenCode(ctx);
    expect(JSON.parse(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8")).model).toBe(`ollama/${MODEL}`);
    expect(restarts()).toBe(0);
    expect(checkpoints).toEqual(["locate", "configure"]);
    expect(folderFiles(folder)).toEqual(["opencode.jsonc", "opencode.jsonc.hexos-bak"]);
  });

  test.each([
    ["the note can't be written", ".hexos-restart.json"],
    ["the save fails", "opencode.jsonc"],
  ])("when %s, the settings stay as they were, no note is left and nothing restarts", async (_, failing) => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const { ctx, restarts } = harness({ mounts, containers: ["a"] });
    failingWrites = failing;
    await expect(connectOpenCode(ctx)).rejects.toThrow("HexOS couldn't save OpenCode's settings, so they're as they were");
    expect(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8")).toBe(SEEDED);
    expect(folderFiles(folder).filter((name) => name.startsWith(".hexos") || name.endsWith("-tmp"))).toEqual([]);
    expect(restarts()).toBe(0);
  });

  test("the first settings aren't written while the containers can't be read, and nothing restarts", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const { ctx, restarts } = harness({ mounts, containers: "unreadable" });
    await expect(connectOpenCode(ctx)).rejects.toThrow(UNREADABLE);
    expect(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8")).toBe(SEEDED);
    expect(folderFiles(folder)).toEqual(["opencode.jsonc"]);
    expect(restarts()).toBe(0);
  });

  test("containers that can't be read after the save restart nothing, and the owner's restart settles it", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const { ctx, restarts } = harness({ mounts, containers: { reads: [["a"], "unreadable"] } });
    await expect(connectOpenCode(ctx)).rejects.toThrow(RESTART_IT);
    expect(restarts()).toBe(0);
    await expect(connectOpenCode(harness({ mounts, containers: ["a"] }).ctx)).rejects.toThrow(RESTART_IT);
    const after = harness({ mounts, containers: ["b"] });
    await connectOpenCode(after.ctx);
    expect(after.restarts()).toBe(0);
    expect(folderFiles(folder)).not.toContain(NOTE);
  });

  test("an OpenCode that stops just before the save isn't started", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const { ctx, restarts } = harness({ mounts, containers: { reads: [["a"], []] } });
    await connectOpenCode(ctx);
    expect(restarts()).toBe(0);
    expect(folderFiles(folder)).not.toContain(NOTE);
  });

  test("a server that can't list containers is told to update, with new or unchanged settings, and keeps its settings", async () => {
    const { folder, mounts } = openCode({ "opencode.jsonc": SEEDED });
    const old = harness({ mounts, containers: "missing" });
    await expect(connectOpenCode(old.ctx)).rejects.toThrow("This server's HexOS needs an update first. Try again after it updates.");
    expect(folderFiles(folder)).toEqual(["opencode.jsonc"]);
    expect(real.readFileSync(join(folder, "opencode.jsonc"), "utf-8")).toBe(SEEDED);
    await connectOpenCode(harness({ mounts }).ctx);
    const again = harness({ mounts, containers: "missing" });
    await expect(connectOpenCode(again.ctx)).rejects.toThrow("This server's HexOS needs an update first. Try again after it updates.");
    expect(old.restarts() + again.restarts()).toBe(0);
  });

  test("an Ollama that doesn't answer fails with what to do, and nothing is written", async () => {
    const { folder, mounts } = openCode();
    const { ctx } = harness({ mounts, tags: "down" });
    await expect(connectOpenCode(ctx)).rejects.toThrow("Ollama didn't answer. Wait a minute for it to start, then run this again.");
    expect(folderFiles(folder)).toEqual([]);
  });
});

describe("AnythingLLM's link to Ollama", () => {
  interface Llm {
    /** AnythingLLM's settings, as update-env keeps them. */
    env: Record<string, string>;
    calls: number;
    /** The settings each request sent, in the order sent. */
    sent: string[][];
  }
  /**
   * AnythingLLM's update-env: 401 behind a password, else each setting in the order sent until one
   * fails its check, answering 200 either way with the reason (server/utils/helpers/updateENV.js).
   */
  function anythingLlm(options: { password?: 401 | 403; down?: boolean; refuseAddress?: string; env?: Record<string, string> } = {}) {
    const llm: Llm = { env: { LLMProvider: "openai", OllamaLLMModelPref: "old-model", ...options.env }, calls: 0, sent: [] };
    const api = (path: string, init?: RequestInit) => {
      if (path !== "/api/system/update-env" || init?.method !== "POST") throw new Error(`Unexpected request: ${path}`);
      llm.calls++;
      if (options.down) throw new TypeError("fetch failed");
      if (options.password) return Response.json({ error: "No auth token found." }, { status: options.password });
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      llm.sent.push(Object.keys(body));
      const newValues: Record<string, string> = {};
      for (const [key, value] of Object.entries(body)) {
        if (key === "OllamaLLMBasePath" && options.refuseAddress) return Response.json({ newValues, error: options.refuseAddress });
        llm.env[key] = value;
        newValues[key] = value;
      }
      return Response.json({ newValues, error: false });
    };
    return { llm, apps: { "llm.test:30239": api }, baseUrl: "http://llm.test:30239" };
  }

  test("AnythingLLM gets Ollama's address, its model and Ollama as the provider", async () => {
    const { llm, apps, baseUrl } = anythingLlm();
    const { ctx, checkpoints } = harness({ apps, baseUrl });
    await connectAnythingLlm(ctx);
    expect(llm.env).toEqual({ LLMProvider: "ollama", OllamaLLMBasePath: OLLAMA, OllamaLLMModelPref: MODEL });
    expect(checkpoints).toEqual(["locate", "configure"]);
  });

  test("AnythingLLM's token limit is the context Ollama runs at, sent after the model and before the provider", async () => {
    const { llm, apps, baseUrl } = anythingLlm();
    await connectAnythingLlm(harness({ apps, baseUrl, contextLength: 65536 }).ctx);
    expect(llm.env).toEqual({ LLMProvider: "ollama", OllamaLLMBasePath: OLLAMA, OllamaLLMModelPref: MODEL, OllamaLLMTokenLimit: "65536" });
    expect(llm.sent).toEqual([["OllamaLLMBasePath", "OllamaLLMModelPref", "OllamaLLMTokenLimit", "LLMProvider"]]);
  });

  test("a box that doesn't say Ollama's context sends no token limit, so the owner's stays", async () => {
    const { llm, apps, baseUrl } = anythingLlm({ env: { OllamaLLMTokenLimit: "4096" } });
    await connectAnythingLlm(harness({ apps, baseUrl }).ctx);
    expect(llm.env.OllamaLLMTokenLimit).toBe("4096");
    expect(llm.sent).toEqual([["OllamaLLMBasePath", "OllamaLLMModelPref", "LLMProvider"]]);
  });

  test.each([0, -1, 65536.5])("a context that isn't a whole number of tokens (%d) sends no token limit", async (contextLength) => {
    const { llm, apps, baseUrl } = anythingLlm();
    await connectAnythingLlm(harness({ apps, baseUrl, contextLength }).ctx);
    expect(llm.sent).toEqual([["OllamaLLMBasePath", "OllamaLLMModelPref", "LLMProvider"]]);
  });

  test("an address AnythingLLM refuses leaves its token limit as it was too", async () => {
    const { llm, apps, baseUrl } = anythingLlm({ refuseAddress: "Not a valid URL", env: { OllamaLLMTokenLimit: "4096" } });
    await expect(connectAnythingLlm(harness({ apps, baseUrl, contextLength: 65536 }).ctx)).rejects.toThrow("AnythingLLM didn't take Ollama's address");
    expect(llm.env).toEqual({ LLMProvider: "openai", OllamaLLMModelPref: "old-model", OllamaLLMTokenLimit: "4096" });
  });

  test("the model the owner chose on Ollama, still downloading, is the one AnythingLLM gets, with Ollama's context", async () => {
    const { llm, apps, baseUrl } = anythingLlm();
    await connectAnythingLlm(harness({ apps, baseUrl, tags: [], wanted: "qwen3:8b", contextLength: 32768 }).ctx);
    expect(llm.env.OllamaLLMModelPref).toBe("qwen3:8b");
    expect(llm.env.OllamaLLMTokenLimit).toBe("32768");
  });

  test("an Ollama with no model fails with what to do, and AnythingLLM keeps its settings", async () => {
    const { llm, apps, baseUrl } = anythingLlm();
    const { ctx } = harness({ apps, baseUrl, tags: [] });
    await expect(connectAnythingLlm(ctx)).rejects.toThrow("Ollama has no model yet. Open Ollama in HexOS and run Choose a model, then run this again.");
    expect(llm.calls).toBe(0);
    expect(llm.env).toEqual({ LLMProvider: "openai", OllamaLLMModelPref: "old-model" });
  });

  test("an Ollama that doesn't answer fails with what to do, and AnythingLLM keeps its settings", async () => {
    const { llm, apps, baseUrl } = anythingLlm();
    const { ctx } = harness({ apps, baseUrl, tags: "down" });
    await expect(connectAnythingLlm(ctx)).rejects.toThrow("Ollama didn't answer. Wait a minute for it to start, then run this again.");
    expect(llm.calls).toBe(0);
  });

  test.each([401, 403] as const)("an AnythingLLM with a password (%d) is skipped with what to do", async (status) => {
    const { apps, baseUrl } = anythingLlm({ password: status });
    const run = connectAnythingLlm(harness({ apps, baseUrl }).ctx);
    await expect(run).rejects.toBeInstanceOf(Skipped);
    await expect(run).rejects.toThrow("AnythingLLM asks for a password, so HexOS can't change its settings. Set Ollama as the LLM provider in AnythingLLM's own settings.");
  });

  test("an AnythingLLM that doesn't answer fails with what to do", async () => {
    const { apps, baseUrl } = anythingLlm({ down: true });
    await expect(connectAnythingLlm(harness({ apps, baseUrl }).ctx)).rejects.toThrow("AnythingLLM didn't answer. Wait a minute for it to start, then run this again.");
  });

  test("an address AnythingLLM refuses fails with its reason and leaves its provider as it was", async () => {
    const reason = "Port is not running a reachable service on loopback address from inside the AnythingLLM container.";
    const { llm, apps, baseUrl } = anythingLlm({ refuseAddress: reason });
    await expect(connectAnythingLlm(harness({ apps, baseUrl }).ctx)).rejects.toThrow("AnythingLLM didn't take Ollama's address");
    expect(llm.env.LLMProvider).toBe("openai");
  });
});

describe("Hermes's link to Ollama", () => {
  /** Hermes's data folder, with its config.yaml when given. */
  function hermes(text?: string) {
    const data = real.mkdtempSync(join(tmpdir(), "hermes-data-"));
    const path = join(data, "config.yaml");
    if (text !== undefined) real.writeFileSync(path, text);
    const mounts = [{ containerPath: "/opt/data", hostPath: "/mnt/apps/hermes-agent/data", localPath: data }];
    return { data, path, mounts };
  }
  const block = (contextLength?: number) =>
    `model:\n  default: "${MODEL}"\n  provider: custom\n  base_url: "${OLLAMA}/v1"\n  api_key: ollama\n${contextLength ? `  context_length: ${contextLength}\n` : ""}`;

  test("a missing config.yaml is made with Ollama as the model and its context as context_length, and Hermes restarts", async () => {
    const { path, mounts } = hermes();
    const { ctx, checkpoints, restarts } = harness({ mounts, contextLength: 65536 });
    await connectHermes(ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(block(65536));
    expect(owned).toContain(path);
    expect(restarts()).toBe(1);
    expect(checkpoints).toEqual(["locate", "configure"]);
  });

  test("the model section is replaced and every other line of the owner's file stays, blank lines too", async () => {
    const before = "# my settings\nagent:\n  max_turns: 60\n\n";
    const after = "\nterminal:\n  backend: local\n";
    const { path, mounts } = hermes(`${before}model:\n  default: "anthropic/claude"\n  provider: anthropic\n  context_length: 200000\n${after}`);
    await connectHermes(harness({ mounts, contextLength: 131072 }).ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(`${before}${block(131072)}${after}`);
  });

  test("a box that doesn't say Ollama's context writes the model section with no context_length", async () => {
    const { path, mounts } = hermes();
    await connectHermes(harness({ mounts }).ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(block());
  });

  test.each([0, -1, 65536.5])("a context that isn't a whole number of tokens (%d) is left out", async (contextLength) => {
    const { path, mounts } = hermes();
    await connectHermes(harness({ mounts, contextLength }).ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(block());
  });

  test("the model the owner chose on Ollama, still downloading, gets the context too", async () => {
    const { path, mounts } = hermes();
    await connectHermes(harness({ mounts, tags: [], wanted: "qwen3:8b", contextLength: 131072 }).ctx);
    expect(real.readFileSync(path, "utf-8")).toContain('  default: "qwen3:8b"\n');
    expect(real.readFileSync(path, "utf-8")).toContain("  context_length: 131072\n");
  });

  test.each([undefined, 131072])("a run that changes nothing (context %p) writes nothing and doesn't restart Hermes", async (contextLength) => {
    const { path, mounts } = hermes();
    await connectHermes(harness({ mounts, contextLength }).ctx);
    const text = real.readFileSync(path, "utf-8");
    const written = real.statSync(path).mtimeMs;
    const second = harness({ mounts, contextLength });
    await connectHermes(second.ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(text);
    expect(real.statSync(path).mtimeMs).toBe(written);
    expect(second.restarts()).toBe(0);
    expect(second.checkpoints).toEqual(["locate", "skipped:configure"]);
  });

  test("a new context from Ollama is written and Hermes restarts", async () => {
    const { path, mounts } = hermes(block(131072));
    const { ctx, restarts } = harness({ mounts, contextLength: 65536 });
    await connectHermes(ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(block(65536));
    expect(restarts()).toBe(1);
  });

  // Seen on Hermes 1.1.0: at 16K and 32K it starts, then answers every message with "This conversation has grown too long"
  const MARKER = ".hexos-restart-pending";
  const TOO_SMALL = (size: string) => `Hermes needs a context size of 64K or more, and Ollama is set to ${size}. In Ollama's Settings tab, set Context size to 64K`;

  test.each([[8192, "8K"], [16384, "16K"], [32768, "32K"]] as const)("an Ollama at %d tokens is refused with what to change, and Hermes keeps the model it had", async (contextLength, size) => {
    const before = 'model:\n  default: "anthropic/claude"\n  provider: anthropic\n';
    const { path, mounts } = hermes(before);
    const { ctx, restarts } = harness({ mounts, contextLength });
    await expect(connectHermes(ctx)).rejects.toThrow(TOO_SMALL(size));
    expect(real.readFileSync(path, "utf-8")).toBe(before);
    expect(restarts()).toBe(0);
  });

  test("a Hermes already on this Ollama gets the smaller context, so it never overfills a chat, and the run says why", async () => {
    const { path, mounts } = hermes(block(65536));
    const first = harness({ mounts, contextLength: 16384 });
    await expect(connectHermes(first.ctx)).rejects.toThrow(TOO_SMALL("16K"));
    expect(real.readFileSync(path, "utf-8")).toBe(block(16384));
    expect(first.restarts()).toBe(1);
    const again = harness({ mounts, contextLength: 16384 });
    await expect(connectHermes(again.ctx)).rejects.toThrow(TOO_SMALL("16K"));
    expect(again.restarts()).toBe(0);
  });

  test("only the limit changes in an existing link: the owner's model, extra fields, quoting and comments stay", async () => {
    const mine = (length: string) =>
      `# main\nmodel:\n    # my pick\n    default: my-model:7b\n    provider: custom\n    base_url: '${OLLAMA}/v1/'\n${length}    temperature: 0.2\nagent:\n  max_turns: 60\n`;
    const { path, mounts } = hermes(mine("    context_length: 65536  # mine\n"));
    const { ctx, restarts } = harness({ mounts, contextLength: 16384 });
    await expect(connectHermes(ctx)).rejects.toThrow(TOO_SMALL("16K"));
    expect(real.readFileSync(path, "utf-8")).toBe(mine("    context_length: 16384  # mine\n"));
    expect(restarts()).toBe(1);

    const none = hermes(mine(""));
    await expect(connectHermes(harness({ mounts: none.mounts, contextLength: 16384 }).ctx)).rejects.toThrow(TOO_SMALL("16K"));
    expect(real.readFileSync(none.path, "utf-8")).toBe(mine("").replace("model:\n", "model:\n    context_length: 16384\n"));
  });

  const OTHER = 'model:\n  default: "anthropic/claude"\n  provider: anthropic\n';
  test.each([
    ["this Ollama only in a comment", `# base_url: "${OLLAMA}/v1"\n${OTHER}`],
    ["this Ollama in a comment inside the model section", `${OTHER}  # base_url: "${OLLAMA}/v1"\n`],
    ["this Ollama only for a side task", `${OTHER}auxiliary:\n  vision:\n    base_url: "${OLLAMA}/v1"\n`],
    ["another provider that still has this Ollama's address", `model:\n  default: "anthropic/claude"\n  provider: anthropic\n  base_url: "${OLLAMA}/v1"\n  context_length: 200000\n`],
    ["another Ollama", `model:\n  default: "a"\n  provider: custom\n  base_url: "http://other.test:30068/v1"\n`],
    ["this Ollama written on one line, which can't be changed for sure", `model: { default: "a", provider: custom, base_url: "${OLLAMA}/v1" }\n`],
    ["two model sections, where the wrong one would change", `${OTHER}model:\n  default: "a"\n  provider: custom\n  base_url: "${OLLAMA}/v1"\n`],
    ["a file that isn't valid YAML", `model:\n  base_url: "${OLLAMA}/v1"\n bad: [\n`],
  ])("a context that's too small leaves the file alone and doesn't restart Hermes: %s", async (_name, text) => {
    const { path, mounts } = hermes(text);
    const { ctx, restarts } = harness({ mounts, contextLength: 16384 });
    await expect(connectHermes(ctx)).rejects.toThrow(TOO_SMALL("16K"));
    expect(real.readFileSync(path, "utf-8")).toBe(text);
    expect(restarts()).toBe(0);
  });

  // Without the marker, the next try finds nothing to change and reports success while Hermes runs on its old settings
  test.each([[16384, "a size that's too small"], [131072, "a new size"]] as const)("after a restart that failed, the next try restarts Hermes and keeps an edit made meanwhile (Ollama at %d, %s)", async (contextLength) => {
    const { data, path, mounts } = hermes(block(65536));
    const edit = "agent:\n  max_turns: 60\n";
    const broken = {
      ...harness({ mounts, contextLength }).ctx,
      restartApp: async () => {
        real.appendFileSync(path, edit);
        throw new Error("restart failed");
      },
    } as HookContext;
    await expect(connectHermes(broken)).rejects.toThrow("restart failed");
    expect(real.readFileSync(path, "utf-8")).toBe(block(contextLength) + edit);
    expect(folderFiles(data)).toEqual([MARKER, "config.yaml"]);

    const again = harness({ mounts, contextLength });
    if (contextLength < 64000) await expect(connectHermes(again.ctx)).rejects.toThrow(TOO_SMALL("16K"));
    else await connectHermes(again.ctx);
    expect(again.restarts()).toBe(1);
    expect(real.readFileSync(path, "utf-8")).toBe(block(contextLength) + edit);
    expect(folderFiles(data)).toEqual(["config.yaml"]);

    const settled = harness({ mounts, contextLength });
    await connectHermes(settled.ctx).catch(() => {});
    expect(settled.restarts()).toBe(0);
  });

  test("a restart that failed earlier never restarts a Hermes that has moved to another provider, while the context is too small", async () => {
    const { data, path, mounts } = hermes(OTHER);
    real.writeFileSync(join(data, MARKER), "");
    const { ctx, restarts } = harness({ mounts, contextLength: 16384 });
    await expect(connectHermes(ctx)).rejects.toThrow(TOO_SMALL("16K"));
    expect(real.readFileSync(path, "utf-8")).toBe(OTHER);
    expect(restarts()).toBe(0);
  });

  test("a server that starts to report Ollama's size clears the refusal of a small saved one", async () => {
    const { path, mounts } = hermes(block(16384));
    await expect(connectHermes(harness({ mounts }).ctx)).rejects.toThrow("Update HexOS");
    await connectHermes(harness({ mounts, contextLength: 65536 }).ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(block(65536));
  });

  test("the refusal is a skip, so a collection goes on, and a box without skip fails with the same words", async () => {
    const { mounts } = hermes();
    await expect(connectHermes(harness({ mounts, contextLength: 16384 }).ctx)).rejects.toBeInstanceOf(Skipped);
    const old = { ...harness({ mounts, contextLength: 16384 }).ctx, skip: undefined } as HookContext;
    const run = connectHermes(old);
    await expect(run).rejects.toThrow(TOO_SMALL("16K"));
    await expect(run).rejects.not.toBeInstanceOf(Skipped);
  });

  test.each([16384, 131072])("a box that can't restart Hermes writes nothing (Ollama at %d)", async (contextLength) => {
    const { path, mounts } = hermes(block(65536));
    const ctx = { ...harness({ mounts, contextLength }).ctx, restartApp: undefined } as HookContext;
    await expect(connectHermes(ctx)).rejects.toThrow("This server's HexOS needs an update first.");
    expect(real.readFileSync(path, "utf-8")).toBe(block(65536));
    expect(folderFiles(join(path, ".."))).toEqual(["config.yaml"]);
  });

  test.each([
    ["fails", async () => Promise.reject(new Error("middleware restarting"))],
    ["comes back without Ollama", async () => ({ cards: [] })],
  ])("a read of Ollama's settings that %s stops the link and keeps the file", async (_name, readLocalAiHardware) => {
    const { path, mounts } = hermes(block(65536));
    const { ctx, restarts } = harness({ mounts });
    await expect(connectHermes({ ...ctx, readLocalAiHardware } as HookContext)).rejects.toThrow("HexOS couldn't read Ollama's settings.");
    expect(real.readFileSync(path, "utf-8")).toBe(block(65536));
    expect(restarts()).toBe(0);
  });

  test("a box that doesn't say Ollama's context keeps the one Hermes has on this Ollama, and refuses one that's too small", async () => {
    for (const older of [{}, { readLocalAiHardware: undefined }]) {
      const kept = hermes(block(131072));
      const { ctx, restarts } = harness({ mounts: kept.mounts });
      await connectHermes({ ...ctx, ...older } as HookContext);
      expect(real.readFileSync(kept.path, "utf-8")).toBe(block(131072));
      expect(restarts()).toBe(0);
      const small = hermes(block(16384));
      await expect(connectHermes({ ...harness({ mounts: small.mounts }).ctx, ...older } as HookContext)).rejects.toThrow("is set to 16K, and HexOS can't see Ollama's size on this server. Update HexOS, set Context size to 64K");
      expect(real.readFileSync(small.path, "utf-8")).toBe(block(16384));
    }
  });

  test("a context of exactly 64,000 tokens is enough", async () => {
    const { path, mounts } = hermes();
    await connectHermes(harness({ mounts, contextLength: 64000 }).ctx);
    expect(real.readFileSync(path, "utf-8")).toBe(block(64000));
  });

  // Hermes read Ollama's list without a check, so an Ollama still starting failed the link with
  // "fetch failed" where the others said what to do
  test("an Ollama that doesn't answer fails with what to do, and nothing is written", async () => {
    const { data, mounts } = hermes();
    const { ctx, restarts } = harness({ mounts, tags: "down" });
    await expect(connectHermes(ctx)).rejects.toThrow("Ollama didn't answer. Wait a minute for it to start, then run this again.");
    expect(folderFiles(data)).toEqual([]);
    expect(restarts()).toBe(0);
  });

  test("an Ollama with no model yet says to choose one, and nothing is written", async () => {
    const { data, mounts } = hermes();
    const { ctx } = harness({ mounts, tags: [] });
    await expect(connectHermes(ctx)).rejects.toThrow("Ollama has no model yet. Open Ollama in HexOS and run Choose a model, then run this again.");
    expect(folderFiles(data)).toEqual([]);
  });
});
