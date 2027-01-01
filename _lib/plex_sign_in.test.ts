import { afterEach, expect, test } from "bun:test";
import plexScript from "../plex.json";
import { afterInstall, requireSignIn } from "../plex/plex_hook";
import type { HookContext } from "./hook_context";

// TrueNAS's Plex app fills "List of IP addresses and networks that are allowed without auth" with
// every private range, and Plex's image writes that list back whenever a container is made. So any
// device at home opened a claimed Plex without signing in, and clearing the list in Plex lasted until
// the next restart. An unclaimed Plex needs the list: without it, its setup page refuses every other
// computer (checked on TrueNAS 27.0.1 with chart 1.3.35 on 2027-01-01).

const WIDE = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Server {
  claimed?: boolean | "unreadable";
  /** The list in TrueNAS. Undefined: the values don't name it, so the chart's default applies. */
  value?: string[];
  /** The list in Plex. Undefined: Plex doesn't list the setting. */
  inPlex?: string;
  /** Plex answers the change with this status and keeps what it had. */
  refuses?: number;
  /** Plex ignores the change until this many were sent. */
  takesWrite?: number;
  /** The owner saves this list in TrueNAS after the setup first read the values. */
  savedMeanwhile?: string[];
  /** How long Plex doesn't answer after its container is made again. */
  restartMs?: number;
  /** Plex applies the change but its answer never arrives. */
  losesAnswer?: boolean;
  updateFails?: boolean;
  oldBox?: boolean;
}

/** One Plex and its TrueNAS values. `remake()` is what a stop and start does: a new container. */
function server({ claimed = true, value = WIDE, inPlex = WIDE.join(","), refuses, losesAnswer, updateFails, oldBox, takesWrite = 1, savedMeanwhile, restartMs = 0, ...rest }: Server = {}) {
  const state = {
    values: { plex: { image_selector: "image", ...("value" in rest ? {} : { allowed_networks: value }) }, network: { host_network: false } } as Record<string, any>,
    inPlex: inPlex as string | undefined,
    updates: 0,
    puts: 0,
    steps: [] as string[],
    skipped: [] as string[],
    now: 0,
    answersAt: 0,
    remake() {
      state.answersAt = state.now + restartMs;
      const env = (state.values.plex.allowed_networks ?? WIDE).join(",");
      if (env) state.inPlex = env;
    },
  };
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (state.now < state.answersAt) throw new Error("connection refused");
    if (url.pathname === "/identity") {
      if (claimed === "unreadable") throw new Error("connection refused");
      return Response.json({ MediaContainer: { claimed } });
    }
    if (url.pathname !== "/:/prefs") throw new Error(`unexpected ${url.pathname}`);
    if (init?.method === "PUT") {
      state.puts++;
      if (refuses) return new Response(null, { status: refuses });
      if (state.puts >= takesWrite) state.inPlex = url.searchParams.get("allowedNetworks") ?? state.inPlex;
      if (losesAnswer) throw new Error("timed out");
      return new Response(null, { status: 200 });
    }
    return Response.json({ MediaContainer: { Setting: state.inPlex === undefined ? [] : [{ id: "allowedNetworks", value: state.inPlex }] } });
  }) as typeof fetch;
  const ctx = {
    baseUrl: "http://plex.test",
    log: () => {},
    sleep: async (ms: number) => void (state.now += ms),
    waitForApp: async () => void (state.now = Math.max(state.now, state.answersAt)),
    emitCheckpoint: async (id: string) => void state.steps.push(id),
    skipCheckpoint: async (_id: string, message: string) => void state.skipped.push(message),
    getAppValues: async () => structuredClone(state.values),
    updateAppValues: oldBox
      ? undefined
      : async (change: (values: Record<string, unknown>) => void) => {
          if (updateFails) throw new Error("app.update failed");
          if (savedMeanwhile) {
            state.values.plex.allowed_networks = savedMeanwhile;
            state.remake();
          }
          const next = structuredClone(state.values);
          change(next);
          if (Bun.deepEquals(next, state.values)) return false;
          state.values = next;
          state.updates++;
          state.remake();
          return true;
        },
  } as unknown as HookContext;
  return { ctx, state };
}

