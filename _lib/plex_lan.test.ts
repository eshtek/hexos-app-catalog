import { afterEach, expect, test } from "bun:test";
import { homeSubnet, setLanNetworks } from "../plex/plex_hook";
import type { HookContext } from "./hook_context";

// Plex runs on its own Docker network and counts only that as local. A TV on the owner's home
// network got the 20 Mbps remote limit and a 4K remux transcoded to 1080p. The server's own /24 is
// named local; Docker's gateway isn't, since remote streams through Anywhere arrive from it.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function plex(current: string | undefined) {
  const puts: string[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === "PUT") {
      puts.push(url.searchParams.get("LanNetworksBandwidth") ?? "");
      return new Response(null, { status: 200 });
    }
    const Setting = current === undefined ? [] : [{ id: "LanNetworksBandwidth", value: current }];
    return Response.json({ MediaContainer: { Setting } });
  }) as typeof fetch;
  return puts;
}

const context = (host: string | undefined) => {
  const logs: string[] = [];
  const ctx = { host, baseUrl: "http://plex.test", log: (message: string) => logs.push(message) } as unknown as HookContext;
  return { ctx, logs };
};

test("an empty LAN networks setting gets the server's /24", async () => {
  const puts = plex("");
  await setLanNetworks("token", context("192.168.1.10").ctx);
  expect(puts).toEqual(["192.168.1.0/24"]);
});

test("an owner's own LAN networks stay", async () => {
  const puts = plex("192.168.0.0/16");
  await setLanNetworks("token", context("192.168.1.10").ctx);
  expect(puts).toEqual([]);
});

test("nothing is set when Plex doesn't list the setting", async () => {
  const puts = plex(undefined);
  await setLanNetworks("token", context("192.168.1.10").ctx);
  expect(puts).toEqual([]);
});

test("a failure costs only the setting, never the setup", async () => {
  globalThis.fetch = (async () => {
    throw new Error("connection refused");
  }) as unknown as typeof fetch;
  const { ctx, logs } = context("192.168.1.10");
  await setLanNetworks("token", ctx);
  expect(logs.at(-1)).toContain("LAN networks not set");
});

test("only a private IPv4 address names a subnet", () => {
  expect(homeSubnet("192.168.1.10")).toBe("192.168.1.0/24");
  expect(homeSubnet("10.0.0.22")).toBe("10.0.0.0/24");
  expect(homeSubnet("172.20.5.9")).toBe("172.20.5.0/24");
  expect(homeSubnet("172.32.0.1")).toBeUndefined();
  expect(homeSubnet("100.64.0.5")).toBeUndefined();
  expect(homeSubnet("8.8.8.8")).toBeUndefined();
  expect(homeSubnet("192.168.1.300")).toBeUndefined();
  expect(homeSubnet(undefined)).toBeUndefined();
});
