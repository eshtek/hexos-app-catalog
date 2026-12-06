import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookContext } from "./hook_context";
import { configure } from "../servarr/configure";

// Pre-configure Chaptarr gives a fresh Chaptarr the sign-in the owner chose, against a fake of its
// host settings. Chaptarr 0.9.999 and later refuse "Disabled for Local Addresses" with no Allowed
// Hosts, as Radarr does, and keep the list in config.xml. 0.9.965 took it without one and kept none.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const BOX = "10.0.0.5";
const BASE = `http://${BOX}:30465`;
const KEY = "chaptarr-key";
const SIGN_IN = { username: "Owner", password: "a-long-password" };
const REFUSED = "Allowed Hosts is required when authentication is not required for every address.";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "servarr-sign-in-"));
});

function fakeChaptarr(version: "0.9.965" | "0.9.1000", options: { fileGoneAfterSave?: boolean } = {}) {
  const keepsList = version !== "0.9.965";
  const config = join(root, "chaptarr", "config");
  mkdirSync(config, { recursive: true });
  const configPath = join(config, "config.xml");
  writeFileSync(
    configPath,
    `<Config>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n${keepsList ? "  <AllowedHosts></AllowedHosts>\n" : ""}  <ApiKey>${KEY}</ApiKey>\n</Config>\n`,
  );
  const fromFile = () => readFileSync(configPath, "utf-8").match(/<AllowedHosts>([^<]*)<\/AllowedHosts>/)?.[1] ?? "";
  const host = { authenticationMethod: "forms", authenticationRequired: "disabledForLocalAddresses", allowedHosts: "", username: "", password: "" };
  let starts = 1;
  let restarts = 0;
  const puts: Array<Record<string, unknown>> = [];
  const checkpoints: Array<{ id: string; message?: string; skipped?: boolean }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    if (url.origin !== BASE) throw new Error(`Unexpected request: ${method} ${url}`);
    const path = url.pathname.replace(/^\/api\/v1/, "");
    if (path === "/system/status") return Response.json({ startTime: `start-${starts}` });
    if (path === "/system/restart" && method === "POST") {
      starts++;
      restarts++;
      host.allowedHosts = fromFile();
      return Response.json({});
    }
    if (path === "/config/host" && method === "GET") {
      const { password: _, ...shown } = host;
      return Response.json(shown);
    }
    if (path === "/config/host" && method === "PUT") {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      puts.push(body);
      if (keepsList && body.authenticationRequired === "disabledForLocalAddresses" && !body.allowedHosts?.trim()) {
        return Response.json([{ propertyName: "AllowedHosts", errorMessage: REFUSED }], { status: 400 });
      }
      Object.assign(host, {
        authenticationMethod: body.authenticationMethod,
        authenticationRequired: body.authenticationRequired,
        allowedHosts: body.allowedHosts,
        username: body.username.toLowerCase(),
        password: body.password,
      });
      if (keepsList) {
        writeFileSync(configPath, readFileSync(configPath, "utf-8").replace(/<AllowedHosts>[^<]*<\/AllowedHosts>/, `<AllowedHosts>${body.allowedHosts}</AllowedHosts>`));
      }
      if (options.fileGoneAfterSave) rmSync(configPath);
      return Response.json(host, { status: 202 });
    }
    if (path === "/login" && method === "POST") {
      const form = new URLSearchParams(String(init?.body));
      const taken = host.username !== "" && form.get("username")?.toLowerCase() === host.username && form.get("password") === host.password;
      return new Response(null, { status: 302, headers: { location: taken ? "/" : "/login?returnUrl=%2F&loginFailed=true" } });
    }
    if (path === "/" && method === "GET") return new Response("<html></html>", { status: 200 });
    if (path === "/rootfolder") {
      return Response.json([
        { path: "/books", folderType: 2 },
        { path: "/audiobooks", folderType: 1 },
      ]);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const ctx = {
    resourceId: "chaptarr",
    catalogAppId: "chaptarr",
    baseUrl: BASE,
    signIn: SIGN_IN,
    mounts: [{ containerPath: "/config", hostPath: "/mnt/pool/apps/chaptarr/config", localPath: config }],
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string, message?: string) => {
      checkpoints.push({ id, message });
    },
    skipCheckpoint: async (id: string, message?: string) => {
      checkpoints.push({ id, message, skipped: true });
    },
    sleep: async () => {},
    log: () => {},
    fail: (message: string, context?: Array<{ label: string; value: string }>) => {
      throw new Error([message, ...(context ?? []).map((each) => `${each.label}: ${each.value}`)].join(" | "));
    },
  } as unknown as HookContext;
  return { ctx, host, puts, restarts: () => restarts, file: () => readFileSync(configPath, "utf-8"), signInStep: () => checkpoints.find((each) => each.id === "signIn") };
}

test("a fresh Chaptarr 0.9.1000 takes the chosen sign-in, with its Allowed Hosts left empty in its file", async () => {
  const run = fakeChaptarr("0.9.1000");
  await configure(run.ctx);
  expect(run.puts).toHaveLength(1);
  expect(run.puts[0]?.allowedHosts).toBe(BOX);
  expect(run.file()).toContain("<AllowedHosts></AllowedHosts>");
  expect(run.host.allowedHosts).toBe("");
  expect(run.host.username).toBe("owner");
  expect(run.signInStep()).toEqual({ id: "signIn", message: "Chaptarr uses the sign-in you chose" });
});

test("a fresh Chaptarr 0.9.965, which keeps no Allowed Hosts in its file, still takes the chosen sign-in", async () => {
  const run = fakeChaptarr("0.9.965");
  await configure(run.ctx);
  expect(run.file()).not.toContain("AllowedHosts");
  expect(run.host.allowedHosts).toBe("");
  expect(run.host.username).toBe("owner");
  expect(run.signInStep()).toEqual({ id: "signIn", message: "Chaptarr uses the sign-in you chose" });
});

test("a Chaptarr whose settings file can't be read after the save fails before it restarts, never taken for 0.9.965", async () => {
  const run = fakeChaptarr("0.9.1000", { fileGoneAfterSave: true });
  await expect(configure(run.ctx)).rejects.toThrow("HexOS couldn't read Chaptarr's settings file to put its Allowed Hosts back. Run this again.");
  expect(run.restarts()).toBe(0);
});
