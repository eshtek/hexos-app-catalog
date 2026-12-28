// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Connects an app that reads its AI settings from its env to this box's Ollama. Ollama has a model
 * think before it answers unless the app says otherwise, which made Paperless-ngx take 22 seconds a
 * document instead of 2 and Karakeep leave bookmarks untagged. Both can only say so to an
 * OpenAI-style address, so that is how they are given Ollama's.
 * Read at Paperless-ngx 3.6.3 and Karakeep 0.36.0.
 */

type Env = { container?: string; name: string; value: string };

interface LocalAi {
  url: string;
  model: string;
  /** A model Ollama has that turns text into search numbers. */
  embedding?: string;
  /** The context Ollama runs at, in tokens. */
  contextLength?: number;
}

/** The model and Ollama's address this link set, in envs neither app reads: a setting that differs from them is the owner's. */
const MODEL_MARK = "HEXOS_LOCAL_AI_MODEL";
const URL_MARK = "HEXOS_LOCAL_AI_URL";

export interface EnvApp {
  title: string;
  /** Where the app keeps its settings in its TrueNAS values. */
  group: string;
  /** The container the envs are for, in an app whose envs each name one. */
  container?: string;
  /** The env that holds the AI's address. */
  address: string;
  /** Every env this link may write. Any of them without the marks is the owner's own AI. */
  names: string[];
  envs(ai: LocalAi): Record<string, string | undefined>;
}

export const PAPERLESS: EnvApp = {
  title: "Paperless-ngx",
  group: "paperless",
  container: "paperless",
  address: "PAPERLESS_AI_LLM_ENDPOINT",
  names: [
    "PAPERLESS_AI_ENABLED",
    "PAPERLESS_AI_LLM_BACKEND",
    "PAPERLESS_AI_LLM_ENDPOINT",
    "PAPERLESS_AI_LLM_MODEL",
    "PAPERLESS_AI_LLM_EXTRA_PARAMS",
    "PAPERLESS_AI_LLM_CONTEXT_SIZE",
    "PAPERLESS_AI_LLM_EMBEDDING_BACKEND",
    "PAPERLESS_AI_LLM_EMBEDDING_ENDPOINT",
    "PAPERLESS_AI_LLM_EMBEDDING_MODEL",
  ],
  envs: ({ url, model, embedding, contextLength }) => ({
    PAPERLESS_AI_ENABLED: "true",
    PAPERLESS_AI_LLM_BACKEND: "openai-like",
    PAPERLESS_AI_LLM_ENDPOINT: `${url}/v1`,
    PAPERLESS_AI_LLM_MODEL: model,
    PAPERLESS_AI_LLM_EXTRA_PARAMS: '{"reasoning_effort": "none"}',
    PAPERLESS_AI_LLM_CONTEXT_SIZE: contextLength ? String(contextLength) : undefined,
    // Chat over documents needs these; suggestions don't
    PAPERLESS_AI_LLM_EMBEDDING_BACKEND: embedding && "ollama",
    PAPERLESS_AI_LLM_EMBEDDING_ENDPOINT: embedding && url,
    PAPERLESS_AI_LLM_EMBEDDING_MODEL: embedding,
  }),
};

export const KARAKEEP: EnvApp = {
  title: "Karakeep",
  group: "karakeep",
  address: "OPENAI_BASE_URL",
  names: [
    "OPENAI_BASE_URL",
    "OPENAI_API_KEY",
    "OLLAMA_BASE_URL",
    "OPENAI_REASONING_EFFORT",
    "OPENAI_IMAGE_REASONING_EFFORT",
    "INFERENCE_TEXT_MODEL",
    "INFERENCE_IMAGE_MODEL",
    "INFERENCE_CONTEXT_LENGTH",
    "INFERENCE_JOB_TIMEOUT_SEC",
  ],
  envs: ({ url, model }) => ({
    OPENAI_BASE_URL: `${url}/v1`,
    // Karakeep keeps its AI off without a key; Ollama takes any
    OPENAI_API_KEY: "ollama",
    OPENAI_REASONING_EFFORT: "none",
    OPENAI_IMAGE_REASONING_EFFORT: "none",
    INFERENCE_TEXT_MODEL: model,
    INFERENCE_IMAGE_MODEL: model,
    INFERENCE_CONTEXT_LENGTH: "8192",
    INFERENCE_JOB_TIMEOUT_SEC: "300",
  }),
};

/**
 * Writes the app's AI settings, or changes nothing and answers "owners" when it uses another AI.
 * A second run only moves the address and the model this link set; the owner may have changed the rest.
 */
