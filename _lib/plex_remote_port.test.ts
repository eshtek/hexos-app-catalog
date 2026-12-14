import { afterEach, expect, test } from "bun:test";
import { setRemoteAccessPort } from "../plex/plex_hook";
import type { HookContext } from "./hook_context";

// Plex sits behind Docker's network and the owner's router, so it can't map its own port with UPnP
// and Remote Access stayed off until the owner set the public port by hand. HexOS now sets it.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function plex(mode: unknown) {
  const puts: Array<Record<string, string>> = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === "PUT") {
      const { "X-Plex-Token": _token, ...rest } = Object.fromEntries(url.searchParams);
      puts.push(rest);
      return new Response(null, { status: 200 });
    }
    const Setting = mode === undefined ? [] : [{ id: "ManualPortMappingMode", value: mode }, { id: "ManualPortMappingPort", value: 32400 }];
    return Response.json({ MediaContainer: { Setting } });
  }) as typeof fetch;
  return puts;
}

const context = (port: number | undefined, values?: Record<string, unknown>) => {
  const logs: string[] = [];
  const ctx = {
    port,
    baseUrl: `http://plex.test:${port}`,
    log: (message: string) => logs.push(message),
    getAppValues: values ? async () => values : undefined,
  } as unknown as HookContext;
  return { ctx, logs };
};

test("Remote Access gets the port HexOS published", async () => {
  const puts = plex(false);
  await setRemoteAccessPort("token", context(32400, { network: { host_network: false } }).ctx);
  expect(puts).toEqual([{ ManualPortMappingMode: "1", ManualPortMappingPort: "32400" }]);
});

test("a port moved off 32400 is the one named", async () => {
  const puts = plex(false);
  await setRemoteAccessPort("token", context(32401).ctx);
  expect(puts).toEqual([{ ManualPortMappingMode: "1", ManualPortMappingPort: "32401" }]);
});

test("an owner's own manual port stays", async () => {
  for (const mode of [true, 1, "1"]) {
    const puts = plex(mode);
    await setRemoteAccessPort("token", context(32400).ctx);
    expect(puts).toEqual([]);
  }
});

test("Plex on the host network keeps mapping its own port", async () => {
  const puts = plex(false);
  const { ctx, logs } = context(32400, { network: { host_network: true } });
  await setRemoteAccessPort("token", ctx);
  expect(puts).toEqual([]);
  expect(logs.at(-1)).toContain("host network");
});

test("nothing is set when Plex doesn't list the setting or the port is unknown", async () => {
  const puts = plex(undefined);
  await setRemoteAccessPort("token", context(32400).ctx);
  await setRemoteAccessPort("token", context(undefined).ctx);
  expect(puts).toEqual([]);
});

test("a failure costs only the setting, never the setup", async () => {
  globalThis.fetch = (async () => {
    throw new Error("connection refused");
  }) as unknown as typeof fetch;
  const { ctx, logs } = context(32400);
  await setRemoteAccessPort("token", ctx);
  expect(logs.at(-1)).toContain("Remote Access port not set");
});
