// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

import type { HookContext } from "../_lib/hook_context";

/** The name this link gives its provider in Mealie. */
const PROVIDER = "HexOS";
/** Seconds Mealie waits for a photo. Models that think first took up to 140 s on our cards, and small cards are slower. */
const PHOTO_TIMEOUT_S = 600;
const READY_DEADLINE_MS = 180000;

interface Settings {
  defaultProviderId: string | null;
  imageProviderId: string | null;
  audioProviderId: string | null;
  enrichNonAiImports: boolean;
  providers: Array<{ id: string; name: string }>;
}

export async function run(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding a model that reads pictures" },
    { id: "ready", message: "Finding Mealie" },
    { id: "configure", message: "Connecting Mealie to Ollama" },
  ]);
  const url = (await ctx.getInstalledAppUrl("ollama"))?.replace(/\/+$/, "");
  if (!url) ctx.fail("Ollama isn't installed, or HexOS can't find its port.");
  // A box from before this names no model
  const hardware = await ctx.readLocalAiHardware?.().catch(() => undefined);
  const model = await pictureModel(ctx, url, hardware?.ollama?.wanted);
  await ctx.emitCheckpoint("locate", `Using ${model}`);

  const managers = await signedIn(ctx);
  await ctx.emitCheckpoint("ready");

  // Mealie keeps AI settings per group. Most homes have one
  const results: Array<"linked" | "owners" | "off" | "same"> = [];
  for (const token of managers) results.push(await link(ctx, token, { name: PROVIDER, baseUrl: `${url}/v1`, apiKey: "ollama", model, timeout: PHOTO_TIMEOUT_S }));
  if (results.includes("linked")) return ctx.emitCheckpoint("configure", "Mealie can read recipe photos now. One photo can take a few minutes.");
  if (results.includes("same")) return ctx.skipCheckpoint("configure", "Mealie already uses this model");
  if (results.includes("off")) return ctx.skipCheckpoint("configure", "Mealie has the right model, but it isn't in use. In Mealie's AI Provider Settings, choose HexOS as the default and the image provider.");
  const message = "Mealie already uses another AI, so HexOS left it as it is.";
  // Older HexOS versions have no skip
  return ctx.skip ? ctx.skip(message) : ctx.fail(message);
}

/** Points one group at Ollama, unless its owner set up another AI there. */
async function link(ctx: HookContext, token: string, provider: { name: string; baseUrl: string; apiKey: string; model: string; timeout: number }) {
  const { defaultProviderId, imageProviderId, audioProviderId, enrichNonAiImports, providers } = await api<Settings>(ctx, token, "GET", "settings");
  const ours = providers.find(({ name }) => name === PROVIDER)?.id;
  if (imageProviderId ? imageProviderId !== ours : defaultProviderId && defaultProviderId !== ours) return "owners";
  if (ours) {
    const now = await api<{ baseUrl: string | null; model: string }>(ctx, token, "GET", `providers/${ours}`);
    // The owner pointed our entry at another AI. This server's address or port can change, so any home address is ours
    if (!/^http:\/\/[\d.]+:\d+\/v1$/.test(now.baseUrl ?? "")) return "owners";
    const same = now.baseUrl === provider.baseUrl && now.model === provider.model;
    // Keeps what else the owner set, such as the timeout. Mealie never sends the key back
    if (!same) await api(ctx, token, "PUT", `providers/${ours}`, { ...now, baseUrl: provider.baseUrl, model: provider.model, apiKey: provider.apiKey });
    // Mealie reads photos only with both chosen
    return !imageProviderId || !defaultProviderId ? "off" : same ? "same" : "linked";
  }
  const { id } = await api<{ id: string }>(ctx, token, "POST", "providers", provider);
  await api(ctx, token, "PUT", "settings", { defaultProviderId: id, imageProviderId: id, audioProviderId, enrichNonAiImports });
  return "linked";
}

function base(ctx: HookContext): string {
  if (!ctx.host || !ctx.port) ctx.fail("HexOS can't find Mealie's address.");
  return `http://${ctx.host}:${ctx.port}/api`;
}

async function api<T>(ctx: HookContext, token: string, method: string, path: string, body?: object): Promise<T> {
  const resp = await fetch(`${base(ctx)}/groups/ai-providers/${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  }).catch((e) => ctx.fail(`Mealie stopped answering: ${e}`));
  if (resp.status === 404 && path === "settings") ctx.fail("This needs a newer Mealie. Update Mealie, then run this again.");
  if (!resp.ok) ctx.fail(`Mealie did not accept the AI settings (status ${resp.status}).`);
  return resp.json() as Promise<T>;
}

/** Waits for Mealie and returns a token for one manager of each group. */
async function signedIn(ctx: HookContext): Promise<string[]> {
  const data = ctx.mounts.find((m) => m.containerPath === "/app/data") ?? ctx.mounts.find((m) => m.hostPath.endsWith("/mealie/data"));
  if (!data) ctx.fail("Mealie's data folder is not available to this action.");
  const groups = new Map<string, string>();
  for (const deadline = Date.now() + READY_DEADLINE_MS; Date.now() < deadline; await ctx.sleep(5000)) {
    const about = await fetch(`${base(ctx)}/app/about`, { signal: AbortSignal.timeout(10000) }).catch(() => undefined);
    if (!about?.ok) continue;
    // Mealie signs with this file and keeps a folder for each user (mealie/core/settings/settings.py, mealie/schema/user/user.py)
    const secret = readFileSync(`${data.localPath}/.secret`, "utf-8").trim();
    for (const id of readdirSync(`${data.localPath}/users`)) {
      const token = sign(secret, id);
      const resp = await fetch(`${base(ctx)}/users/self`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) }).catch(() => undefined);
      // The folder of a deleted user stays behind
      if (!resp?.ok) continue;
      const user = await resp.json() as { canManage?: boolean; groupId: string };
      if (user.canManage && !groups.has(user.groupId)) groups.set(user.groupId, token);
    }
    if (groups.size) return [...groups.values()];
    ctx.fail("HexOS found no Mealie user who can change the AI settings.");
  }
  return ctx.fail("Mealie did not start in time. Wait a minute, then run this again.");
}

/** Signs a short-lived token the way Mealie does (mealie/core/security/tokens.py). */
function sign(secret: string, sub: string): string {
  const iat = Math.floor(Date.now() / 1000);
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const unsigned = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub, iss: "mealie", iat, exp: iat + 300 })}`;
  return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
}

/** The model the owner picked for Ollama, if it reads pictures. Recipe photos stay on this server, so never one that runs in the cloud. */
async function pictureModel(ctx: HookContext, url: string, wanted?: string): Promise<string> {
  const ask = <T>(path: string, body?: object) =>
    fetch(`${url}/api/${path}`, { ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) })
      .then((resp) => (resp.ok ? (resp.json() as Promise<T>) : undefined))
      .catch(() => undefined);
  const tags = await ask<{ models?: Array<{ name: string; remote_host?: string }> }>("tags");
  if (!tags) ctx.fail("Ollama didn't answer. Wait a minute for it to start, then run this again.");
  const local = (tags.models ?? []).filter(({ name, remote_host }) => !remote_host && !/cloud$/i.test(name)).map(({ name }) => name);
  for (const name of wanted ? local.filter((each) => each === wanted || each === `${wanted}:latest`) : local) {
    if ((await ask<{ capabilities?: string[] }>("show", { model: name }))?.capabilities?.includes("vision")) return name;
  }
  return ctx.fail("Mealie needs a model on this server that can read pictures. Open Ollama in HexOS, choose one, such as Qwen 3.5, then run this again.");
}
