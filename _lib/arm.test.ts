import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AFTER_RIP_PY,
  applySettings,
  checkDrivesCommand,
  configure,
  copyMusic,
  copyMusicCommand,
  drivesWithoutSdf,
  keepMusic,
  lookCommand,
  MUSIC_COPY_BEFORE_STOP_MS,
  MUSIC_COPY_LONG_MS,
  MUSIC_RESULT,
  type MusicResult,
  OMDB_KEY_ENV,
  omdbKeyFromValues,
  RIPPER_START_WAIT_MS,
  tarFiles,
  untilRipperAnswers,
  wantedSettings,
  withMusicInDownloads,
  withSdfStop,
} from "../arm/configure";
import { downloadsAs, libraryAs, seenAt, unshadowedDownloads, radarr } from "../arm/connect_manager";
import { composeForTrueNAS, composeScriptProblems } from "./compose";
import { healthGatedServices } from "./compose_health";

const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf-8"));
const script = read("ripping-machine.json");

interface NoteCase {
  state: "running" | "exited";
  isRipping?: boolean;
  /** What the ripper's `find` prints for each file, or the seconds Docker sends. */
  files: Record<string, { size: number; modified: string; changed?: string }>;
  /** The hook's note, with its times and its mark made the same in every run. */
  note: MusicResult;
}
/** HexOS's own tests read the same file (rippedCdsNotes.json in its backend), so a change of the note belongs in both. */
const NOTES: Record<string, NoteCase> = read("_lib/ripped_cds_notes_fixture.json");

describe("Automatic Ripping Machine's settings", () => {
  const ARM_YAML = ["# Skip transcoding", "SKIP_TRANSCODE: false", 'RIPMETHOD: "backup"', "MAINFEATURE: false", 'OMDB_API_KEY: ""', ""].join("\n");

  test("a rip keeps the disc's quality, and ARM's comments and other settings stay", () => {
    const next = applySettings(ARM_YAML, wantedSettings("abc12345"));
    expect(next).toContain("SKIP_TRANSCODE: true\n");
    expect(next).toContain('RIPMETHOD: "mkv"\n');
    expect(next).toContain('OMDB_API_KEY: "abc12345"\n');
    expect(next).toContain("# Skip transcoding\n");
    expect(next).toContain("MAINFEATURE: false\n");
    expect(applySettings(next, wantedSettings("abc12345"))).toBe(next);
  });

  test("an empty answer leaves a key the owner typed in ARM itself", () => {
    const typed = ARM_YAML.replace('OMDB_API_KEY: ""', 'OMDB_API_KEY: "typedinarm"');
    expect(applySettings(typed, wantedSettings(""))).toContain('OMDB_API_KEY: "typedinarm"\n');
  });

  test("the hook reads the key from the env the script writes the answer to", () => {
    expect(script.app_values.services.ripper.environment[OMDB_KEY_ENV]).toBe("$QUESTION(omdb_api_key)");
    expect(omdbKeyFromValues({ services: { ripper: { environment: { [OMDB_KEY_ENV]: " abc12345 " } } } })).toBe("abc12345");
    expect(omdbKeyFromValues({})).toBe("");
  });
});

// Lines 388 to 397 of the settings ARM's image (19.1.0) gives abcde, its CD ripper
const ABCDE_CONF = [
  "",
  "# If you'd like to make a default location that overrides the current",
  "# directory for putting mp3's, uncomment this.",
  '# OUTPUTDIR="$home/music/"',
  'OUTPUTDIR="/home/arm/music/"',
  "",
  "# Or if you'd just like to put the temporary .wav files somewhere else",
  "# you can specify that here",
  "#WAVOUTPUTDIR=`pwd`",
  "",
].join("\n");
const IN_DOWNLOADS = ABCDE_CONF.replace('OUTPUTDIR="/home/arm/music/"', 'OUTPUTDIR="/home/arm/media/completed/music/"');

