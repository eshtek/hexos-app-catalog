import { afterEach, expect, test } from "bun:test";
import type { HookContext } from "./hook_context";
import karakeepScript from "../karakeep.json";
import paperlessScript from "../paperless-ngx.json";
import { KARAKEEP, PAPERLESS, karakeep, paperless, withLocalAi } from "../local-ai/connect_envs";

// The link writes the env names Paperless-ngx 3.6.3 (paperless/settings) and Karakeep 0.36.0
// (packages/shared/config.ts) read, into the TrueNAS values each app keeps its envs in.

type Env = { container?: string; name: string; value: string };
type Values = Record<string, { additional_envs?: Env[]; [key: string]: unknown }>;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const AI = { url: "http://192.168.1.20:30068", model: "qwen3.5:4b", contextLength: 16384 };
const read = (values: Values, group: string) => Object.fromEntries(values[group].additional_envs!.map((env) => [env.name, env.value]));

test("Paperless-ngx gets Ollama as an OpenAI address with thinking off, beside the owner's other settings", () => {
  const ocr: Env = { container: "paperless", name: "PAPERLESS_OCR_LANGUAGE", value: "deu" };
  const tika: Env = { container: "tika", name: "PAPERLESS_AI_ENABLED", value: "x" };
  const values: Values = { paperless: { secret_key: "s", additional_envs: [ocr, tika] } };
  expect(withLocalAi(values, PAPERLESS, AI)).toBe("linked");
  const envs = values.paperless.additional_envs!;
  expect(values.paperless.secret_key).toBe("s");
  expect(envs.slice(0, 2)).toEqual([ocr, tika]);
  expect(envs.slice(2).every((env) => env.container === "paperless")).toBe(true);
  expect(Object.fromEntries(envs.slice(2).map((env) => [env.name, env.value]))).toEqual({
    PAPERLESS_AI_ENABLED: "true",
    PAPERLESS_AI_LLM_BACKEND: "openai-like",
    PAPERLESS_AI_LLM_ENDPOINT: "http://192.168.1.20:30068/v1",
    PAPERLESS_AI_LLM_MODEL: "qwen3.5:4b",
    PAPERLESS_AI_LLM_EXTRA_PARAMS: '{"reasoning_effort": "none"}',
    PAPERLESS_AI_LLM_CONTEXT_SIZE: "16384",
    HEXOS_LOCAL_AI_MODEL: "qwen3.5:4b",
    HEXOS_LOCAL_AI_URL: "http://192.168.1.20:30068",
    HEXOS_LOCAL_AI_CONTEXT: "16384",
  });
});

test("Karakeep gets both thinking settings, and its envs name no container", () => {
  const values: Values = { karakeep: { nextauth_secret: "s" } };
  expect(withLocalAi(values, KARAKEEP, AI)).toBe("linked");
  expect(read(values, "karakeep")).toMatchObject({ OPENAI_BASE_URL: "http://192.168.1.20:30068/v1", OPENAI_REASONING_EFFORT: "none", OPENAI_IMAGE_REASONING_EFFORT: "none", INFERENCE_TEXT_MODEL: "qwen3.5:4b" });
  expect(values.karakeep.additional_envs!.every((env) => !("container" in env))).toBe(true);
});

test("an AI the owner set up is left alone, at another address or with only a key", () => {
  for (const envs of [
    [{ name: "OPENAI_API_KEY", value: "sk-own" }],
    [{ name: "OPENAI_BASE_URL", value: "https://openrouter.ai/api/v1" }],
    [
      { name: "OPENAI_BASE_URL", value: "http://192.168.1.20:4000/v1" },
      { name: "OPENAI_API_KEY", value: "sk-litellm" },
    ],
    [{ name: "OLLAMA_BASE_URL", value: "http://192.168.1.50:11434" }],
  ]) {
    const values: Values = { karakeep: { additional_envs: envs } };
    const before = structuredClone(values);
    expect(withLocalAi(values, KARAKEEP, AI)).toBe("owners");
    expect(values).toEqual(before);
  }
});

