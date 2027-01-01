import { afterEach, expect, test } from "bun:test";
import { afterInstall as setUpPlex } from "../plex/plex_hook";
import type { HookContext } from "./hook_context";

// Plex Media Server 1.43.6 dropped the legacy com.plexapp.agents.* metadata agents. Asked for a
// Photos or Videos library with com.plexapp.agents.none, it answers 400 "'agent' is missing or
// invalid", which stopped a collection run at "Failed to create library: Photos". The agent that
// replaces it is tv.plex.agents.none (Plex Personal Media). Plex pairs it with the new scanners
// only: "Plex Video Files" for a video library, where the legacy "Plex Video Files Scanner" gets
// "new scanner needs to be paired with new agent". Photos keep "Plex Photo Scanner".
// Checked against the plexinc/pms-docker:1.43.6.11212-fa660d0cd image that TrueNAS's Plex app runs.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const PAIRS: Record<string, { agents: string[]; scanners: string[] }> = {
  movie: { agents: ["tv.plex.agents.movie", "tv.plex.agents.none"], scanners: ["Plex Movie", "Plex Video Files"] },
  show: { agents: ["tv.plex.agents.series"], scanners: ["Plex TV Series"] },
  artist: { agents: ["tv.plex.agents.music"], scanners: ["Plex Music"] },
  photo: { agents: ["tv.plex.agents.none"], scanners: ["Plex Photo Scanner"] },
};

/** A claimed Plex 1.43.6 with no libraries yet, which answers a library request the way that release does. */
function plex143(made: string[], refused: string[], prefs: string[] = []) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/myplex/account") return Response.json({ MyPlex: { username: "owner" } });
    if (url.pathname === "/:/prefs" && method === "GET") {
      return Response.json({ MediaContainer: { Setting: [
          { id: "LanNetworksBandwidth", value: "" },
          { id: "ManualPortMappingMode", value: false },
        ] } });
    }
    if (url.pathname === "/:/prefs") {
      prefs.push(...url.searchParams.keys());
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/library/sections" && method === "GET") {
      return Response.json({ MediaContainer: { Directory: [] } });
    }
    if (url.pathname === "/library/sections" && method === "POST") {
      const location = url.searchParams.get("location");
      if (!location) return new Response("", { status: 400 });
      const pair = PAIRS[url.searchParams.get("type") ?? ""];
      if (!pair?.agents.includes(url.searchParams.get("agent") ?? "")) {
        refused.push(location);
        return new Response("'agent' is missing or invalid\r\n", { status: 400 });
      }
      if (!pair.scanners.includes(url.searchParams.get("scanner") ?? "")) {
        refused.push(location);
        return new Response("new scanner needs to be paired with new agent", { status: 400 });
      }
      made.push(location);
      return new Response(null, { status: 201 });
    }
    throw new Error(`unexpected ${method} ${url.pathname}`);
  }) as typeof fetch;
}

test("Pre-configure Plex makes all five libraries on Plex 1.43.6", async () => {
  const made: string[] = [];
  const refused: string[] = [];
  const parked: string[] = [];
  const prefs: string[] = [];
  plex143(made, refused, prefs);

  await setUpPlex({
    resourceId: "plex",
    catalogAppId: "plex",
    baseUrl: "http://plex.test:32400",
    host: "192.168.1.10",
    port: 32400,
    event: "onAfterInstall",
    mounts: [],
    getInput: () => ({ authToken: "plex-token" }),
    waitForApp: async () => {},
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    updateCheckpointMessage: async () => {},
    skipCheckpoint: async () => {},
    awaitCheckpointRetry: async (id: string) => {
      parked.push(id);
      return "skip";
    },
    log: () => {},
    sleep: async () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext);

  expect(refused).toEqual([]);
  expect(parked).toEqual([]);
  expect(made).toEqual(["/movies", "/shows", "/music", "/photos", "/videos"]);
  expect(prefs).toContain("LanNetworksBandwidth");
  expect(prefs).toContain("ManualPortMappingPort");
});
