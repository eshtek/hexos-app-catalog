import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../mealie/connect_ollama";
import type { HookContext } from "./hook_context";

// Mealie's link to Ollama against a fake of both, read at Mealie 3.33.0
// (mealie/routes/groups/controller_group_ai_providers.py). It has to leave an owner's own AI alone,
// respect AI the owner turned off, and never send photos to a cloud model.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const OLLAMA = "http://192.0.2.5:30068";
const SECRET = "ab".repeat(32);
type Provider = { id: string; name: string; baseUrl: string | null; model: string };
const ours = (model = "qwen3.5:9b"): Provider => ({ id: "p1", name: "HexOS", baseUrl: `${OLLAMA}/v1`, model });
const theirs: Provider = { id: "p9", name: "OpenAI", baseUrl: null, model: "gpt" };

interface Options {
  providers?: Provider[];
  /** The provider the group uses for text and photos. */
  used?: string | null;
  /** The one it uses for photos, when that differs. */
  photos?: string | null;
  models?: Record<string, { can: string[]; remote?: boolean }>;
  wanted?: string;
  old?: boolean;
}

async function connect({ providers = [], used = null, photos = used, models = { "qwen3.5:9b": { can: ["vision"] } }, wanted = "qwen3.5:9b", old = false }: Options = {}) {
  const folder = mkdtempSync(join(tmpdir(), "mealie-"));
  writeFileSync(join(folder, ".secret"), SECRET);
  // A guest, someone deleted since, and the owner
  for (const id of ["guest", "gone", "owner"]) mkdirSync(join(folder, "users", id), { recursive: true });
  const settings = { defaultProviderId: used, imageProviderId: photos, audioProviderId: "a1", enrichNonAiImports: true };
  const writes: Array<[string, string, any]> = [];
  const steps: Record<string, string | undefined> = {};
  let skipped: string | undefined;
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const { host, pathname } = new URL(input);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (host === "192.0.2.5:30068") {
      if (pathname === "/api/tags") return Response.json({ models: Object.entries(models).map(([name, { remote }]) => ({ name, ...(remote ? { remote_host: "https://ollama.com" } : {}) })) });
      return Response.json({ capabilities: models[body.model]?.can });
    }
    if (pathname === "/api/app/about") return Response.json({});
    const [head, claims, signature] = String(new Headers(init.headers).get("Authorization")).replace("Bearer ", "").split(".");
    expect(signature).toBe(createHmac("sha256", SECRET).update(`${head}.${claims}`).digest("base64url"));
    const { sub } = JSON.parse(Buffer.from(claims!, "base64url").toString());
    if (sub === "gone") return new Response("", { status: 401 });
    if (pathname === "/api/users/self") return Response.json({ canManage: sub === "owner", groupId: "g1" });
    expect(sub).toBe("owner");
    const path = pathname.replace("/api/groups/ai-providers/", "");
    if (old) return new Response("", { status: 404 });
    if (init.method !== "GET") writes.push([init.method!, path, body]);
    if (path === "settings") return Response.json({ ...settings, providers });
    return Response.json(providers.find(({ id }) => path === `providers/${id}`) ?? { id: "new" });
  }) as typeof fetch;
  const ctx = {
    host: "box.test",
    port: 30111,
    mounts: [{ containerPath: "/app/data", hostPath: "/mnt/pool/mealie/data", localPath: folder }],
    fail: (message: string) => {
      throw new Error(message);
    },
    skip: (message: string) => {
      skipped = message;
    },
    sleep: async () => {},
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string, message?: string) => void (steps[id] = message),
    skipCheckpoint: async (id: string, message?: string) => void (steps[id] = `skipped: ${message}`),
    getInstalledAppUrl: async () => OLLAMA,
    readLocalAiHardware: async () => ({ cards: [], ollama: { models: Object.keys(models), wanted } }),
  } as unknown as HookContext;
  const error = await run(ctx).then(() => undefined, (e: Error) => e.message);
  return { writes, steps, skipped, error };
}

test("adds Ollama as a manager of the group and keeps the other AI settings", async () => {
  const { writes, error } = await connect();
  expect(error).toBeUndefined();
  expect(writes).toEqual([
    ["POST", "providers", { name: "HexOS", baseUrl: `${OLLAMA}/v1`, apiKey: "ollama", model: "qwen3.5:9b", timeout: 600 }],
    ["PUT", "settings", { defaultProviderId: "new", imageProviderId: "new", audioProviderId: "a1", enrichNonAiImports: true }],
  ]);
});

test("changes nothing for an owner's own AI or a second run", async () => {
  const own = await connect({ providers: [theirs], used: "p9" });
  expect([own.writes, own.skipped]).toEqual([[], "Mealie already uses another AI, so HexOS left it as it is."]);
  expect((await connect({ providers: [ours(), theirs], used: "p9" })).writes).toEqual([]);
  expect((await connect({ providers: [ours()], used: "p1" })).writes).toEqual([]);
});

test("moves to another model, and leaves AI off when the owner turned it off", async () => {
  for (const used of ["p1", null]) {
    const { writes, steps } = await connect({ providers: [ours("gemma4:12b")], used });
    expect(writes.map(([method, path, body]) => [method, path, body.model])).toEqual([["PUT", "providers/p1", "qwen3.5:9b"]]);
    expect(steps.configure?.includes("isn't in use")).toBe(!used);
  }
});

test("follows the photo provider when the owner uses another AI for text", async () => {
  const { writes } = await connect({ providers: [ours("gemma4:12b"), theirs], used: "p9", photos: "p1" });
  expect(writes.map(([, path, body]) => [path, body.model])).toEqual([["providers/p1", "qwen3.5:9b"]]);
});

test("leaves our entry alone when the owner pointed it at another AI, and says so when photos are off", async () => {
  const edited = await connect({ providers: [{ ...ours("gpt"), baseUrl: "https://api.example.com/v1" }], used: "p1" });
  expect([edited.writes, edited.skipped?.includes("another AI")]).toEqual([[], true]);
  expect((await connect({ providers: [ours()], used: "p1", photos: null })).steps.configure).toContain("isn't in use");
});

test("never uses a cloud model or one that can't read pictures", async () => {
  const refused = [
    await connect({ models: { "qwen3.5:cloud": { can: ["vision"] } }, wanted: "qwen3.5:cloud" }),
    await connect({ models: { "qwen3.5:9b": { can: ["vision"], remote: true } } }),
    await connect({ models: { "llama4:8b": { can: ["completion"] } }, wanted: "llama4:8b" }),
  ];
  for (const { writes, error } of refused) expect([writes, error?.includes("model on this server that can read pictures")]).toEqual([[], true]);
});

test("asks for a newer Mealie when it has no AI settings of its own", async () => {
  expect((await connect({ old: true })).error).toBe("This needs a newer Mealie. Update Mealie, then run this again.");
});
