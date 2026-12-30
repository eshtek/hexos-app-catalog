// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

import type { HookContext } from "../_lib/hook_context";

/** Frigate refuses shorter passwords (frigate/api/auth.py, validate_password_strength). */
const MIN_PASSWORD_LENGTH = 12;
/** Frigate writes this file in /config on its first start (frigate/api/auth.py, get_jwt_secret). */
const JWT_SECRET_FILE = ".jwt_secret";
/** A short life for the token this hook signs. */
const TOKEN_LIFETIME_S = 300;

/** How long to wait for Frigate's first start. The hook timeout leaves room for the steps after it. */
const READINESS_DEADLINE_MS = 300000;
const READINESS_INTERVAL_MS = 5000;

/** Frigate serves 8971 with its own self-signed certificate (frigate/api/tls.py). */
const TLS = { tls: { rejectUnauthorized: false } };

export async function setPassword(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "ready",    message: "Starting Frigate" },
    { id: "password", message: "Setting the admin password" },
    { id: "signin",   message: "Checking the password" },
  ]);

  const password = ctx.getInput<string>("password") || "";
  // Frigate counts characters, not UTF-16 units.
  if ([...password].length < MIN_PASSWORD_LENGTH) {
    ctx.fail(`The password needs at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const { base, token } = await signedIn(ctx);
  await ctx.emitCheckpoint("ready");

  // An admin token can set any password without the old one (frigate/api/auth.py, update_password).
  const resp = await request(ctx, `${base}/api/users/admin/password`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ password }),
    signal: AbortSignal.timeout(30000),
    ...TLS,
  });
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({})) as { message?: string; detail?: unknown };
    const reason = body.message ?? (typeof body.detail === "string" ? body.detail : `status ${resp.status}`);
    ctx.fail(`Frigate did not change the password: ${reason}.`);
  }
  await ctx.emitCheckpoint("password", "Password set");

  const login = await request(ctx, `${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user: "admin", password }),
    signal: AbortSignal.timeout(30000),
    ...TLS,
  });
  if (!login.ok) ctx.fail(`Frigate did not accept the new password (status ${login.status}).`);
  await ctx.emitCheckpoint("signin", "Signed in as admin");
}

interface FrigateAi {
  provider?: string;
  base_url?: string;
  model?: string;
  roles?: string[];
}

/** The parts of Frigate's /api/config this link reads, at 0.18.4. */
export interface FrigateConfig {
  genai?: Record<string, FrigateAi>;
  objects?: { genai?: { enabled?: boolean; prompt?: string } };
  cameras?: Record<string, { objects?: { genai?: { enabled?: boolean } } }>;
  detectors?: Record<string, { type?: string; device?: string }>;
}

type Settings = Record<string, unknown>;

/** The name this link gives its provider in Frigate. */
const PROVIDER = "hexos";
/** How Frigate's own prompt starts (frigate/config/camera/objects.py). It asks for an analysis, which takes a card seconds an event. */
const FRIGATE_PROMPT = "Analyze the sequence of images";
const PROMPT = "Say in one short sentence what the {label} in these pictures is doing.";

/** What to change in Frigate's settings, or why nothing: the owner uses another AI, or turned descriptions off since. */
export function descriptions(config: FrigateConfig, url: string, model: string): { settings: Settings } | "owners" | "off" | "same" {
  const { [PROVIDER]: ours, ...others } = config.genai ?? {};
  if (Object.values(others).some(({ roles }) => roles?.includes("descriptions"))) return "owners";
  if (ours && ours.provider !== "ollama") return "owners";
  const provider = { provider: "ollama", base_url: url, model };
  const wanted = config.objects?.genai;
  if (ours) {
    if (ours.base_url !== url || ours.model !== model) return { settings: { genai: { [PROVIDER]: provider } } };
    return describing(config) ? "same" : "off";
  }
  const ownPrompt = wanted?.prompt && !wanted.prompt.startsWith(FRIGATE_PROMPT);
  return {
    settings: {
      genai: { [PROVIDER]: { ...provider, roles: ["descriptions"] } },
      objects: { genai: { enabled: true, ...(ownPrompt ? {} : { prompt: PROMPT }) } },
    },
  };
}

function describing(config: FrigateConfig): boolean {
  return !!config.objects?.genai?.enabled || Object.values(config.cameras ?? {}).some((camera) => camera.objects?.genai?.enabled);
}

