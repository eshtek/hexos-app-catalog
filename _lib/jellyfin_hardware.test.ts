import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodingSettings, type Gpu, parseVainfo, run, testEncode } from "../jellyfin/hardware_transcoding";
import type { HookContext } from "./hook_context";

// HexOS gives Jellyfin the GPU, and this turns it on. A wrong setting makes every transcode fail with
// a fatal player error, so these hold what gets saved, and when nothing does.

const NODE = "/dev/dri/renderD128";
const GATEWAY = "172.16.5.1";
const SERVER_PATH = "/System/Configuration";
const NETWORK_PATH = "/System/Configuration/network";
const profiles = (...rows: string[]) => rows.map((row) => `      ${row.replace(" ", "   :\t")}`).join("\n");

/** What a Celeron N5105 reports: low-power encoders only, and no AV1. */
const JASPER_LAKE = `libva info: VA-API version 1.24.0
vainfo: Driver version: Intel iHD driver for Intel(R) Gen Graphics - 26.3.5 (1b5e662)
vainfo: Supported profile and entrypoints
${profiles(
  "VAProfileMPEG2Main VAEntrypointVLD",
  "VAProfileH264High VAEntrypointVLD",
  "VAProfileH264High VAEntrypointEncSliceLP",
  "VAProfileVC1Advanced VAEntrypointVLD",
  "VAProfileVP8Version0_3 VAEntrypointVLD",
  "VAProfileHEVCMain VAEntrypointVLD",
  "VAProfileHEVCMain VAEntrypointEncSliceLP",
  "VAProfileHEVCMain10 VAEntrypointVLD",
  "VAProfileVP9Profile0 VAEntrypointVLD",
  "VAProfileVP9Profile2 VAEntrypointVLD",
)}`;
const TIGER_LAKE = `vainfo: Driver version: Intel iHD driver for Intel(R) Gen Graphics - 26.3.5
${profiles(
  "VAProfileH264High VAEntrypointVLD",
  "VAProfileH264High VAEntrypointEncSlice",
  "VAProfileH264High VAEntrypointEncSliceLP",
  "VAProfileHEVCMain VAEntrypointVLD",
  "VAProfileHEVCMain VAEntrypointEncSlice",
  "VAProfileAV1Profile0 VAEntrypointVLD",
)}`;
const SKYLAKE = `vainfo: Driver version: Intel iHD driver for Intel(R) Gen Graphics - 26.3.5
${profiles("VAProfileH264High VAEntrypointVLD", "VAProfileH264High VAEntrypointEncSlice", "VAProfileHEVCMain VAEntrypointVLD")}`;
const RADEON = `vainfo: Driver version: Mesa Gallium driver 25.1 for AMD Radeon Graphics (radeonsi, renoir)
${profiles("VAProfileH264High VAEntrypointVLD", "VAProfileH264High VAEntrypointEncSlice", "VAProfileHEVCMain10 VAEntrypointVLD")}`;

const gpu = (output: string) => parseVainfo(output, NODE) as Gpu;

describe("the settings for a GPU", () => {
  test("a Celeron N5105 gets VA-API, its low-power encoders, and only the decoders it reports", () => {
    expect(encodingSettings(gpu(JASPER_LAKE))).toEqual({
      HardwareAccelerationType: "vaapi",
      VaapiDevice: NODE,
      QsvDevice: NODE,
      EnableHardwareEncoding: true,
      EnableIntelLowPowerH264HwEncoder: true,
      EnableIntelLowPowerHevcHwEncoder: true,
      HardwareDecodingCodecs: ["h264", "hevc", "mpeg2video", "vc1", "vp8", "vp9"],
      EnableDecodingColorDepth10Hevc: true,
      EnableDecodingColorDepth10Vp9: true,
      EnableTonemapping: true,
    });
  });

  test("a GPU that decodes AV1 gets it, and stays on Quick Sync", () => {
    const settings = encodingSettings(gpu(TIGER_LAKE));
    expect(settings.HardwareDecodingCodecs).toEqual(["h264", "hevc", "av1"]);
    expect(settings.HardwareAccelerationType).toBe("qsv");
  });

  test("a chip with regular encoders doesn't get the low-power ones", () => {
    const settings = encodingSettings(gpu(TIGER_LAKE));
    expect(settings.EnableIntelLowPowerH264HwEncoder).toBe(false);
    expect(settings.EnableIntelLowPowerHevcHwEncoder).toBe(false);
  });

  test("an older Intel chip goes through VA-API, where Quick Sync is leaving Linux", () => {
    expect(encodingSettings(gpu(SKYLAKE)).HardwareAccelerationType).toBe("vaapi");
  });

  test("a 10-bit decoder the GPU doesn't report stays off", () => {
    const settings = encodingSettings(gpu(SKYLAKE));
    expect(settings.EnableDecodingColorDepth10Hevc).toBe(false);
    expect(settings.EnableDecodingColorDepth10Vp9).toBe(false);
  });

  test("an AMD GPU goes through VA-API, with no Intel low-power encoder", () => {
    const settings = encodingSettings(gpu(RADEON));
    expect(settings.HardwareAccelerationType).toBe("vaapi");
    expect(settings.EnableIntelLowPowerH264HwEncoder).toBe(false);
  });

  test("an AMD GPU that decodes AV1 gets the decoder, and still no Quick Sync, which is Intel's", () => {
    const settings = encodingSettings(gpu(`${RADEON}\n${profiles("VAProfileAV1Profile0 VAEntrypointVLD")}`));
    expect(settings.HardwareAccelerationType).toBe("vaapi");
    expect(settings.HardwareDecodingCodecs).toContain("av1");
  });

  test("an NVIDIA card gets NVENC, and the two decoders every card it can run on has", () => {
    const settings = encodingSettings({ kind: "nvidia" });
    expect(settings.HardwareAccelerationType).toBe("nvenc");
    expect(settings.HardwareDecodingCodecs).toEqual(["h264", "hevc"]);
  });

  test("an unknown driver is no GPU to set up", () => {
    expect(parseVainfo("vainfo: Driver version: Something Else 1.0", NODE)).toBeNull();
    expect(parseVainfo("", NODE)).toBeNull();
  });
});

