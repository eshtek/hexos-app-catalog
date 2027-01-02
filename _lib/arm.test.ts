import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AFTER_RIP_PY,
  applySettings,
  configure,
  drivesWithoutSdf,
  movieFileSize,
  OMDB_KEY_ENV,
  omdbKeyFromValues,
  RIPPER_START_WAIT_MS,
  untilRipperAnswers,
  wantedSettings,
  withSdfStop,
} from "../arm/configure";
import { downloadsAs, libraryAs, seenAt, unshadowedDownloads, radarr } from "../arm/connect_manager";
import { composeForTrueNAS, composeScriptProblems } from "./compose";
import { healthGatedServices } from "./compose_health";

const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf-8"));
const script = read("ripping-machine.json");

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

  test("existing installs can choose a size, reopen the choice, cancel, and revert without a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arm-quality-"));
    const folder = join(dir, "hexos");
    // The test does not run as root, so it records who the handoff would be given to
    const owners: number[][] = [];
    const fchown = spyOn(fs, "fchownSync").mockImplementation((_fd, uid, gid) => void owners.push([uid, gid]));
    try {
      mkdirSync(folder);
      writeFileSync(join(folder, "after-rip.sh"), "existing notification");
      writeFileSync(join(folder, "after_rip.py"), "the 1.0.4 handoff");
      writeFileSync(join(dir, "arm.yaml"), ARM_YAML);
      let answer: string | undefined = "smaller";
      const defaults: unknown[] = [];
      const context = {
        mounts: [{ containerPath: "/etc/arm/config", localPath: dir }],
        askForInputs: async (inputs: { question: { default: unknown } }[]) => {
          defaults.push(inputs[0].question.default);
          if (!answer) throw new Error("cancelled");
          return { quality: answer };
        },
      } as unknown as Parameters<typeof movieFileSize>[0];
      expect(script.installation_questions.map((q: { key: string }) => q.key)).toEqual(["omdb_api_key"]);
      expect(script.hooks.find((h: { id: string }) => h.id === "movie-file-size")).toMatchObject({
        events: ["userAction"], surfaces: ["card"], entrypoint: "movieFileSize",
      });
      await movieFileSize(context);
      // The 1.0.4 handoff is replaced whole, and handed to ARM's user
      expect(readFileSync(join(folder, "after_rip.py"), "utf-8")).toBe(AFTER_RIP_PY);
      expect(readdirSync(folder).some(name => name.startsWith(".after-rip-"))).toBe(false);
      expect(owners).toEqual([[568, 568]]);
      // A current handoff ARM could not read, as a restore can leave it, is repaired in place
      chmodSync(join(folder, "after_rip.py"), 0o600);
      await movieFileSize(context);
      expect(statSync(join(folder, "after_rip.py")).mode & 0o777).toBe(0o640);
      expect(owners).toEqual([[568, 568], [568, 568]]);
      answer = undefined;
      await expect(movieFileSize(context)).rejects.toThrow("cancelled");
      answer = "original";
      await movieFileSize(context);
      expect(defaults).toEqual(["original", "smaller", "smaller", "smaller"]);
      const changes = readdirSync(folder).filter(name => name.startsWith("movie-quality-")).sort();
      expect(changes.map(name => name.split("-").at(-1))).toEqual(["smaller", "original"]);
      expect(readFileSync(join(dir, "arm.yaml"), "utf-8")).toBe(ARM_YAML);
    } finally {
      fchown.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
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

  /**
   * Runs the setup step against a ripper that answers 15 minutes after each new container is made.
   * `setupComplete` answers the ripper's own setup-complete request; the dashboard refuses every connection.
   */
  const runConfigure = async (setupComplete: () => Response) => {
    const dir = mkdtempSync(join(tmpdir(), "arm-configure-"));
    mkdirSync(join(dir, "config"));
    mkdirSync(join(dir, "makemkv"));
    writeFileSync(join(dir, "config", "arm.yaml"), 'SKIP_TRANSCODE: false\nRIPMETHOD: "backup"\nOMDB_API_KEY: ""\n');
    const chown = spyOn(fs, "chownSync").mockImplementation(() => undefined);
    const fchown = spyOn(fs, "fchownSync").mockImplementation(() => undefined);
    setSystemTime(new Date("2026-12-10T12:00:00Z"));
    let readyAt = Date.now() + 15 * MINUTE;
    let restarts = 0;
    const reached: string[] = [];
    const setupRequests: string[] = [];
    const respond = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL) => {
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
      if (url.endsWith("/exec")) return Response.json({ Id: "exec-1" });
      if (url.endsWith("/notifications/channels")) return Response.json([]);
      return new Response("");
    }) as unknown as typeof fetch);
    const ctx = {
      baseUrl: "http://dashboard:8888",
      mounts: [
        { hostPath: "/mnt/pool/ripping-machine/config", containerPath: "/etc/arm/config", localPath: join(dir, "config") },
        { hostPath: "/mnt/pool/ripping-machine/makemkv", containerPath: "/home/arm/.MakeMKV", localPath: join(dir, "makemkv") },
      ],
      registerCheckpoints: async () => undefined,
      emitCheckpoint: async (id: string) => void reached.push(id),
      fail: (message: string): never => {
        throw new Error(message);
      },
      getAppValues: async () => ({}),
      sleep: async (ms: number) => setSystemTime(new Date(Date.now() + ms)),
      appContainers: async () => [{ id: "ripper-1", service: "ripper", state: "running", addresses: ["10.0.0.9"] }],
      restartApp: async () => {
        restarts++;
        readyAt = Date.now() + 15 * MINUTE;
      },
    };
    try {
      const error = await configure(ctx as unknown as Parameters<typeof configure>[0]).then(
        () => undefined,
        (failure: Error) => failure.message,
      );
      return { error, restarts, reached, setupRequests };
    } finally {
      respond.mockRestore();
      fchown.mockRestore();
      chown.mockRestore();
      setSystemTime();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the setup step waits out the first start of the install and of its own restart", async () => {
    const run = await runConfigure(() => Response.json({ success: true }));
    expect(run.error).toBeUndefined();
    expect(run.restarts).toBe(1);
    expect(run.reached).toEqual(["start", "settings", "drives", "handoff"]);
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

  test("the setup step's timeout covers the install's wait and the restart's", () => {
    const hook = script.hooks.find((candidate: { id: string }) => candidate.id === "configure-arm");
    // Two waits for a new ripper, MakeMKV's drive scan (up to about 5 minutes), and the requests between
    expect(hook.timeout * 1000).toBeGreaterThanOrEqual(2 * RIPPER_START_WAIT_MS + 5 * MINUTE);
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
        `#!${python}\nimport json, sys\npath = sys.argv[-1]\ntry:\n    meta = json.load(open(${JSON.stringify(join(root, "encoded.json"))} if path.startswith("/proc/self/fd/") else path + ".json"))\nexcept OSError:\n    meta = {}\nprint(json.dumps({"streams": meta.get("streams", []), "format": {"duration": str(meta.get("seconds", 0)), "tags": {"title": meta.get("title", "")}}}))\n`,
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

    test.each([
      ["eligible SDR", "2020-02-01", 1920, "bt709", true],
      ["already ripping", "2019-10-01", 1920, "bt709", false],
      ["after reversal", "2021-05-01", 1920, "bt709", false],
      ["missing start", "", 1920, "bt709", false],
      ["UHD", "2020-02-01", 3840, "bt709", false],
      ["HDR10", "2020-02-01", 1920, "smpte2084", false],
      ["HLG", "2020-02-01", 1920, "arib-std-b67", false],
      ["HDR light level", "2020-02-01", 1920, "unknown", false],
      ["3D profile", "2020-02-01", 1920, "bt709", false],
      ["3D side data", "2020-02-01", 1920, "bt709", false],
      ["3D tag", "2020-02-01", 1920, "bt709", false],
      ["second long title", "2020-02-01", 1920, "bt709", false],
      ["repeated hour", "2026-11-01T01:10:00", 1920, "bt709", false],
    ] as const)("%s respects the job-start choice and keeps the original on failure", async (_case, start, width, transfer, attempted) => {
      const path = rip("completed/movies/Disc", { "main.mkv": 100 });
      // A disc can carry HDR light levels while its transfer reads as unknown
      // A 3D disc's second eye rides inside its one video track, and shows only as one of these marks
      const marks: Record<string, object> = {
        "HDR light level": { side_data_list: [{ side_data_type: "Content light level metadata" }] },
        "3D profile": { profile: "Stereo High" },
        "3D side data": { side_data_list: [{ side_data_type: "Stereo 3D" }] },
        "3D tag": { tags: { stereo_mode: "block_lr" } },
      };
      const stream = { codec_type: "video", codec_name: "h264", width, height: 1080, pix_fmt: "yuv420p", color_transfer: transfer, ...marks[_case] };
      describeFile(join(path, "main.mkv"), { seconds: 7000, streams: [stream] });
      if (_case === "second long title") {
        // A long documentary beside the movie: the larger file may not be the feature
        writeFileSync(join(path, "other.mkv"), "x".repeat(60));
        describeFile(join(path, "other.mkv"), { seconds: 3000, streams: [stream] });
      }
      writeFileSync(join(root, "links", "movie-quality-1577836800000-smaller"), "");
      if (_case === "repeated hour") {
        // The owner went back to Original at the first 1:50 AM. The rip began at the second 1:10 AM,
        // which the job's local start time can't tell from the first.
        env.TZ = "America/Chicago";
        writeFileSync(join(root, "links", `movie-quality-${Date.UTC(2026, 10, 1, 6, 50)}-original`), "");
      } else writeFileSync(join(root, "links", "movie-quality-1609459200000-original"), "");
      const record = join(root, "attempted");
      writeFileSync(join(root, "bin", "ffmpeg"), `#!/bin/sh\ntouch "${record}"\nexit 1\n`, { mode: 0o755 });
      job = { status: "success", path, title: "Example", year: "2020", start_time: start, video_type: "movie", disctype: "bluray" };
      expect(await run()).toBe(0);
      expect(existsSync(record)).toBe(attempted);
      const movies = join(root, "completed", "movies");
      const release = readdirSync(movies).find(name => name.includes(".REMUX."))!;
      expect(readFileSync(join(movies, release, release + ".mkv"), "utf8")).toBe("x".repeat(100));
      expect(readdirSync(movies).some(name => name.startsWith(".encoding-"))).toBe(false);
    });

    test("a stopped handoff releases its partial encode and keeps the original movie", () => {
      const path = rip("completed/movies/Disc", { "main.mkv": 100 });
      const run = Bun.spawnSync([python as string, "-c", [
        "import importlib.util, os, sys",
        "from pathlib import Path",
        "spec = importlib.util.spec_from_file_location('handoff', sys.argv[1])",
        "handoff = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(handoff)",
        "def interrupt(command, **kwargs):",
        "    Path(command[-1]).write_bytes(b'partial')",
        "    os._exit(17)",
        "handoff.subprocess.Popen = interrupt",
        "handoff.smaller_movie({'path': sys.argv[2], 'bytes': 100, 'streams': []}, 'Movie', 2020, 'dvd')",
      ].join("\n"), file, join(path, "main.mkv")], { env: { ...process.env, ...env } });
      expect(run.exitCode).toBe(17);
      expect(readFileSync(join(path, "main.mkv"), "utf8")).toBe("x".repeat(100));
      expect(readdirSync(join(root, "completed", "movies"))).toEqual(["Disc"]);
    });

    // A Mac has no O_TMPFILE, so nothing is encoded there
    test.skipIf(process.platform !== "linux")("an encode that stops growing is ended, and the original movie is handed over", async () => {
      const path = rip("completed/movies/Disc", { "main.mkv": 100 });
      const video = { codec_type: "video", codec_name: "mpeg2video", width: 720, height: 480, pix_fmt: "yuv420p" };
      describeFile(join(path, "main.mkv"), { seconds: 120, streams: [video] });
      writeFileSync(join(root, "links", "movie-quality-1577836800000-smaller"), "");
      const pid = join(root, "pid");
      // Grows for longer than the limit, then hangs
      writeFileSync(join(root, "bin", "ffmpeg"), [
        `#!${python}`, "import os, sys, time",
        `open(${JSON.stringify(pid)}, "w").write(str(os.getpid()))`,
        "out = open(sys.argv[-1], 'ab', buffering=0)",
        "for _ in range(40):", "    out.write(b'y')", "    time.sleep(0.1)",
        "time.sleep(600)",
      ].join("\n"), { mode: 0o755 });
      Object.assign(env, { HEXOS_ARM_STALL_SECONDS: "3", HEXOS_ARM_POLL_SECONDS: "0.1" });
      job = { status: "success", path, title: "Example", start_time: "2020-02-01", video_type: "movie", disctype: "dvd" };
      const started = Date.now();
      expect(await run()).toBe(0);
      expect(Date.now() - started).toBeGreaterThan(6500);
      expect(existsSync(pid)).toBe(true);
      expect(log()).toContain("Kept original quality: the encode stopped making progress");
      expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow();
      const movies = join(root, "completed", "movies");
      const release = readdirSync(movies).find(name => name.includes(".REMUX."))!;
      expect(readFileSync(join(movies, release, release + ".mkv"), "utf8")).toBe("x".repeat(100));
    }, 15_000);

    test.each(["smaller", "grew", "lost-audio", "short-picture", "no-picture-length"] as const)("the handoff verifies a %s encode before using it", async (outcome) => {
      const path = rip("completed/movies/Disc", { "main.mkv": 100 });
      const video = { codec_type: "video", codec_name: "mpeg2video", width: 720, height: 480, pix_fmt: "yuv420p", disposition: { default: 0 } };
      const audio = { codec_type: "audio", codec_name: "ac3", channels: 2, disposition: { default: 1 } };
      describeFile(join(path, "main.mkv"), { seconds: 120, streams: [video, audio] });
      writeFileSync(join(root, "links", "movie-quality-1577836800000-smaller"), "");
      // Matroska keeps each track's own length in a tag: the file's length is only its longest track
      const length = outcome === "short-picture" ? "00:01:30.000000000" : "00:02:00.000000000";
      const picture = { ...video, codec_name: "h264", ...(outcome === "no-picture-length" ? {} : { tags: { DURATION: length } }) };
      const output = { seconds: 120, streams: [picture, ...(outcome === "lost-audio" ? [] : [audio])] };
      writeFileSync(join(root, "bin", "ffmpeg"), [
        `#!${python}`, "import os, sys", "from pathlib import Path", "args = sys.argv[1:]",
        "assert os.stat(args[-1]).st_nlink == 0",
        // MakeMKV's DVD video had no default flag. The pinned Matroska muxer would otherwise invent one.
        "assert args[args.index('-default_mode') + 1] == 'passthrough'",
        "assert args[args.index('-disposition:0') + 1] == '0'",
        "assert args[args.index('-disposition:1') + 1] == 'default'",
        `Path(args[-1]).write_bytes(b'y' * ${outcome === "grew" ? 110 : 50})`,
        `Path(${JSON.stringify(join(root, "encoded.json"))}).write_text(${JSON.stringify(JSON.stringify(output))})`,
      ].join("\n"), { mode: 0o755 });
      job = { status: "success", path, title: "Example", start_time: "2020-02-01", video_type: "movie", disctype: "dvd" };
      expect(await run()).toBe(0);
      const movies = join(root, "completed", "movies");
      const release = readdirSync(movies).find(name => name.endsWith("-MyOwnMedia"))!;
      expect(release.includes(".REMUX.")).toBe(outcome !== "smaller");
      expect(readFileSync(join(movies, release, release + ".mkv"), "utf8")).toBe(outcome === "smaller" ? "y".repeat(50) : "x".repeat(100));
    });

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
