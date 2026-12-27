// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { chownSync, existsSync, readFileSync, writeFileSync } from "node:fs";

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
 * what to change.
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

/**
 * The model Ollama is set to, which may still be downloading, else the first it has, and the
 * context Ollama runs at. A box from before the context was read doesn't say it.
 */
async function ollamaSettings(ctx: HookContext, url: string): Promise<{ model?: string; contextLength?: number }> {
  const hardware = await ctx.readLocalAiHardware?.().catch(() => undefined);
  const length = hardware?.ollama?.contextLength;
  const contextLength = typeof length === "number" && Number.isInteger(length) && length > 0 ? length : undefined;
  if (hardware?.ollama?.wanted) return { model: hardware.ollama.wanted, contextLength };
  const tags = (await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(15_000) })
    .then((response) => (response.ok ? response.json() : undefined))
    .catch(() => undefined)) as { models?: Array<{ name: string }> } | undefined;
  if (!tags) ctx.fail("Ollama didn't answer. Wait a minute for it to start, then run this again.");
  return { model: tags.models?.[0]?.name, contextLength };
}

export async function run(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding Ollama" },
    { id: "configure", message: "Connecting Hermes to Ollama" },
  ]);
  const url = await ctx.getInstalledAppUrl("ollama");
  if (!url) ctx.fail("Ollama isn't installed, or HexOS can't find its port");
  const { model, contextLength } = await ollamaSettings(ctx, url);
  if (!model) ctx.fail("Ollama has no model yet. Open Ollama in HexOS and run Choose a model, then run this again.");
  const data = ctx.mounts.find((mount) => mount.containerPath === "/opt/data") ?? ctx.mounts.find((mount) => mount.hostPath.endsWith("/hermes-agent/data"));
  if (!data) ctx.fail("HexOS couldn't find Hermes's data folder");
  await ctx.emitCheckpoint("locate");

  const path = `${data.localPath}/config.yaml`;
  const current = existsSync(path) ? readFileSync(path, "utf-8") : "";
  const tooSmall = contextLength !== undefined && contextLength < HERMES_MIN_CONTEXT;
  const explain = () =>
    ctx.fail(
      `Hermes needs a context size of 64K or more, and Ollama is set to ${Math.round(contextLength! / 1024)}K. In Ollama's Settings tab, set Context size to 64K, which uses more of your graphics card's memory. Then run this again.`,
    );
  // A Hermes already on this Ollama still gets the true size, so it never fills a chat Ollama cuts short
  if (tooSmall && !current.includes(`base_url: ${JSON.stringify(`${url}/v1`)}`)) explain();
  const next = withModel(current, section(model, url, contextLength));
  if (next === current) {
    if (tooSmall) explain();
    await ctx.skipCheckpoint("configure", `Hermes already uses ${model}`);
    return;
  }
  writeFileSync(path, next);
  chownSync(path, APPS_UID, APPS_UID);
  if (typeof ctx.restartApp !== "function") ctx.fail("This server's HexOS needs an update first. Try again after it updates.");
  await ctx.restartApp();
  if (tooSmall) explain();
  await ctx.emitCheckpoint("configure");
}