test("an AI the owner points the app at after the link stays theirs, on this server too", () => {
  const values: Values = { karakeep: {} };
  withLocalAi(values, KARAKEEP, AI);
  const own: Record<string, string> = { OPENAI_BASE_URL: "http://192.168.1.20:4000/v1", OPENAI_API_KEY: "sk-litellm" };
  values.karakeep.additional_envs = values.karakeep.additional_envs!.map((env) => ({ ...env, value: own[env.name] ?? env.value }));
  const before = structuredClone(values);
  expect(withLocalAi(values, KARAKEEP, { ...AI, model: "qwen3.5:9b" })).toBe("owners");
  expect(values).toEqual(before);
});

test("a server with a new address is followed", () => {
  const values: Values = { paperless: {} };
  withLocalAi(values, PAPERLESS, AI);
  expect(withLocalAi(values, PAPERLESS, { ...AI, url: "http://192.168.7.20:30068" })).toBe("linked");
  expect(read(values, "paperless")).toMatchObject({ PAPERLESS_AI_LLM_ENDPOINT: "http://192.168.7.20:30068/v1", HEXOS_LOCAL_AI_URL: "http://192.168.7.20:30068" });
});

test("what the owner removed or added after the link stays that way", () => {
  const values: Values = { karakeep: {} };
  withLocalAi(values, KARAKEEP, AI);
  const gone = ["OPENAI_API_KEY", "INFERENCE_TEXT_MODEL"];
  values.karakeep.additional_envs = [...values.karakeep.additional_envs!.filter((env) => !gone.includes(env.name)), { name: "OLLAMA_BASE_URL", value: AI.url }];
  const before = read(values, "karakeep");
  const moved = { ...AI, url: "http://192.168.7.20:30068", model: "qwen3.5:9b" };
  expect(withLocalAi(values, KARAKEEP, moved)).toBe("linked");
  expect(read(values, "karakeep")).toEqual({ ...before, OPENAI_BASE_URL: `${moved.url}/v1`, INFERENCE_IMAGE_MODEL: moved.model, HEXOS_LOCAL_AI_MODEL: moved.model, HEXOS_LOCAL_AI_URL: moved.url });
  // Every AI setting removed: the app stays without one
  values.karakeep.additional_envs = values.karakeep.additional_envs!.filter((env) => env.name.startsWith("HEXOS_"));
  const without = structuredClone(values);
  expect(withLocalAi(values, KARAKEEP, AI)).toBe("owners");
  expect(values).toEqual(without);
});

test("a smaller context is followed where the size is still the link's, and so is a larger one after it", () => {
  for (const [app, group, name, sizes] of [
    [KARAKEEP, "karakeep", "INFERENCE_CONTEXT_LENGTH", ["8192", "4096", "4096", "8192"]],
    [PAPERLESS, "paperless", "PAPERLESS_AI_LLM_CONTEXT_SIZE", ["16384", "8192", "8192", "32768"]],
  ] as const) {
    const values: Values = { [group]: {} };
    // The third run is on a box that can't say the context
    [16384, 8192, undefined, 32768].forEach((contextLength, run) => {
      expect(withLocalAi(values, app, { ...AI, contextLength })).toBe("linked");
      expect(read(values, group)[name]).toBe(sizes[run]);
    });
    values[group].additional_envs = values[group].additional_envs!.map((env) => (env.name === name ? { ...env, value: "6000" } : env));
    withLocalAi(values, app, { ...AI, contextLength: 8192 });
    expect(read(values, group)[name]).toBe("6000");
  }
});

test("Karakeep's part of a bookmark leaves room for its answer at Ollama's smallest context", () => {
  for (const [contextLength, part] of [
    [8192, "4096"],
    [16384, "8192"],
    [65536, "8192"],
    [undefined, "8192"],
  ] as const) {
    const values: Values = { karakeep: {} };
    withLocalAi(values, KARAKEEP, { ...AI, contextLength });
    expect(read(values, "karakeep").INFERENCE_CONTEXT_LENGTH).toBe(part);
  }
});

test("running it again follows a new model and port, and never writes a name twice", () => {
  const values: Values = { paperless: {} };
  withLocalAi(values, PAPERLESS, AI);
  expect(withLocalAi(values, PAPERLESS, { url: "http://192.168.1.20:30100", model: "gemma4:12b" })).toBe("linked");
  const names = values.paperless.additional_envs!.map((env) => env.name);
  expect(new Set(names).size).toBe(names.length);
  expect(read(values, "paperless")).toMatchObject({ PAPERLESS_AI_LLM_ENDPOINT: "http://192.168.1.20:30100/v1", PAPERLESS_AI_LLM_MODEL: "gemma4:12b" });
});

