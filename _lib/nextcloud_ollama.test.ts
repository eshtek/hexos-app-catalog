import { afterEach, describe, expect, mock, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextMount, HookContext } from "./hook_context";

// Giving a file to Nextcloud's user needs root, so the ownership is checked on a real install
mock.module("node:fs", () => ({ ...require("node:fs"), chownSync: () => {} }));
const { ollama, START_FOLDER, writeStartScript } = await import("../nextcloud/startup");

// Nextcloud's link to Ollama, against the real start-up script with a stand-in for occ that keeps
// its settings in files. Read and run on Nextcloud 35.0.4 with its OpenAI app at 5.0.0 and 6.1.0:
// 6.0 moved the address and model into a list of services and no longer reads the old settings.

const PHP = Bun.which("php");
const OLLAMA = "http://10.0.0.5:30068";
const MODEL = "qwen3.5:4b-q4_K_M";
const NO_THINKING = '{"reasoning_effort":"none"}';
const realFetch = globalThis.fetch;
const dirs: string[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function nextcloud(appVersion: string, settings: Record<string, string> = {}) {
  const base = mkdtempSync(join(tmpdir(), "nextcloud-"));
  dirs.push(base);
  const mount: ContextMount = { hostPath: "/mnt/tank/Applications/nextcloud/startup", containerPath: START_FOLDER, localPath: base };
  writeStartScript(mount);
  const bin = `${base}/bin`;
  const set = `${base}/set`;
  mkdirSync(bin);
  mkdirSync(set);
  for (const [name, value] of Object.entries({ installed_version: appVersion, ...settings })) writeFileSync(`${set}/${name}`, value);
  // php -r is the script's own PHP, which runs for real; the rest is occ. Nextcloud's image has no
  // php.ini, so its PHP prints warnings with the output, and a machine's own php.ini may hide them.
  const php = `#!/bin/sh
[ "$1" = "-r" ] && exec ${PHP ?? "false"} -d display_errors=1 "$@"
shift
case "$1" in
  config:app:get) if [ -f "${set}/$3" ]; then cat "${set}/$3"; else for a in "$@"; do case "$a" in --default-value=*) echo "\${a#*=}"; exit 0 ;; esac; done; exit 1; fi ;;
  config:app:set) for a in "$@"; do case "$a" in --value=*) printf '%s' "\${a#*=}" > "${set}/$3" ;; esac; done ;;
esac
`;
  writeFileSync(`${bin}/php`, php);
  chmodSync(`${bin}/php`, 0o755);
  const read = (name: string) => (existsSync(`${set}/${name}`) ? readFileSync(`${set}/${name}`, "utf-8") : undefined);
  /** Sets one of the app's settings, or takes it away. */
  const write = (name: string, value?: string) => (value === undefined ? rmSync(`${set}/${name}`) : writeFileSync(`${set}/${name}`, value));
  const applied = () => existsSync(`${base}/hexos/ollama.applied`);
  /** The record the link before this one kept of the address it set. */
  const linkedBefore = (url: string) => writeFileSync(`${base}/hexos/ollama.applied`, `url=${url}\n`);
  let restarts = 0;
  const restartApp = async () => {
    restarts++;
    writeFileSync(`${base}/run.sh`, readFileSync(`${base}/hexos-start.sh`, "utf-8").replaceAll(START_FOLDER, base));
    await Bun.spawn(["sh", `${base}/run.sh`, "--work"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: "ignore", stderr: "ignore" }).exited;
  };
  return { mount, read, write, applied, linkedBefore, restartApp, restarts: () => restarts };
}

function context(app: ReturnType<typeof nextcloud>, { wanted, tags = [] }: { wanted?: string; tags?: string[] | "down" }) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${OLLAMA}/api/tags`) {
      if (tags === "down") throw new TypeError("fetch failed");
      return Response.json({ models: tags.map((name) => ({ name })) });
    }
    return Response.json({ installed: true, maintenance: false });
  }) as typeof fetch;
  return {
    baseUrl: "http://10.0.0.5:30027",
    mounts: [app.mount],
    getInstalledAppUrl: async () => OLLAMA,
    readLocalAiHardware: async () => ({ cards: [], ollama: { models: [], ...(wanted ? { wanted } : {}) } }),
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    sleep: async () => {},
    restartApp: app.restartApp,
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
}

const SERVICE = {
  id: "hexos",
  name: "Ollama",
  url: `${OLLAMA}/v1`,
  text_enabled: true,
  text_models: [MODEL],
  image_enabled: false,
  stt_enabled: false,
  tts_enabled: false,
  llm_extra_params: NO_THINKING,
};
const OTHER = { id: "s1", name: "Mine", url: "https://other.example/v1", api_key: "encrypted", text_models: ["big"] };
const services = (app: ReturnType<typeof nextcloud>) => JSON.parse(app.read("services") ?? "null");

describe("Nextcloud's link to Ollama", () => {
  test.skipIf(!PHP)("from version 6, Ollama becomes a service with the model HexOS set, and a model change follows", async () => {
    const app = nextcloud("6.1.0");
    await ollama(context(app, { wanted: MODEL }));
    expect(services(app)).toEqual([SERVICE]);
    await ollama(context(app, { wanted: "gemma4:e2b" }));
    expect(services(app)).toEqual([{ ...SERVICE, text_models: ["gemma4:e2b"] }]);
    await ollama(context(app, { wanted: "gemma4:e2b" }));
    expect(app.restarts()).toBe(2);
  });

  test.skipIf(!PHP)("the owner's other services stay as they were, and so do their own extra options on Ollama's", async () => {
    const mine = { ...SERVICE, text_models: ["old"], llm_extra_params: '{"temperature":0}', max_tokens: 4000 };
    const app = nextcloud("6.1.0", { services: JSON.stringify([OTHER, mine]) });
    await ollama(context(app, { wanted: MODEL }));
    expect(services(app)).toEqual([OTHER, { ...mine, text_models: [MODEL] }]);
  });

  // What the app's update from 5 to 6 makes of a setup with only an address: its own defaults for the rest
  const MOVED = { id: "s1", name: "", url: OLLAMA, text_enabled: true, image_enabled: true, stt_enabled: true, tts_enabled: true, text_models: ["gpt-4.1-mini"], llm_extra_params: "" };

  test.skipIf(!PHP)("the service an update made of the old link, with no /v1 and OpenAI's model, is put right", async () => {
    const app = nextcloud("6.1.0", { services: JSON.stringify([MOVED]) });
    app.linkedBefore(OLLAMA);
    await ollama(context(app, { wanted: MODEL }));
    expect(services(app)).toEqual([{ ...SERVICE, id: "s1", name: "" }]);
  });

  test.skipIf(!PHP).each([
    ["HexOS never linked it", MOVED, undefined, undefined],
    ["HexOS linked another address", MOVED, "http://10.0.0.9:30068", undefined],
    ["the old link ran on version 6, where it did nothing", MOVED, OLLAMA, OLLAMA],
    ["the owner added it after the update", { ...MOVED, id: "s2" }, OLLAMA, undefined],
  ])("a service that only looks like the old link keeps its model and switches: %s", async (_name, mine, linked, url) => {
    const app = nextcloud("6.1.0", { services: JSON.stringify([mine]), ...(url ? { url } : {}) });
    if (linked) app.linkedBefore(linked);
    await ollama(context(app, { wanted: MODEL }));
    expect(services(app)).toEqual([{ ...mine, url: `${OLLAMA}/v1`, text_models: [MODEL, "gpt-4.1-mini"], llm_extra_params: NO_THINKING }]);
  });

  test.skipIf(!PHP).each([
    ["with /v1", `${OLLAMA}/v1`],
    ["without /v1", OLLAMA],
  ])("a service the owner made for the same Ollama %s keeps its models and switches, with this model first", async (_name, url) => {
    const mine = { id: "s2", name: "My Ollama", url, text_enabled: true, image_enabled: true, stt_enabled: true, text_models: ["big", MODEL], llm_extra_params: '{"temperature":0}' };
    const app = nextcloud("6.1.0", { services: JSON.stringify([OTHER, mine]) });
    await ollama(context(app, { wanted: MODEL }));
    expect(services(app)).toEqual([OTHER, { ...mine, url: `${OLLAMA}/v1`, text_models: [MODEL, "big"] }]);
  });

  test.skipIf(!PHP).each([
    ["the owner's, with /v1", { id: "s2", url: `${OLLAMA}/v1`, text_models: ["big"] }],
    ["the owner's, without /v1", { id: "s2", url: OLLAMA, text_models: ["big"] }],
    ["the one HexOS added", SERVICE],
    ["the one an update made of the old link", { id: "s1", url: OLLAMA, text_models: ["gpt-4.1-mini"] }],
  ])("text turned off stays off, and the owner is told, until they turn it on: %s", async (_name, entry) => {
    const before = JSON.stringify([{ ...entry, text_enabled: false }]);
    const app = nextcloud("6.1.0", { services: before });
    await expect(ollama(context(app, { wanted: MODEL }))).rejects.toThrow("Text is turned off for this Ollama in Nextcloud, so HexOS changed nothing.");
    expect(app.read("services")).toBe(before);
    app.write("services", JSON.stringify([{ ...entry, text_enabled: true }]));
    await ollama(context(app, { wanted: MODEL }));
    expect(services(app)[0]).toMatchObject({ url: `${OLLAMA}/v1`, text_enabled: true });
    expect(services(app)[0].text_models[0]).toBe(MODEL);
  });

  test.skipIf(!PHP).each([
    ["stops on", "big"],
    ["only warns about", [["big"]]],
  ])("a service PHP %s keeps the list as it was, and the link doesn't count as done", async (_name, text_models) => {
    const before = JSON.stringify([OTHER, { id: "s2", url: `${OLLAMA}/v1`, text_models }]);
    const app = nextcloud("6.1.0", { services: before });
    await expect(ollama(context(app, { wanted: MODEL }))).rejects.toThrow("Nextcloud didn't finish connecting to Ollama");
    expect(app.read("services")).toBe(before);
    expect(app.applied()).toBe(false);
  });

  test.skipIf(!PHP).each([
    ["the read failed", undefined],
    ["the answer is empty", ""],
    ["the answer is no version", "Notice: something in config.php"],
    ["6.", "6."],
    ["5.broken", "5.broken"],
    ["10.foo", "10.foo"],
    ["6.1.0 and a line after it", "6.1.0\nNotice: something in config.php"],
  ])("the app's version: %s. Nothing is saved, and the next try works", async (_name, version) => {
    const app = nextcloud("5.0.0", { url: OLLAMA });
    app.write("installed_version", version);
    await expect(ollama(context(app, { wanted: MODEL }))).rejects.toThrow("Nextcloud didn't finish connecting to Ollama");
    expect([app.read("url"), app.read("default_completion_model_id"), app.read("services"), app.applied()]).toEqual([OLLAMA, undefined, undefined, false]);
    app.write("installed_version", "5.0.0");
    await ollama(context(app, { wanted: MODEL }));
    expect([app.read("url"), app.read("default_completion_model_id"), app.applied()]).toEqual([`${OLLAMA}/v1`, MODEL, true]);
  });

  test.skipIf(!PHP).each([["1.0.0", "url"], ["5.0.0", "url"], ["6.1.0", "services"], ["10.0.0", "services"]])("version %s is set in its %s", async (version, name) => {
    const app = nextcloud(version);
    await ollama(context(app, { wanted: MODEL }));
    expect(["url", "services"].filter((setting) => app.read(setting) !== undefined)).toEqual([name]);
  });

  test.skipIf(!PHP)("a list that can't be read is left byte for byte, and the link doesn't count as done", async () => {
    const before = `PHP Notice: something in config.php\n${JSON.stringify([OTHER])}`;
    const app = nextcloud("6.1.0", { services: before });
    await expect(ollama(context(app, { wanted: MODEL }))).rejects.toThrow("Nextcloud didn't finish connecting to Ollama");
    expect(app.read("services")).toBe(before);
  });

  test("version 5 gets the address with /v1, the model and no thinking", async () => {
    const app = nextcloud("5.0.0");
    await ollama(context(app, { wanted: MODEL }));
    expect([app.read("url"), app.read("default_completion_model_id"), app.read("llm_extra_params")]).toEqual([`${OLLAMA}/v1`, MODEL, NO_THINKING]);
    expect(app.read("services")).toBeUndefined();
  });

  test("without a model set in HexOS, the first one Ollama has is used", async () => {
    const app = nextcloud("5.0.0");
    await ollama(context(app, { tags: ["gemma4:e2b", "other"] }));
    expect(app.read("default_completion_model_id")).toBe("gemma4:e2b");
  });

  test.each([
    ["no model", [] as string[], "Ollama has no model yet"],
    ["no answer", "down" as const, "Ollama didn't answer"],
  ])("Ollama with %s stops the link before Nextcloud restarts", async (_name, tags, message) => {
    const app = nextcloud("6.1.0");
    await expect(ollama(context(app, { tags }))).rejects.toThrow(message);
    expect(app.restarts()).toBe(0);
  });
});