export async function connectOllama(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding a model that reads pictures" },
    { id: "ready", message: "Finding Frigate" },
    { id: "configure", message: "Turning on descriptions" },
  ]);
  const url = (await ctx.getInstalledAppUrl("ollama"))?.replace(/\/+$/, "");
  if (!url) ctx.fail("Ollama isn't installed, or HexOS can't find its port.");
  // A box from before this names no model or card
  const hardware = await ctx.readLocalAiHardware?.().catch(() => undefined);
  const model = await pictureModel(ctx, url, hardware?.ollama?.wanted);
  await ctx.emitCheckpoint("locate", `Using ${model}`);

  const { base, token } = await signedIn(ctx);
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const read = async (path: string) => {
    const resp = await request(ctx, `${base}/api/${path}`, { headers, signal: AbortSignal.timeout(30000), ...TLS });
    return resp.ok ? resp : ctx.fail(`Frigate did not show its settings (status ${resp.status}).`);
  };
  const [major = 0, minor = 0] = (await (await read("version")).text()).split(/[.-]/).map(Number);
  if (major === 0 && minor < 18) ctx.fail("This needs Frigate 0.18 or later. Update Frigate, then run this again.");
  await ctx.emitCheckpoint("ready");

  const config = await (await read("config")).json() as FrigateConfig;
  const change = descriptions(config, url, model);
  if (change === "owners") {
    const message = "Frigate already uses another AI for descriptions, so HexOS left it as it is.";
    // Older HexOS versions have no skip
    return ctx.skip ? ctx.skip(message) : ctx.fail(message);
  }
  if (change === "same") return ctx.skipCheckpoint("configure", "Frigate already uses this model");
  if (change === "off") return ctx.skipCheckpoint("configure", "Descriptions are turned off in Frigate's settings. Turn them on there.");

  // Frigate checks the settings and keeps the comments in its file. With a topic it uses them at once, so the cameras keep recording.
  const save = async (config_data: Settings, update_topic: string) => {
    const resp = await request(ctx, `${base}/api/config/set`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ config_data, requires_restart: 0, update_topic }),
      signal: AbortSignal.timeout(30000),
      ...TLS,
    });
    if (resp.ok) return;
    const { message } = await resp.json().catch(() => ({})) as { message?: string };
    ctx.fail(`Frigate did not save the settings: ${message ?? `status ${resp.status}`}.`);
  };
  const { genai, objects } = change.settings;
  // The provider goes last: a run that stops halfway starts over next time
  if (objects) await save({ objects }, "config/cameras/*/objects");
  await save({ genai }, "config/genai");
  if (!objects && !describing(config)) return ctx.emitCheckpoint("configure", "Frigate has the new model. Descriptions are still turned off in its settings.");
  // Measured on an Arc B580 doing both: Frigate missed up to 4 of 5 pictures while a model wrote
  const detectsOnIntel = Object.values(config.detectors ?? {}).some(({ type, device }) => type === "openvino" && /gpu/i.test(device ?? ""));
  const card = hardware?.cards.find(({ pciSlot }) => pciSlot === hardware.ollama?.pciSlot);
  const shared = detectsOnIntel && /intel|arc/i.test(card?.name ?? "");
  await ctx.emitCheckpoint("configure", `Frigate describes new events. Read them in Explore.${shared ? " If cameras skip frames, set the detector to CPU in Frigate." : ""}`);
}

/** The model the owner picked for Ollama, if it reads pictures. Camera pictures stay on this server, so never one that runs in the cloud. */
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
  return ctx.fail("Frigate needs a model on this server that can read pictures. Open Ollama in HexOS, choose one, such as Qwen 3.5, then run this again.");
}

/** Wait for Frigate and return its address with an admin token. */
async function signedIn(ctx: HookContext): Promise<{ base: string; token: string }> {
  if (!ctx.host) ctx.fail("The server's LAN address is not known.");

  const config =
    ctx.mounts.find((m) => m.containerPath === "/config") ??
    ctx.mounts.find((m) => m.hostPath.endsWith("/frigate/config"));
  if (!config) ctx.fail("Frigate's config folder is not available to this action.");

  // HexOS can move the port when it is taken, so use the one it gave the app.
  const port = ctx.port ?? ctx.fail("The app's port is not known.");
  const base = `https://${ctx.host}:${port}`;
  return { base, token: await waitForFrigate(ctx, base, `${config.localPath}/${JWT_SECRET_FILE}`) };
}

/**
 * Wait until Frigate has written its secret and answers a signed request.
 * Returns the signed admin token.
 */
async function waitForFrigate(ctx: HookContext, base: string, secretPath: string): Promise<string> {
  const deadline = Date.now() + READINESS_DEADLINE_MS;
  while (Date.now() < deadline) {
    const waited = `${Math.round((READINESS_DEADLINE_MS - (deadline - Date.now())) / 1000)}s`;
    let secret = "";
    try {
      // Frigate reads only the first line (frigate/api/auth.py, get_jwt_secret).
      secret = (readFileSync(secretPath, "utf-8").split("\n")[0] ?? "").trim();
    } catch (e) {
      // A missing file means Frigate has not started yet. Any other error will not go away.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") ctx.fail(`This action cannot read Frigate's secret: ${e}`);
    }
    if (secret) {
      const token = signAdminToken(secret);
      let resp: Response | null = null;
      try {
        resp = await fetch(`${base}/api/profile`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10000),
          ...TLS,
        });
      } catch (e) {
        ctx.log(`Waiting for Frigate to start... ${e} (${waited})`);
      }
      // Check outside the try, so that the catch above cannot swallow ctx.fail.
      if (resp) {
        // A 401 means Frigate signs with another secret, such as one set in FRIGATE_JWT_SECRET.
        if (resp.status === 401) ctx.fail("Frigate did not accept the signed request. Frigate may use a JWT secret from its environment.");
        if (resp.ok) return token;
        ctx.log(`Waiting for Frigate... status ${resp.status} (${waited})`);
      }
    } else {
      ctx.log(`Waiting for Frigate to write its secret (${waited})`);
    }
    await ctx.sleep(READINESS_INTERVAL_MS);
  }
  return ctx.fail("Frigate did not start in time.");
}

/** Sign an HS256 token the way Frigate does (frigate/api/auth.py, create_encoded_jwt). */
function signAdminToken(secret: string): string {
  // Frigate uses a hex secret as raw bytes (frigate/api/fastapi_app.py).
  const key = /^([0-9a-fA-F]{2})+$/.test(secret) ? Buffer.from(secret, "hex") : Buffer.from(secret, "utf-8");
  const now = Math.floor(Date.now() / 1000);
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const unsigned = `${encode({ alg: "HS256" })}.${encode({ sub: "admin", role: "admin", exp: now + TOKEN_LIFETIME_S, iat: now })}`;
  return `${unsigned}.${createHmac("sha256", key).update(unsigned).digest("base64url")}`;
}

/** Send one request. A timeout or a refused connection ends the hook with a plain message. */
async function request(ctx: HookContext, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e) {
    return ctx.fail(`Frigate stopped answering: ${e}`);
  }
}