describe("ripped CDs", () => {
  test("go to the music folder in Downloads, with every other line as it was, and a second run changes nothing", () => {
    expect(withMusicInDownloads(ABCDE_CONF)).toBe(IN_DOWNLOADS);
    expect(withMusicInDownloads(IN_DOWNLOADS)).toBe(IN_DOWNLOADS);
    // The folder that line names is inside the one HexOS maps to Downloads
    expect(script.app_values.services.ripper.volumes).toContain("$LOCATION(Downloads)/arm:/home/arm/media");
  });

  test.each(['OUTPUTDIR="/home/arm/media/cds/"', 'OUTPUTDIR="/home/arm/music/lossless/"', '#OUTPUTDIR="/home/arm/music/"'])("stay where the owner chose: %s", (line) => {
    const chosen = ABCDE_CONF.replace('OUTPUTDIR="/home/arm/music/"', line);
    expect(withMusicInDownloads(chosen)).toBe(chosen);
  });

  describe("already in the container", () => {
    let dir: string;
    const at = (...parts: string[]) => join(dir, ...parts);
    const album = ["Some Artist", "Bob's \"Best\" $1"];
    /** Runs the copy with `tools` (scripts by name) in place of the real commands, and gives what it printed without what the copies look like. */
    const copy = (tools: Record<string, string> = {}) => {
      mkdirSync(at("bin"), { recursive: true });
      for (const [name, body] of Object.entries(tools)) writeFileSync(at("bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
      const ran = Bun.spawnSync(copyMusicCommand(at("music"), at("completed", "music")), { env: { ...process.env, PATH: `${at("bin")}:${process.env.PATH}` } });
      rmSync(at("bin"), { recursive: true });
      return ran.stdout.toString().replace(/ \d+ \d+ \d+\.\d{10} \d+\.\d{10} \.\//g, " ./");
    };
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "arm-music-"));
      mkdirSync(at("completed"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    test("are copied with their folders, and stay where they were", () => {
      mkdirSync(at("music", ...album), { recursive: true });
      writeFileSync(at("music", ...album, "01 - One.flac"), "one");
      writeFileSync(at("music", ...album, "02 - Two.flac"), "two");
      expect(copy()).toContain("hexos-music-new ./Some Artist/Bob's \"Best\" $1/01 - One.flac\n");
      expect(readdirSync(at("completed", "music", ...album)).sort()).toEqual(["01 - One.flac", "02 - Two.flac"]);
      expect(readFileSync(at("completed", "music", ...album, "02 - Two.flac"), "utf-8")).toBe("two");
      expect(readFileSync(at("music", ...album, "01 - One.flac"), "utf-8")).toBe("one");
    });

    test("never replace a different file in Downloads: that one is named, and the rest are copied", () => {
      mkdirSync(at("music"));
      mkdirSync(at("completed", "music"));
      writeFileSync(at("music", "01.flac"), "from the container");
      writeFileSync(at("music", "02.flac"), "two");
      writeFileSync(at("completed", "music", "01.flac"), "the owner's");
      const said = copy();
      expect(said.split("\n").sort()).toEqual(["", "hexos-music-differs ./01.flac", "hexos-music-new ./02.flac"]);
      expect(readFileSync(at("completed", "music", "01.flac"), "utf-8")).toBe("the owner's");
      expect(readFileSync(at("completed", "music", "02.flac"), "utf-8")).toBe("two");
    });

    test("count as saved when Downloads has the same file already", () => {
      mkdirSync(at("music"));
      writeFileSync(at("music", "01.flac"), "one");
      expect(copy()).toBe("hexos-music-new ./01.flac\n");
      expect(copy()).toBe("hexos-music-same ./01.flac\n");
    });

    test("wait for the rip that is still writing them, while CDs ripped before it are copied", async () => {
      mkdirSync(at("music"));
      writeFileSync(at("music", "before.flac"), "an earlier CD");
      await Bun.sleep(3200);
      writeFileSync(at("music", "01.flac"), "half a tr");
      // abcde, the CD ripper, started within the last 3 seconds
      const said = copy({ ps: "echo 2" });
      expect(said.split("\n").sort()).toEqual(["", "hexos-music-new ./before.flac", "hexos-music-ripping ./01.flac"]);
      expect(readdirSync(at("completed", "music"))).toEqual(["before.flac"]);
      writeFileSync(at("music", "01.flac"), "half a track, and the rest");
      expect(copy().split("\n").sort()).toEqual(["", "hexos-music-new ./01.flac", "hexos-music-same ./before.flac"]);
      expect(readFileSync(at("completed", "music", "01.flac"), "utf-8")).toBe("half a track, and the rest");
    }, 20000);

    test("wait for a rip that finishes writing one while it is copied", () => {
      mkdirSync(at("music"));
      writeFileSync(at("music", "01.flac"), "half");
      writeFileSync(at("ripping"), "");
      const said = copy({ cp: `/bin/cp "$1" "$2"; printf " and the rest" >> "$1"; rm ${at("ripping")}`, ps: `[ ! -e ${at("ripping")} ] || echo 60` });
      expect(said).toBe("hexos-music-ripping ./01.flac\n");
      expect(existsSync(at("completed", "music", "01.flac"))).toBe(false);
    });

    test("wait for a rip that starts writing one while it is copied", () => {
      mkdirSync(at("music"));
      writeFileSync(at("music", "01.flac"), "one");
      const said = copy({ cp: `/bin/cp "$1" "$2"; touch ${at("ripping")}`, ps: `[ ! -e ${at("ripping")} ] || echo 60` });
      expect(said).toBe("hexos-music-ripping ./01.flac\n");
      expect(readdirSync(at("completed", "music"))).toEqual([]);
    });

    test("say so when they can't be copied", () => {
      mkdirSync(at("music"));
      writeFileSync(at("music", "01.flac"), "one");
      // A file where the folder should be, which no user can write into
      writeFileSync(at("completed", "music"), "");
      expect(copy()).toBe("");
    });

    test("cut short are copied again next time", () => {
      mkdirSync(at("music"));
      writeFileSync(at("music", "01.flac"), "the whole track");
      expect(copy({ cp: 'printf half > "$2"; exit 1' })).toBe("");
      expect(copy()).toBe("hexos-music-new ./01.flac\n");
      expect(readFileSync(at("completed", "music", "01.flac"), "utf-8")).toBe("the whole track");
    });

    test("may be none, or the folder may be missing", () => {
      expect(copy()).toBe("");
      mkdirSync(at("music"));
      expect(copy()).toBe("");
      expect(existsSync(at("completed", "music"))).toBe(false);
    });
  });

  describe("before HexOS stops the app", () => {
    /** A ripper whose music folder is a real one here: its commands really run, over `music` and `downloads`. */
    let ripper: {
      state: "running" | "exited" | "gone";
      isRipping: boolean;
      /** Commands in place of the real ones in the ripper, by name. */
      tools: Record<string, string>;
      ownMount: boolean;
      /** What Docker answers instead of running the look, or instead of sending the folder. */
      look?: () => Response;
      archive?: () => Response;
      /** The copy never ends by itself. */
      isSlow: boolean;
      /** Runs right before each copy. */
      beforeCopy?: () => void;
      isRemoved: boolean;
      /** Docker doesn't answer when it is asked for the containers. */
      isSilent: boolean;
    };
    let dir: string;
    /** The files each copy was asked for, or "all". */
    let copies: Array<string[] | "all">;
    let archives: number;
    /** The note at the moment a silent Docker was asked. */
    let whenAsked: MusicResult | undefined;
    const music = (...parts: string[]) => join(dir, "container", "music", ...parts);
    const downloads = (...parts: string[]) => join(dir, "arm", "completed", "music", ...parts);
    const conf = () => join(dir, "config", "abcde.conf");
    const put = (path: string, text: string) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, text);
    };
    const filesIn = (folder: string): Record<string, string> =>
      existsSync(folder)
        ? Object.fromEntries(
            readdirSync(folder, { recursive: true, withFileTypes: true })
              .filter((entry) => entry.isFile())
              .map((entry) => [join(entry.parentPath, entry.name).slice(folder.length + 1), readFileSync(join(entry.parentPath, entry.name), "utf-8")]),
          )
        : {};
    const note = (): MusicResult | undefined => {
      const path = join(dir, "config", MUSIC_RESULT);
      return existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : undefined;
    };

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "arm-keep-music-"));
      for (const folder of ["config", "container", "arm", "bin"]) mkdirSync(join(dir, folder));
      writeFileSync(conf(), ABCDE_CONF);
      ripper = { state: "running", isRipping: false, tools: {}, ownMount: false, isSlow: false, isRemoved: false, isSilent: false };
      copies = [];
      archives = 0;
      spyOn(fs, "chownSync").mockImplementation(() => undefined);
      spyOn(fsPromises, "chown").mockImplementation(async () => undefined);
      let command: string[] = [];
      spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (ripper.isSilent) {
          whenAsked = note();
          return new Response("", { status: 500 });
        }
        if (url.includes("/containers/json")) return Response.json(ripper.state === "gone" ? [] : [{ Id: "ripper-1", State: ripper.state }]);
        if (url.includes("/archive")) {
          archives++;
          if (ripper.archive) return ripper.archive();
          if (!existsSync(music()) || ripper.isRemoved) return new Response("no such container", { status: 404 });
          return new Response(new Uint8Array(Bun.spawnSync(["tar", "--format=pax", "-C", join(dir, "container"), "-cf", "-", "music"]).stdout));
        }
        if (url.endsWith("/containers/ripper-1/json")) return ripper.isRemoved ? new Response("", { status: 404 }) : Response.json({});
        if (url.endsWith("/exec")) {
          command = JSON.parse(String(init?.body)).Cmd;
          return Response.json({ Id: "exec-1" });
        }
        const isCopy = command.includes("/home/arm/media/completed/music");
        if (isCopy) {
          const files = command.slice(copyMusicCommand().length);
          copies.push(files.length > 0 ? files : "all");
          ripper.beforeCopy?.();
          if (ripper.isSlow) await new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
        } else if (ripper.look) return ripper.look();
        const ps = ripper.isRipping ? 'case "$*" in *etimes*) echo 60;; *) echo 123;; esac' : "exit 1";
        for (const [name, body] of Object.entries({ ps, ...ripper.tools })) writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
        const real = command.map((part) => (part === "/home/arm/music" ? music() : part === "/home/arm/media/completed/music" ? downloads() : part));
        const ran = Bun.spawnSync(real, { env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` } });
        return new Response(`${ran.stderr}${ran.stdout}`.replaceAll("\n", "\r\n"));
      }) as unknown as typeof fetch);
    });
    afterEach(() => {
      mock.restore();
      rmSync(dir, { recursive: true, force: true });
    });

    const progress: number[] = [];
    /** Runs the hook and gives its words for the owner, or undefined when it succeeded. */
    const run = (hook = keepMusic, mark?: string): Promise<string | undefined> => {
      progress.length = 0;
      const ctx = {
        resourceId: "ripping-machine",
        inputs: mark ? { mark } : {},
        mounts: [
          { hostPath: "/mnt/pool/ripping-machine/config", containerPath: "/etc/arm/config", localPath: join(dir, "config") },
          { hostPath: "/mnt/pool/Downloads/arm", containerPath: "/home/arm/media", localPath: join(dir, "arm") },
          ...(ripper.ownMount ? [{ hostPath: "/mnt/pool/CDs", containerPath: "/home/arm/music", localPath: "/unused" }] : []),
        ],
        // As HexOS gives them: the running ones only
        appContainers: async () => {
          if (ripper.isSilent) {
            whenAsked = note();
            throw new Error("Docker didn't answer.");
          }
          return ripper.state === "running" ? [{ id: "ripper-1", service: "ripper", state: "running", addresses: [] }] : [];
        },
        registerCheckpoints: async () => undefined,
        emitCheckpoint: async () => undefined,
        setProgress: async (percent: number) => void progress.push(percent),
        log: () => undefined,
      };
      return hook(ctx as unknown as Parameters<typeof keepMusic>[0]).then(
        () => undefined,
        (failure: Error) => failure.message,
      );
    };
    const full = { cp: 'echo "cp: error writing \'$2\': No space left on device" >&2; exit 1' };

    test("the script runs it at every stop, and the copy ends inside the minute HexOS gives", () => {
      const hook = script.hooks.find((candidate: { id: string }) => candidate.id === "keep-music");
      expect(hook).toMatchObject({ events: ["onBeforeStop"], script: "arm/configure.ts", entrypoint: "keepMusic" });
      // HexOS can spend 20 of the 60 seconds on finding the app and the hook
      expect(hook.timeout).toBeLessThanOrEqual(60 - 20);
      expect(MUSIC_COPY_BEFORE_STOP_MS).toBeLessThan(hook.timeout * 1000);
    });

    test("they are copied out, and an app installed before this saves the next ones in Downloads", async () => {
      put(music("A", "01.flac"), "one");
      expect(await run()).toBeUndefined();
      expect(filesIn(downloads())).toEqual({ "A/01.flac": "one" });
      expect(filesIn(music())).toEqual({ "A/01.flac": "one" });
      expect(readFileSync(conf(), "utf-8")).toBe(IN_DOWNLOADS);
      expect(note()).toMatchObject({ container: "ripper-1", state: "safe", settled: true, copied: 1 });
    });

    test("a copy that failed is reported", async () => {
      put(music("01.flac"), "one");
      ripper.tools = { cp: "echo \"cp: can't open '01.flac'\" >&2; exit 1" };
      expect(await run()).toContain("The copy didn't finish");
      expect(note()).toMatchObject({ state: "held", reason: "unknown", files: ["01.flac"] });
    });

    test("a copy that ran out of time says so, doesn't blame the free space, and names what isn't copied", async () => {
      put(music("01.flac"), "one");
      ripper.isSlow = true;
      const timeout = AbortSignal.timeout;
      const clock = spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout.call(AbortSignal, ms > 15000 && ms <= MUSIC_COPY_BEFORE_STOP_MS ? 1 : ms));
      const error = await run().finally(() => clock.mockRestore());
      expect(error).toContain("ran out of time");
      expect(error).not.toContain("free space");
      expect(note()).toMatchObject({ state: "held", reason: "time", files: ["01.flac"] });
    });

    test("a copy that ran out of time while a CD is being ripped names the rip", async () => {
      put(music("01.flac"), "one");
      ripper.isSlow = true;
      ripper.isRipping = true;
      const timeout = AbortSignal.timeout;
      const clock = spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout.call(AbortSignal, ms > 15000 && ms <= MUSIC_COPY_BEFORE_STOP_MS ? 1 : ms));
      await run().finally(() => clock.mockRestore());
      expect(note()).toMatchObject({ state: "held", reason: "ripping", files: ["01.flac"] });
    });

    test.each(["hexos-music-copied.flac", "01\nhexos-music-copied", "01\nhexos-music-same ./01"])("a different file in Downloads never passes as saved, whatever its name: %j", async (name) => {
      put(music(name), "from the container");
      put(downloads(name), "the owner's");
      expect(await run()).toContain("Downloads has a different file");
      expect(note()).toMatchObject({ state: "held", reason: "differs" });
      expect(filesIn(downloads())).toEqual({ [name]: "the owner's" });
    });

    test("a different file in Downloads is named, the rest are copied, and so is a rip that is still running", async () => {
      put(music("Some Artist", "Best", "01 - One.flac"), "one");
      put(music("Some Artist", "Best", "02 - Two.flac"), "two");
      put(downloads("Some Artist", "Best", "01 - One.flac"), "own");
      ripper.isRipping = true;
      for (const name of ["01 - One.flac", "02 - Two.flac"]) fs.utimesSync(music("Some Artist", "Best", name), 1, 1);
      // The rip began after these were written
      ripper.tools = { ps: 'case "$*" in *etimes*) echo -5;; *) echo 123;; esac' };
      const error = await run();
      expect(error).toContain("rename that one: Some Artist/Best/01 - One.flac.");
      expect(error).toContain("A CD is still being ripped");
      // HexOS lets the owner lose the files of any other reason, and the CD in the drive would go with them
      expect(note()).toMatchObject({ state: "held", reason: "ripping", files: ["Some Artist/Best/01 - One.flac"], copied: 1 });
    });

    test("a ripper with no settings file yet still has its music copied", async () => {
      rmSync(conf());
      put(music("01.flac"), "one");
      expect(await run()).toBeUndefined();
      expect(filesIn(downloads())).toEqual({ "01.flac": "one" });
      expect(existsSync(conf())).toBe(false);
    });

    test("a ripper that isn't running is reported, since its music may still be in the container", async () => {
      ripper.state = "gone";
      expect(await run()).toContain("the ripper isn't running");
      expect(copies).toEqual([]);
      expect(note()).toMatchObject({ container: null, state: "held", reason: "not_running" });
    });

    test("a folder the owner mapped there themselves is left alone", async () => {
      put(music("01.flac"), "one");
      ripper.ownMount = true;
      expect(await run()).toBeUndefined();
      expect({ copies, conf: readFileSync(conf(), "utf-8"), note: note() }).toEqual({ copies: [], conf: ABCDE_CONF, note: undefined });
    });

    test("a full Downloads is the reason, with every file that isn't there and none that is", async () => {
      for (const name of ["01.flac", "02.flac", "03.flac"]) put(music(name), name);
      put(downloads("02.flac"), "02.flac");
      ripper.tools = full;
      expect(await run()).toContain("Downloads is full");
      expect(note()).toMatchObject({ state: "held", reason: "full", copied: 0 });
      expect(note()?.files?.sort()).toEqual(["01.flac", "03.flac"]);
    });

    test("the note names every different file, and the message only five", async () => {
      for (let track = 0; track < 7; track++) {
        put(music(`0${track}.flac`), "one");
        put(downloads(`0${track}.flac`), "two");
      }
      expect(await run()).toContain("and 2 more");
      expect(note()?.files).toHaveLength(7);
    });

    test("the note says how many files were copied, over every try until the music is safe", async () => {
      put(music("01.flac"), "one");
      put(music("02.flac"), "two");
      put(downloads("02.flac"), "own");
      await run();
      expect(note()).toMatchObject({ state: "held", copied: 1 });
      rmSync(downloads("02.flac"));
      await run();
      expect(note()).toMatchObject({ state: "safe", copied: 2 });
      put(music("03.flac"), "three");
      await run();
      expect(note()).toMatchObject({ state: "safe", copied: 1 });
    });

    test("a CD being ripped holds the music, though every file is in Downloads", async () => {
      put(music("01.flac"), "one");
      expect(await run()).toBeUndefined();
      ripper.isRipping = true;
      expect(await run()).toContain("A CD is still being ripped");
      expect(note()).toMatchObject({ state: "held", reason: "ripping", files: [] });
      ripper.isRipping = false;
      expect(await run()).toBeUndefined();
      expect(note()).toMatchObject({ state: "safe", settled: true });
    });

    test("a rip that begins during the copy holds the music", async () => {
      put(music("01.flac"), "one");
      ripper.beforeCopy = () => {
        ripper.isRipping = true;
        ripper.tools = { ps: 'case "$*" in *etimes*) echo -5;; *) echo 123;; esac' };
      };
      expect(await run()).toContain("A CD is still being ripped");
    });

    test("a file that comes or changes during the copy isn't called saved", async () => {
      put(music("01.flac"), "one");
      put(music("02.flac"), "two");
      ripper.tools = { cmp: `/usr/bin/cmp "$@"; said=$?; echo more >> "${music("01.flac")}"; echo new > "${music("03.flac")}"; exit $said` };
      expect(await run()).toBeDefined();
      expect(note()?.files).toContain("01.flac");
      expect(note()?.files).toContain("03.flac");
    });

    test.each([
      ["an error", () => new Response("OCI runtime exec failed")],
      ["half a list", () => new Response("3 1.0 1.0 01.flac\0")],
      ["no ps in the ripper", undefined],
    ] as const)("a look at the ripper that doesn't answer holds the music, also after a good copy: %s", async (_what, look) => {
      put(music("01.flac"), "one");
      ripper.beforeCopy = () => {
        if (look) ripper.look = look;
        else ripper.tools = { ps: "exit 127" };
      };
      expect(await run()).toBeDefined();
      expect(filesIn(downloads())).toEqual({ "01.flac": "one" });
      expect(note()).toMatchObject({ state: "held", reason: "unknown" });
      expect(note()).not.toContainAnyKeys(["files", "identity"]);
    });

    test("a copy that is cut short leaves no note that says safe", async () => {
      put(music("01.flac"), "one");
      expect(await run(copyMusic)).toBeUndefined();
      put(music("02.flac"), "two");
      let during: MusicResult | undefined;
      ripper.beforeCopy = () => {
        during = note();
      };
      await run(copyMusic);
      // What a server that lost its power here would find
      expect(during).toMatchObject({ container: "ripper-1", state: "held" });
      expect(during?.settled).toBeUndefined();
    });

    test.each([
      ["changed", () => writeFileSync(downloads("01.flac"), "eno")],
      ["deleted", () => rmSync(downloads("01.flac"))],
    ])("a file that was copied earlier and is %s in Downloads while others are copied isn't called saved", async (_what, change) => {
      put(music("01.flac"), "one");
      await run();
      put(music("02.flac"), "two");
      ripper.beforeCopy = change;
      expect(await run()).toBeDefined();
      expect(note()).toMatchObject({ state: "held", reason: "unknown", files: ["01.flac"] });
      expect(note()?.saved.map(([name]) => name)).toEqual(["02.flac"]);
      expect(filesIn(music())).toEqual({ "01.flac": "one", "02.flac": "two" });
    });

    test.each([
      ["copied", "emptied", ""],
      ["copied", "replaced by another of the same length", "eno"],
      ["found the same", "emptied", ""],
      ["found the same", "replaced by another of the same length", "eno"],
    ])("a file that was %s and is then %s in Downloads, while the next one is worked on, isn't called saved", async (how, _what, text) => {
      const names = ["01.flac", "02.flac"];
      for (const name of names) put(music(name), "one");
      if (how === "found the same") for (const name of names) put(downloads(name), "one");
      // The first file that is through when the ripper starts on the next one
      const changeFirst = `for file in "${downloads()}"/*.flac; do if [ -e "$file" ] && [ "$(basename "$file")" != "$(basename "$3")" ] && [ ! -e "${dir}/changed" ]; then printf "${text}" > "$file"; echo "$file" > "${dir}/changed"; fi; done`;
      ripper.tools =
        how === "copied"
          ? { cp: `${changeFirst}; /bin/cp "$@"` }
          : { cmp: `if [ -e "${dir}/one" ]; then ${changeFirst}; fi; touch "${dir}/one"; /usr/bin/cmp "$@"` };
      expect(await run()).toBeDefined();
      const changed = readFileSync(join(dir, "changed"), "utf-8").trim().slice(downloads().length + 1);
      expect(note()).toMatchObject({ state: "held", reason: "unknown", files: [changed] });
      // Nor by the next check, which leaves both files as they are
      ripper.tools = {};
      expect(await run()).toContain("Downloads has a different file");
      expect(note()).toMatchObject({ state: "held", reason: "differs", files: [changed] });
      expect(filesIn(downloads())).toEqual({ "01.flac": "one", "02.flac": "one", [changed]: text });
      expect(filesIn(music())).toEqual({ "01.flac": "one", "02.flac": "one" });
    });

    test("a file of the first 200 that is changed in Downloads when the next ones start isn't called saved", async () => {
      for (let track = 0; track < 201; track++) put(music(`${track}.flac`), "one");
      let changed = "";
      ripper.beforeCopy = () => {
        if (copies.length !== 2) return;
        changed = copies[0][0].slice(2);
        writeFileSync(downloads(changed), "eno");
      };
      expect(await run()).toBeDefined();
      expect(copies.map((files) => files.length)).toEqual([200, 1]);
      expect(note()).toMatchObject({ state: "held", reason: "unknown", files: [changed] });
      expect(readFileSync(downloads(changed), "utf-8")).toBe("eno");
      expect(readFileSync(music(changed), "utf-8")).toBe("one");
    }, 30000);

    test.each([
      ["alone", "unknown", {}],
      ["beside a different file", "differs", { "02.flac": "own" }],
    ])("a file that is changed in Downloads right while it is compared isn't called saved, %s", async (_what, reason, own) => {
      put(music("01.flac"), "one");
      for (const [name, text] of Object.entries(own)) {
        put(music(name), "two");
        put(downloads(name), text);
      }
      ripper.tools = { cmp: `/usr/bin/cmp "$@"; said=$?; case "$3" in */01.flac) printf eno > "$3";; esac; exit $said` };
      expect(await run()).toBeDefined();
      expect(note()).toMatchObject({ state: "held", reason, saved: [] });
      expect(note()?.files?.sort()).toEqual(["01.flac", ...Object.keys(own)]);
      expect(filesIn(downloads())).toEqual({ "01.flac": "eno", ...own });
    });

    test("a copy is remembered as HexOS sees it in Downloads, whatever its name", async () => {
      const names = ["Bob's \"Best\" $1/01 - One.flac", "back\\slash \\n.flac", "Ünï – 日本/曲 ♪.flac", " 12 3 4.5 .flac"];
      for (const name of names) put(music(name), name);
      put(downloads(names[1]), names[1]);
      fs.utimesSync(downloads(names[1]), 0.25, 0.25);
      expect(await run()).toBeUndefined();
      const looks = names.map((name) => {
        const file = fs.lstatSync(downloads(name), { bigint: true });
        return [name, `${file.size} ${file.ino} ${file.mtimeNs} ${file.ctimeNs}`];
      });
      expect(Object.fromEntries(note()?.saved.map(([name, , inDownloads]) => [name, inDownloads]) ?? [])).toEqual(Object.fromEntries(looks));
    });

    test.each([
      ["running", keepMusic],
      ["exited", copyMusic],
    ] as const)("a check that Docker doesn't answer leaves no note that says safe, for a ripper that is %s", async (state, hook) => {
      ripper.state = state;
      put(music("01.flac"), "one");
      expect(await run(hook)).toBeUndefined();
      expect(note()).toMatchObject({ state: "safe" });
      ripper.isSilent = true;
      expect(await run(hook)).toBeDefined();
      expect(whenAsked).toMatchObject({ state: "held" });
      expect(note()).toMatchObject({ container: "ripper-1", state: "held", reason: "unknown" });
      expect(note()?.settled).toBeUndefined();
      // What was proved before is still known, so the next check is quick
      ripper.isSilent = false;
      ripper.state = "running";
      expect(await run()).toBeUndefined();
      expect(note()).toMatchObject({ state: "safe" });
    });

    test("the note repeats the mark HexOS gave this check, from its start, and a run without one leaves none", async () => {
      put(music("01.flac"), "one");
      let during: MusicResult | undefined;
      ripper.beforeCopy = () => {
        during = note();
      };
      await run(keepMusic, "first");
      expect(during).toMatchObject({ state: "held", mark: "first" });
      expect(note()).toMatchObject({ state: "safe", mark: "first" });
      ripper.isRipping = true;
      await run(keepMusic, "second");
      expect(note()).toMatchObject({ state: "held", mark: "second" });
      ripper.isRipping = false;
      await run(copyMusic);
      expect(note()).toMatchObject({ state: "safe" });
      expect(note()?.mark).toBeUndefined();
    });

    test("a large library that was copied before is not compared again", async () => {
      for (let track = 0; track < 450; track++) put(music("A", `${track}.flac`), `${track}`);
      expect(await run()).toBeUndefined();
      expect(copies.map((files) => files.length)).toEqual([200, 200, 50]);
      copies = [];
      expect(await run()).toBeUndefined();
      expect(copies).toEqual([]);
      expect(note()).toMatchObject({ state: "safe", settled: true, copied: 0 });
    }, 30000);

    test.each<[string, () => void, Record<string, string> | undefined]>([
      ["moved", () => fs.renameSync(downloads("01.flac"), join(dir, "moved.flac")), { "01.flac": "one", "02.flac": "two" }],
      ["deleted", () => rmSync(downloads("01.flac")), { "01.flac": "one", "02.flac": "two" }],
      ["changed in the container", () => writeFileSync(music("01.flac"), "eno"), undefined],
      [
        "replaced by another of the same size and time",
        () => {
          const { atime, mtime } = fs.statSync(downloads("01.flac"));
          writeFileSync(join(dir, "other.flac"), "eno");
          fs.utimesSync(join(dir, "other.flac"), atime, mtime);
          fs.renameSync(join(dir, "other.flac"), downloads("01.flac"));
        },
        undefined,
      ],
    ])("a file that was %s since is compared again, and no other", async (_what, change, then) => {
      put(music("01.flac"), "one");
      put(music("02.flac"), "two");
      await run();
      copies = [];
      change();
      const error = await run();
      expect(copies).toEqual([["./01.flac"]]);
      if (then) expect(filesIn(downloads())).toEqual(then);
      else expect(error).toContain("Downloads has a different file");
    });

    test("a later rip into the old folder is copied too", async () => {
      put(music("01.flac"), "one");
      await run();
      put(music("B", "01.flac"), "later");
      expect(await run()).toBeUndefined();
      expect(filesIn(downloads())).toEqual({ "01.flac": "one", "B/01.flac": "later" });
    });

    test("what another container's note says is compared again", async () => {
      put(music("01.flac"), "one");
      await run();
      writeFileSync(join(dir, "config", MUSIC_RESULT), JSON.stringify({ ...note(), container: "older" }));
      copies = [];
      expect(await run()).toBeUndefined();
      expect(copies).toEqual([["./01.flac"]]);
    });

    test.each(Object.keys(NOTES))("the note HexOS reads is the one in the shared file: %s", async (name) => {
      const { state, isRipping = false, files, note: expected } = NOTES[name];
      Object.assign(ripper, { state, isRipping, tools: full });
      mkdirSync(music());
      if (state === "running") {
        const listed = Object.entries(files).map(([file, { size, modified, changed }]) => `${size} ${modified} ${changed} ${file}\0`);
        ripper.look = () => new Response(`${listed.join("")}${isRipping ? "hexos-abcde-runs\0" : ""}done\0`);
      }
      for (const [file, { size, modified }] of state === "exited" ? Object.entries(files) : []) {
        put(music(file), "x".repeat(size));
        fs.utimesSync(music(file), Number(modified), Number(modified));
      }
      const link = spyOn(fsPromises, "link").mockRejectedValue(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
      await run(keepMusic, "mark").finally(() => link.mockRestore());
      const written = { ...note(), since: 0, at: 0 } as MusicResult;
      written.files?.sort();
      expect(written).toEqual(expected);
    });

    describe.each([
      ["running", keepMusic],
      ["exited", copyMusic],
    ] as const)("files with no copy, for a ripper that is %s", (state, hook) => {
      const track = "A/01.flac";
      const held = async () => {
        await run(hook);
        const { files, identity, reason } = note() ?? {};
        expect({ files, reason }).toEqual({ files: [track], reason: "differs" });
        expect(identity).toMatch(/^[0-9a-f]{16}$/);
        return identity;
      };
      beforeEach(() => {
        ripper.state = state;
        put(music(track), "one");
        fs.utimesSync(music(track), 1790000000, 1790000000);
        put(music("A/02.flac"), "two");
        put(downloads(track), "the owner's");
      });

      test.each<[string, () => void]>([
        ["another size", () => (writeFileSync(music(track), "longer"), fs.utimesSync(music(track), 1790000000, 1790000000))],
        ["the same size and another time", () => (writeFileSync(music(track), "eno"), fs.utimesSync(music(track), 1790086400, 1790086400))],
      ])("keep their identity until one changes: %s", async (_what, change) => {
        const first = await held();
        expect(await held()).toBe(first!);
        // A track with a true copy has no part in it
        put(music("A/03.flac"), "three");
        expect(await held()).toBe(first!);
        change();
        const changed = readFileSync(music(track), "utf-8");
        expect(await held()).not.toBe(first!);
        expect(filesIn(downloads())).toEqual({ "A/01.flac": "the owner's", "A/02.flac": "two", "A/03.flac": "three" });
        expect(filesIn(music())).toEqual({ "A/01.flac": changed, "A/02.flac": "two", "A/03.flac": "three" });
      });
    });

    test("a file that changes during the copy has the identity of the last look at it", async () => {
      put(music("01.flac"), "one");
      put(downloads("01.flac"), "own");
      ripper.beforeCopy = () => writeFileSync(music("01.flac"), "longer");
      await run();
      const { identity } = note()!;
      expect(identity).toMatch(/^[0-9a-f]{16}$/);
      ripper.beforeCopy = undefined;
      await run();
      expect(note()?.identity).toBe(identity!);
    });

    describe("with a ripper that has exited", () => {
      const long = `${"A long album name ".repeat(9)}/${"é".repeat(60)}.flac`;
      const files = { "A/01.flac": "one", "A/02.flac": "x".repeat(200_000), [long]: "long", "empty.flac": "" };
      beforeEach(() => {
        ripper.state = "exited";
        for (const [name, text] of Object.entries(files)) put(music(name), text);
      });

      test("the files are read through Docker and saved byte for byte", async () => {
        expect(await run(copyMusic)).toBeUndefined();
        expect(filesIn(downloads())).toEqual(files);
        expect(note()).toMatchObject({ container: "ripper-1", state: "safe", copied: 4, settled: true });
        expect(
          note()
            ?.saved.map(([name]) => name)
            .sort(),
        ).toEqual(Object.keys(files).sort());
      });

      test("a different file in Downloads stays, the rest are copied, and it is named", async () => {
        put(downloads("A/01.flac"), "own");
        put(downloads("A/02.flac"), files["A/02.flac"]);
        expect(await run()).toContain("rename that one: A/01.flac.");
        expect(note()).toMatchObject({ state: "held", reason: "differs", files: ["A/01.flac"], copied: 2 });
        expect(filesIn(downloads())).toEqual({ ...files, "A/01.flac": "own" });
      });

      test("a file in Downloads that only starts the same is a different one", async () => {
        put(downloads("A/01.flac"), "one and more");
        await run();
        expect(note()).toMatchObject({ state: "held", reason: "differs", files: ["A/01.flac"] });
      });

      test("a read that takes too long says that time ran out, and names no files, since it didn't see them all", async () => {
        ripper.archive = () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        };
        await run();
        expect(note()).toMatchObject({ state: "held", reason: "time" });
        expect(note()?.files).toBeUndefined();
      });

      test("a read that is cut short leaves no half file and isn't called saved", async () => {
        const whole = new Uint8Array(Bun.spawnSync(["tar", "--format=pax", "-C", join(dir, "container"), "-cf", "-", "music/A/02.flac"]).stdout);
        ripper.archive = () => new Response(whole.slice(0, 100_000));
        await run();
        expect(note()).toMatchObject({ state: "held", reason: "unknown" });
        expect(note()?.files).toBeUndefined();
        expect(filesIn(downloads())).toEqual({});
      });

      test("a full Downloads is named as the reason, with every file that isn't there", async () => {
        const link = spyOn(fsPromises, "link").mockRejectedValue(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
        await run().finally(() => link.mockRestore());
        expect(note()).toMatchObject({ state: "held", reason: "full" });
        expect(note()?.files?.sort()).toEqual(Object.keys(files).sort());
        expect(filesIn(downloads())).toEqual({});
      });

      test.each([
        ["emptied", "", 0],
        ["changed at the same length", "eno", 0],
        ["emptied while HexOS reads it back", "", 1],
      ])("a new copy that is %s before it is proved isn't called saved", async (_what, text, reads) => {
        rmSync(music(), { recursive: true });
        put(music("01.flac"), "one");
        const real = fsPromises.link;
        const realOpen = fsPromises.open;
        let change = () => {};
        const link = spyOn(fsPromises, "link").mockImplementation(async (from, to) => {
          await real(from, to);
          change = () => writeFileSync(downloads("01.flac"), text);
          if (reads === 0) change();
        });
        const open = spyOn(fsPromises, "open").mockImplementation(async (...args) => {
          const handle = await realOpen(...args);
          const read = handle.read.bind(handle) as (...given: unknown[]) => Promise<unknown>;
          handle.read = (async (...given: unknown[]) => {
            const answer = await read(...given);
            change();
            return answer;
          }) as never;
          return handle;
        });
        await run(copyMusic).finally(() => {
          link.mockRestore();
          open.mockRestore();
        });
        expect(note()).toMatchObject({ state: "held", files: ["01.flac"], saved: [] });
        expect(filesIn(downloads())).toEqual({ "01.flac": text });
      });

      test("a file that grows after the first look at it isn't called saved", async () => {
        rmSync(music(), { recursive: true });
        put(music("01.flac"), "one");
        put(downloads("01.flac"), "one");
        const real = fsPromises.lstat;
        let looked = false;
        const lstat = spyOn(fsPromises, "lstat").mockImplementation((async (path: string, options: never) => {
          const answer = await real(path, options);
          if (path === downloads("01.flac") && !looked) {
            looked = true;
            writeFileSync(path, "one-plus");
          }
          return answer;
        }) as never);
        await run(copyMusic).finally(() => lstat.mockRestore());
        expect(looked).toBe(true);
        expect(note()).toMatchObject({ state: "held", reason: "differs", files: ["01.flac"], saved: [] });
        expect(filesIn(downloads())).toEqual({ "01.flac": "one-plus" });
      });

      test("a second name for a file comes without its contents, so it isn't called saved", async () => {
        fs.linkSync(music("A/01.flac"), music("A/03.flac"));
        await run();
        expect(note()).toMatchObject({ state: "held" });
        expect(note()?.files).toHaveLength(1);
      });

      test.each([
        ["alone", "unknown", {}],
        ["beside a different file", "differs", { "02.flac": "own" }],
      ])("a file that is changed in Downloads while Docker still sends it isn't called saved, %s", async (_what, reason, own) => {
        rmSync(music(), { recursive: true });
        put(music("01.flac"), files["A/02.flac"]);
        put(downloads("01.flac"), files["A/02.flac"]);
        for (const [name, text] of Object.entries(own)) {
          put(music(name), "two");
          put(downloads(name), text);
        }
        const whole = new Uint8Array(Bun.spawnSync(["tar", "--format=pax", "-C", join(dir, "container"), "-cf", "-", "music"]).stdout);
        const other = `y${files["A/02.flac"].slice(1)}`;
        ripper.archive = () =>
          new Response(
            new ReadableStream({
              async start(stream) {
                stream.enqueue(whole.slice(0, 100_000));
                await Bun.sleep(100);
                writeFileSync(downloads("01.flac"), other);
                stream.enqueue(whole.slice(100_000));
                stream.close();
              },
            }),
          );
        await run(copyMusic);
        expect(note()).toMatchObject({ state: "held", reason, saved: [] });
        expect(note()?.files?.sort()).toEqual(["01.flac", ...Object.keys(own)]);
        expect(filesIn(downloads())).toEqual({ "01.flac": other, ...own });
        expect(readFileSync(music("01.flac"), "utf-8")).toBe(files["A/02.flac"]);
      });

      test("no music folder means nothing to copy", async () => {
        rmSync(music(), { recursive: true });
        await run();
        expect(note()).toMatchObject({ state: "safe", copied: 0 });
        // The same answer from Docker, for a container that is gone
        ripper.isRemoved = true;
        await run();
        expect(note()).toMatchObject({ state: "held", reason: "unknown" });
      });

      test("a file name that leaves the folder is refused", async () => {
        const header = Buffer.alloc(1024);
        header.write("music/../../out.flac", 0);
        header.write("00000000000", 124);
        header.write("0", 156);
        ripper.archive = () => new Response(header);
        await run();
        expect(note()).toMatchObject({ state: "held", reason: "unknown" });
      });

      test("a tar stream is read right however it is cut into chunks", async () => {
        const bytes = new Uint8Array(Bun.spawnSync(["tar", "--format=pax", "-C", join(dir, "container"), "-cf", "-", "music"]).stdout);
        const inSevens = async function* () {
          for (let at = 0; at < bytes.length; at += 7) yield bytes.subarray(at, at + 7);
        };
        const seen: Record<string, string> = {};
        for await (const file of tarFiles(inSevens())) {
          let text = "";
          for await (const chunk of file.data()) text += Buffer.from(chunk).toString();
          seen[file.name.slice("music/".length)] = text;
        }
        expect(seen).toEqual(files);
      });
    });

    test("the long copy has an hour, shows its progress and never restarts the app", async () => {
      const hook = script.hooks.find((candidate: { id: string }) => candidate.id === "copy-music");
      expect(hook).toMatchObject({ entrypoint: "copyMusic", script: "arm/configure.ts", timeout: 3600, rerun: "converge", surfaces: ["card"] });
      expect(hook.events).toBeUndefined();
      expect(MUSIC_COPY_LONG_MS).toBeLessThan(hook.timeout * 1000);
      expect(MUSIC_COPY_LONG_MS).toBeGreaterThan(50 * 60 * 1000);
      // The context here has no restartApp, so a call to it would fail the run
      for (const name of ["01.flac", "02.flac", "03.flac", "04.flac"]) put(music(name), name);
      put(downloads("01.flac"), "01.flac");
      expect(await run(copyMusic)).toBeUndefined();
      expect(progress).toEqual([25, 50, 75, 100]);
    });
  });
});

// MakeMKV 1.18.4's debug log on a server with two Pioneer BDR-S11 on firmware 1.53 and a VM's
// emulated drive (2026-11-18). With a disc in a Pioneer the scan hung after "SDF auto".
const DEBUG_LOG = [
  "Debug log started at Wed Nov 18 09:41:44 2026 , written by MakeMKV v1.18.4 linux(x64-release)",
  "001003:0020 DEBUG: Code 0 at KG]XmhY0,A.yRLL3a@B-s>:29393631",
  "No  SDF v0a6: PIONEER_BD-RW___BDR-S11_1.53_NEDL010153WL",
  "SDF auto v0a6: PIONEER_BD-RW___BDR-S11_1.53_NEDL010153WL",
  "No  SDF v0a6: PIONEER_BD-RW___BDR-S11_1.53_NCDL003599WL",
  "SDF id v0a6: PIONEER_BD-RW___BDR-S11_1.53_NCDL003599WL",
  "No  SDF v0a6: QEMU_QEMU_DVD-ROM_2.5+",
  "",
].join("\n");

describe("drives MakeMKV has no LibreDrive data for", () => {
  test("each is named once, from the debug log", () => {
    expect(drivesWithoutSdf(DEBUG_LOG)).toEqual(["PIONEER_BD-RW___BDR-S11_1.53_NEDL010153WL", "PIONEER_BD-RW___BDR-S11_1.53_NCDL003599WL", "QEMU_QEMU_DVD-ROM_2.5+"]);
    expect(drivesWithoutSdf("SDF v0a6: SOME_DRIVE\n")).toEqual([]);
  });

  test("they go in sdf_Stop beside MakeMKV's key, and a second run changes nothing", () => {
    const once = withSdfStop('app_Key = "T-key"\n', ["DRIVE_A", "DRIVE_B"]);
    expect(once).toBe('app_Key = "T-key"\nsdf_Stop = "DRIVE_A DRIVE_B"\n');
    expect(withSdfStop(once, ["DRIVE_B"])).toBe(once);
    expect(withSdfStop(once, ["DRIVE_C"])).toBe('app_Key = "T-key"\nsdf_Stop = "DRIVE_A DRIVE_B DRIVE_C"\n');
    expect(withSdfStop("", [])).toBe("");
    expect(withSdfStop("", ["DRIVE_A"])).toBe('sdf_Stop = "DRIVE_A"\n');
  });
});

describe("Automatic Ripping Machine's script", () => {
  test("a busy drive leaves the disc listener free to start another drive", () => {
    const dir = mkdtempSync(join(tmpdir(), "arm-disc-events-"));
    try {
      writeFileSync(join(dir, "events"), "sr0\nsda\nsr1partition\nsr10\n");
      // sr0 can only finish after sr10 has started. An unexpected device also appears in the output.
      writeFileSync(join(dir, "worker"), [
        "#!/bin/bash",
        'case "$1" in',
        '  sr0) read -r -t 5 <&4 || { echo "still waiting"; exit 1; } ;;',
        '  sr10) echo ready >&4 ;;',
        "esac",
        'echo "$1"',
      ].join("\n"), { mode: 0o700 });
      const listener: string = script.app_values.services.ripper.command.at(-1);
      const run = Bun.spawnSync(["bash", "-ec", [
        "mkfifo barrier",
        "exec 4<>barrier",
        listener
          .replace("/run/hexos-arm-disc-events", "events")
          .replace("/opt/arm/scripts/docker/docker_arm_wrapper.sh", "./worker"),
        "wait",
      ].join("\n")], { cwd: dir });
      expect(run.exitCode).toBe(0);
      expect(run.stdout.toString().trim().split("\n").sort()).toEqual(["sr0", "sr10"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the udev rule reaches the container with udev's own $$, so the event passes the drive name", () => {
    const rule: string = script.app_values.services.ripper.command[4];
    // Compose halves the catalog's doubled $, and udev turns $$ into the $1 the shell reads %k from
    expect(rule).toContain("/bin/sh -c 'echo $$1 > /run/hexos-arm-disc-events' hexos-disc-event %k");
    const sent = composeForTrueNAS({ services: { ripper: { command: [rule] } } }) as { services: { ripper: { command: string[] } } };
    expect(sent.services.ripper.command[0].replace(/\$\$/g, "$")).toBe(rule);
  });

  test("the ripper alone is privileged, and the script says it wants the optical drives", () => {
    expect(script.requirements.optical_drives).toBe(true);
    expect(script.app_values.services.ripper.privileged).toBe(true);
    expect(script.app_values.services.dashboard.privileged).toBeUndefined();
    expect(composeScriptProblems(script, { processed: false })).toEqual([]);
  });

  test("without that requirement, the same script is refused", () => {
    const { optical_drives: _asked, ...requirements } = script.requirements;
    expect(composeScriptProblems({ ...script, requirements }, { processed: false }).join(" ")).toContain("privileged is refused");
  });

  test("rips land in ARM's own folder in Downloads, which Radarr and Sonarr each make and link to", () => {
    expect(script.app_values.services.ripper.volumes).toContain("$LOCATION(Downloads)/arm:/home/arm/media");
    for (const name of ["radarr", "sonarr"]) {
      const manager = read(`${name}.json`);
      expect(manager.requirements.shared_folders).toContain("$LOCATION(Downloads)/arm");
      expect(manager.ensure_directories_exists).toContainEqual({ path: "$LOCATION(Downloads)/arm" });
      expect(manager.hooks.find((hook: { id: string }) => hook.id === "connect-arm")).toMatchObject({ kind: "connect", script: "arm/connect_manager.ts", entrypoint: name });
    }
  });

  test("it is a download client of the Media library collection", () => {
    const download = read("_collections/media-management.json").groups.find((group: { id: string }) => group.id === "download");
    expect(download.options.map((option: { app: string }) => option.app)).toContain("ripping-machine");
  });

  test("the hook's copy of the after-rip script is the file beside it", () => {
    expect(AFTER_RIP_PY).toBe(readFileSync(new URL("../arm/after_rip.py", import.meta.url), "utf-8"));
  });
});

// The ripper's image changes the owner of every file under /opt/arm when a new container starts. On a
// busy hard-drive pool that took 12 minutes in a 2026-11-30 report, past any health check compose
// could wait for inside TrueNAS's 20-minute limit on a compose start.
describe("a slow first start on hard drives", () => {
  const MINUTE = 60 * 1000;
  const clock = () => {
    let at = 0;
    return { now: () => at, ctx: { sleep: async (ms: number) => void (at += ms) } };
  };

  test("the install's compose start waits for no service's health", () => {
    expect(healthGatedServices(script.app_values)).toEqual([]);
    expect(script.app_values.services.dashboard.depends_on.ripper.condition).toBe("service_started");
  });

  test("the setup step waits for a ripper that answers 15 minutes in", async () => {
    const { now, ctx } = clock();
    const url = await untilRipperAnswers(ctx, async () => (now() >= 15 * MINUTE ? "http://ripper:8080" : undefined), now);
    expect(url).toBe("http://ripper:8080");
  });

  test("a ripper that never answers still fails the step, after 20 minutes", async () => {
    const { now, ctx } = clock();
    const url = await untilRipperAnswers(ctx, async () => undefined, now);
    expect(url).toBeUndefined();
    expect(now()).toBeGreaterThanOrEqual(RIPPER_START_WAIT_MS);
    expect(now()).toBeLessThan(RIPPER_START_WAIT_MS + MINUTE);
  });

  /** `drives` is what each check of drives and rips gives, and the last one stands for every later check. A `dir` of the test's own is kept for its next run. */
  type ArmServer = { startMs?: number; drives?: Array<string | Error>; armYaml?: string; newDrive?: string; dir?: string };
  /**
   * Runs the setup step against a ripper that answers `startMs` (15 minutes) after each new container is made.
   * `setupComplete` answers the ripper's own setup-complete request; the dashboard refuses every connection.
   */
  const runConfigure = async (setupComplete: () => Response, copySaid?: string | null, server: ArmServer = {}) => {
    const dir = server.dir ?? mkdtempSync(join(tmpdir(), "arm-configure-"));
    mkdirSync(join(dir, "config"), { recursive: true });
    mkdirSync(join(dir, "makemkv"), { recursive: true });
    if (!existsSync(join(dir, "config", "arm.yaml"))) writeFileSync(join(dir, "config", "arm.yaml"), server.armYaml ?? 'SKIP_TRANSCODE: false\nRIPMETHOD: "backup"\nOMDB_API_KEY: ""\n');
    writeFileSync(join(dir, "config", "abcde.conf"), ABCDE_CONF);
    mkdirSync(join(dir, "arm", "completed", "music"), { recursive: true });
    writeFileSync(join(dir, "arm", "completed", "music", "01.flac"), "a track");
    const chown = spyOn(fs, "chownSync").mockImplementation(() => undefined);
    setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const began = Date.now();
    const startMs = server.startMs ?? 15 * MINUTE;
    let readyAt = began + startMs;
    let restarts = 0;
    let checks = 0;
    const reached: string[] = [];
    const setupRequests: string[] = [];
    const order: string[] = [];
    let copying = false;
    let command: string[] = [];
    let looking = false;
    const respond = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://dashboard:8888")) throw new Error("connection refused");
      if (url.endsWith("/api/v1/system/info")) {
        if (Date.now() < readyAt) throw new Error("connection refused");
        return Response.json({});
      }
      if (url.endsWith("/setup/complete")) {
        setupRequests.push(url);
        return setupComplete();
      }
      if (url.endsWith("/exec")) {
        command = JSON.parse(String(init?.body)).Cmd;
        copying = command[2] === copyMusicCommand()[2];
        looking = command[2] === lookCommand()[2];
        if (copying) order.push("music copied");
        return Response.json({ Id: "exec-1" });
      }
      if (url.includes("/containers/json")) return Response.json([]);
      if (url.endsWith("/start") && looking) return new Response(`7 1.0 1.0 01.flac\0${copySaid === "ripping" ? "hexos-abcde-runs\0" : ""}done\0`);
      if (url.endsWith("/start") && copying) {
        const file = statSync(join(dir, "arm", "completed", "music", "01.flac"), { bigint: true });
        const time = (ns: bigint) => `${ns / 1_000_000_000n}.${String(ns % 1_000_000_000n).padStart(9, "0")}0`;
        return new Response(copySaid ?? `hexos-music-new ${file.size} ${file.ino} ${time(file.mtimeNs)} ${time(file.ctimeNs)} ./01.flac\r\n`);
      }
      if (url.endsWith("/start") && Bun.deepEquals(command, checkDrivesCommand())) {
        const said = server.drives?.[Math.min(checks++, server.drives.length - 1)] ?? "hexos-drives-checked\r\n";
        if (said instanceof Error) throw said;
        return new Response(said);
      }
      // MakeMKV's scan finds the new drive only in a container that has its device file
      if (url.endsWith("/start") && command[2].startsWith("cat ") && server.newDrive && restarts > 0) return new Response(`No  SDF v0a6: ${server.newDrive}\n`);
      if (url.endsWith("/notifications/channels")) return Response.json([]);
      return new Response("");
    }) as unknown as typeof fetch);
    const ctx = {
      baseUrl: "http://dashboard:8888",
      inputs: {},
      mounts: [
        { hostPath: "/mnt/pool/ripping-machine/config", containerPath: "/etc/arm/config", localPath: join(dir, "config") },
        { hostPath: "/mnt/pool/ripping-machine/makemkv", containerPath: "/home/arm/.MakeMKV", localPath: join(dir, "makemkv") },
        { hostPath: "/mnt/pool/Downloads/arm", containerPath: "/home/arm/media", localPath: join(dir, "arm") },
      ],
      registerCheckpoints: async () => undefined,
      emitCheckpoint: async (id: string) => void reached.push(id),
      fail: (message: string): never => {
        throw new Error(message);
      },
      log: () => undefined,
      getAppValues: async () => ({}),
      sleep: async (ms: number) => setSystemTime(new Date(Date.now() + ms)),
      // No `copySaid`: the ripper answered, then stopped before the copy
      appContainers: async () => [{ id: "ripper-1", service: "ripper", state: copySaid === null && reached.includes("start") ? "exited" : "running", addresses: ["10.0.0.9"] }],
      restartApp: async () => {
        restarts++;
        order.push("restarted");
        readyAt = Date.now() + startMs;
      },
    };
    try {
      const error = await configure(ctx as unknown as Parameters<typeof configure>[0]).then(
        () => undefined,
        (failure: Error) => failure.message,
      );
      const saved = (name: string) => readFileSync(join(dir, "config", name), "utf-8");
      const makemkv = join(dir, "makemkv", "settings.conf");
      return { error, tookMs: Date.now() - began, restarts, reached, setupRequests, order, armYaml: saved("arm.yaml"), abcdeConf: saved("abcde.conf"), makemkv: existsSync(makemkv) ? readFileSync(makemkv, "utf-8") : "" };
    } finally {
      respond.mockRestore();
      chown.mockRestore();
      setSystemTime();
      if (!server.dir) rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the setup step waits out the first start of the install and of its own restart", async () => {
    const run = await runConfigure(() => Response.json({ success: true }));
    expect(run.error).toBeUndefined();
    expect(run.restarts).toBe(1);
    expect(run.reached).toEqual(["start", "settings", "drives", "handoff"]);
  });

  test("CDs already ripped are copied out before the setup step's restart, and the next ones go to Downloads", async () => {
    const run = await runConfigure(() => Response.json({ success: true }));
    expect(run.order).toEqual(["music copied", "restarted"]);
    expect(run.abcdeConf).toBe(IN_DOWNLOADS);
  });

  test.each([
    ["the copy failed", "cp: error writing: No space left on device"],
    ["Downloads has a different file", "hexos-music-differs ./01.flac\r\n"],
    ["a CD is being ripped", "ripping"],
    ["the ripper stopped", null],
  ])("music that isn't saved stops the setup step before the restart, and before the settings that ask for one: %s", async (_why, said) => {
    const run = await runConfigure(() => Response.json({ success: true }), said);
    expect(run.error).toContain("HexOS didn't restart the app");
    expect(run.restarts).toBe(0);
    expect(run.armYaml).toContain("SKIP_TRANSCODE: false");
  });

  // An owner plugged in a USB drive after the app had started, and running this step again changed nothing (2026-12-30)
  describe("a disc drive plugged in after the app started", () => {
    const IDLE = "hexos-drives-checked\r\n";
    const UNSEEN = `hexos-drive-unseen\r\n${IDLE}`;
    const RIPPING = `hexos-disc-ripping\r\n${IDLE}`;
    const UNSEEN_RIPPING = `hexos-drive-unseen\r\n${RIPPING}`;
    const run = (server: ArmServer) =>
      runConfigure(() => Response.json({ success: true }), undefined, { armYaml: 'SKIP_TRANSCODE: true\nRIPMETHOD: "mkv"\n', ...server });

    test("gets the app one restart, after the CDs are copied out", async () => {
      const { error, order, reached } = await run({ drives: [UNSEEN] });
      expect(error).toBeUndefined();
      expect(order).toEqual(["music copied", "restarted"]);
      expect(reached).toEqual(["start", "settings", "drives", "handoff"]);
    });

    test("shares its restart with settings that need one", async () => {
      expect(await run({ drives: [UNSEEN], armYaml: "SKIP_TRANSCODE: false\n" })).toMatchObject({ error: undefined, restarts: 1 });
    });

    test("is there for MakeMKV's scan, so it gets the workaround it needs", async () => {
      expect(await run({ drives: [UNSEEN, UNSEEN, IDLE], newDrive: "NEW_DRIVE" })).toMatchObject({ error: undefined, restarts: 2, makemkv: 'sdf_Stop = "NEW_DRIVE"\n' });
    });

    test("waits for a rip in another drive: the rest of the step is done, and the owner is told", async () => {
      const { error, restarts, reached } = await run({ drives: [UNSEEN_RIPPING] });
      expect(restarts).toBe(0);
      expect(reached).toEqual(["start", "settings", "drives", "handoff"]);
      expect(error).toContain("Run this again when the rip is done.");
    });

    test.each([
      ["every drive has its device file", IDLE],
      ["a disc is being ripped and no drive is new", RIPPING],
    ])("no restart when %s", async (_why, drives) => {
      expect(await run({ drives: [drives] })).toMatchObject({ error: undefined, restarts: 0, reached: ["start", "settings", "drives", "handoff"] });
    });

    test.each([
      ["failed, with nothing else to do", [new Error("Docker didn't answer")], undefined],
      ["gave no answer, with nothing else to do", [""], undefined],
      ["stopped halfway", ["hexos-drive-unseen\r\n"], undefined],
      ["failed, with a setting that needs a restart", [new Error("Docker didn't answer")], "SKIP_TRANSCODE: false\n"],
      ["failed right before the restart", [UNSEEN, new Error("Docker didn't answer")], undefined],
    ])("no restart and no success when the check %s", async (_why, drives, armYaml) => {
      const { error, restarts } = await run({ drives, ...(armYaml ? { armYaml } : {}) });
      expect(restarts).toBe(0);
      expect(error).toContain("HexOS couldn't check");
      expect(error).toContain("Run this again.");
    });

    test("waits for a rip that starts right before the restart", async () => {
      const { error, restarts } = await run({ drives: [UNSEEN, RIPPING] });
      expect(restarts).toBe(0);
      expect(error).toContain("Run this again when the rip is done.");
    });

    describe("a restart that waited for a rip is made by the next run, once", () => {
      let dir: string;
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "arm-configure-"));
      });
      afterEach(() => rmSync(dir, { recursive: true, force: true }));
      const laterRuns = async () => {
        expect(await run({ dir })).toMatchObject({ error: undefined, restarts: 1 });
        expect(await run({ dir })).toMatchObject({ error: undefined, restarts: 0 });
      };

      test("for arm.yaml", async () => {
        const { error, restarts, reached } = await run({ dir, drives: [RIPPING], armYaml: "SKIP_TRANSCODE: false\n" });
        expect(restarts).toBe(0);
        expect(reached).toEqual(["start", "settings", "drives", "handoff"]);
        expect(error).toContain("Run this again when the rip is done.");
        await laterRuns();
      });

      test.each([
        ["the check before the scan failed", new Error("Docker didn't answer")],
        ["it was plugged in after the check before the scan", IDLE],
      ])("a drive first seen after MakeMKV's scan keeps the step unfinished until the next run: %s", async (_why, before) => {
        const { error, restarts } = await run({ dir, drives: [before, UNSEEN], armYaml: "SKIP_TRANSCODE: false\n" });
        expect(restarts).toBe(1);
        expect(error).toContain("HexOS couldn't check");
        expect(await run({ dir })).toMatchObject({ error: undefined, restarts: 0 });
      });

      test("for MakeMKV's settings, when the rip began after the first restart", async () => {
        const { error, restarts, makemkv } = await run({ dir, drives: [UNSEEN, UNSEEN, RIPPING], newDrive: "NEW_DRIVE" });
        expect(restarts).toBe(1);
        expect(makemkv).toBe('sdf_Stop = "NEW_DRIVE"\n');
        expect(error).toContain("Run this again when the rip is done.");
        await laterRuns();
      });
    });

    describe("in the ripper", () => {
      let dir: string;
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "arm-drives-"));
        for (const name of ["sys", "dev", "bin"]) mkdirSync(join(dir, name));
        // Looks in a fixed list, so what else this machine runs doesn't matter
        writeFileSync(join(dir, "bin", "pgrep"), '#!/bin/sh\nprintf "%s\\n" "$PROCESSES" | grep -E -- "$2"\n', { mode: 0o700 });
      });
      afterEach(() => rmSync(dir, { recursive: true, force: true }));
      const check = (running = "") => {
        const command = checkDrivesCommand(join(dir, "sys"), join(dir, "dev"));
        // The check's own shell is in the list too, with the whole command as its arguments
        const env = { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, PROCESSES: `${command.join(" ")}\n${running}` };
        return Bun.spawnSync(command, { env }).stdout.toString();
      };

      test("is told from a drive with its device file, a hard drive, and no drive at all", () => {
        expect(check()).toBe("hexos-drives-checked\n");
        for (const name of ["sda", "sr0", "sr1"]) mkdirSync(join(dir, "sys", name));
        writeFileSync(join(dir, "dev", "sr0"), "");
        expect(check()).toBe("hexos-drive-unseen\nhexos-drives-checked\n");
        writeFileSync(join(dir, "dev", "sr1"), "");
        expect(check()).toBe("hexos-drives-checked\n");
      });

      test("isn't called checked when the list of processes can't be read", () => {
        writeFileSync(join(dir, "bin", "pgrep"), "#!/bin/sh\nexit 3\n", { mode: 0o700 });
        expect(check()).toBe("");
      });

      test.each([
        ["a disc's rip", "python3 /opt/arm/arm/ripper/main.py -d sr0", true],
        ["an ISO's import", "makemkvcon --robot --messages=-stdout mkv --minlength=600 iso:/a.iso all /out", true],
        ["an import with mkv as its first argument", "makemkvcon mkv iso:/a.iso all /out", true],
        ["a backup as its first argument", "/usr/bin/makemkvcon backup --decrypt disc:0 /out", true],
        ["MakeMKV's version check", "makemkvcon -r info dev:/dev/null", false],
      ])("a rip is told by its process: %s", (_what, line, ripping) => {
        expect(check(line)).toBe(`${ripping ? "hexos-disc-ripping\n" : ""}hexos-drives-checked\n`);
      });
    });
  });

  // The dashboard starts only after the ripper answers, so it may still refuse connections here
  test("setup is marked done on the ripper itself, while the dashboard is still starting", async () => {
    const run = await runConfigure(() => Response.json({ success: true }));
    expect(run.setupRequests).toEqual(["http://10.0.0.9:8080/api/v1/setup/complete"]);
  });

  test("a ripper that can't record setup yet is asked again", async () => {
    let calls = 0;
    const run = await runConfigure(() =>
      ++calls < 3 ? Response.json({ success: false }, { status: 500 }) : Response.json({ success: true }),
    );
    expect(run.error).toBeUndefined();
    expect(run.setupRequests).toHaveLength(3);
    expect(run.reached).toContain("handoff");
  });

  test("a ripper that never records setup fails the step before the handoff", async () => {
    const run = await runConfigure(() => Response.json({ success: false }, { status: 500 }));
    expect(run.error).toContain("setup wizard");
    expect(run.setupRequests).toHaveLength(10);
    expect(run.reached).not.toContain("handoff");
  });

  test("the setup step's timeout covers a slow start and both restarts of a new drive that needs MakeMKV's workaround", async () => {
    const hook = script.hooks.find((candidate: { id: string }) => candidate.id === "configure-arm");
    const unseen = "hexos-drive-unseen\r\nhexos-drives-checked\r\n";
    const run = await runConfigure(() => Response.json({ success: true }), undefined, { startMs: 19 * MINUTE, drives: [unseen, unseen, "hexos-drives-checked\r\n"], newDrive: "NEW_DRIVE" });
    expect(run).toMatchObject({ error: undefined, restarts: 2 });
    expect(run.tookMs).toBeGreaterThanOrEqual(57 * MINUTE);
    expect(hook.timeout * 1000).toBeGreaterThan(run.tookMs);
    // Three waits for a new ripper, 5 minutes each for the copy of ripped CDs and MakeMKV's scan, and an estimated 5 for the restarts
    expect(hook.timeout * 1000).toBeGreaterThanOrEqual(3 * RIPPER_START_WAIT_MS + 15 * MINUTE);
  });

  test("the dashboard starts only once the ripper answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arm-dashboard-wait-"));
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    let ripper: { stop(closeActiveConnections?: boolean): void } | undefined;
    try {
      writeFileSync(join(dir, "uvicorn"), '#!/bin/sh\necho "$@"\n', { mode: 0o700 });
      const [python, flag, code]: string[] = script.app_values.services.dashboard.command;
      const run = Bun.spawn(
        [python, flag, code.replace("('ripper', 8080)", `('127.0.0.1', ${port})`).replace("time.sleep(5)", "time.sleep(0.1)")],
        { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, stdout: "pipe" },
      );
      await Bun.sleep(500);
      expect(run.exitCode).toBeNull();
      ripper = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
      expect(await run.exited).toBe(0);
      expect((await new Response(run.stdout).text()).trim()).toBe("backend.main:app --host 0.0.0.0 --port 8888");
    } finally {
      ripper?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("manager catalogs keep ARM separate from custom downloader mounts", () => {
  const arm = [{ hostPath: "/mnt/tank/Downloads/arm", containerPath: "/home/arm/media" }];
  for (const name of ["radarr", "sonarr"]) {
    test(`${name} can reach rips when both download paths point at qbittorrent`, () => {
      const mounts = read(`${name}.json`).app_values.storage.additional_storage.map((macro: string) => {
        const match = /^\$MOUNTED_HOST_PATH\((.*), (.*)\)$/.exec(macro)!;
        return { hostPath: match[1].replace("$LOCATION(Downloads)", "/mnt/tank/Downloads"), containerPath: match[2] };
      });
      for (const mount of mounts) {
        if (["/downloads", "/config/Downloads"].includes(mount.containerPath)) mount.hostPath = "/mnt/tank/Downloads/qbittorrent";
      }
      expect(downloadsAs(arm, mounts.filter((mount: { containerPath: string }) => mount.containerPath !== "/arm-rips"))).toBeUndefined();
      expect(downloadsAs(arm, mounts)).toEqual({ arm: "/home/arm/media", manager: "/arm-rips" });
      expect(mounts.filter((mount: { containerPath: string }) => mount.containerPath === "/arm-rips")).toHaveLength(1);
    });
  }
});

describe("ARM download paths cannot be shadowed by other mounts", () => {
  const mount = (path: string, mount_path: string) => ({ type: "host_path", mount_path, host_path_config: { path } });
  const root = mount("/mnt/tank/Downloads/arm", "/arm-rips");
  const safe = (...entries: unknown[]) => unshadowedDownloads({ storage: { additional_storage: entries } }, "/mnt/tank/Downloads/arm", "/arm-rips");
  test("the dedicated path and a matching child refer to the same files", () => {
    expect(safe(root)).toBe(true);
    expect(safe(root, mount("/mnt/tank/Downloads/arm/completed", "/arm-rips/completed"))).toBe(true);
    expect(safe(root, mount("/unrelated", "/arm-rips2"))).toBe(true);
  });
  test("different or unknown exact and child sources are refused", () => {
    expect(safe(mount("/wrong", "/arm-rips"))).toBe(false);
    expect(safe(root, mount("/wrong", "/arm-rips"))).toBe(false);
    expect(safe(root, mount("/wrong", "/arm-rips/completed"))).toBe(false);
    expect(safe(root, mount("/wrong", "/unrelated/../arm-rips/completed"))).toBe(false);
    for (const type of ["ix_volume", "tmpfs", "nfs", "cifs"]) expect(safe(root, { type, mount_path: "/arm-rips/completed" })).toBe(false);
    expect(safe()).toBe(false);
  });
  test("ACL mounts are checked using the effective source", () => {
    expect(safe({ ...root, host_path_config: { path: "/wrong", acl_enable: true, acl: { path: "/mnt/tank/Downloads/arm" } } })).toBe(true);
    expect(safe({ ...root, host_path_config: { path: "/mnt/tank/Downloads/arm", acl_enable: true, acl: { path: "/wrong" } } })).toBe(false);
  });
  test("a deeper safe bind overrides its ancestor, but an intervening wrong bind is refused", () => {
    const values = { storage: { additional_storage: [mount("/mnt/tank/Downloads", "/downloads"), mount("/wrong", "/downloads/arm")] } };
    expect(unshadowedDownloads(values, "/mnt/tank/Downloads/arm", "/downloads/arm")).toBe(false);
    values.storage.additional_storage.push(mount("/mnt/tank/Downloads/arm/completed", "/downloads/arm/completed"));
    expect(unshadowedDownloads(values, "/mnt/tank/Downloads/arm/completed", "/downloads/arm/completed")).toBe(true);
  });
});

describe("an unsafe ARM connection stops before changing the saved link", () => {
  test("a hidden child mount or unreadable live storage cannot pass the folder checkpoint", async () => {
    const root = mkdtempSync(join(tmpdir(), "arm-mapping-"));
    mkdirSync(join(root, "hexos"));
    writeFileSync(join(root, "config.xml"), "<Config><ApiKey>fixture-key</ApiKey></Config>");
    writeFileSync(join(root, "hexos/radarr.json"), "existing-link");
    let restarted = false;
    const checkpoints: string[] = [];
    const ctx = {
      mounts: [{ hostPath: root, localPath: root, containerPath: "/config" }, { hostPath: "/rips", localPath: "/rips", containerPath: "/arm-rips" }],
      baseUrl: "http://unused.invalid",
      getInstalledAppMounts: async () => [{ hostPath: root, localPath: root, containerPath: "/etc/arm/config" }, { hostPath: "/rips", localPath: "/rips", containerPath: "/home/arm/media" }],
      registerCheckpoints: async () => {},
      emitCheckpoint: async (id: string) => { checkpoints.push(id); },
      restartApp: async () => { restarted = true; },
      fail: (message: string): never => { throw new Error(message); },
    };
    try {
      await expect(radarr(ctx as never)).rejects.toThrow("Update HexOS");
      await expect(radarr({ ...ctx, getAppValues: async () => { throw new Error("unavailable"); } } as never)).rejects.toThrow("couldn't read");
      await expect(radarr({ ...ctx, getAppValues: async () => ({ storage: { additional_storage: [
        { type: "host_path", mount_path: "/arm-rips", host_path_config: { path: "/rips" } },
        { type: "tmpfs", mount_path: "/arm-rips/completed" },
      ] } }) } as never)).rejects.toThrow("conflicting folder mapping");
      expect(restarted).toBe(false);
      expect(checkpoints).toEqual([]);
      expect(readFileSync(join(root, "hexos/radarr.json"), "utf8")).toBe("existing-link");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the link to Radarr and Sonarr", () => {
  const arm = [{ hostPath: "/mnt/tank/Downloads/arm", containerPath: "/home/arm/media" }];
  const manager = [
    { hostPath: "/mnt/tank/Applications/radarr/config", containerPath: null },
    { hostPath: "/mnt/tank/Downloads", containerPath: "/downloads" },
    { hostPath: "/mnt/tank/Downloads/qbittorrent", containerPath: "/config/Downloads" },
  ];

  test("a folder is seen through the mount that holds it most closely", () => {
    expect(seenAt("/mnt/tank/Downloads/arm", manager)).toBe("/downloads/arm");
    expect(seenAt("/mnt/tank/Downloads/qbittorrent/done", manager)).toBe("/config/Downloads/done");
    expect(seenAt("/mnt/tank/Downloads2", manager)).toBeUndefined();
  });

  test("the library is named as each sees it only when ARM mounts a folder that holds it", () => {
    const radarr = [...manager, { hostPath: "/mnt/tank/Movies", containerPath: "/movies" }];
    expect(libraryAs("/movies", radarr, [...arm, { hostPath: "/mnt/tank/Movies", containerPath: "/library/movies" }])).toEqual({ arm: "/library/movies", manager: "/movies" });
    expect(libraryAs("/movies/4K", radarr, [...arm, { hostPath: "/mnt/tank/Movies", containerPath: "/library/movies" }])).toEqual({ arm: "/library/movies/4K", manager: "/movies/4K" });
    expect(libraryAs("/movies", radarr, arm)).toBeUndefined();
  });

  test("the link names ARM's folder as ARM and as the manager see it, or nothing when the manager can't", () => {
    expect(downloadsAs(arm, manager)).toEqual({ arm: "/home/arm/media", manager: "/downloads/arm" });
    expect(downloadsAs(arm, [manager[0]])).toBeUndefined();
  });
});

const python = Bun.which("python3");

// What ffprobe 4.4.2, the one in ARM's image, reported for two real UHD rips (2026-11-18). It names
// neither Dolby Vision nor Atmos, which the script reads from the file's bytes instead.
const INTERSTELLAR = [
  { codec_type: "video", codec_name: "hevc", profile: "Main 10", width: 3840, height: 2160, color_transfer: "smpte2084", color_primaries: "bt2020" },
  { codec_type: "audio", codec_name: "dts", profile: "DTS-HD MA", channels: 6, channel_layout: "5.1(side)" },
];
const FALLOUT = [
  { codec_type: "video", codec_name: "hevc", profile: "Main 10", width: 3840, height: 2160, color_transfer: "smpte2084", color_primaries: "bt2020" },
  { codec_type: "audio", codec_name: "truehd", channels: 8, channel_layout: "7.1" },
];
// Fallout season one's episode lengths in minutes, as an episode list gives them
const SEASON = [74, 65, 56, 50, 46, 49, 59, 58].map((runtime, at) => ({ episodeNumber: at + 1, seasonNumber: 1, runtime }));

// The after-rip script runs inside ARM's container, on its Python. A machine with no python3 can't run it.
describe.skipIf(!python)("the after-rip script", () => {
  const file = join(import.meta.dir, "..", "arm", "after_rip.py");
  const ask = (flag: string, asked: unknown) => Bun.spawnSync([python as string, file, flag, JSON.stringify(asked)]).stdout.toString().trim();
  const name = (asked: Record<string, unknown>) => ask("--release-name", asked);
  const decide = (asked: Record<string, unknown>) => JSON.parse(ask("--decide", asked));

  test("release names for a UHD movie, a UHD episode, a Blu-ray and a DVD", () => {
    expect(name({ title: "Interstellar", year: "2014", disctype: "bluray", streams: INTERSTELLAR })).toBe("Interstellar.2014.2160p.UHD.BluRay.REMUX.HDR.HEVC.DTS-HD.MA.5.1-MyOwnMedia");
    expect(name({ title: "Fallout", episode: "S01E01", disctype: "bluray", streams: FALLOUT, dv: true, atmos: true })).toBe(
      "Fallout.S01E01.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.7.1.Atmos-MyOwnMedia",
    );
    const bluray = [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }, { codec_type: "audio", codec_name: "dts", profile: "DTS-HD MA", channels: 6 }];
    const dvd = [{ codec_type: "video", codec_name: "mpeg2video", width: 720, height: 480 }, { codec_type: "audio", codec_name: "ac3", channels: 6 }];
    expect(name({ title: "Big Buck Bunny", year: "2008", disctype: "bluray", streams: bluray })).toBe("Big.Buck.Bunny.2008.1080p.BluRay.REMUX.AVC.DTS-HD.MA.5.1-MyOwnMedia");
    expect(name({ title: "Big Buck Bunny", year: "2008", disctype: "dvd", streams: dvd })).toBe("Big.Buck.Bunny.2008.DVD.REMUX.MPEG-2.DD.5.1-MyOwnMedia");
    expect(name({ title: "Spider-Man: Into the Spider-Verse & Friends", year: "2018", disctype: "bluray", streams: INTERSTELLAR })).toStartWith("Spider.Man.Into.the.Spider.Verse.and.Friends.2018.");
  });

  test("Dolby Vision is read from the Matroska record, and Atmos from TrueHD's sync frames", () => {
    const detect = (bytes: Uint8Array) => {
      const sample = join(mkdtempSync(join(tmpdir(), "arm-bytes-")), "rip.mkv");
      writeFileSync(sample, bytes);
      return JSON.parse(Bun.spawnSync([python as string, file, "--detect", sample]).stdout.toString());
    };
    const sync = (substreams: number, info: number) => {
      const frame = new Uint8Array(32);
      frame.set([0xf8, 0x72, 0x6f, 0xba], 0);
      frame[16] = substreams << 4;
      frame[17] = info;
      return frame;
    };
    const all = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((part) => [...part]));
    expect(detect(all(new Uint8Array([0x41, 0xe7, 0x84, ...new TextEncoder().encode("dvcC")]), sync(4, 0x80), sync(4, 0x80)))).toEqual({ dv: true, atmos: true });
    expect(detect(all(new Uint8Array(64), sync(3, 0x00), sync(3, 0x00)))).toEqual({ dv: false, atmos: false });
  });

  test("a disc's titles are matched to episodes by length, whatever order the disc lists them in", () => {
    // Fallout season one disc one: its titles ran 53:52, 62:36 and 71:33, the reverse of the episodes
    const found = decide({ lengths: [53.87, 62.6, 71.55], episodes: SEASON, discs: ["Fallout Season One Disc 1", "FALLOUT_S1_D1"] });
    expect(found).toMatchObject({ episodes: [3, 2, 1], season: 1, show: "Fallout" });
    expect(decide({ lengths: [71.55, 53.87, 62.6], episodes: SEASON }).episodes).toEqual([1, 3, 2]);
    expect(decide({ discs: ["FALLOUT_S2_D3"] }).season).toBe(2);
  });

  test("when two runs of episodes fit about as well, the disc's own number picks the run", () => {
    // Fallout season one disc two as it ripped (2026-11-20): 57:47, 42:26 and 45:46. Episodes 3 to 5
    // and 4 to 6 both fit by length, and disc two of three-episode discs starts at episode 4.
    // The season's episode lengths as that server's Sonarr gave them
    const season = [75, 66, 57, 49, 45, 61, 61, 62].map((runtime, at) => ({ episodeNumber: at + 1, seasonNumber: 1, runtime }));
    const lengths = [57.78, 42.43, 45.77];
    expect(decide({ lengths, episodes: season }).episodes).toBeNull();
    expect(decide({ lengths, episodes: season, discs: ["Fallout Season One Disc 2"] }).episodes).toEqual([6, 5, 4]);
    expect(decide({ lengths, episodes: season, discs: ["FALLOUT_S1_D2"] }).episodes).toEqual([6, 5, 4]);
    // A disc number that points at neither close run settles nothing
    expect(decide({ lengths, episodes: season, discs: ["Fallout Season One Disc 3"] }).episodes).toBeNull();
    // Disc one still matches on length alone
    expect(decide({ lengths: [53.87, 62.6, 71.55], episodes: season, discs: ["Fallout Season One Disc 1"] }).episodes).toEqual([3, 2, 1]);
  });

  test("titles too alike in length, or unlike any run of episodes, are matched to nothing", () => {
    const alike = [45, 45, 44].map((runtime, at) => ({ episodeNumber: at + 1, runtime }));
    expect(decide({ lengths: [44.1, 44.6, 43.0], episodes: alike }).episodes).toBeNull();
    expect(decide({ lengths: [120, 121], episodes: SEASON }).episodes).toBeNull();
    expect(decide({ lengths: [53.87, 62.6, 71.55], episodes: SEASON.slice(0, 2) }).episodes).toBeNull();
  });

  test("a movie is the lookup result with the disc's own title and the rip's length, or none", () => {
    const candidates = [
      { tmdbId: 1, title: "Interstellar Civil War: Shadows of the Empire", runtime: 97 },
      { tmdbId: 157336, title: "Interstellar", runtime: 169 },
      { tmdbId: 3, title: "Interstellar", runtime: 12 },
    ];
    // ARM's own guess was the first of these; the file's title and length say the second
    expect(decide({ candidates, titles: ["Interstellar", "Interstellar-Civil-War--Shadows-of-the-Empire"], minutes: 168.9 }).movie).toBe(157336);
    expect(decide({ candidates: candidates.slice(0, 1), titles: ["Interstellar"], minutes: 168.9 }).movie).toBeNull();
    expect(decide({ candidates: [{ tmdbId: 9, title: "Twins", runtime: 100 }, { tmdbId: 10, title: "Twins", runtime: 102 }], titles: ["Twins"], minutes: 101 }).movie).toBeNull();
    // One result of that title is taken whatever its length: an extended cut runs long
    expect(decide({ candidates: [{ tmdbId: 120, title: "The Fellowship of the Ring", runtime: 179 }], titles: ["The Fellowship of the Ring"], minutes: 228 }).movie).toBe(120);
  });

  describe("with ARM, Radarr and Sonarr answering", () => {
    let root: string;
    let env: Record<string, string>;
    let server: ReturnType<typeof Bun.serve>;
    let calls: { method: string; path: string; body?: unknown }[];
    let job: Record<string, unknown>;
    let imports: boolean;
    let library: { id: number; tmdbId: number; title: string; path: string }[];

    const run = () => Bun.spawn([python as string, file], { env: { ...process.env, ...env } }).exited;
    const log = () => (existsSync(env.HEXOS_ARM_LOG) ? readFileSync(env.HEXOS_ARM_LOG, "utf-8") : "");
    const rip = (folder: string, files: Record<string, number>) => {
      mkdirSync(join(root, folder), { recursive: true });
      for (const [title, megabytes] of Object.entries(files)) writeFileSync(join(root, folder, title), "x".repeat(megabytes));
      return join(root, folder);
    };

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "arm-after-rip-"));
      calls = [];
      imports = true;
      library = [];
      mkdirSync(join(root, "links"));
      mkdirSync(join(root, "bin"));
      // ffprobe answers from a file beside each video: its length, and the title the disc gave it
      writeFileSync(
        join(root, "bin", "ffprobe"),
        `#!${python}\nimport json, sys\npath = sys.argv[-1]\ntry:\n    meta = json.load(open(path + ".json"))\nexcept OSError:\n    meta = {}\nprint(json.dumps({"streams": meta.get("streams", []), "format": {"duration": str(meta.get("seconds", 0)), "tags": {"title": meta.get("title", "")}}}))\n`,
      );
      chmodSync(join(root, "bin", "ffprobe"), 0o755);
      server = Bun.serve({
        port: 0,
        async fetch(request) {
          const url = new URL(request.url);
          const path = url.pathname.replace("/api/v3", "").replace("/api/v1", "");
          const body = request.method === "POST" ? await request.json() : undefined;
          calls.push({ method: request.method, path: path + url.search, body });
          if (path === "/jobs/7/detail") return Response.json({ job });
          if (request.headers.get("x-api-key") !== "secret") return new Response("no", { status: 401 });
          if (path === "/movie/lookup") return Response.json([{ title: "Interstellar Civil War: Shadows of the Empire", tmdbId: 1, runtime: 97, year: 2017 }, { title: "Interstellar", tmdbId: 157336, runtime: 169, year: 2014 }]);
          if (path === "/movie/lookup/imdb") return Response.json({ title: "Interstellar Civil War: Shadows of the Empire", tmdbId: 1, runtime: 97, year: 2017 });
          if (path === "/movie" && request.method === "GET") return Response.json(url.searchParams.has("tmdbId") ? library.filter((movie) => String(movie.tmdbId) === url.searchParams.get("tmdbId")) : library);
          if (/^\/movie\/\d+$/.test(path)) return Response.json(library.find((movie) => `/movie/${movie.id}` === path) ?? {});
          if (path === "/qualityprofile") return Response.json([{ id: 4, name: "Any" }]);
          if (path === "/movie" || path === "/series") return Response.json({ id: 9, title: path === "/series" ? "Fallout" : "Interstellar" });
          if (path === "/series/lookup") return Response.json([{ title: "Fallout", tvdbId: 416744, year: 2024 }]);
          if (path === "/episode") return Response.json(SEASON);
          if (path === "/command" && request.method === "POST") {
            // The manager moves what it imports out of the folder it was pointed at
            const folder = join(root, (body as { path: string }).path.replace("/downloads/arm/", ""));
            if (imports) for (const entry of readdirSync(folder)) rmSync(join(folder, entry));
            return Response.json({ id: 99, status: "queued" });
          }
          if (path === "/command/99") return Response.json({ id: 99, status: "completed" });
          return new Response("not found", { status: 404 });
        },
      });
      env = {
        ARM_JOB_ID: "7",
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HEXOS_ARM_API: `http://127.0.0.1:${server.port}/api/v1`,
        HEXOS_ARM_LINKS: join(root, "links"),
        HEXOS_ARM_COMPLETED: join(root, "completed"),
        HEXOS_ARM_LOG: join(root, "after-rip.log"),
        HEXOS_ARM_POLL_SECONDS: "0.05",
        HEXOS_ARM_IMPORT_SECONDS: "5",
        HEXOS_ARM_JOB_SECONDS: "5",
      };
    });
    afterEach(() => {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    });

    const link = (name: string, more: Record<string, unknown> = {}) =>
      writeFileSync(join(root, "links", `${name}.json`), JSON.stringify({ url: `http://127.0.0.1:${server.port}`, apiKey: "secret", downloads: { arm: root, manager: "/downloads/arm" }, rootFolder: "/library", ...more }));
    const describeFile = (path: string, meta: Record<string, unknown>) => writeFileSync(`${path}.json`, JSON.stringify(meta));

    test("a movie ARM named wrongly is named by the disc's own title, and Radarr is told to import its folder", async () => {
      const path = rip("completed/movies/Interstellar Civil War (2017)", { "A1_t00.mkv": 50 });
      describeFile(join(path, "A1_t00.mkv"), { title: "Interstellar", seconds: 10134, streams: INTERSTELLAR });
      job = { status: "success", path, title: "Interstellar-Civil-War--Shadows-of-the-Empire", year: "2017", video_type: "movie", imdb_id: "tt5056352", disctype: "bluray" };
      link("radarr");
      imports = false;
      expect(await run()).toBe(0);

      const named = "Interstellar.2014.2160p.UHD.BluRay.REMUX.HDR.HEVC.DTS-HD.MA.5.1-MyOwnMedia";
      expect(readdirSync(join(root, "completed", "movies", named))).toEqual([`${named}.mkv`]);
      expect(calls.find((call) => call.method === "POST" && call.path === "/movie")?.body).toMatchObject({ tmdbId: 157336, rootFolderPath: "/library", monitored: false });
      expect(calls.find((call) => call.path === "/command")?.body).toEqual({ name: "DownloadedMoviesScan", path: `/downloads/arm/completed/movies/${named}`, importMode: "Move" });
      // Radarr kept the copy it had, so the rip is still there under its name
      expect(log()).toContain("Radarr left it in Downloads");
    });

    test("a movie Radarr can't confirm stays where ARM put it", async () => {
      const path = rip("completed/movies/Mystery Disc", { "A1_t00.mkv": 50 });
      describeFile(join(path, "A1_t00.mkv"), { title: "DISC_VOLUME_1", seconds: 6000, streams: INTERSTELLAR });
      job = { status: "success", path, title: "Mystery-Disc", video_type: "movie", disctype: "bluray" };
      link("radarr");
      await run();
      expect(readdirSync(path)).toContain("A1_t00.mkv");
      expect(calls.some((call) => call.path === "/command")).toBe(false);
      expect(log()).toContain("couldn't confirm");
    });

    test("with no Radarr, a movie is still named as a release and left in Downloads", async () => {
      const path = rip("completed/movies/Interstellar (2014)", { "A1_t00.mkv": 50 });
      describeFile(join(path, "A1_t00.mkv"), { title: "Interstellar", seconds: 10134, streams: INTERSTELLAR });
      job = { status: "success", path, title: "Interstellar", year: "2014", video_type: "movie", disctype: "bluray" };
      await run();
      expect(readdirSync(join(root, "completed", "movies"))).toContain("Interstellar.2014.2160p.UHD.BluRay.REMUX.HDR.HEVC.DTS-HD.MA.5.1-MyOwnMedia");
    });

    test("a show's titles lose their duplicates, are named by episode and go to Sonarr", async () => {
      // Fallout season one disc one as it ripped: three episodes in reverse, and four repeats of them
      const lengths: Record<string, [number, number]> = { t00: [3232, 25], t01: [3756, 29], t02: [4293, 33], t03: [4293, 31], t04: [4293, 34], t05: [3232, 25], t06: [3756, 29] };
      const path = rip("completed/tv/Fallout", Object.fromEntries(Object.entries(lengths).map(([title, [, size]]) => [`${title}.mkv`, size])));
      for (const [title, [seconds]] of Object.entries(lengths)) describeFile(join(path, `${title}.mkv`), { title: "Fallout Season One Disc 1", seconds, streams: FALLOUT });
      job = { status: "success", path, title: "Fallout--The-Ghoul-Log", video_type: "series", disctype: "bluray", label: "FALLOUT_S1_D1" };
      link("sonarr");
      imports = false;
      expect(await run()).toBe(0);

      const folder = join(root, "completed", "tv", "Fallout.S01.MyOwnMedia");
      expect(readdirSync(folder).sort()).toEqual(["E01", "E02", "E03"].map((episode) => `Fallout.S01${episode}.2160p.UHD.BluRay.REMUX.HDR.HEVC.TrueHD.7.1-MyOwnMedia.mkv`));
      expect(calls.find((call) => call.path === "/command")?.body).toEqual({ name: "DownloadedEpisodesScan", path: "/downloads/arm/completed/tv/Fallout.S01.MyOwnMedia", importMode: "Move" });
      // The four repeats stay where ARM put them: nothing is deleted
      expect(readdirSync(path).filter((entry) => entry.endsWith(".mkv")).length).toBe(4);
    });

    test("a disc ARM couldn't identify is still a show when it names its season", async () => {
      const lengths: Record<string, number> = { t00: 3232, t01: 3756, t02: 4293 };
      const path = rip("completed/unidentified/Fallout Season One Disc 1 (2025)", Object.fromEntries(Object.keys(lengths).map((title, at) => [`${title}.mkv`, 25 + at])));
      for (const [title, seconds] of Object.entries(lengths)) describeFile(join(path, `${title}.mkv`), { title: "Fallout Season One Disc 1", seconds, streams: FALLOUT });
      job = { status: "success", path, title: "Fallout Season One Disc 1", video_type: "unknown", disctype: "bluray", label: "FALLOUT_S1_D1" };
      link("sonarr");
      expect(await run()).toBe(0);
      expect(calls.find((call) => call.path === "/command")?.body).toMatchObject({ name: "DownloadedEpisodesScan" });
    });

    test("a disc ARM couldn't identify that names no season stays where ARM put it", async () => {
      const path = rip("completed/unidentified/Mystery", { "t00.mkv": 25 });
      job = { status: "success", path, title: "Mystery", video_type: "unknown", disctype: "bluray", label: "DISC_1" };
      link("sonarr");
      await run();
      expect(readdirSync(path)).toContain("t00.mkv");
      expect(log()).toContain("couldn't tell whether it is a movie or a show");
    });

    test("a movie's other titles are filed under the movie as extras, once ARM has a way to the library", async () => {
      const path = rip("completed/movies/Interstellar (2014)", { "A1_t00.mkv": 50, "A1_t01.mkv": 5, "A1_t02.mkv": 4 });
      describeFile(join(path, "A1_t00.mkv"), { title: "Interstellar", seconds: 10134, streams: INTERSTELLAR });
      describeFile(join(path, "A1_t01.mkv"), { title: "Interstellar", seconds: 583, streams: INTERSTELLAR });
      describeFile(join(path, "A1_t02.mkv"), { title: "Interstellar", seconds: 469, streams: INTERSTELLAR });
      job = { status: "success", path, title: "Interstellar", year: "2014", video_type: "movie", disctype: "bluray" };
      mkdirSync(join(root, "library", "Interstellar (2014)"), { recursive: true });
      link("radarr", { library: { arm: join(root, "library"), manager: "/movies" } });
      library = [{ id: 9, tmdbId: 157336, title: "Interstellar", path: "/movies/Interstellar (2014)" }];
      expect(await run()).toBe(0);
      expect(readdirSync(join(root, "library", "Interstellar (2014)", "Featurettes")).sort()).toEqual(["A1_t01.mkv", "A1_t02.mkv"]);
      expect(log()).toContain("Filed 2 extra(s) under /movies/Interstellar (2014)/Featurettes");
    });

    test("with no way to the library, a movie's extras stay in Downloads", async () => {
      const path = rip("completed/movies/Interstellar (2014)", { "A1_t00.mkv": 50, "A1_t01.mkv": 5 });
      describeFile(join(path, "A1_t00.mkv"), { title: "Interstellar", seconds: 10134, streams: INTERSTELLAR });
      describeFile(join(path, "A1_t01.mkv"), { title: "Interstellar", seconds: 583, streams: INTERSTELLAR });
      job = { status: "success", path, title: "Interstellar", year: "2014", video_type: "movie", disctype: "bluray" };
      link("radarr");
      library = [{ id: 9, tmdbId: 157336, title: "Interstellar", path: "/movies/Interstellar (2014)" }];
      await run();
      expect(readdirSync(path).filter((entry) => entry.endsWith(".mkv"))).toEqual(["A1_t01.mkv"]);
    });

    test("a bonus disc's titles go under the movie it names, and never to Radarr as a movie", async () => {
      const path = rip("completed/movies/Inside Interstellar (2015)", { "B1_t00.mkv": 5, "B1_t01.mkv": 4 });
      job = { status: "success", path, title: "Inside 'Interstellar'", year: "2015", video_type: "movie", disctype: "bluray", label: "INTERSTELLAR_BONUS_DISC" };
      mkdirSync(join(root, "library", "Interstellar (2014)"), { recursive: true });
      link("radarr", { library: { arm: join(root, "library"), manager: "/movies" } });
      library = [{ id: 9, tmdbId: 157336, title: "Interstellar", path: "/movies/Interstellar (2014)" }, { id: 10, tmdbId: 2, title: "Inception", path: "/movies/Inception (2010)" }];
      expect(await run()).toBe(0);
      expect(readdirSync(join(root, "library", "Interstellar (2014)", "Featurettes")).sort()).toEqual(["B1_t00.mkv", "B1_t01.mkv"]);
      expect(calls.some((call) => call.path === "/command" || (call.method === "POST" && call.path === "/movie"))).toBe(false);
    });

    test("a bonus disc whose movie isn't in the library yet stays where ARM put it", async () => {
      const path = rip("completed/movies/Inside Interstellar (2015)", { "B1_t00.mkv": 5 });
      job = { status: "success", path, title: "Inside 'Interstellar'", video_type: "movie", disctype: "bluray", label: "INTERSTELLAR_BONUS_DISC" };
      link("radarr", { library: { arm: join(root, "library"), manager: "/movies" } });
      await run();
      expect(readdirSync(path)).toEqual(["B1_t00.mkv"]);
      expect(log()).toContain("Rip or add the movie first");
    });

    test("a show disc's short extras are left out, so its episodes still match", async () => {
      const lengths: Record<string, number> = { t00: 3232, t01: 3756, t02: 4293, t03: 240, t04: 95 };
      const path = rip("completed/tv/Fallout", Object.fromEntries(Object.keys(lengths).map((title, at) => [`${title}.mkv`, 25 + at])));
      for (const [title, seconds] of Object.entries(lengths)) describeFile(join(path, `${title}.mkv`), { title: "Fallout Season One Disc 1", seconds, streams: FALLOUT });
      job = { status: "success", path, title: "Fallout", video_type: "series", disctype: "bluray", label: "FALLOUT_S1_D1" };
      link("sonarr");
      imports = false;
      expect(await run()).toBe(0);
      expect(readdirSync(join(root, "completed", "tv", "Fallout.S01.MyOwnMedia")).length).toBe(3);
      expect(readdirSync(path).filter((entry) => entry.endsWith(".mkv")).sort()).toEqual(["t03.mkv", "t04.mkv"]);
    });

    test("a show with no Sonarr connected stays where ARM put it", async () => {
      const path = rip("completed/tv/Fallout", { "t00.mkv": 25 });
      describeFile(join(path, "t00.mkv"), { title: "Fallout Season One Disc 1", seconds: 3232, streams: FALLOUT });
      job = { status: "success", path, title: "Fallout", video_type: "series", disctype: "bluray" };
      await run();
      expect(readdirSync(path)).toContain("t00.mkv");
      expect(log()).toContain("Sonarr isn't connected");
    });

    test("a job that failed is left alone", async () => {
      const path = rip("completed/movies/Broken", { "A1_t00.mkv": 5 });
      job = { status: "fail", path, title: "Broken", video_type: "movie" };
      await run();
      expect(readdirSync(path)).toContain("A1_t00.mkv");
      expect(calls.length).toBe(1);
    });
  });
});

describe("Automatic Ripping Machine's stop exit codes", () => {
  test("App Folders accepts the ripper's exit 2 after docker stop, and the dashboard needs no entry", () => {
    expect(script.clean_stop_exit_codes).toEqual({ ripper: [2] });
    expect(Object.keys(script.app_values.services).sort()).toEqual(["dashboard", "ripper"]);
  });
});
