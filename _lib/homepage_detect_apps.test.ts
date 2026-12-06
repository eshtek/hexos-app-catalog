import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextMount, HookContext } from "./hook_context";
import { run } from "../homepage/detect_apps";

// Homepage reads exactly one services.yaml, with no merge/include mechanism and no YAML parser
// available in this sandboxed script, so this splices a plain marker-delimited block instead of
// parsing and merging real YAML: everything between two comment sentinels gets replaced each run,
// everything outside them - anything the owner wrote by hand - is never touched.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix)).replace(/\\/g, "/");
  dirs.push(dir);
  return dir;
}

function ctxWith(dir: string, urls: Record<string, string>, authentikToken?: string, inputs: Record<string, unknown> = {}) {
  const certsMount: ContextMount | undefined = authentikToken
    ? (() => {
        const certsDir = tempDir("authentik-certs-");
        writeFileSync(`${certsDir}/hexos_widget_token`, authentikToken);
        return { hostPath: "/mnt/tank/Applications/authentik/certs", containerPath: "/certs", localPath: certsDir };
      })()
    : undefined;
  return {
    mounts: [{ hostPath: "/mnt/tank/Applications/homepage/config", containerPath: "/app/config", localPath: dir }],
    getInstalledAppUrl: async (id: string) => urls[id] ?? null,
    getInstalledAppMounts: async () => (certsMount ? [certsMount] : []),
    getInput: (id: string) => inputs[id],
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
    log: () => {},
  } as unknown as HookContext;
}

const START = '# --- Added by HexOS\'s "Detect installed apps" action';
const END = "# --- end HexOS detected apps ---";

