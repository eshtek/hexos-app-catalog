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
  /** The context Ollama runs at, in tokens. */
  contextLength?: number;
}

/** The model, Ollama's address and its context this link used, in envs neither app reads: a setting that differs from what they give is the owner's. */
const MODEL_MARK = "HEXOS_LOCAL_AI_MODEL";
const URL_MARK = "HEXOS_LOCAL_AI_URL";
const CONTEXT_MARK = "HEXOS_LOCAL_AI_CONTEXT";

export interface EnvApp {
  title: string;
  /** Where the app keeps its settings in its TrueNAS values. */
  group: string;
  /** The container the envs are for, in an app whose envs each name one. */
  container?: string;
  /** The env that holds the AI's address. */
  address: string;
  /** The envs of any AI in the app. One of them without the marks is the owner's own AI. */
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
  envs: ({ url, model, contextLength }) => ({
    PAPERLESS_AI_ENABLED: "true",
    PAPERLESS_AI_LLM_BACKEND: "openai-like",
    PAPERLESS_AI_LLM_ENDPOINT: `${url}/v1`,
    PAPERLESS_AI_LLM_MODEL: model,
    PAPERLESS_AI_LLM_EXTRA_PARAMS: '{"reasoning_effort": "none"}',
    PAPERLESS_AI_LLM_CONTEXT_SIZE: contextLength ? String(contextLength) : undefined,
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
  envs: ({ url, model, contextLength = 16384 }) => ({
    OPENAI_BASE_URL: `${url}/v1`,
    // Karakeep keeps its AI off without a key; Ollama takes any
    OPENAI_API_KEY: "ollama",
    OPENAI_REASONING_EFFORT: "none",
    OPENAI_IMAGE_REASONING_EFFORT: "none",
    INFERENCE_TEXT_MODEL: model,
    INFERENCE_IMAGE_MODEL: model,
    // The part of a bookmark it sends; its answer has to fit in Ollama's context too
    INFERENCE_CONTEXT_LENGTH: String(Math.min(8192, contextLength / 2)),
    INFERENCE_JOB_TIMEOUT_SEC: "300",
  }),
};

/**
 * Writes the app's AI settings, or changes nothing and answers "owners" when it uses another AI.
 * A second run only moves the address, the model and the context where they are still what this link
 * set. What the owner changed or removed since stays that way.
 */
export function withLocalAi(values: Record<string, unknown>, app: EnvApp, ai: LocalAi): "linked" | "owners" {
  const group = values[app.group] as { additional_envs?: Env[] } | undefined;
  const envs = Array.isArray(group?.additional_envs) ? group.additional_envs : [];
  const written = (each: LocalAi): Record<string, string | undefined> => ({
    ...app.envs(each),
    [MODEL_MARK]: each.model,
    [URL_MARK]: each.url,
    [CONTEXT_MARK]: String(each.contextLength ?? "unknown"),
  });
  // The same name on another of the app's containers is another env
  const now = new Map(envs.flatMap((env) => (env.container === app.container ? [[env.name, env.value] as const] : [])));
  const setUrl = now.get(URL_MARK);
  // What the context was stays when the box can't say it now
  const setContext = Number(now.get(CONTEXT_MARK)) || undefined;
  const next = written({ ...ai, contextLength: ai.contextLength ?? setContext });
  if (setUrl === undefined) {
    if ([MODEL_MARK, ...app.names].some((name) => now.has(name))) return "owners";
    const added = Object.entries(next).flatMap(([name, value]): Env[] => (value ? [{ ...(app.container ? { container: app.container } : {}), name, value }] : []));
    values[app.group] = { ...group, additional_envs: [...envs, ...added] };
    return "linked";
  }
  const before = written({ url: setUrl, model: now.get(MODEL_MARK) ?? "", contextLength: setContext });
  if (now.get(app.address) !== before[app.address]) return "owners";
  const moved = envs.map((env) => (env.container === app.container && env.value === before[env.name] ? { ...env, value: next[env.name] ?? env.value } : env));
  values[app.group] = { ...group, additional_envs: moved };
  return "linked";
}

type Tags = { models?: Array<{ name: string; remote_host?: string }> };

/** Ollama's models. One that just started takes a moment to answer. */
async function ollamaTags(ctx: HookContext, url: string): Promise<Tags> {
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await ctx.sleep(5_000);
    const tags = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(15_000) })
      .then((response) => (response.ok ? (response.json() as Promise<Tags>) : undefined))
      .catch(() => undefined);
    if (tags) return tags;
  }
  return ctx.fail("Ollama didn't answer. Wait a minute for it to start, then run this again.");
}

/** A model's whole name, as Ollama compares them (`types/model/name.go` in 0.40.25): any case, with its defaults left out or not. */
function wholeName(name: string): string {
  const short = name
    .toLowerCase()
    .replace(/^registry\.ollama\.ai\/(?=[^/]+\/)/, "")
    .replace(/^library\/(?=[^/]+$)/, "");
  return /:[^/]*$/.test(short) ? short : `${short}:latest`;
}

async function localAi(ctx: HookContext, url: string): Promise<LocalAi> {
  // A box from before this sets no model, so the first one is right there
  const hardware = await ctx.readLocalAiHardware?.().catch(() => ({ ollama: undefined }));
  if (hardware && !hardware.ollama) ctx.fail("HexOS couldn't read which model Ollama is set to. Run this again.");
  const { models = [] } = await ollamaTags(ctx, url);
  // Ollama lists models it runs elsewhere too, and the owner's documents stay on this box
  const local = ({ name, remote_host }: { name: string; remote_host?: string }) => !remote_host && !/cloud$/i.test(name);
  const names = models.filter(local).map(({ name }) => name);
  const can = new Map<string, string[]>();
  for (const name of names) {
    const shown = await fetch(`${url}/api/show`, { method: "POST", body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(15_000) })
      .then((response) => (response.ok ? (response.json() as Promise<{ capabilities?: string[] }>) : undefined))
      .catch(() => undefined);
    if (shown) can.set(name, shown.capabilities ?? []);
  }
  const writes = (name: string) => can.get(name)?.includes("completion");
  const wanted = hardware?.ollama?.wanted;
  const listed = wanted ? models.find(({ name }) => wholeName(name) === wholeName(wanted)) : undefined;
  if (listed && local(listed) && !can.has(listed.name)) ctx.fail(`Ollama couldn't say what ${listed.name} can do. Run this again.`);
  // HexOS runs this when the owner picks a model, before it is downloaded, so one that isn't listed is still right
  const model = wanted && (listed ? local(listed) && writes(listed.name) : local({ name: wanted })) ? wanted : names.find(writes);
  if (!model) ctx.fail("Ollama has no model yet. Open Ollama in HexOS and run Choose a model, then run this again.");
  return { url, model, contextLength: hardware?.ollama?.contextLength };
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