test("a claimed Plex stops skipping sign-in at home, and a new container keeps it that way", async () => {
  const { ctx, state } = server();
  await requireSignIn("token", ctx);
  expect(state.inPlex).toBe("");
  expect(state.values.plex.allowed_networks).toEqual([]);
  expect(state.values.plex.image_selector).toBe("image");
  expect(state.steps).toEqual(["signIn"]);
  state.remake();
  expect(state.inPlex).toBe("");
});

test("the default counts in any order, and when the app's values don't name it", async () => {
  const shuffled = server({ value: [...WIDE].reverse(), inPlex: "192.168.0.0/16, 10.0.0.0/8,172.16.0.0/12" });
  await requireSignIn("token", shuffled.ctx);
  expect(shuffled.state.inPlex).toBe("");

  const unnamed = server();
  delete unnamed.state.values.plex.allowed_networks;
  await requireSignIn("token", unnamed.ctx);
  expect(unnamed.state.values.plex.allowed_networks).toEqual([]);
  expect(unnamed.state.inPlex).toBe("");
});

test("an unclaimed Plex keeps the list, so its setup page opens from another computer", async () => {
  for (const claimed of [false, "unreadable"] as const) {
    const { ctx, state } = server({ claimed });
    await requireSignIn("token", ctx);
    expect(state.inPlex).toBe(WIDE.join(","));
    expect(state.updates + state.puts).toBe(0);
    expect(state.skipped).toHaveLength(1);
  }
});

test("a list the owner set in TrueNAS stays", async () => {
  for (const value of [["192.168.1.0/24"], [...WIDE, "100.64.0.0/10"], WIDE.slice(0, 2), ["192.168.1.0/24", "192.168.2.0/24", "10.8.0.0/24"]]) {
    const { ctx, state } = server({ value, inPlex: value.join(",") });
    await requireSignIn("token", ctx);
    expect(state.values.plex.allowed_networks).toEqual(value);
    expect(state.inPlex).toBe(value.join(","));
    expect(state.updates + state.puts).toBe(0);
  }
});

test("a list the owner saves in TrueNAS while the setup runs stays, in TrueNAS and in Plex", async () => {
  for (const list of [["192.168.1.0/24"], [...WIDE, "100.64.0.0/10"]]) {
    const { ctx, state } = server({ savedMeanwhile: list });
    await requireSignIn("token", ctx);
    expect(state.values.plex.allowed_networks).toEqual(list);
    expect(state.inPlex).toBe(list.join(","));
    expect(state.updates + state.puts).toBe(0);
    expect(state.steps).toEqual([]);
    expect(state.skipped).toEqual([expect.stringContaining("You chose")]);
  }
});

test("a list the owner empties in TrueNAS while the setup runs is finished in Plex", async () => {
  const { ctx, state } = server({ savedMeanwhile: [] });
  await requireSignIn("token", ctx);
  expect(state.updates).toBe(0);
  expect(state.inPlex).toBe("");
  expect(state.steps).toEqual(["signIn"]);
});

test("a slow restart is waited for, whether the setup or the owner emptied the list in TrueNAS", async () => {
  for (const restartMs of [15_000, 18_000]) {
    for (const savedMeanwhile of [undefined, []]) {
      const { ctx, state } = server({ restartMs, savedMeanwhile });
      await requireSignIn("token", ctx);
      expect(state.values.plex.allowed_networks).toEqual([]);
      expect(state.inPlex).toBe("");
      expect(state.puts).toBe(1);
      expect(state.steps).toEqual(["signIn"]);
      expect(state.skipped).toEqual([]);
    }
  }
});

test("a list the owner set in Plex stays, and a restart no longer replaces it", async () => {
  const { ctx, state } = server({ inPlex: "192.168.1.50/32" });
  await requireSignIn("token", ctx);
  expect(state.inPlex).toBe("192.168.1.50/32");
  // Those networks still skip sign-in, so the step doesn't say it's required
  expect(state.steps).toEqual([]);
  expect(state.skipped).toEqual([expect.stringContaining("You chose")]);
  state.remake();
  expect(state.inPlex).toBe("192.168.1.50/32");
});