describe("Homepage's Detect installed apps action", () => {
  test("apps are grouped by category, named plainly rather than marked as HexOS's own", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { plex: "http://10.0.0.5:32400", sonarr: "http://10.0.0.5:8989", pihole: "http://10.0.0.5:8081" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('- "Media":');
    expect(content).toContain('- "Networking":');
    expect(content).not.toContain("Detected by HexOS -");
    expect(content.indexOf('"Plex"')).toBeLessThan(content.indexOf('- "Networking":'));
  });

  test("each tile gets a real description of what the app does, not a generic placeholder", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { plex: "http://10.0.0.5:32400", sonarr: "http://10.0.0.5:8989" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('description: "Organizes and streams your media library"');
    expect(content).toContain('description: "Finds and organizes your TV show collection"');
    expect(content).not.toContain('description: "Detected by HexOS"');
  });

  test("Authentik gets a real widget with the token embedded; Sonarr gets a commented template", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { authentik: "http://10.0.0.5:30140", sonarr: "http://10.0.0.5:8989" }, "real-bootstrap-token-xyz"));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");

    const authentikStart = content.indexOf('"Authentik"');
    const sonarrStart = content.indexOf('"Sonarr"');
    const authentikBlock = content.slice(authentikStart, authentikStart < sonarrStart ? sonarrStart : content.length);
    expect(authentikBlock).toContain("widget:");
    expect(authentikBlock).toContain("type: authentik");
    expect(authentikBlock).toContain("real-bootstrap-token-xyz");
    expect(authentikBlock).not.toContain("# widget:");

    const sonarrBlock = content.slice(sonarrStart);
    expect(sonarrBlock).toContain("# widget:");
    expect(sonarrBlock).toContain("#   type: sonarr");
    expect(sonarrBlock).toContain("your-api-key");
  });

  test("Immich gets a commented template, not a real widget, despite having a HexOS-minted key elsewhere", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { immich: "http://10.0.0.5:2283" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain("#   type: immich");
    expect(content).not.toContain("widget:\n          type: immich");
  });

  test("re-run replaces the block cleanly, preserves the owner's own group, no duplication", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { plex: "http://10.0.0.5:32400", sonarr: "http://10.0.0.5:8989" }));
    const first = readFileSync(`${dir}/services.yaml`, "utf-8");
    writeFileSync(`${dir}/services.yaml`, `- "My Own Stuff":\n    - "Router":\n        href: "http://10.0.0.1"\n${first}`);

    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989", radarr: "http://10.0.0.5:7878" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");

    expect(content).toContain('"My Own Stuff"');
    expect(content).toContain('"Router"');
    expect(content).not.toContain('"Plex"');
    expect(content).toContain('"Radarr"');
    expect(content.split(START).length - 1).toBe(1);
    expect(content.split(END).length - 1).toBe(1);
  });

  test("a non-HTTP candidate gets a tile with no siteMonitor", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { minecraft: "http://10.0.0.5:25565" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    const minecraftEntry = content.slice(content.indexOf('"Minecraft"'), content.indexOf('"Minecraft"') + 200);
    expect(minecraftEntry).not.toContain("siteMonitor");
  });

  test("no apps found skips cleanly without creating a file", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, {}));
    const { existsSync } = await import("node:fs");
    expect(existsSync(`${dir}/services.yaml`)).toBe(false);
    expect(existsSync(`${dir}/settings.yaml`)).toBe(false);
  });

  test("lays a category that fills the default max of 4 evenly out as a row of 4", async () => {
    const dir = tempDir("homepage-config-");
    // Networking has exactly 4 candidates, so it fills the default max with no rebalancing needed.
    await run(
      ctxWith(dir, {
        "adguard-home": "http://10.0.0.5:3000",
        "nginx-proxy-manager": "http://10.0.0.5:81",
        pihole: "http://10.0.0.5:8081",
        "unifi-protect-backup": "http://10.0.0.5:8082",
      }),
    );
    const settings = readFileSync(`${dir}/settings.yaml`, "utf-8");
    expect(settings).toContain("layout:");
    expect(settings).toContain('"Networking":');
    expect(settings).toContain("style: row");
    expect(settings).toContain("columns: 4");

    // re-running keeps exactly one of our own lines, not a second copy
    await run(ctxWith(dir, { pihole: "http://10.0.0.5:8081" }));
    const again = readFileSync(`${dir}/settings.yaml`, "utf-8");
    expect(again.split("layout:").length - 1).toBe(1);
  });

  test("drops below the max rather than leave one tile alone on its own row", async () => {
    const dir = tempDir("homepage-config-");
    // 5 Media apps at the default max of 4 would otherwise wrap to a lonely row of 1.
    await run(
      ctxWith(dir, {
        plex: "http://10.0.0.5:32400",
        sonarr: "http://10.0.0.5:8989",
        radarr: "http://10.0.0.5:7878",
        bazarr: "http://10.0.0.5:6767",
        lidarr: "http://10.0.0.5:8686",
      }),
    );
    const settings = readFileSync(`${dir}/settings.yaml`, "utf-8");
    const mediaBlock = settings.slice(settings.indexOf('"Media":'));
    expect(mediaBlock).toContain("columns: 3");
  });

  test("uses the max_columns input as the ceiling that balancing works within", async () => {
    const dir = tempDir("homepage-config-");
    // Networking's 4 candidates would fill a max of 4, but a max of 3 rebalances them to 2 + 2
    // rather than a lonely 3 + 1.
    await run(
      ctxWith(
        dir,
        {
          "adguard-home": "http://10.0.0.5:3000",
          "nginx-proxy-manager": "http://10.0.0.5:81",
          pihole: "http://10.0.0.5:8081",
          "unifi-protect-backup": "http://10.0.0.5:8082",
        },
        undefined,
        { max_columns: 3 },
      ),
    );
    const settings = readFileSync(`${dir}/settings.yaml`, "utf-8");
    expect(settings).toContain("columns: 2");
    expect(settings).not.toContain("columns: 3");
  });

  test("falls back to the default max when max_columns isn't a usable number", async () => {
    const dir = tempDir("homepage-config-");
    await run(
      ctxWith(
        dir,
        {
          plex: "http://10.0.0.5:32400",
          sonarr: "http://10.0.0.5:8989",
          radarr: "http://10.0.0.5:7878",
          bazarr: "http://10.0.0.5:6767",
          lidarr: "http://10.0.0.5:8686",
        },
        undefined,
        { max_columns: "not-a-number" },
      ),
    );
    const settings = readFileSync(`${dir}/settings.yaml`, "utf-8");
    // Same 5-app Media category as the balancing test above: falls back to a max of 4, then
    // balances down to 3 - so seeing 3 here confirms the fallback landed on 4, not some other value.
    const mediaBlock = settings.slice(settings.indexOf('"Media":'));
    expect(mediaBlock).toContain("columns: 3");
  });

  test("leaves the owner's own layout key alone, and doesn't add a second one", async () => {
    const dir = tempDir("homepage-config-");
    writeFileSync(`${dir}/settings.yaml`, "theme: dark\nlayout:\n  Custom:\n    style: row\n");

    await run(ctxWith(dir, { plex: "http://10.0.0.5:32400" }));
    const settings = readFileSync(`${dir}/settings.yaml`, "utf-8");
    expect(settings).toBe("theme: dark\nlayout:\n  Custom:\n    style: row\n");
  });

  test("cleans up its own stale layout block once the owner adds their own", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { plex: "http://10.0.0.5:32400" }));
    const existing = readFileSync(`${dir}/settings.yaml`, "utf-8");
    writeFileSync(`${dir}/settings.yaml`, `theme: dark\n${existing}layout:\n  Custom:\n    style: row\n`);

    await run(ctxWith(dir, { plex: "http://10.0.0.5:32400" }));
    const settings = readFileSync(`${dir}/settings.yaml`, "utf-8");
    expect(settings).toBe("theme: dark\nlayout:\n  Custom:\n    style: row\n");
  });
});