export function withLocalAi(values: Record<string, unknown>, app: EnvApp, ai: LocalAi): "linked" | "owners" {
  const group = values[app.group] as { additional_envs?: Env[] } | undefined;
  const envs = Array.isArray(group?.additional_envs) ? group.additional_envs : [];
  // The same name on another of the app's containers is another env
  const now = new Map(envs.flatMap((env) => (env.container === app.container ? [[env.name, env.value] as const] : [])));
  const setUrl = now.get(URL_MARK);
  const ours = [now.get(MODEL_MARK), setUrl, `${setUrl}/v1`];
  if (app.names.some((name) => now.has(name)) && now.get(app.address) !== `${setUrl}/v1`) return "owners";
  // The search model's address moves too when Ollama has no such model right now
  const next = new Map(app.names.filter((name) => setUrl && now.get(name) === setUrl).map((name) => [name, ai.url]));
  for (const [name, value] of Object.entries({ ...app.envs(ai), [MODEL_MARK]: ai.model, [URL_MARK]: ai.url })) {
    const has = now.get(name);
    if (value && (has === undefined || ours.includes(has))) next.set(name, value);
  }
  const kept = envs.map((env) => (env.container === app.container && next.has(env.name) ? { ...env, value: next.get(env.name)! } : env));
  const added = [...next].filter(([name]) => !now.has(name)).map(([name, value]): Env => ({ ...(app.container ? { container: app.container } : {}), name, value }));
  values[app.group] = { ...group, additional_envs: [...kept, ...added] };
  return "linked";
}

async function localAi(ctx: HookContext, url: string): Promise<LocalAi> {
  // A box from before this sets no model, so the first one is right there
  const hardware = await ctx.readLocalAiHardware?.().catch(() => ({ ollama: undefined }));
  if (hardware && !hardware.ollama) ctx.fail("HexOS couldn't read which model Ollama is set to. Run this again.");
  const tags = (await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(15_000) })
    .then((response) => (response.ok ? response.json() : undefined))
    .catch(() => undefined)) as { models?: Array<{ name: string; remote_host?: string }> } | undefined;
  if (!tags) ctx.fail("Ollama didn't answer. Wait a minute for it to start, then run this again.");
  // Ollama lists models it runs in its cloud too, and the owner's documents stay on this box
  const local = (name: string) => !/cloud$/i.test(name);
  const names = (tags.models ?? []).filter(({ name, remote_host }) => !remote_host && local(name)).map(({ name }) => name);
  const can = new Map<string, string[]>();
  for (const name of names) {
    const shown = await fetch(`${url}/api/show`, { method: "POST", body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(15_000) })
      .then((response) => (response.ok ? (response.json() as Promise<{ capabilities?: string[] }>) : undefined))
      .catch(() => undefined);
    if (shown) can.set(name, shown.capabilities ?? []);
  }
  const embedding = names.find((name) => can.get(name)?.includes("embedding"));
  const writes = (name: string) => can.get(name)?.includes("completion");
  const wanted = hardware?.ollama?.wanted;
  // HexOS runs this when the owner picks a model, before it is downloaded, so one that's missing or can't be read is still right
  const model = wanted && local(wanted) && (!can.has(wanted) || writes(wanted)) ? wanted : names.find(writes);
  if (!model) ctx.fail("Ollama has no model yet. Open Ollama in HexOS and run Choose a model, then run this again.");
  return { url, model, embedding, contextLength: hardware?.ollama?.contextLength };
}

async function run(ctx: HookContext, app: EnvApp) {
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding Ollama" },
    { id: "configure", message: `Connecting ${app.title} to Ollama` },
  ]);
  if (typeof ctx.updateAppValues !== "function") ctx.fail("This server's HexOS needs an update first. Try again after it updates.");
  const url = (await ctx.getInstalledAppUrl("ollama"))?.replace(/\/+$/, "");
  if (!url) ctx.fail("Ollama isn't installed, or HexOS can't find its port");
  const ai = await localAi(ctx, url);
  await ctx.emitCheckpoint("locate");

  const result: { outcome: "linked" | "owners" } = { outcome: "linked" };
  const changed = await ctx.updateAppValues((values) => {
    result.outcome = withLocalAi(values, app, ai);
  });
  if (result.outcome === "owners") await ctx.skipCheckpoint("configure", `Left the AI settings you made in ${app.title} as they are`);
  else if (!changed) await ctx.skipCheckpoint("configure", `${app.title} already uses this Ollama`);
  else await ctx.emitCheckpoint("configure");
}

export async function paperless(ctx: HookContext) {
  await run(ctx, PAPERLESS);
}

export async function karakeep(ctx: HookContext) {
  await run(ctx, KARAKEEP);
}
