// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { chownSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import type { HookContext } from "../_lib/hook_context";

/**
 * Gives Hermes the owner's Ollama as its model. Hermes reads config.yaml in its data folder at its
 * start, so the link writes the model section there, keeps the rest of the file, and restarts it. It
 * reaches Ollama through the one hole in the agent network's block. Read at Hermes 0.22.
 *
 * Without `context_length`, Hermes takes the model's largest window from Ollama and compresses a chat
 * only near it, while Ollama runs every chat at its own context (agent/agent_init_ollama.py). The
 * link sets `context_length` to the context Ollama runs at.
 *
 * Under 64,000 tokens Hermes 1.1.0 starts, then answers every message with "This conversation has
 * grown too long" (MINIMUM_CONTEXT_LENGTH, agent/model_metadata.py). The link stops there and says
 * what to change. While HexOS Compute answers for Ollama, Ollama's own Context size is not what runs.
 */

const APPS_UID = 568;
const HERMES_MIN_CONTEXT = 64_000;

const section = (model: string, url: string, contextLength?: number) => `model:
  default: ${JSON.stringify(model)}
  provider: custom
  base_url: ${JSON.stringify(`${url}/v1`)}
  api_key: ollama
${contextLength ? `  context_length: ${contextLength}\n` : ""}`;

/** The file with its top-level `model:` block replaced, every other line as it was. */
export function withModel(config: string, block: string): string {
  const lines = config.split("\n");
  const start = lines.findIndex((line) => /^model:/.test(line));
  if (start === -1) return `${block}${config}`;
  let end = start + 1;
  while (end < lines.length && (/^\s/.test(lines[end]) || lines[end] === "")) end++;
  // Blank lines after the block stay, so the file keeps its spacing and its last newline
  while (end > start + 1 && lines[end - 1] === "") end--;
  return [...lines.slice(0, start), block.trimEnd(), ...lines.slice(end)].join("\n");
}

type Config = { model?: unknown; [key: string]: unknown } | null;

/** The file as Hermes reads it, or undefined when it can't be read as YAML here. */
function parsed(config: string): Config | undefined {
  try {
    const value = Bun.YAML.parse(config) as unknown;
    if (value === null || value === undefined) return null;
    return typeof value === "object" && !Array.isArray(value) ? (value as Config) : undefined;
  } catch {
    return undefined;
  }
}

/** The active model section when it is the kind this link writes, at this Ollama. A comment, another section or another provider never counts. */
function linkedModel(config: string, url: string): Record<string, unknown> | undefined {
  const model = parsed(config)?.model;
  if (!model || typeof model !== "object" || Array.isArray(model)) return undefined;
  const { provider, base_url } = model as { provider?: unknown; base_url?: unknown };
  return provider === "custom" && typeof base_url === "string" && base_url.replace(/\/+$/, "") === `${url}/v1` ? (model as Record<string, unknown>) : undefined;
}

/**
 * The file with only the active model's `context_length` changed, or undefined when it can't be
 * done for sure: the result is read back, and anything else that moved refuses it.
 */