test("a list the owner already cleared in Plex stays clear after a restart", async () => {
  const { ctx, state } = server({ inPlex: "" });
  await requireSignIn("token", ctx);
  state.remake();
  expect(state.inPlex).toBe("");
});

test("a second run changes nothing and doesn't restart Plex", async () => {
  const { ctx, state } = server();
  await requireSignIn("token", ctx);
  const { updates, puts } = state;
  await requireSignIn("token", ctx);
  expect([state.updates, state.puts]).toEqual([updates, puts]);
});

test("a run that stopped between the two is finished by the next", async () => {
  const { ctx, state } = server({ value: [], inPlex: WIDE.join(",") });
  await requireSignIn("token", ctx);
  expect(state.inPlex).toBe("");
  expect(state.updates).toBe(0);
});

test("the value Plex reads back counts, not whether it answered in time", async () => {
  const { ctx, state } = server({ losesAnswer: true });
  await requireSignIn("token", ctx);
  expect(state.steps).toEqual(["signIn"]);
});

test("the last write is read back, and no other write follows it", async () => {
  const taken = server({ takesWrite: 5 });
  await requireSignIn("token", taken.ctx);
  expect(taken.state.puts).toBe(5);
  expect(taken.state.steps).toEqual(["signIn"]);
  expect(taken.state.skipped).toEqual([]);

  const ignored = server({ takesWrite: 6 });
  await requireSignIn("token", ignored.ctx);
  expect(ignored.state.puts).toBe(5);
  expect(ignored.state.steps).toEqual([]);
  expect(ignored.state.skipped).toEqual([expect.stringContaining("still skips sign-in")]);
});

test("a change that didn't take says so and never stops the setup", async () => {
  for (const trouble of [{ refuses: 401 }, { updateFails: true }, { oldBox: true }]) {
    const { ctx, state } = server(trouble);
    await requireSignIn("token", ctx);
    expect(state.steps).toEqual([]);
    expect(state.skipped).toHaveLength(1);
  }
});

test("a list that can't be read is never emptied, since it may be the owner's", async () => {
  const { ctx, state } = server({ value: [] });
  state.inPlex = undefined;
  await requireSignIn("token", ctx);
  expect(state.puts).toBe(0);
  expect(state.skipped).toEqual([expect.stringContaining("couldn't check")]);
});

test("the whole setup empties the list before it makes the libraries, which can wait on the owner", async () => {
  const { ctx, state } = server();
  const order: string[] = [];
  const answer = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/myplex/account") return Response.json({ MyPlex: { username: "owner" } });
    if (pathname !== "/library/sections") return answer(input, init);
    order.push(`libraries with "${state.inPlex}"`);
    return Response.json({ MediaContainer: { Directory: [] } });
  }) as typeof fetch;
  const registered: string[] = [];
  Object.assign(ctx, {
    mounts: [],
    getInput: () => ({ authToken: "token" }),
    registerCheckpoints: async (steps: Array<{ id: string }>) => void registered.push(...steps.map(({ id }) => id)),
    updateCheckpointMessage: async () => {},
  });
  await afterInstall(ctx);
  expect(order[0]).toBe('libraries with ""');
  expect(registered).toContain("signIn");
  expect(state.steps).toContain("signIn");
});

test("a box that can't change the app's values leaves both lists alone", async () => {
  const { ctx, state } = server({ oldBox: true });
  await requireSignIn("token", ctx);
  expect(state.inPlex).toBe(WIDE.join(","));
  expect(state.skipped).toEqual([expect.stringContaining("HexOS needs an update")]);
});

test("the script sets no list of its own, so a script update never replaces the owner's", () => {
  expect(plexScript.app_values.plex).not.toHaveProperty("allowed_networks");
});

test("the owner reads about it before running the setup", () => {
  const hook = plexScript.hooks.find(({ id }) => id === "configure-plex")!;
  expect(hook.summary).toContain("sign-in");
  for (const text of [hook.userOptional!.description, hook.inputs![0].description]) {
    expect(text).toContain("devices on your home network have to sign in to Plex");
  }
});
