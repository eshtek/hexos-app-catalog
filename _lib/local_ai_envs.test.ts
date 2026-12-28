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

test("a server with a new address is followed, by the search model's address too, except one the owner set", () => {
  const moved = { ...AI, url: "http://192.168.7.20:30068" };
  for (const [own, after] of [
    [undefined, moved.url],
    ["http://192.168.1.20:11434", "http://192.168.1.20:11434"],
  ]) {
    const values: Values = { paperless: {} };
    withLocalAi(values, PAPERLESS, { ...AI, embedding: "embeddinggemma:latest" });
    values.paperless.additional_envs = values.paperless.additional_envs!.map((env) => (own && env.name === "PAPERLESS_AI_LLM_EMBEDDING_ENDPOINT" ? { ...env, value: own } : env));
    // Ollama has no search model at the moment
    expect(withLocalAi(values, PAPERLESS, moved)).toBe("linked");
    expect(read(values, "paperless")).toMatchObject({ PAPERLESS_AI_LLM_ENDPOINT: `${moved.url}/v1`, PAPERLESS_AI_LLM_EMBEDDING_ENDPOINT: after, HEXOS_LOCAL_AI_URL: moved.url });
  }
});

test("running it again follows a new model and port, and never writes a name twice", () => {
  const values: Values = { paperless: {} };
  withLocalAi(values, PAPERLESS, { ...AI, embedding: "embeddinggemma:latest" });
  expect(read(values, "paperless").PAPERLESS_AI_LLM_EMBEDDING_ENDPOINT).toBe(AI.url);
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

function box(options: { models?: string[]; unreadable?: string; wanted?: string; hardware?: () => Promise<unknown>; values: Values }) {
  const checkpoints: string[] = [];
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (!options.models) throw new TypeError("fetch failed");
    if (input.endsWith("/api/show")) {
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      if (model === options.unreadable) return Response.json({ error: "no" }, { status: 500 });
      return Response.json({ capabilities: /embed|minilm|bge/.test(model) ? ["embedding"] : ["completion"] });
    }
    return Response.json({ models: options.models.map((name) => ({ name })) });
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
  return { ctx, checkpoints };
}

test("the link takes the household's model, else the first that isn't for search, and changes nothing the second time", async () => {
  const values: Values = { paperless: {} };
  const { ctx, checkpoints } = box({ models: ["gpt-oss:120b-cloud", "all-minilm:latest", "qwen3.5:9b"], values });
  await paperless(ctx);
  await paperless(ctx);
  expect(read(values, "paperless")).toMatchObject({ PAPERLESS_AI_LLM_MODEL: "qwen3.5:9b", PAPERLESS_AI_LLM_EMBEDDING_MODEL: "all-minilm:latest" });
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

test("HexOS's model stays the one when Ollama can't say what it does", async () => {
  const values: Values = { karakeep: {} };
  await karakeep(box({ models: ["other:1b", "wanted:9b"], wanted: "wanted:9b", unreadable: "wanted:9b", values }).ctx);
  expect(read(values, "karakeep").INFERENCE_TEXT_MODEL).toBe("wanted:9b");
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

test("a model the owner cleared is filled again", () => {
  const values: Values = { karakeep: {} };
  withLocalAi(values, KARAKEEP, AI);
  values.karakeep.additional_envs = values.karakeep.additional_envs!.filter((env) => env.name !== "INFERENCE_TEXT_MODEL");
  withLocalAi(values, KARAKEEP, { ...AI, model: "qwen3.5:9b" });
  expect(read(values, "karakeep").INFERENCE_TEXT_MODEL).toBe("qwen3.5:9b");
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
