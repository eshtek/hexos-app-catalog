import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import script from "../syncthing.json";
import { configure } from "../syncthing/configure";
import type { HookContext } from "./hook_context";

// A folder accepted in a fresh Syncthing goes in a HexOS folder. That is set once, at the install.

let settings: string;

beforeEach(() => {
  settings = mkdtempSync(join(tmpdir(), "syncthing-"));
  mkdirSync(join(settings, "config"));
  writeFileSync(join(settings, "config", "config.xml"), "<configuration><gui><apikey>test-key</apikey></gui></configuration>");
});

afterEach(() => {
  rmSync(settings, { recursive: true });
  (globalThis.fetch as unknown as { mockRestore?: () => void }).mockRestore?.();
});

function ctxWith(folders: string[], appId = "syncthing") {
  const done: string[] = [];
  const ctx = {
    baseUrl: "http://box:20910",
    mounts: [
      { hostPath: `/mnt/SSDs/Applications/${appId}/config`, containerPath: null, localPath: settings },
      ...folders.map((name) => ({ hostPath: `/mnt/HDDs/${name}`, containerPath: `/sync/${name}`, localPath: `/host/mnt/HDDs/${name}` })),
    ],
    registerCheckpoints: async () => {},
    waitForApp: async () => new Response("ok"),
    emitCheckpoint: async (id: string) => void done.push(`done ${id}`),
    skipCheckpoint: async (id: string) => void done.push(`skip ${id}`),
    fail: (message: string, context: Array<{ label: string; value: string }> = []) => {
      throw new Error([message, ...context.map(({ label, value }) => `${label}: ${value}`)].join("\n"));
    },
  } as unknown as HookContext;
  return { ctx, done };
}

function syncthingWith(path: string, folders: unknown[] = [], patchStatus = 200) {
  const changes: unknown[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("X-API-Key")).toBe("test-key");
    if (init?.method === "PATCH") {
      changes.push([new URL(url).pathname, JSON.parse(String(init.body))]);
      return new Response("", { status: patchStatus });
    }
    return Response.json(url.endsWith("/folders") ? folders : { path });
  }) as never);
  return changes;
}

const TO = (path: string) => [["/rest/config/defaults/folder", { path }]];

describe("Syncthing's default folder", () => {
  test("is Documents on a fresh Syncthing, whose own default is blank", async () => {
    const changes = syncthingWith("");
    const { ctx, done } = ctxWith(["Documents", "Downloads"]);
    await configure(ctx);
    expect(changes).toEqual(TO("/sync/Documents"));
    expect(done).toEqual(["done folder"]);
  });

  test("is the next folder the app has when Documents is off", async () => {
    const changes = syncthingWith("");
    await configure(ctxWith(["Downloads", "Photos"]).ctx);
    expect(changes).toEqual(TO("/sync/Downloads"));
  });

  test("is set on a second copy of the app", async () => {
    const changes = syncthingWith("");
    await configure(ctxWith(["Documents"], "syncthing-2").ctx);
    expect(changes).toEqual(TO("/sync/Documents"));
  });

  test("is never /sync itself, whose files go with the container", async () => {
    const changes = syncthingWith("");
    const { ctx, done } = ctxWith([]);
    await configure(ctx);
    expect(changes).toEqual([]);
    expect(done).toEqual(["skip folder"]);
  });

  test("warns the owner when the app's folders can't be read", async () => {
    const changes = syncthingWith("");
    const { ctx, done } = ctxWith(["Documents"]);
    const error = await configure({ ...ctx, mounts: [] } as unknown as HookContext).then(() => "", String);
    expect(error).toContain("a path that is linked to a folder on your server");
    expect(error).not.toContain("/sync");
    expect(changes).toEqual([]);
    expect(done).toEqual([]);
  });

  test.each(["/sync/Photos", "~"])("stays %p when an install finds settings with it and no folders", async (own) => {
    const changes = syncthingWith(own);
    const { ctx, done } = ctxWith(["Documents"]);
    await configure(ctx);
    expect(changes).toEqual([]);
    expect(done).toEqual(["skip folder"]);
  });

  test("is left alone when an install finds settings with folders", async () => {
    const changes = syncthingWith("", [{ id: "camera", path: "/var/syncthing/Camera" }]);
    await configure(ctxWith(["Documents"]).ctx);
    expect(changes).toEqual([]);
  });

  test("a refusal fails the step without the API key in it", async () => {
    syncthingWith("", [], 500);
    const error = await configure(ctxWith(["Documents"]).ctx).then(() => "", String);
    expect(error).toContain("didn't take its default folder");
    expect(error).toContain("Reason: 500");
    expect(error).not.toContain("test-key");
  });
});

test("the hook runs at an install only, never on an update or from the card", () => {
  expect(script.hooks.map((hook) => [hook.entrypoint, hook.events])).toEqual([["configure", ["onAfterInstall"]]]);
  expect(script.app_values.storage.additional_storage[0]).toContain("/sync/Documents)");
});
