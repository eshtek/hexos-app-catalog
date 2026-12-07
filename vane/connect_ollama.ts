// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Adds this box's Ollama to Vane's connections. Vane has no sign-in, and keeps its settings in
 * memory and writes them over its own file at every save, so the link goes through its API, never
 * the file. Its setup screen then asks the owner to pick a model, which Vane keeps in the browser,
 * so the link leaves that and the rest of setup to the owner. Read at Vane 1.12.2.
 *
 * Vane keeps a list of connections. The link changes only this box's Ollama in it: the Ollama
 * connection at its address, else one on this box where no Ollama answers any more (its port
 * changed). It adds one when none is, and leaves every other connection as it is.
 */

interface Provider {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  config?: Record<string, unknown>;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const trimmed = (address: string) => address.trim().replace(/\/+$/, "");

function hostOf(address: string): string | undefined {
  try {
    return new URL(address).hostname;
  } catch {
    return undefined;
  }
}

/** Whether an Ollama answers at this address now. */
async function answersAsOllama(address: string): Promise<boolean> {
  const response = await fetch(`${trimmed(address)}/api/version`, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
  if (!response?.ok) {
    await response?.body?.cancel();
    return false;
  }
  const body = (await response.json().catch(() => undefined)) as { version?: unknown } | undefined;
  return typeof body?.version === "string";
}

const addressOf = (provider: Provider) => (typeof provider.config?.baseURL === "string" ? provider.config.baseURL : undefined);

/**
 * This box's Ollama among Vane's Ollama connections: the one at its address, else one on this box
 * where no Ollama answers now. An Ollama that answers is someone's, so it stays.
 */
async function ourConnection(providers: Provider[], url: string, host: string | undefined): Promise<Provider | undefined> {
  const ollamas = providers.filter((provider) => provider.type === "ollama" && addressOf(provider) !== undefined);
  const same = ollamas.find((provider) => trimmed(addressOf(provider)!) === trimmed(url));
  if (same) return same;
  for (const provider of ollamas) {
    const address = addressOf(provider)!;
    if (host && hostOf(address) === host && !(await answersAsOllama(address))) return provider;
  }
  return undefined;
}

export async function run(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding Ollama" },
    { id: "configure", message: "Connecting Vane to Ollama" },
  ]);
  const url = await ctx.getInstalledAppUrl("ollama");
  if (!url) ctx.fail("Ollama isn't installed, or HexOS can't find its port");
  await ctx.emitCheckpoint("locate");

  // Not /api/providers: it asks every connection for its models, so one that's switched off can
  // hold it past waitForApp's patience. Vane's page asks none of them.
  await ctx.waitForApp("/", { maxAttempts: 10 }).catch(() => ctx.fail("Vane isn't answering yet. Wait a minute for it to start, then run this again."));

  // Reading the settings asks every connection for its models too (about 10 seconds with one that's
  // switched off, measured), and no other call gives a connection's type and address
  const read = await fetch(`${ctx.baseUrl}/api/config`, { signal: AbortSignal.timeout(30_000) }).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  if (read instanceof Error && read.name === "TimeoutError") ctx.fail("Vane took too long to list its connections. One of them may not be answering: check them in Vane's settings, then run this again.");
  if (read instanceof Error) ctx.fail("Vane stopped answering. Run this again.", [{ label: "Reason", value: read.message }]);
  if (!read.ok) ctx.fail("HexOS couldn't read Vane's connections", [{ label: "Reason", value: `${read.status} ${(await read.text().catch(() => "")).slice(0, 200)}` }]);
  const config = (await read.json().catch(() => undefined)) as { values?: { modelProviders?: unknown } } | undefined;
  const providers = config?.values?.modelProviders;
  if (!Array.isArray(providers)) ctx.fail("HexOS couldn't read Vane's connections", [{ label: "Reason", value: "Vane gave no list of connections" }]);

  const ours = await ourConnection(providers as Provider[], url, ctx.host ?? hostOf(url));
  if (ours && trimmed(addressOf(ours)!) === trimmed(url)) {
    await ctx.skipCheckpoint("configure", "Vane already uses this Ollama");
    return;
  }

  const name = typeof ours?.name === "string" && ours.name.trim() ? ours.name : "Ollama";
  const response = await fetch(ours ? `${ctx.baseUrl}/api/providers/${encodeURIComponent(String(ours.id))}` : `${ctx.baseUrl}/api/providers`, {
    method: ours ? "PATCH" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(ours ? { name, config: { ...ours.config, baseURL: url } } : { type: "ollama", name, config: { baseURL: url } }),
    signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => new Error(reasonOf(error)));
  if (response instanceof Error) ctx.fail("Vane stopped answering. Run this again.", [{ label: "Reason", value: response.message }]);
  if (!response.ok) ctx.fail("Vane didn't take Ollama's address", [{ label: "Reason", value: `${response.status} ${(await response.text().catch(() => "")).slice(0, 200)}` }]);
  await ctx.emitCheckpoint("configure");
}
