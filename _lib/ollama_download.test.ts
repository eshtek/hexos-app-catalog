import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { download } from "../ollama/models";
import type { HookContext } from "./hook_context";

// Ollama streams a pull layer by layer, each layer's size only once it starts. The percent HexOS
// shows is over the whole model, so a small first layer doesn't read as 99% while the big one waits.

let pullLines: object[];
let percents: number[];
let wanted: string;
let present: string[];
let parameters: string | undefined;
let created: object[];
let createStatus: number;
let pulls: number;

const ctx = {
  host: "10.0.0.5",
  port: 30068,
  registerCheckpoints: async () => {},
  getAppValues: async () => ({ ollama: { additional_envs: [{ name: "HEXOS_MODEL", value: wanted }] } }),
  setProgress: async (percent: number) => {
    percents.push(percent);
  },
  updateCheckpointMessage: async () => {},
  emitCheckpoint: async () => {},
  skipCheckpoint: async () => {},
  fail: (message: string) => {
    throw new Error(message);
  },
} as unknown as HookContext;

beforeEach(() => {
  percents = [];
  present = [];
  parameters = undefined;
  created = [];
  createStatus = 200;
  pulls = 0;
  spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/tags")) return Response.json({ models: present.map((name) => ({ name })) });
    if (url.endsWith("/api/show")) return Response.json({ parameters });
    if (url.endsWith("/api/create")) {
      created.push(JSON.parse(String(init?.body)));
      return Response.json({ status: "success" }, { status: createStatus });
    }
    pulls++;
    const body = pullLines.map((line) => `${JSON.stringify(line)}\n`).join("");
    return new Response(new Blob([body]).stream());
  }) as typeof fetch);
});
afterEach(() => (globalThis.fetch as unknown as { mockRestore: () => void }).mockRestore());

const GB = 1e9;

describe("Ollama's download percent", () => {
  test("is over the model's known size, so the first small layer is a small part of it", async () => {
    wanted = "qwen3.8:27b-q4_K_M"; // an 18 GB download
    pullLines = [
      { status: "pulling manifest" },
      { status: "pulling a", digest: "a", total: GB, completed: GB / 2 },
      { status: "pulling a", digest: "a", total: GB, completed: GB },
      { status: "pulling b", digest: "b", total: 17 * GB, completed: 0 },
      { status: "pulling b", digest: "b", total: 17 * GB, completed: 8 * GB },
      { status: "pulling b", digest: "b", total: 17 * GB, completed: 17 * GB },
      { status: "success" },
    ];
    await download(ctx);
    // Held under 99 until Ollama says it has finished
    expect(percents).toEqual([2, 5, 49, 98]);
  });

  test("never goes back, even when the layers come to more than the known size", async () => {
    wanted = "qwen3.5:4b-q4_K_M"; // a 3.3 GB download
    pullLines = [
      { status: "pulling a", digest: "a", total: 3 * GB, completed: 3 * GB },
      { status: "pulling b", digest: "b", total: GB, completed: 0 },
      { status: "pulling b", digest: "b", total: GB, completed: GB },
      { status: "success" },
    ];
    await download(ctx);
    expect(percents).toEqual([90, 98]);
  });

  test("measures a model it doesn't know over the layers seen so far", async () => {
    wanted = "llama9:1b";
    pullLines = [
      { status: "pulling a", digest: "a", total: 4_000, completed: 1_000 },
      { status: "pulling a", digest: "a", total: 4_000, completed: 3_000 },
      { status: "pulling a", digest: "a", total: 4_000, completed: 4_000 },
      { status: "success" },
    ];
    await download(ctx);
    expect(percents).toEqual([24, 74, 98]);
  });
});

describe("the memory setting of Gemma 4's small models", () => {
  const saved = (model: string) => [{ model, from: model, parameters: { use_mmap: true }, stream: false }];
  beforeEach(() => {
    pullLines = [{ status: "success" }];
  });

  test.each(["gemma4:e2b-it-q4_K_M", "gemma4:e4b"])("is saved in %s after its download", async (model) => {
    wanted = model;
    parameters = "temperature    1\ntop_k    64";
    await download(ctx);
    expect(created).toEqual(saved(model));
  });

  test("is saved in one the server already has", async () => {
    wanted = "gemma4:e2b";
    present = [wanted];
    await download(ctx);
    expect(created).toEqual(saved(wanted));
  });

  test("fails the run when it can't be saved, and the next run saves it without a download", async () => {
    wanted = "gemma4:e2b";
    createStatus = 500;
    const said = "Ollama has gemma4:e2b, but HexOS couldn't save its memory setting. Run Download your model again. It won't download twice.";
    await expect(download(ctx)).rejects.toThrow(said);
    expect(pulls).toBe(1);
    present = [wanted];
    await expect(download(ctx)).rejects.toThrow(said);
    createStatus = 200;
    await download(ctx);
    expect(created).toHaveLength(3);
    expect(pulls).toBe(1);
  });

  test("is for each way Ollama's own two models are named, and no one else's", async () => {
    const own = ["Gemma4:E2B", "library/gemma4:e4b", "registry.ollama.ai/library/gemma4:e2b-it-q4_K_M"];
    const others = ["gemma4", "gemma4:e2bx", "someone/gemma4:e2b", "hf.co/library/gemma4:e2b", "mygemma4:e4b"];
    for (const model of [...own, ...others]) {
      created = [];
      wanted = model;
      await download(ctx);
      expect([model, created.length]).toEqual([model, own.includes(model) ? 1 : 0]);
    }
  });

  test("stays as the owner set it", async () => {
    wanted = "gemma4:e2b";
    parameters = "use_mmap    false";
    await download(ctx);
    expect(created).toEqual([]);
  });

  test("isn't saved in models that sit on the card", async () => {
    wanted = "gemma4:12b-it-qat";
    await download(ctx);
    expect(created).toEqual([]);
  });
});