test("running it again keeps what the owner changed, a model picked by hand among it", () => {
  const values: Values = { karakeep: {} };
  withLocalAi(values, KARAKEEP, AI);
  const change = (name: string, value: string) => {
    values.karakeep.additional_envs = values.karakeep.additional_envs!.map((env) => (env.name === name ? { ...env, value } : env));
  };
  change("INFERENCE_IMAGE_MODEL", "gemma4:12b");
  change("INFERENCE_CONTEXT_LENGTH", "4096");
  expect(withLocalAi(values, KARAKEEP, { ...AI, model: "qwen3.5:9b" })).toBe("linked");
  expect(read(values, "karakeep")).toMatchObject({ INFERENCE_TEXT_MODEL: "qwen3.5:9b", INFERENCE_IMAGE_MODEL: "gemma4:12b", INFERENCE_CONTEXT_LENGTH: "4096", HEXOS_LOCAL_AI_MODEL: "qwen3.5:9b" });
  change("OPENAI_BASE_URL", "https://openrouter.ai/api/v1");
  const before = structuredClone(values);
  expect(withLocalAi(values, KARAKEEP, AI)).toBe("owners");
  expect(values).toEqual(before);
});

function box(options: { models?: string[]; /** Models Ollama runs on another computer. */ remote?: string[]; unreadable?: string; wanted?: string; hardware?: () => Promise<unknown>; values: Values }) {
  const checkpoints: string[] = [];
  const asked: string[] = [];
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    asked.push(input);
    if (!options.models) throw new TypeError("fetch failed");
    if (input.endsWith("/api/show")) {
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      if (model === options.unreadable) return Response.json({ error: "no" }, { status: 500 });
      return Response.json({ capabilities: /embed|minilm|bge/.test(model) ? ["embedding"] : ["completion"] });
    }
    return Response.json({ models: options.models.map((name) => ({ name, ...(options.remote?.includes(name) ? { remote_host: "http://gpu.test:11434" } : {}) })) });
  }) as unknown as typeof fetch;
  const ctx = {
    getInstalledAppUrl: async () => AI.url,
    readLocalAiHardware: options.hardware ?? (async () => ({ cards: [], ollama: { models: [], wanted: options.wanted, contextLength: 16384 } })),
    updateAppValues: async (change: (values: Record<string, unknown>) => void) => {
      const before = JSON.stringify(options.values);
      change(options.values);
      return JSON.stringify(options.values) !== before;
    },
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string) => void checkpoints.push(id),
    skipCheckpoint: async (id: string) => void checkpoints.push(`skipped:${id}`),
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
  return { ctx, checkpoints, asked };
}

test("the link takes the household's model, else the first that isn't for search, and changes nothing the second time", async () => {
  const values: Values = { paperless: {} };
  const { ctx, checkpoints } = box({ models: ["gpt-oss:120b-cloud", "all-minilm:latest", "qwen3.5:9b"], values });
  await paperless(ctx);
  await paperless(ctx);
  expect(read(values, "paperless")).toMatchObject({ PAPERLESS_AI_LLM_MODEL: "qwen3.5:9b" });
  expect(checkpoints).toEqual(["locate", "configure", "locate", "skipped:configure"]);
  const own: Values = { karakeep: {} };
  await karakeep(box({ models: ["qwen3.5:9b"], wanted: "gemma4:12b", values: own }).ctx);
  expect(read(own, "karakeep").INFERENCE_IMAGE_MODEL).toBe("gemma4:12b");
  for (const wrong of ["all-minilm:latest", "gpt-oss:120b-cloud"]) {
    const values: Values = { karakeep: {} };
    await karakeep(box({ models: ["all-minilm:latest", "qwen3.5:9b"], wanted: wrong, values }).ctx);
    expect(read(values, "karakeep").INFERENCE_TEXT_MODEL).toBe("qwen3.5:9b");
  }
});

test("nothing is written when Ollama has HexOS's model and can't say what it does", async () => {
  for (const [wanted, installed] of [
    ["wanted:9b", "wanted:9b"],
    ["all-minilm", "all-minilm:latest"],
  ]) {
    const values: Values = { karakeep: {} };
    await expect(karakeep(box({ models: ["other:1b", installed], wanted, unreadable: installed, values }).ctx)).rejects.toThrow(`couldn't say what ${installed} can do`);
    expect(values).toEqual({ karakeep: {} });
  }
});