describe("the test encode", () => {
  test("a low-power-only chip tests its low-power encoder at a set bitrate, what failed without HuC", () => {
    const args = testEncode(gpu(JASPER_LAKE)).join(" ");
    expect(args).toContain("-c:v h264_vaapi -low_power 1 -rc_mode VBR -b:v 8M");
    expect(args).toContain(`vaapi=va:${NODE}`);
  });

  test("a Quick Sync chip tests Quick Sync, with no low-power flag it doesn't need", () => {
    const args = testEncode(gpu(TIGER_LAKE)).join(" ");
    expect(args).toContain("-c:v h264_qsv");
    expect(args).not.toContain("-low_power");
  });

  test("an AMD GPU tests VA-API with no low-power flag, and an NVIDIA card tests NVENC", () => {
    expect(testEncode(gpu(RADEON)).join(" ")).toContain("-c:v h264_vaapi -rc_mode VBR");
    expect(testEncode(gpu(RADEON))).not.toContain("-low_power");
    expect(testEncode({ kind: "nvidia" }).join(" ")).toContain("-c:v h264_nvenc");
  });
});

describe("the hook", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Time that only passes when an answer runs into its limit. Resolves to how much passed. */
  let passed = 0;
  const withoutWaiting = async (work: () => Promise<void>): Promise<number> => {
    passed = 0;
    const start = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => start + passed);
    const limit = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => {
        // An answer that came in time leaves nothing to abort
        if (controller.signal.reason === undefined) controller.abort(new DOMException("timed out", "TimeoutError"));
      }, 1);
      controller.signal.addEventListener("abort", () => {
        if (stalled.delete(controller.signal)) passed += ms;
      });
      return controller.signal;
    });
    try {
      await work();
    } finally {
      clock.mockRestore();
      limit.mockRestore();
      stalled.clear();
    }
    return passed;
  };
  const stalled = new Set<AbortSignal>();
  /** A 200 whose body never ends, until the caller gives up on it. */
  const stall = (signal: AbortSignal | null | undefined) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"Hardware'));
          if (!signal) return;
          stalled.add(signal);
          signal.addEventListener("abort", () => controller.error(signal.reason));
        },
      }),
    );

  interface World {
    current?: Record<string, unknown>;
    nvidia?: boolean;
    nodes?: string;
    vainfo?: string;
    encodes?: boolean;
    saveStatus?: number;
    restartNeeded?: boolean;
    prepare?: "absent";
    token?: boolean;
    server?: Record<string, unknown>;
    network?: Record<string, unknown>;
    gateway?: string | null;
    restart?: "refused" | "unreachable";
    /** Jellyfin takes the first save of its encoding settings and refuses the ones after. */
    laterSavesFail?: boolean;
    /** How many times Jellyfin answers 503 for its settings, healthy but still starting. Endless when it never starts. */
    starting?: number;
    /** What Jellyfin answers for its settings while `starting` lasts. Default 503. */
    startingStatus?: number;
    /** Only the encoding settings fail, every time, with this status. */
    encodingStatus?: number;
    /** The encoding settings come as a 200 whose body never ends. */
    encodingStalls?: boolean;
    /** After a restart these settings come as a 200 that is cut short. */
    cutShortAfterRestart?: "encoding" | "all";
    serverStatusAfterRestart?: number;
    startingAfterRestart?: number;
    /** Answers a read after a restart. Undefined leaves it to the rest of this world. */
    readAfterRestart?: (path: string, signal: AbortSignal | null | undefined) => Response | undefined;
    /** Jellyfin takes the restart and never finishes starting after it. */
    neverBack?: boolean;
    /** A run before this one left Jellyfin owing a restart. */
    owed?: boolean;
    /** What `ctx.videoCard()` answers. Absent on a box from before it. */
    card?: { pciSlot: string | null; vendor?: "NVIDIA" | "INTEL" | "AMD"; picked: boolean; recheck?: true } | "unreadable" | null;
    /** Each render node with the PCI device behind it, as the hook reads them for a card. */
    devices?: string;
    /** vainfo's answer per node, for a server with two cards. */
    vainfoByNode?: Record<string, string>;
    /** What started the hook. A run from the app's card is "action". */
    event?: string;
  }

  async function hook(world: World) {
    const dir = mkdtempSync(join(tmpdir(), "hexos-jellyfin-"));
    mkdirSync(join(dir, "data"));
    const db = new Database(join(dir, "data/jellyfin.db"));
    db.run("CREATE TABLE ApiKeys (AccessToken TEXT, DateCreated TEXT)");
    if (world.token !== false) db.run("INSERT INTO ApiKeys VALUES ('key', '2026-01-01')");
    db.close();

    const owedPath = join(dir, ".hexos-restart-owed");
    if (world.owed) writeFileSync(owedPath, "");
    const saved: Array<Record<string, unknown>> = [];
    const posted: Record<string, Record<string, unknown>> = {};
    const calls: string[] = [];
    const commands: string[][] = [];
    let starting = world.starting ?? 0;
    const logs: string[] = [];
    const prepared: unknown[] = [];
    let lastExec: { ok: boolean; output: string } = { ok: false, output: "" };

    const answerExec = (cmd: string[]) => {
      if (cmd[0] === "nvidia-smi") return { ok: world.nvidia === true, output: "" };
      if (cmd[0] === "sh" && cmd[2]?.includes("readlink")) return { ok: world.devices !== undefined, output: world.devices ?? "" };
      if (cmd[0] === "sh") return { ok: world.nodes !== "", output: world.nodes ?? `${NODE}\r\n` };
      if (cmd[0]?.endsWith("vainfo")) {
        const output = world.vainfoByNode?.[cmd.at(-1) ?? ""] ?? world.vainfo;
        return { ok: output !== undefined, output: output ?? "" };
      }
      return { ok: world.encodes !== false, output: "" };
    };

    let slept = 0;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://docker")) {
        const path = new URL(url).pathname;
        if (path.endsWith("/exec")) {
          const { Cmd } = JSON.parse(String(init?.body)) as { Cmd: string[] };
          commands.push(Cmd);
          lastExec = answerExec(Cmd);
          expect(path).toBe("/containers/ix-jellyfin-jellyfin-1/exec");
          return Response.json({ Id: "run" });
        }
        if (path.endsWith("/start")) return new Response(lastExec.output);
        if (path.endsWith("/containers/ix-jellyfin-jellyfin-1/json")) {
          const gateway = world.gateway === undefined ? GATEWAY : world.gateway;
          return Response.json({ NetworkSettings: { Networks: gateway ? { ix: { Gateway: gateway } } : {} } });
        }
        return Response.json({ ExitCode: lastExec.ok ? 0 : 1 });
      }
      expect(new Headers(init?.headers).get("Authorization")).toBe('MediaBrowser Token="key"');
      const path = new URL(url).pathname;
      if (starting > 0) {
        starting -= 1;
        return new Response(null, { status: world.startingStatus ?? 503 });
      }
      if (init?.method === "POST") {
        calls.push(`POST ${path}`);
        if (path === "/System/Restart" && world.restart === "unreachable") throw new Error("connection reset");
        if (path === "/System/Restart" && world.restart === "refused") return new Response(null, { status: 503 });
        if (path === "/System/Restart" && world.startingAfterRestart) starting = world.startingAfterRestart;
        if (path === "/System/Restart" && world.neverBack) starting = Number.POSITIVE_INFINITY;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posted[path] = body;
        if (path.endsWith("/encoding")) {
          saved.push(body);
          return new Response(null, { status: world.laterSavesFail && saved.length > 1 ? 503 : (world.saveStatus ?? 204) });
        }
        return new Response(null, { status: 204 });
      }
      const reading = calls.includes("POST /System/Restart") ? world.readAfterRestart?.(path, init?.signal) : undefined;
      if (reading) return reading;
      if (path.endsWith("/encoding") && world.encodingStalls) return stall(init?.signal);
      const cutShort = calls.includes("POST /System/Restart") ? world.cutShortAfterRestart : undefined;
      if (cutShort === "all" || (cutShort === "encoding" && path.endsWith("/encoding"))) return new Response('{"Hardware');
      if (path === SERVER_PATH && world.serverStatusAfterRestart && calls.includes("POST /System/Restart")) return new Response(null, { status: world.serverStatusAfterRestart });
      if (path.endsWith("/network")) return Response.json(world.network ?? { KnownProxies: [], EnableIPv6: false });
      if (path.endsWith("/encoding") && world.encodingStatus) return new Response(null, { status: world.encodingStatus });
      if (path.endsWith("/encoding")) return Response.json(world.current ?? { HardwareAccelerationType: "none", TonemappingPeak: 100 });
      return Response.json(world.server ?? { RemoteClientBitrateLimit: 0, ServerName: "Mine" });
    }) as typeof fetch;

    const ctx = {
      resourceId: "jellyfin",
      event: world.event ?? "action",
      baseUrl: "http://app",
      mounts: [{ hostPath: "/mnt/pool/jellyfin/config", containerPath: "/config", localPath: dir }],
      log: (message: string) => logs.push(message),
      waitForApp: async () => {
        calls.push("wait");
        return new Response();
      },
      sleep: async (ms: number) => {
        slept += 1;
        passed += ms;
      },
      ...(world.card === undefined ? {} : { videoCard: async () => {
              if (world.card === "unreadable") throw new Error("the picked card can't be read");
              return world.card;
            } }),
      ...(world.prepare === "absent"
        ? {}
        : {
            prepareHardwareVideo: async (options: unknown) => {
              prepared.push(options);
              return { restartNeeded: world.restartNeeded === true };
            },
          }),
    } as unknown as HookContext;

    let failure: unknown;
    await run(ctx).catch((error: unknown) => {
      failure = error;
    });
    return { saved, posted, calls, commands, logs, prepared, failure, slept, owed: existsSync(owedPath) };
  }

  test("a GPU that passes is saved over Jellyfin's other settings", async () => {
    const { saved, failure } = await hook({ vainfo: JASPER_LAKE });
    expect(failure).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ HardwareAccelerationType: "vaapi", TonemappingPeak: 100 });
  });

  test.each(["qsv", "vaapi", "nvenc", "amf"])("an owner's own %s is left alone, and the GPU isn't touched", async (type) => {
    const { saved, commands } = await hook({ current: { HardwareAccelerationType: type }, vainfo: JASPER_LAKE });
    expect(saved).toEqual([]);
    expect(commands).toEqual([]);
  });

  test("a failed test encode saves nothing, because a setting that fails stops every transcode", async () => {
    const { saved, logs } = await hook({ vainfo: JASPER_LAKE, encodes: false });
    expect(saved).toEqual([]);
    expect(logs.join(" ")).toContain("stays on software transcoding");
  });

  test("a failed test asks the platform to ready the firmware, and to run this again after", async () => {
    const { saved, prepared, logs } = await hook({ vainfo: JASPER_LAKE, encodes: false, restartNeeded: true });
    expect(saved).toEqual([]);
    expect(prepared).toEqual([{ rerunHook: "hardware-transcoding" }]);
    expect(logs.join(" ")).toContain("needs a server restart");
  });

  test("a passing test doesn't touch the firmware", async () => {
    expect((await hook({ vainfo: JASPER_LAKE })).prepared).toEqual([]);
  });

  test("a box whose image predates the firmware step stays on software, and doesn't fail", async () => {
    const { saved, failure } = await hook({ vainfo: JASPER_LAKE, encodes: false, prepare: "absent" });
    expect(saved).toEqual([]);
    expect(failure).toBeUndefined();
  });

  test("no GPU saves nothing and runs no encode", async () => {
    const { saved, commands } = await hook({ nodes: "" });
    expect(saved).toEqual([]);
    expect(commands.some((cmd) => cmd[0]?.endsWith("ffmpeg"))).toBe(false);
  });

  test("a GPU vainfo can't read saves nothing", async () => {
    expect((await hook({ vainfo: undefined })).saved).toEqual([]);
  });

  test("an NVIDIA card is found first, and tested", async () => {
    const { saved, commands } = await hook({ nvidia: true });
    expect(saved[0]).toMatchObject({ HardwareAccelerationType: "nvenc" });
    expect(commands.at(-1)?.join(" ")).toContain("h264_nvenc");
  });

  test("the next render node is tried when the first isn't a GPU it can read", async () => {
    const { commands, saved } = await hook({ nodes: `${NODE}\r\n/dev/dri/renderD129\r\n`, vainfo: JASPER_LAKE });
    expect(commands.filter((cmd) => cmd[0]?.endsWith("vainfo"))).toHaveLength(1);
    expect(saved).toHaveLength(1);
  });

  describe("the card HexOS gave Jellyfin", () => {
    const ARC_NODE = "/dev/dri/renderD129";
    const ARC = "0000:03:00.0";
    const IGPU = "0000:00:02.0";
    const TWO_CARDS = {
      nodes: `${NODE}\r\n${ARC_NODE}\r\n`,
      devices: `${NODE} /sys/devices/pci0000:00/${IGPU}\r\n${ARC_NODE} /sys/devices/pci0000:00/0000:00:01.0/${ARC}\r\n`,
      vainfoByNode: { [NODE]: SKYLAKE, [ARC_NODE]: TIGER_LAKE },
    };
    const vainfoNodes = (commands: string[][]) => commands.filter((cmd) => cmd[0]?.endsWith("vainfo")).map((cmd) => cmd.at(-1));

    test("of two Intel cards, the one HexOS gave is set up, not the first render node", async () => {
      const { saved, commands } = await hook({ ...TWO_CARDS, card: { pciSlot: ARC, vendor: "INTEL", picked: false } });
      expect(vainfoNodes(commands)).toEqual([ARC_NODE]);
      expect(saved[0]).toMatchObject({ HardwareAccelerationType: "qsv", QsvDevice: ARC_NODE, VaapiDevice: ARC_NODE });
    });

    test("an Intel card is set up without asking for an NVIDIA one", async () => {
      const { saved, commands } = await hook({ ...TWO_CARDS, nvidia: true, card: { pciSlot: IGPU, vendor: "INTEL", picked: false } });
      expect(commands.some((cmd) => cmd[0] === "nvidia-smi")).toBe(false);
      expect(saved[0]).toMatchObject({ HardwareAccelerationType: "vaapi", VaapiDevice: NODE });
    });

    test("an NVIDIA card is set up without reading the render nodes", async () => {
      const { saved, commands } = await hook({ nvidia: true, card: { pciSlot: "0000:01:00.0", vendor: "NVIDIA", picked: false } });
      expect(saved[0]).toMatchObject({ HardwareAccelerationType: "nvenc" });
      expect(commands.some((cmd) => cmd[0] === "sh")).toBe(false);
    });

    test("an Intel card whose render node can't be told gets the first node that answers, and never NVENC", async () => {
      const { saved } = await hook({ vainfo: JASPER_LAKE, nvidia: true, card: { pciSlot: IGPU, vendor: "INTEL", picked: false } });
      expect(saved[0]).toMatchObject({ HardwareAccelerationType: "vaapi", VaapiDevice: NODE });
    });

    test.each([undefined, null])("a box that names no card (%p) looks for one as before", async (card) => {
      const { saved } = await hook({ nvidia: true, card });
      expect(saved[0]).toMatchObject({ HardwareAccelerationType: "nvenc" });
    });

    test("an install's card never changes an acceleration that is already set", async () => {
      const { saved, commands } = await hook({
        ...TWO_CARDS,
        current: { HardwareAccelerationType: "nvenc" },
        card: { pciSlot: ARC, vendor: "INTEL", picked: false },
      });
      expect(saved).toEqual([]);
      expect(commands).toEqual([]);
    });

    describe("on a reinstall that finds Jellyfin's old settings", () => {
      const install = { event: "onAfterInstall" };

      test("NVENC is replaced when the new install was given an Intel card, since it would fail every transcode", async () => {
        const { saved } = await hook({
          ...TWO_CARDS,
          ...install,
          current: { HardwareAccelerationType: "nvenc" },
          card: { pciSlot: ARC, vendor: "INTEL", picked: false },
        });
        expect(saved[0]).toMatchObject({ HardwareAccelerationType: "qsv", QsvDevice: ARC_NODE });
      });

      test("Quick Sync is replaced when the new install was given an NVIDIA card", async () => {
        const { saved } = await hook({
          ...install,
          nvidia: true,
          current: { HardwareAccelerationType: "qsv", QsvDevice: NODE },
          card: { pciSlot: "0000:01:00.0", vendor: "NVIDIA", picked: false },
        });
        expect(saved[0]).toMatchObject({ HardwareAccelerationType: "nvenc" });
      });

      test("NVENC goes back to software when the Intel card the new install was given fails its test encode", async () => {
        const { saved } = await hook({
          ...TWO_CARDS,
          ...install,
          encodes: false,
          current: { HardwareAccelerationType: "nvenc" },
          card: { pciSlot: ARC, vendor: "INTEL", picked: false },
        });
        expect(saved).toEqual([{ HardwareAccelerationType: "none" }]);
      });

      test("an acceleration the card can run is left alone, device and all", async () => {
        const { saved, commands } = await hook({
          ...TWO_CARDS,
          ...install,
          current: { HardwareAccelerationType: "vaapi", VaapiDevice: NODE },
          card: { pciSlot: ARC, vendor: "INTEL", picked: false },
        });
        expect(saved).toEqual([]);
        expect(commands).toEqual([]);
      });

      test("nothing is replaced on a box that names no card", async () => {
        const { saved } = await hook({ ...install, nvidia: true, current: { HardwareAccelerationType: "qsv" }, card: null });
        expect(saved).toEqual([]);
      });

      test("nothing is replaced on a run from the app's card, where only the owner's pick counts", async () => {
        const { saved } = await hook({
          ...TWO_CARDS,
          current: { HardwareAccelerationType: "nvenc" },
          card: { pciSlot: ARC, vendor: "INTEL", picked: false },
        });
        expect(saved).toEqual([]);
      });
    });

    describe("picked by the owner in HexOS", () => {
      const picked = (pciSlot: string | null, vendor?: "NVIDIA" | "INTEL") => ({ pciSlot, ...(vendor ? { vendor } : {}), picked: true });

      test("Jellyfin moves from NVENC to the Intel card, with that card's own decoders", async () => {
        const { saved } = await hook({
          ...TWO_CARDS,
          current: { HardwareAccelerationType: "nvenc", HardwareDecodingCodecs: ["h264", "hevc"], TonemappingPeak: 100 },
          card: picked(ARC, "INTEL"),
        });
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({
          HardwareAccelerationType: "qsv",
          QsvDevice: ARC_NODE,
          HardwareDecodingCodecs: ["h264", "hevc", "av1"],
          TonemappingPeak: 100,
        });
      });

      test("Jellyfin moves from Quick Sync to the NVIDIA card", async () => {
        const { saved } = await hook({
          nvidia: true,
          current: { HardwareAccelerationType: "qsv", QsvDevice: NODE },
          card: picked("0000:01:00.0", "NVIDIA"),
        });
        expect(saved[0]).toMatchObject({ HardwareAccelerationType: "nvenc" });
      });

      test("Jellyfin moves to the other Intel card", async () => {
        const { saved } = await hook({
          ...TWO_CARDS,
          current: { HardwareAccelerationType: "qsv", QsvDevice: ARC_NODE, VaapiDevice: ARC_NODE },
          card: picked(IGPU, "INTEL"),
        });
        expect(saved[0]).toMatchObject({ HardwareAccelerationType: "vaapi", VaapiDevice: NODE, HardwareDecodingCodecs: ["h264", "hevc"] });
      });

      test("a Jellyfin already on that card is left as it is, with no test encode", async () => {
        const { saved, commands } = await hook({
          ...TWO_CARDS,
          current: { HardwareAccelerationType: "qsv", QsvDevice: ARC_NODE, HardwareDecodingCodecs: ["h264"] },
          card: picked(ARC, "INTEL"),
        });
        expect(saved).toEqual([]);
        expect(commands.some((cmd) => cmd[0]?.endsWith("ffmpeg"))).toBe(false);
      });

      test("a card of another kind that fails its test encode puts Jellyfin on software, since its old card is gone from it", async () => {
        const { saved, failure } = await hook({
          ...TWO_CARDS,
          encodes: false,
          current: { HardwareAccelerationType: "nvenc", TonemappingPeak: 100 },
          card: picked(ARC, "INTEL"),
        });
        expect(saved).toEqual([{ HardwareAccelerationType: "none", TonemappingPeak: 100 }]);
        expect(String(failure)).toContain("on software transcoding until");
      });

      test("an Intel card vainfo can't read puts a Jellyfin on NVENC on software", async () => {
        const { saved } = await hook({
          ...TWO_CARDS,
          vainfoByNode: {},
          current: { HardwareAccelerationType: "nvenc" },
          card: picked(ARC, "INTEL"),
        });
        expect(saved).toEqual([{ HardwareAccelerationType: "none" }]);
      });

      test("an NVIDIA card whose driver doesn't answer puts a Jellyfin on Quick Sync on software", async () => {
        const { saved, commands } = await hook({
          nvidia: false,
          current: { HardwareAccelerationType: "qsv", QsvDevice: NODE },
          card: picked("0000:01:00.0", "NVIDIA"),
        });
        expect(saved).toEqual([{ HardwareAccelerationType: "none", QsvDevice: NODE }]);
        expect(commands.some((cmd) => cmd[0]?.endsWith("ffmpeg"))).toBe(false);
      });

      test("a chip that needs a restart for its firmware leaves Jellyfin on software until then, and runs again after", async () => {
        const { saved, prepared, failure } = await hook({
          ...TWO_CARDS,
          vainfoByNode: { [NODE]: JASPER_LAKE },
          encodes: false,
          restartNeeded: true,
          current: { HardwareAccelerationType: "nvenc" },
          card: picked(IGPU, "INTEL"),
        });
        expect(saved).toEqual([{ HardwareAccelerationType: "none" }]);
        expect(prepared).toEqual([{ rerunHook: "hardware-transcoding" }]);
        expect(String(failure)).toContain("needs a server restart");
      });

      test("another card of the same kind that fails its test encode leaves Jellyfin's settings as they were, since it still has its old card", async () => {
        const { saved, failure } = await hook({
          ...TWO_CARDS,
          encodes: false,
          current: { HardwareAccelerationType: "qsv", QsvDevice: ARC_NODE, VaapiDevice: ARC_NODE },
          card: picked(IGPU, "INTEL"),
        });
        expect(saved).toEqual([]);
        expect(String(failure)).toContain("left as they were");
      });

      test("another card of the same kind that can't be read leaves Jellyfin's settings as they were", async () => {
        const { saved } = await hook({
          ...TWO_CARDS,
          vainfoByNode: {},
          current: { HardwareAccelerationType: "vaapi", VaapiDevice: ARC_NODE },
          card: picked(IGPU, "INTEL"),
        });
        expect(saved).toEqual([]);
      });

      test("a picked card that is gone fails the hook, and no other card is used in its place", async () => {
        const { saved, commands, failure } = await hook({
          nodes: `${ARC_NODE}\r\n`,
          devices: `${ARC_NODE} /sys/devices/pci0000:00/0000:00:01.0/${ARC}\r\n`,
          vainfoByNode: { [ARC_NODE]: TIGER_LAKE },
          current: { HardwareAccelerationType: "vaapi", VaapiDevice: NODE },
          card: picked(IGPU),
        });
        expect(saved).toEqual([]);
        expect(vainfoNodes(commands)).toEqual([]);
        expect(String(failure)).toContain("No GPU Jellyfin can use");
      });

      describe("after a server start that numbered the cards the other way round", () => {
        const AMD = "Driver version: Mesa Gallium driver 26.1.0 for AMD Radeon Graphics (radeonsi)\n VAProfileH264High : VAEntrypointVLD\n VAProfileH264High : VAEntrypointEncSlice\n";
        const SWAPPED = {
          nodes: `${NODE}\r\n${ARC_NODE}\r\n`,
          devices: `${NODE} /sys/devices/pci0000:00/0000:00:01.0/${ARC}\r\n${ARC_NODE} /sys/devices/pci0000:00/${IGPU}\r\n`,
          vainfoByNode: { [NODE]: TIGER_LAKE, [ARC_NODE]: AMD },
        };
        const recheck = { pciSlot: IGPU, vendor: "AMD" as const, picked: true, recheck: true as const };

        test("Jellyfin follows the picked card to its new number", async () => {
          const { saved, calls } = await hook({ ...SWAPPED, current: { HardwareAccelerationType: "vaapi", VaapiDevice: NODE }, card: recheck });
          expect(saved[0]).toMatchObject({ HardwareAccelerationType: "vaapi", VaapiDevice: ARC_NODE });
          expect(calls.slice(-2)).toEqual(["POST /System/Restart", "wait"]);
        });

        test("only the number changes: what the owner set for the card by hand stays", async () => {
          const own = { HardwareAccelerationType: "vaapi", EnableHardwareEncoding: false, EnableTonemapping: false, HardwareDecodingCodecs: ["h264"] };
          const { saved } = await hook({ ...SWAPPED, current: { ...own, VaapiDevice: NODE }, card: recheck });
          expect(saved).toEqual([{ ...own, VaapiDevice: ARC_NODE, QsvDevice: ARC_NODE }]);
        });

        test("VA-API an owner chose for an Intel card that has Quick Sync stays VA-API", async () => {
          const { saved, commands } = await hook({
            ...SWAPPED,
            current: { HardwareAccelerationType: "vaapi", VaapiDevice: ARC_NODE },
            card: { pciSlot: ARC, vendor: "INTEL", picked: true, recheck: true },
          });
          expect(saved).toEqual([{ HardwareAccelerationType: "vaapi", VaapiDevice: NODE, QsvDevice: NODE }]);
          // What is tested is what is saved, not the Quick Sync a new pick of this card would get
          expect(commands.at(-1)).toContain("h264_vaapi");
        });

        test("Quick Sync an owner chose for an Intel card that would get VA-API is tested as Quick Sync", async () => {
          const { saved, commands } = await hook({
            ...SWAPPED,
            vainfoByNode: { ...SWAPPED.vainfoByNode, [NODE]: SKYLAKE },
            current: { HardwareAccelerationType: "qsv", QsvDevice: ARC_NODE },
            card: { pciSlot: ARC, vendor: "INTEL", picked: true, recheck: true },
          });
          expect(saved[0]).toMatchObject({ HardwareAccelerationType: "qsv", QsvDevice: NODE });
          expect(commands.filter((cmd) => cmd.includes("-c:v")).map((cmd) => cmd.includes("h264_qsv"))).toEqual([true]);
        });

        test("a refused restart keeps the new number, since the old one names another card, and stays owed", async () => {
          const { saved, owed, failure } = await hook({
            ...SWAPPED,
            current: { HardwareAccelerationType: "vaapi", VaapiDevice: NODE },
            card: recheck,
            restart: "refused",
          });
          expect(saved).toHaveLength(1);
          expect(saved[0]).toMatchObject({ VaapiDevice: ARC_NODE });
          expect(owed).toBe(true);
          expect(String(failure)).toContain("refused to restart");
        });

        test("Quick Sync on the number the AMD card has now is not taken for the AMD card's own setting", async () => {
          const { saved } = await hook({ ...SWAPPED, current: { HardwareAccelerationType: "qsv", QsvDevice: ARC_NODE }, card: recheck });
          expect(saved[0]).toMatchObject({ HardwareAccelerationType: "vaapi", VaapiDevice: ARC_NODE });
        });

        test("a right number changes nothing, and a remote limit the owner took off stays off", async () => {
          const { calls, failure } = await hook({
            ...SWAPPED,
            current: { HardwareAccelerationType: "vaapi", VaapiDevice: ARC_NODE },
            server: { RemoteClientBitrateLimit: 0 },
            card: recheck,
          });
          expect(failure).toBeUndefined();
          expect(calls).toEqual(["wait"]);
        });

        test("hardware transcoding the owner turned off in Jellyfin stays off", async () => {
          const { saved, calls, failure } = await hook({ ...SWAPPED, current: { HardwareAccelerationType: "none" }, card: recheck });
          expect(failure).toBeUndefined();
          expect(saved).toEqual([]);
          expect(calls).toEqual(["wait"]);
        });

        test("a pick that still waits to be set up is set up, though Jellyfin has no acceleration yet", async () => {
          const { recheck: _, ...waiting } = recheck;
          const { saved } = await hook({ ...SWAPPED, current: { HardwareAccelerationType: "none" }, card: waiting });
          expect(saved[0]).toMatchObject({ HardwareAccelerationType: "vaapi", VaapiDevice: ARC_NODE });
        });
      });

      test("a pick HexOS can't read fails the hook and touches nothing", async () => {
        const { saved, commands, failure } = await hook({ ...TWO_CARDS, card: "unreadable" });
        expect(saved).toEqual([]);
        expect(commands).toEqual([]);
        expect(String(failure)).toContain("can't be read");
      });

      test("with no key to change settings with, the pick fails instead of counting as done", async () => {
        expect(String((await hook({ ...TWO_CARDS, token: false, card: picked(ARC, "INTEL") })).failure)).toContain("no Jellyfin key");
      });

      test("no card puts Jellyfin back on software, since its old setting would fail every transcode", async () => {
        const { saved, commands } = await hook({ current: { HardwareAccelerationType: "nvenc", TonemappingPeak: 100 }, card: picked(null) });
        expect(saved).toEqual([{ HardwareAccelerationType: "none", TonemappingPeak: 100 }]);
        expect(commands).toEqual([]);
      });

      test("no card on a Jellyfin already on software saves nothing", async () => {
        expect((await hook({ card: picked(null) })).saved).toEqual([]);
      });
    });
  });

  test("with no key to change settings with, it stays on software and doesn't fail", async () => {
    const { saved, commands, failure } = await hook({ token: false, vainfo: JASPER_LAKE });
    expect(saved).toEqual([]);
    expect(commands).toEqual([]);
    expect(failure).toBeUndefined();
  });

  test("a card set up with VA-API restarts Jellyfin once, which looks at the card only as it starts", async () => {
    for (const network of [{ KnownProxies: [GATEWAY] }, { KnownProxies: [] }]) {
      const { calls } = await hook({ vainfo: JASPER_LAKE, network });
      expect(calls.filter((call) => call === "POST /System/Restart")).toHaveLength(1);
      expect(calls.slice(-2)).toEqual(["POST /System/Restart", "wait"]);
    }
  });

  test.each(["refused", "unreachable"] as const)("a restart that is %s puts Jellyfin's old card back and fails, so the next run sets the card again", async (restart) => {
    const current = { HardwareAccelerationType: "none", TonemappingPeak: 100 };
    const { saved, failure } = await hook({ vainfo: JASPER_LAKE, current, restart });
    expect(saved.at(-1)).toEqual(current);
    expect(String(failure)).toContain("refused to restart");
  });

  test("a refused restart after a move from NVIDIA leaves software, not NVENC for a card that has gone", async () => {
    const { saved, owed } = await hook({
      devices: `${NODE} /sys/devices/pci0000:00/0000:00:02.0\r\n`,
      vainfo: SKYLAKE,
      current: { HardwareAccelerationType: "nvenc" },
      card: { pciSlot: "0000:00:02.0", vendor: "INTEL", picked: true },
      restart: "refused",
    });
    expect(saved.at(-1)).toEqual({ HardwareAccelerationType: "none" });
    expect(owed).toBe(true);
  });

  test.each([503, 500])("a restart Jellyfin takes but never comes back from (%d) stays owed, and the next run makes it", async (startingStatus) => {
    const network = { KnownProxies: [GATEWAY] };
    const first = await hook({ vainfo: JASPER_LAKE, network, neverBack: true, startingStatus });
    expect(first.calls).toContain("POST /System/Restart");
    expect(String(first.failure)).toContain("didn't finish starting");
    expect(first.owed).toBe(true);
    const next = await hook({ vainfo: JASPER_LAKE, current: first.saved[0], network, owed: first.owed });
    expect(next.calls).toContain("POST /System/Restart");
    expect(next.owed).toBe(false);
  });

  test("encoding settings that keep failing cost no stream limit and no owed restart", async () => {
    const { posted, calls, failure } = await hook({ vainfo: JASPER_LAKE, encodingStatus: 500, owed: true });
    expect(posted[SERVER_PATH]).toBeDefined();
    expect(calls).toContain("POST /System/Restart");
    expect(String(failure)).toContain("didn't finish starting");
  });

  test("encoding settings that never finish coming cost no stream limit and no owed restart, and stay within the hook's time", async () => {
    let result: Awaited<ReturnType<typeof hook>> | undefined;
    const passed = await withoutWaiting(async () => {
      result = await hook({ vainfo: JASPER_LAKE, encodingStalls: true, owed: true });
    });
    expect(result?.posted[SERVER_PATH]).toEqual({ RemoteClientBitrateLimit: 20_000_000, ServerName: "Mine" });
    expect(result?.calls).toContain("POST /System/Restart");
    expect(result?.owed).toBe(false);
    expect(String(result?.failure)).toContain("didn't finish starting");
    const { timeout } = JSON.parse(readFileSync(join(import.meta.dir, "../jellyfin.json"), "utf8")).hooks.find(
      (one: { id: string }) => one.id === "hardware-transcoding",
    );
    expect(passed).toBeGreaterThan(0);
    expect(passed).toBeLessThan((timeout * 1000) / 2);
  });

  test("server settings that fail after the restart don't ask for another one while the encoding settings load", async () => {
    const network = { KnownProxies: [GATEWAY] };
    const first = await hook({ vainfo: JASPER_LAKE, network, serverStatusAfterRestart: 500 });
    expect(first.calls).toContain("POST /System/Restart");
    expect(first.owed).toBe(false);
    const next = await hook({ vainfo: JASPER_LAKE, current: first.saved[0], network, owed: first.owed });
    expect(next.calls).not.toContain("POST /System/Restart");
  });

  test("a slow start and encoding settings that stay unreadable share one ten-minute wait", async () => {
    const { slept, failure, owed } = await hook({
      vainfo: JASPER_LAKE,
      network: { KnownProxies: [GATEWAY] },
      startingAfterRestart: 119,
      cutShortAfterRestart: "encoding",
    });
    // 120 polls and the pause after the restart
    expect(slept).toBeLessThanOrEqual(121);
    expect(String(failure)).toContain("didn't finish starting");
    expect(owed).toBe(false);
  });

  test("encoding settings refused before the server settings load still settle the restart and fail the step", async () => {
    const network = { KnownProxies: [GATEWAY] };
    let serverReads = 0;
    const first = await hook({
      vainfo: JASPER_LAKE,
      network,
      readAfterRestart: (path) => {
        if (path !== SERVER_PATH) return new Response(null, { status: 403 });
        serverReads += 1;
        return serverReads < 3 ? new Response(null, { status: 503 }) : undefined;
      },
    });
    expect(first.calls).toContain("POST /System/Restart");
    expect(String(first.failure)).toContain("didn't load (403)");
    expect(first.owed).toBe(false);
    const next = await hook({ vainfo: JASPER_LAKE, network, encodingStatus: 403, owed: first.owed });
    expect(next.calls).not.toContain("POST /System/Restart");
  });

  test("encoding settings refused once and then handed over settle the restart, and the refusal still fails the step", async () => {
    const network = { KnownProxies: [GATEWAY] };
    let encodingReads = 0;
    const first = await hook({
      vainfo: JASPER_LAKE,
      network,
      readAfterRestart: (path) => {
        if (path === SERVER_PATH) return new Response(null, { status: 503 });
        encodingReads += 1;
        return encodingReads === 1 ? new Response(null, { status: 403 }) : undefined;
      },
    });
    expect(first.calls).toContain("POST /System/Restart");
    expect(String(first.failure)).toContain("didn't load (403)");
    expect(first.owed).toBe(false);
    const next = await hook({ vainfo: JASPER_LAKE, current: first.saved[0], network, owed: first.owed });
    expect(next.calls).not.toContain("POST /System/Restart");
  });

  test("the wait after a restart ends at ten minutes, answers that stall included", async () => {
    let result: Awaited<ReturnType<typeof hook>> | undefined;
    const took = await withoutWaiting(async () => {
      result = await hook({ vainfo: JASPER_LAKE, network: { KnownProxies: [GATEWAY] }, readAfterRestart: (_, signal) => stall(signal) });
    });
    expect(String(result?.failure)).toContain("didn't finish starting");
    expect(result?.owed).toBe(true);
    // With the five seconds before the first question
    expect(took).toBeLessThanOrEqual(605_000);
  });

  test("settings that come after the ten minutes don't count", async () => {
    let result: Awaited<ReturnType<typeof hook>> | undefined;
    await withoutWaiting(async () => {
      result = await hook({
        vainfo: JASPER_LAKE,
        network: { KnownProxies: [GATEWAY] },
        readAfterRestart: () => {
          passed += 600_000;
          return undefined;
        },
      });
    });
    expect(String(result?.failure)).toContain("didn't finish starting");
    expect(result?.owed).toBe(true);
  });

  test("a start that hands over no settings in full leaves the restart owed", async () => {
    const { calls, failure, owed } = await hook({ vainfo: JASPER_LAKE, cutShortAfterRestart: "all" });
    expect(calls).toContain("POST /System/Restart");
    expect(String(failure)).toContain("didn't finish starting");
    expect(owed).toBe(true);
  });

  test.each([
    { what: "cut short after the restart", world: { cutShortAfterRestart: "encoding" } },
    { what: "failing all along", world: { encodingStatus: 500, owed: true } },
  ] as const)("with only the encoding settings $what, the restart is done and the next run makes no other", async ({ world }) => {
    const network = { KnownProxies: [GATEWAY] };
    const first = await hook({ vainfo: JASPER_LAKE, network, ...world });
    expect(first.calls).toContain("POST /System/Restart");
    expect(String(first.failure)).toContain("didn't finish starting");
    expect(first.owed).toBe(false);
    const next = await hook({ vainfo: JASPER_LAKE, network, encodingStatus: 500, owed: first.owed });
    expect(next.calls).not.toContain("POST /System/Restart");
  });

  test.each([401, 403])("a key Jellyfin turns down (%d) fails at once and changes nothing", async (startingStatus) => {
    const result = await hook({ vainfo: JASPER_LAKE, starting: Number.POSITIVE_INFINITY, startingStatus });
    expect(String(result.failure)).toContain(`didn't load (${startingStatus})`);
    expect(result.slept).toBe(0);
    expect(result.calls).toEqual(["wait"]);
  });

  test("a restart still owed when the old settings can't be put back is made by the next run", async () => {
    const first = await hook({ vainfo: JASPER_LAKE, network: { KnownProxies: [GATEWAY] }, restart: "refused", laterSavesFail: true });
    expect(String(first.failure)).toContain("refused to restart");
    expect(first.owed).toBe(true);
    const next = await hook({ vainfo: JASPER_LAKE, current: first.saved[0], network: { KnownProxies: [GATEWAY] }, owed: true });
    expect(next.calls.slice(-2)).toEqual(["POST /System/Restart", "wait"]);
    expect(next.owed).toBe(false);
    expect(next.failure).toBeUndefined();
  });

  describe("remote streams", () => {
    test("a restart refused after the gateway alone was saved is made by the next run", async () => {
      const first = await hook({ nodes: "", restart: "refused" });
      expect(first.posted[NETWORK_PATH]).toBeDefined();
      expect(first.owed).toBe(true);
      const next = await hook({ nodes: "", network: { KnownProxies: [GATEWAY] }, owed: true });
      expect(next.calls).toContain("POST /System/Restart");
      expect(next.owed).toBe(false);
    });

    test("a picked card that can't be set up still gets the limit, and the card's failure is the one told", async () => {
      const { posted, failure } = await hook({ nodes: "", devices: "", card: { pciSlot: "0000:00:02.0", picked: true } });
      expect(posted[SERVER_PATH]).toBeDefined();
      expect(posted[NETWORK_PATH]).toBeDefined();
      expect(String(failure)).toContain("No GPU Jellyfin can use");
    });

    test("a stream from outside is limited to 20 Mbps, and Jellyfin's other settings stay", async () => {
      const { posted } = await hook({ vainfo: JASPER_LAKE });
      expect(posted[SERVER_PATH]).toEqual({ RemoteClientBitrateLimit: 20_000_000, ServerName: "Mine" });
    });

    test("an owner's own limit stays", async () => {
      const { posted } = await hook({ vainfo: JASPER_LAKE, server: { RemoteClientBitrateLimit: 8_000_000 } });
      expect(posted[SERVER_PATH]).toBeUndefined();
    });

    test("the limit is set with no GPU to use, and when the owner chose their own acceleration", async () => {
      expect((await hook({ nodes: "" })).posted[SERVER_PATH]).toBeDefined();
      expect((await hook({ current: { HardwareAccelerationType: "qsv" } })).posted[SERVER_PATH]).toBeDefined();
    });

    test("Docker's gateway is trusted to name the client, or remote access would count as local", async () => {
      const { posted } = await hook({ vainfo: JASPER_LAKE, network: { KnownProxies: ["10.1.1.1"], EnableIPv6: false } });
      expect(posted[NETWORK_PATH]).toEqual({ KnownProxies: ["10.1.1.1", GATEWAY], EnableIPv6: false });
    });

    test("Jellyfin restarts after that, last, and the hook waits for it to come back", async () => {
      const { calls } = await hook({ vainfo: JASPER_LAKE });
      expect(calls.slice(-3)).toEqual([`POST ${NETWORK_PATH}`, "POST /System/Restart", "wait"]);
    });

    test("run again, nothing restarts Jellyfin", async () => {
      const { calls, posted } = await hook({
        vainfo: JASPER_LAKE,
        current: { HardwareAccelerationType: "vaapi", VaapiDevice: NODE },
        network: { KnownProxies: [GATEWAY] },
      });
      expect(calls).not.toContain("POST /System/Restart");
      expect(posted[NETWORK_PATH]).toBeUndefined();
    });

    test("with no gateway to trust, nothing restarts Jellyfin", async () => {
      const { calls } = await hook({ nodes: "", gateway: null });
      expect(calls).not.toContain("POST /System/Restart");
    });
  });

  test("a Jellyfin that is healthy but still starting is waited for, so a pick isn't lost to its restart", async () => {
    const { saved, failure } = await hook({ vainfo: JASPER_LAKE, starting: 3 });
    expect(failure).toBeUndefined();
    expect(saved).toHaveLength(1);
  });

  test("a Jellyfin that never finishes starting fails the step, and nothing is saved", async () => {
    const { calls, failure } = await hook({ vainfo: JASPER_LAKE, starting: Number.POSITIVE_INFINITY });
    expect(String(failure)).toContain("didn't finish starting");
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
  });

  test.each([
    { saveStatus: 400, before: false, owed: false, what: "refused changed nothing, so no restart is owed" },
    { saveStatus: 400, before: true, owed: true, what: "refused leaves a restart owed from before" },
    { saveStatus: 500, before: false, owed: true, what: "that broke off may have been kept, so its restart is owed" },
  ])("a save Jellyfin $what", async ({ saveStatus, before, owed }) => {
    const result = await hook({ vainfo: JASPER_LAKE, network: { KnownProxies: [GATEWAY] }, saveStatus, owed: before, restart: "refused" });
    expect(String(result.failure)).toContain("refused the hardware settings");
    expect(result.calls.includes("POST /System/Restart")).toBe(owed);
    expect(result.owed).toBe(owed);
  });

  test("a save Jellyfin refuses fails the step, so the owner can see it", async () => {
    const { failure } = await hook({ vainfo: JASPER_LAKE, saveStatus: 500 });
    expect(String(failure)).toContain("refused the hardware settings");
  });
});
