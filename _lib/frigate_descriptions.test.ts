import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectOllama, type FrigateConfig } from "../frigate/frigate_hook";
import type { HookContext } from "./hook_context";

// Frigate's link to Ollama against a fake of both, read at Frigate 0.18.4 (frigate/api/app.py config_set).
// It has to leave an owner's own AI alone, never send camera pictures to a cloud model, and not turn
// descriptions back on for an owner who turned them off.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const OLLAMA = "http://box.test:30068";
const FRIGATE_PROMPT = "Analyze the sequence of images containing the {label}.";
const linked = (model = "qwen3.5:4b", enabled = true): FrigateConfig => ({
  genai: { hexos: { provider: "ollama", base_url: OLLAMA, model, roles: ["descriptions"] } },
  objects: { genai: { enabled, prompt: "Say what happens." } },
});

interface Options {
  config?: FrigateConfig;
  version?: string;
  /** Ollama's models and what each can do. */
  models?: Record<string, { can: string[]; remote?: boolean }>;
  wanted?: string;
  card?: string;
}

async function run({ config = { objects: { genai: { enabled: false, prompt: FRIGATE_PROMPT } } }, version = "0.18.4-e078001", models = { "qwen3.5:4b": { can: ["completion", "vision"] } }, wanted = "qwen3.5:4b", card = "NVIDIA GeForce RTX 3080" }: Options = {}) {
  const folder = mkdtempSync(join(tmpdir(), "frigate-"));
  writeFileSync(join(folder, ".jwt_secret"), "ab".repeat(32));
  const saved: Array<{ config_data: Record<string, any>; requires_restart: number; update_topic: string }> = [];
  const steps: Record<string, string | undefined> = {};
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const { host, pathname } = new URL(input);
    if (host === "box.test:30068") {
      if (pathname === "/api/tags") return Response.json({ models: Object.entries(models).map(([name, { remote }]) => ({ name, ...(remote ? { remote_host: "https://ollama.com" } : {}) })) });
      return Response.json({ capabilities: models[JSON.parse(String(init.body)).model]?.can });
    }
    if (pathname === "/api/version") return new Response(version);
    if (pathname === "/api/config") return Response.json(config);
    if (pathname === "/api/config/set") saved.push(JSON.parse(String(init.body)));
    return Response.json({ success: true });
  }) as typeof fetch;
  const ctx = {
    host: "box.test",
    port: 30193,
    mounts: [{ containerPath: "/config", hostPath: "/mnt/pool/frigate/config", localPath: folder }],
    log: () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string, message?: string) => void (steps[id] = message),
    skipCheckpoint: async (id: string, message?: string) => void (steps[id] = `skipped: ${message}`),
    getInstalledAppUrl: async () => OLLAMA,
    readLocalAiHardware: async () => ({ cards: [{ pciSlot: "0000:03:00.0", name: card, memoryGB: 12 }], ollama: { pciSlot: "0000:03:00.0", models: Object.keys(models), wanted } }),
  } as unknown as HookContext;
  const error = await connectOllama(ctx).then(() => undefined, (e: Error) => e.message);
  return { saved, steps, error };
}

test("connects without a restart, and hands the cameras their part", async () => {
  const { saved, error } = await run();
  expect(error).toBeUndefined();
  expect(saved.map(({ update_topic, requires_restart }) => [update_topic, requires_restart])).toEqual([
    ["config/cameras/*/objects", 0],
    ["config/genai", 0],
  ]);
  expect(saved[0]?.config_data.objects.genai.enabled).toBe(true);
  expect(saved[1]?.config_data).toEqual({ genai: { hexos: { provider: "ollama", base_url: OLLAMA, model: "qwen3.5:4b", roles: ["descriptions"] } } });
});

test("keeps the owner's own prompt", async () => {
  const { saved } = await run({ config: { objects: { genai: { enabled: false, prompt: "Is it the cat?" } } } });
  expect(saved[0]?.config_data.objects).toEqual({ genai: { enabled: true } });
});

test("changes nothing for an owner's own AI, a second run, or descriptions the owner turned off", async () => {
  for (const name of ["mine", "hexos"]) {
    const { saved, error } = await run({ config: { genai: { [name]: { provider: "gemini", model: "flash", roles: ["descriptions"] } } } });
    expect([saved, error]).toEqual([[], "Frigate already uses another AI for descriptions, so HexOS left it as it is."]);
  }
  expect((await run({ config: linked() })).saved).toEqual([]);
  expect((await run({ config: linked("qwen3.5:4b", false) })).saved).toEqual([]);
});

test("moves to another model and changes nothing else, also while descriptions are off", async () => {
  for (const enabled of [true, false]) {
    const { saved, steps } = await run({ config: linked("gemma4:12b", enabled) });
    expect(steps.configure?.includes("still turned off")).toBe(!enabled);
    expect(saved.map(({ config_data }) => config_data)).toEqual([{ genai: { hexos: { provider: "ollama", base_url: OLLAMA, model: "qwen3.5:4b" } } }]);
  }
});

test("never uses a cloud model or one that can't read pictures", async () => {
  const refused = [
    await run({ models: { "qwen3.5:cloud": { can: ["vision"] } }, wanted: "qwen3.5:cloud" }),
    await run({ models: { "qwen3.5:4b": { can: ["vision"], remote: true } } }),
    await run({ models: { "llama4:8b": { can: ["completion"] } }, wanted: "llama4:8b" }),
  ];
  for (const { saved, error } of refused) expect([saved, error?.includes("model on this server that can read pictures")]).toEqual([[], true]);
});

test("asks for a newer Frigate before it changes anything", async () => {
  const { saved, error } = await run({ version: "0.17.2-abc" });
  expect([saved, error]).toEqual([[], "This needs Frigate 0.18 or later. Update Frigate, then run this again."]);
});

test("says what to do when Ollama and Frigate's detection share an Intel card", async () => {
  const advice = async (card: string, device: string) =>
    (await run({ card, config: { detectors: { ov: { type: "openvino", device } } } })).steps.configure?.includes("set the detector to CPU");
  expect([await advice("Intel Arc B580", "GPU"), await advice("Intel Arc B580", "CPU"), await advice("NVIDIA GeForce RTX 3080", "GPU")]).toEqual([true, false, false]);
});
