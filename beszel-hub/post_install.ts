// beszel-hub/post_install.ts
// onAfterInstall hook: wait until the Hub is actually serving its web UI, log in as
// the admin account we just bootstrapped (USER_EMAIL/USER_PASSWORD), and mint a
// permanent universal token so a paired Beszel Agent can enroll itself with no
// manual key copying. All best-effort -- never blocks the install.
import { writeFileSync } from "node:fs";

import type { HookContext } from "../_lib/hook_context";

/** The data mount, where we stash the token for the agent-side connect hook to read. */
function dataLocalPath(ctx: HookContext): string | null {
  const data =
    ctx.mounts.find((m) => m.containerPath === "/beszel_data") ??
    ctx.mounts.find((m) => m.hostPath.endsWith("/beszel-hub/data"));
  return data?.localPath ?? null;
}

/** The admin email/password we set via USER_EMAIL/USER_PASSWORD, read back from our own config. */
async function adminCredentials(ctx: HookContext): Promise<{ email: string; password: string } | null> {
  if (!ctx.getAppValues) return null;
  try {
    const values = await ctx.getAppValues();
    const beszel = (values?.beszel ?? {}) as { additional_envs?: Array<{ name?: string; value?: string }> };
    const envs = beszel.additional_envs ?? [];
    const email = envs.find((e) => e?.name === "USER_EMAIL")?.value;
    const password = envs.find((e) => e?.name === "USER_PASSWORD")?.value;
    return typeof email === "string" && typeof password === "string" && email && password
      ? { email, password }
      : null;
  } catch {
    return null;
  }
}

/** PocketBase's standard auth-with-password route for the "users" collection. */
async function login(baseUrl: string, email: string, password: string): Promise<string | null> {
  const res = await fetch(`${baseUrl}/api/collections/users/auth-with-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identity: email, password }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { token?: string };
  return typeof body.token === "string" && body.token.length > 0 ? body.token : null;
}

/** Beszel's own endpoint for creating a permanent enrollment token. */
async function mintUniversalToken(baseUrl: string, sessionToken: string): Promise<string | null> {
  const res = await fetch(`${baseUrl}/api/beszel/universal-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionToken}` },
    body: JSON.stringify({ enable: 1, permanent: 1 }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { token?: string };
  return typeof body.token === "string" && body.token.length > 0 ? body.token : null;
}

export async function run(ctx: HookContext): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "ready", message: "Waiting for the Hub to finish starting" },
    { id: "token", message: "Creating the agent enrollment token" },
  ]);

  try {
    await ctx.waitForApp("/", { expectedStatus: 200, maxAttempts: 40, initialDelayMs: 3000, maxDelayMs: 10000 });
    await ctx.emitCheckpoint("ready", "The Hub is up");
  } catch {
    // Best-effort: a slow Hub start shouldn't surface as a hook error (the install isn't blocked).
    const msg = "The Hub didn't finish starting in time - set up agent auto-enrollment later from its own Tokens page";
    if (ctx.skipCheckpoint) {
      await ctx.skipCheckpoint("ready", msg);
      await ctx.skipCheckpoint("token", msg);
    } else {
      await ctx.emitCheckpoint("ready", msg);
      await ctx.emitCheckpoint("token", msg);
    }
    return;
  }

  const dir = dataLocalPath(ctx);
  const creds = await adminCredentials(ctx);
  if (!dir || !creds) {
    const msg = "Agent auto-enrollment can be set up later from the Hub's own Tokens page";
    if (ctx.skipCheckpoint) await ctx.skipCheckpoint("token", msg);
    else await ctx.emitCheckpoint("token", msg);
    return;
  }

  try {
    const sessionToken = await login(ctx.baseUrl, creds.email, creds.password);
    if (!sessionToken) throw new Error("admin login did not return a session token");

    const universalToken = await mintUniversalToken(ctx.baseUrl, sessionToken);
    if (!universalToken) throw new Error("universal-token endpoint did not return a token");

    writeFileSync(`${dir}/hexos_universal_token`, universalToken, { mode: 0o600 });
    await ctx.emitCheckpoint("token", "Agent auto-enrollment is ready");
  } catch (err) {
    ctx.log(`Could not mint a universal token: ${String(err)}`);
    const msg = "Agent auto-enrollment can be set up later from the Hub's own Tokens page";
    if (ctx.skipCheckpoint) await ctx.skipCheckpoint("token", msg);
    else await ctx.emitCheckpoint("token", msg);
  }
}