export function withContextLength(config: string, contextLength: number): string | undefined {
  const before = parsed(config);
  if (!before?.model || typeof before.model !== "object") return undefined;
  const lines = config.split("\n");
  const start = lines.findIndex((line) => /^model:/.test(line));
  const indent = lines.slice(start + 1).find((line) => /^\s+[^\s#]/.test(line))?.match(/^\s+/)?.[0];
  if (start === -1 || !indent) return undefined;
  let end = start + 1;
  while (end < lines.length && /^(\s|#|$)/.test(lines[end])) end++;
  const at = lines.findIndex((line, index) => index > start && index < end && line.startsWith(`${indent}context_length:`));
  const line = `${indent}context_length: ${contextLength}`;
  if (at === -1) lines.splice(start + 1, 0, line);
  else lines[at] = line + (lines[at].match(/\s+#.*$/)?.[0] ?? "");
  const next = lines.join("\n");
  const wanted = { ...before, model: { ...before.model, context_length: contextLength } };
  return Bun.deepEquals(parsed(next), wanted) ? next : undefined;
}

const tokens = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

/**
 * The model Ollama is set to, which may still be downloading, else the first it has, and the
 * context Ollama runs at. A box from before the context was read doesn't say it. A read that failed
 * stops the link, since writing without the context would drop the one Hermes has.
 */
async function ollamaSettings(ctx: HookContext, url: string): Promise<{ model?: string; contextLength?: number; rebuiltContextLength?: number }> {
  const hardware = await ctx.readLocalAiHardware?.().catch(() => undefined);
  if (ctx.readLocalAiHardware && !hardware?.ollama)
    ctx.fail("HexOS couldn't read Ollama's settings. Wait a minute, then run this again.");
  const contextLength = tokens(hardware?.ollama?.contextLength);
  const rebuiltContextLength = tokens(hardware?.ollama?.hexosCompute?.rebuiltContextLength);
  if (hardware?.ollama?.wanted) return { model: hardware.ollama.wanted, contextLength, rebuiltContextLength };
  const tags = (await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(15_000) })
    .then((response) => (response.ok ? response.json() : undefined))
    .catch(() => undefined)) as { models?: Array<{ name: string }> } | undefined;
  if (!tags) ctx.fail("Ollama didn't answer. Wait a minute for it to start, then run this again.");
  return { model: tags.models?.[0]?.name, contextLength, rebuiltContextLength };
}

/** Ends the link for something only the owner can change, so a collection doesn't offer Try again. */
function refuse(ctx: HookContext, message: string): never {
  if (ctx.skip) ctx.skip(message);
  return ctx.fail(message);
}

export async function run(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding Ollama" },
    { id: "configure", message: "Connecting Hermes to Ollama" },
  ]);
  const url = await ctx.getInstalledAppUrl("ollama");
  if (!url) ctx.fail("Ollama isn't installed, or HexOS can't find its port");
  const { model, contextLength, rebuiltContextLength } = await ollamaSettings(ctx, url);
  if (!model) ctx.fail("Ollama has no model yet. Open Ollama in HexOS and run Choose a model, then run this again.");
  const data = ctx.mounts.find((mount) => mount.containerPath === "/opt/data") ?? ctx.mounts.find((mount) => mount.hostPath.endsWith("/hermes-agent/data"));
  if (!data) ctx.fail("HexOS couldn't find Hermes's data folder");
  await ctx.emitCheckpoint("locate");

  const path = `${data.localPath}/config.yaml`;
  const current = existsSync(path) ? readFileSync(path, "utf-8") : "";
  // Stays until Hermes has restarted, so a try after a failed restart never reads the written file as done
  const pending = `${data.localPath}/.hexos-restart-pending`;
  const save = async (next: string) => {
    if (typeof ctx.restartApp !== "function") ctx.fail("This server's HexOS needs an update first. Try again after it updates.");
    writeFileSync(pending, "");
    if (next !== current) {
      writeFileSync(path, next);
      chownSync(path, APPS_UID, APPS_UID);
    }
    await ctx.restartApp();
    rmSync(pending, { force: true });
  };
  const linked = linkedModel(current, url);
  // A box that doesn't say Ollama's context leaves the one Hermes has on this Ollama
  const runsAt = contextLength ?? tokens(linked?.context_length);

  if (runsAt !== undefined && runsAt < HERMES_MIN_CONTEXT) {
    // A Hermes already on this Ollama still gets the true size, so it never fills a chat Ollama cuts short
    const next = linked && linked.context_length !== runsAt ? withContextLength(current, runsAt) : undefined;
    if (next !== undefined) await save(next);
    else if (linked && existsSync(pending)) await save(current);
    if (rebuiltContextLength !== undefined)
      refuse(
        ctx,
        rebuiltContextLength < HERMES_MIN_CONTEXT
          ? `Hermes doesn't work with HexOS Compute on this graphics card. Hermes needs a context size of 64K, and HexOS Compute runs models at ${Math.round(runsAt / 1024)}K on this card.`
          : "Hermes doesn't work with HexOS Compute on this server yet, because its virtual machine was set up with an older version. It has to be set up again first. The HexOS Compute guide on docs.hexos.com has the steps.",
      );
    refuse(
      ctx,
      contextLength
        ? `Hermes needs a context size of 64K or more, and Ollama is set to ${Math.round(runsAt / 1024)}K. In Ollama's Settings tab, set Context size to 64K, which uses more of your graphics card's memory. Then run this again.`
        : `Hermes needs a context size of 64K or more and is set to ${Math.round(runsAt / 1024)}K, and HexOS can't see Ollama's size on this server. Update HexOS, set Context size to 64K in Ollama's Settings tab, then run this again.`,
    );
  }

  const next = withModel(current, section(model, url, runsAt));
  if (next === current && !existsSync(pending)) {
    await ctx.skipCheckpoint("configure", `Hermes already uses ${model}`);
    return;
  }
  await save(next);
  await ctx.emitCheckpoint("configure");
}