test("a model set without its tag that runs elsewhere or only searches is never picked", async () => {
  const PRIVATE = "private-model:latest";
  for (const [wanted, installed] of [
    ["private-model", PRIVATE],
    [PRIVATE, PRIVATE],
    ["library/private-model", PRIVATE],
    ["registry.ollama.ai/library/Private-Model:latest", PRIVATE],
    ["registry.ollama.ai/me/private-model", "me/private-model:latest"],
    ["all-minilm", "all-minilm:latest"],
    ["library/all-minilm", "all-minilm:latest"],
  ]) {
    const models = [installed, "qwen3.5:9b"];
    const remote = models.filter((name) => name.includes("private"));
    const values: Values = { paperless: {}, karakeep: {} };
    await paperless(box({ models, remote, wanted, values }).ctx);
    await karakeep(box({ models, remote, wanted, values }).ctx);
    expect(read(values, "paperless").PAPERLESS_AI_LLM_MODEL).toBe("qwen3.5:9b");
    expect(read(values, "karakeep").INFERENCE_TEXT_MODEL).toBe("qwen3.5:9b");
  }
  const values: Values = { karakeep: {} };
  await karakeep(box({ models: ["qwen3.5:9b", "gemma4:latest"], wanted: "gemma4", values }).ctx);
  expect(read(values, "karakeep").INFERENCE_TEXT_MODEL).toBe("gemma4");
  // Another owner's model of the same name is another model, so this one still downloads
  const other: Values = { karakeep: {} };
  await karakeep(box({ models: [PRIVATE, "qwen3.5:9b"], remote: [PRIVATE], wanted: "me/private-model", values: other }).ctx);
  expect(read(other, "karakeep").INFERENCE_TEXT_MODEL).toBe("me/private-model");
});

test("an Ollama that doesn't answer is asked once, and nothing is written", async () => {
  for (const [link, group] of [
    [paperless, "paperless"],
    [karakeep, "karakeep"],
  ] as const) {
    const values: Values = { [group]: {} };
    const { ctx, asked } = box({ values });
    await expect(link(ctx)).rejects.toThrow("Wait a minute for it to start");
    expect(asked).toEqual([`${AI.url}/api/tags`]);
    expect(values).toEqual({ [group]: {} });
  }
});

test("one record left of a link is an unfinished reset, and nothing is written", () => {
  for (const [app, group] of [
    [PAPERLESS, "paperless"],
    [KARAKEEP, "karakeep"],
  ] as const) {
    for (const record of ["HEXOS_LOCAL_AI_MODEL", "HEXOS_LOCAL_AI_URL", "HEXOS_LOCAL_AI_CONTEXT"]) {
      const values: Values = { [group]: {} };
      withLocalAi(values, app, AI);
      values[group].additional_envs = values[group].additional_envs!.filter((env) => env.name === record);
      const before = structuredClone(values);
      expect(before[group].additional_envs).toHaveLength(1);
      expect(withLocalAi(values, app, AI)).toBe("owners");
      expect(values).toEqual(before);
    }
  }
});

test("no answer and no model each say what to do", async () => {
  await expect(paperless(box({ values: {} }).ctx)).rejects.toThrow("Ollama didn't answer");
  await expect(paperless(box({ models: ["bge-m3:latest", "gpt-oss:120b-cloud"], values: {} }).ctx)).rejects.toThrow("Ollama has no model yet");
});

test("nothing is written when HexOS can't read which model it set", async () => {
  for (const hardware of [async () => ({ cards: [] }), async () => Promise.reject(new Error("no hardware"))]) {
    const values: Values = { karakeep: {} };
    await expect(karakeep(box({ models: ["qwen3.5:9b"], hardware, values }).ctx)).rejects.toThrow("couldn't read which model");
    expect(values).toEqual({ karakeep: {} });
  }
});

test("both scripts offer the link while Ollama is installed, and follow a changed model", () => {
  for (const [script, entrypoint] of [
    [paperlessScript, "paperless"],
    [karakeepScript, "karakeep"],
  ] as const) {
    const hook = (script.hooks as Array<Record<string, unknown>>).find((each) => each.id === "connect-ollama");
    expect(hook).toMatchObject({ kind: "connect", rerun: "converge", rerunsOn: ["local-ai-model"], script: "local-ai/connect_envs.ts", entrypoint });
  }
});
