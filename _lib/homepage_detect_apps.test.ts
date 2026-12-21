import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextMount, HookContext } from "./hook_context";
import { exportForOtherServers, run } from "../homepage/detect_apps";

// Homepage reads exactly one services.yaml, with no merge/include mechanism and no YAML parser
// available in this sandboxed script, so this splices a plain marker-delimited block instead of
// parsing and merging real YAML: everything between two comment sentinels gets replaced each run,
// everything outside them - anything the owner wrote by hand - is never touched.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// scanInstalledApps probes each found app's scheme over the network (see resolveScheme in
// homepage/detect_apps.ts) - stubbed here so these tests never make a real request. Defaults to
// "plain http always answers", matching every app in these fixtures unless a test overrides it.
const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix)).replace(/\\/g, "/");
  dirs.push(dir);
  return dir;
}

function ctxWith(
  dir: string,
  urls: Record<string, string>,
  authentikToken?: string,
  inputs: Record<string, unknown> = {},
  resourceId = "homepage",
  host?: string,
  remoteAddresses: Record<string, string[]> = {},
) {
  const certsMount: ContextMount | undefined = authentikToken
    ? (() => {
        const certsDir = tempDir("authentik-certs-");
        writeFileSync(`${certsDir}/hexos_widget_token`, authentikToken);
        return { hostPath: "/mnt/tank/Applications/authentik/certs", containerPath: "/certs", localPath: certsDir };
      })()
    : undefined;
  return {
    resourceId,
    host,
    mounts: [{ hostPath: "/mnt/tank/Applications/homepage/config", containerPath: "/app/config", localPath: dir }],
    getInstalledAppUrl: async (id: string) => urls[id] ?? null,
    getInstalledAppMounts: async () => (certsMount ? [certsMount] : []),
    getInput: (id: string) => inputs[id],
    readRemoteAddresses: async (id: string) => ({ names: remoteAddresses[id] ?? [] }),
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

    await run(ctxWith(dir, { plex: "http://10.0.0.5:32400", sonarr: "http://10.0.0.5:8989", radarr: "http://10.0.0.5:7878" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");

    expect(content).toContain('"My Own Stuff"');
    expect(content).toContain('"Router"');
    expect(content).toContain('"Plex"');
    expect(content).toContain('"Radarr"');
    expect(content.split(START).length - 1).toBe(1);
    expect(content.split(END).length - 1).toBe(1);
  });

  test("an app that goes temporarily unreachable keeps its last-known tile instead of disappearing", async () => {
    // Confirmed against a live instance: stopping an app makes getInstalledAppUrl start answering
    // null for it - indistinguishable here from never having been installed - so a naive re-run
    // would silently drop its tile the moment it happens to be stopped when "Detect installed
    // apps" runs, even though the app itself is still there, just off.
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { scrutiny: "http://10.0.0.5:31054", sonarr: "http://10.0.0.5:8989" }));

    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" })); // scrutiny now stopped
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");

    expect(content).toContain('"Scrutiny"');
    expect(content).toContain('href: "http://10.0.0.5:31054"');
    expect(content).toContain('"Sonarr"');
    expect(content.split(START).length - 1).toBe(1);
    expect(content.split(END).length - 1).toBe(1);
  });

  test("a kept app's tile refreshes to its current URL once it's reachable again", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { scrutiny: "http://10.0.0.5:31054" }));
    await run(ctxWith(dir, {})); // stopped - kept with its old URL
    await run(ctxWith(dir, { scrutiny: "http://10.0.0.5:31099" })); // back up on a different port
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('href: "http://10.0.0.5:31099"');
    expect(content).not.toContain("31054");
  });

  test("a widget the owner uncommented and filled in with their own key survives a re-run", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    const written = readFileSync(`${dir}/services.yaml`, "utf-8");
    const edited = written.replace("        #   key: your-api-key", "        widget:\n          type: sonarr\n          key: MY-REAL-SONARR-KEY");
    writeFileSync(`${dir}/services.yaml`, edited);

    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain("MY-REAL-SONARR-KEY");
    expect(content).not.toContain("your-api-key");
  });

  test("an untouched widget template still refreshes normally - only an edited one is left alone", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:9999" })); // moved to a different port, never touched by hand

    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('href: "http://10.0.0.5:9999"');
    expect(content).not.toContain("8989");
  });

  test("an edited tile keeps winning even after the app's own URL later changes", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    const written = readFileSync(`${dir}/services.yaml`, "utf-8");
    writeFileSync(`${dir}/services.yaml`, written.replace("        #   key: your-api-key", "        widget:\n          key: MY-REAL-SONARR-KEY"));

    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:9999" })); // a later run sees a new port
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain("MY-REAL-SONARR-KEY");
    expect(content).toContain("8989"); // the owner's edit is left exactly as they wrote it, href included
  });

  test("an entry from before the id-end marker existed has nothing to compare against, so it's freshly regenerated", async () => {
    const dir = tempDir("homepage-config-");
    const fullStart = '# --- Added by HexOS\'s "Detect installed apps" action - edits between here and the end marker are overwritten each run ---';
    writeFileSync(
      `${dir}/services.yaml`,
      `${fullStart}\n- "Downloads":\n    # hexos:id=sonarr\n    - "Sonarr":\n        href: "http://10.0.0.5:8989"\n        my-own-custom-line: true\n${END}\n`,
    );
    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).not.toContain("my-own-custom-line");
    expect(content).toContain("# hexos:id=sonarr hash=");
  });

  test("a stray or outdated hexos:id comment that no longer matches a candidate is dropped, not kept forever", async () => {
    const dir = tempDir("homepage-config-");
    const fullStart = '# --- Added by HexOS\'s "Detect installed apps" action - edits between here and the end marker are overwritten each run ---';
    writeFileSync(
      `${dir}/services.yaml`,
      `${fullStart}\n- "Old":\n    # hexos:id=some-removed-app\n    - "Old App":\n        href: "http://old"\n${END}\n`,
    );
    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).not.toContain("Old App");
    expect(content).toContain('"Sonarr"');
  });

  test("a non-HTTP candidate gets a tile with no siteMonitor", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { minecraft: "http://10.0.0.5:25565" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    const minecraftEntry = content.slice(content.indexOf('"Minecraft"'), content.indexOf('"Minecraft"') + 200);
    expect(minecraftEntry).not.toContain("siteMonitor");
  });

  test("Nextcloud's siteMonitor checks its dedicated status endpoint, not its own URL", async () => {
    // Confirmed against a live instance: Nextcloud redirects its own HTTP port straight to
    // "https://" on that same port, which has no TLS listener - following it reported the tile
    // down (HTTP status 500) even though the app itself was healthy. status.php answers 200
    // directly, with no redirect.
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { nextcloud: "http://10.0.0.5:30027" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('siteMonitor: "http://10.0.0.5:30027/status.php"');
    expect(content).toContain('href: "http://10.0.0.5:30027"');
  });

  test("Sonarr, Radarr and Prowlarr's siteMonitor checks their own /ping, not their own URL", async () => {
    // Confirmed against a live instance: a bare HEAD to their base URL gets 401 from their own
    // auth middleware, which siteMonitor's HEAD-first check takes at face value - reporting the
    // tile down even though the app is healthy. /ping answers 200 for both HEAD and GET, auth-free.
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989", radarr: "http://10.0.0.5:7878", prowlarr: "http://10.0.0.5:9696" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('siteMonitor: "http://10.0.0.5:8989/ping"');
    expect(content).toContain('siteMonitor: "http://10.0.0.5:7878/ping"');
    expect(content).toContain('siteMonitor: "http://10.0.0.5:9696/ping"');
    expect(content).toContain('href: "http://10.0.0.5:8989"');
  });

  test("the stock My First/Second/Third Group sample content is removed once real apps are added", async () => {
    // Confirmed byte-identical across two separate fresh installs - Homepage's own chart writes
    // this once and never rewrites it afterward.
    const dir = tempDir("homepage-config-");
    const stock =
      "---\n# For configuration options and examples, please see:\n# https://gethomepage.dev/configs/services/\n\n" +
      "- My First Group:\n    - My First Service:\n        href: http://localhost/\n        description: Homepage is awesome\n\n" +
      "- My Second Group:\n    - My Second Service:\n        href: http://localhost/\n        description: Homepage is the best\n\n" +
      "- My Third Group:\n    - My Third Service:\n        href: http://localhost/\n        description: Homepage is 😎\n";
    writeFileSync(`${dir}/services.yaml`, stock);

    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");

    expect(content).not.toContain("My First Group");
    expect(content).not.toContain("My Second Group");
    expect(content).not.toContain("My Third Group");
    expect(content).toContain("# For configuration options and examples, please see:");
    expect(content).toContain('"Sonarr"');
  });

  test("sample content the owner edited is left alone, not stripped", async () => {
    const dir = tempDir("homepage-config-");
    const edited =
      "---\n# For configuration options and examples, please see:\n# https://gethomepage.dev/configs/services/\n\n" +
      "- My First Group:\n    - My First Service:\n        href: http://my-real-router/\n        description: Homepage is awesome\n\n" +
      "- My Second Group:\n    - My Second Service:\n        href: http://localhost/\n        description: Homepage is the best\n\n" +
      "- My Third Group:\n    - My Third Service:\n        href: http://localhost/\n        description: Homepage is 😎\n";
    writeFileSync(`${dir}/services.yaml`, edited);

    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");

    expect(content).toContain("My First Group");
    expect(content).toContain("http://my-real-router/");
    expect(content).toContain('"Sonarr"');
  });

  test("uses the dashboard-icons repo's actual slug for apps whose catalog id doesn't match it", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { "ripping-machine": "http://10.0.0.5:3579" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('icon: "arm.png"');
    expect(content).not.toContain("ripping-machine.png");
  });

  test("swaps to https on the same host:port when an app's published port answers only to TLS", async () => {
    const dir = tempDir("homepage-config-");
    globalThis.fetch = (async (url: string) =>
      String(url).startsWith("https:") ? new Response(null, { status: 200 }) : Promise.reject(new Error("protocol error"))) as unknown as typeof fetch;

    await run(ctxWith(dir, { vaultwarden: "http://10.0.0.5:30032" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('href: "https://10.0.0.5:30032"');
  });

  test("keeps the plain http url when an app is genuinely unreachable on both schemes", async () => {
    const dir = tempDir("homepage-config-");
    globalThis.fetch = (async () => Promise.reject(new Error("connection refused"))) as unknown as typeof fetch;

    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('href: "http://10.0.0.5:8989"');
  });

  test("a same-port http-to-https redirect (no listener on the https end) still counts as http working", async () => {
    const dir = tempDir("homepage-config-");
    let calls = 0;
    globalThis.fetch = (async (url: string) => {
      calls++;
      expect(String(url)).toStartWith("http://"); // https never attempted - the redirect alone settles it
      return new Response(null, { status: 302, headers: { Location: "https://10.0.0.5:8080/" } });
    }) as unknown as typeof fetch;

    await run(ctxWith(dir, { nextcloud: "http://10.0.0.5:8080" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('href: "http://10.0.0.5:8080"');
    expect(calls).toBe(1);
  });

  test("links an app by its Anywhere address when prefer_anywhere is on and the app has one", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { vaultwarden: "http://10.0.0.5:30032" }, undefined, { prefer_anywhere: true }, "homepage", undefined, { vaultwarden: ["vaultwarden1.example.relay.hexos.com"] }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('href: "https://vaultwarden1.example.relay.hexos.com:443"');
  });

  test("falls back to the local address when prefer_anywhere is on but the app has no Anywhere address", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }, undefined, { prefer_anywhere: true }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('href: "http://10.0.0.5:8989"');
  });

  test("ignores an app's Anywhere address when prefer_anywhere is off (the default)", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { vaultwarden: "http://10.0.0.5:30032" }, undefined, {}, "homepage", undefined, { vaultwarden: ["vaultwarden1.example.relay.hexos.com"] }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).toContain('href: "http://10.0.0.5:30032"');
    expect(content).not.toContain("relay.hexos.com");
  });

  test("adds a plain TrueNAS tile for the underlying box, even with no other apps found", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, {}, undefined, {}, "homepage", "10.0.0.5"));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");

    expect(content).toContain("# hexos:id=truenas");
    expect(content).toContain('"TrueNAS"');
    expect(content).toContain('href: "http://10.0.0.5"');
    expect(content).toContain('icon: "truenas.png"');
    expect(content).toContain("Infrastructure");
    // No siteMonitor - not confirmed safe to health-check this way yet - and the widget is the
    // same commented fill-in-your-own-key template any other credential-less app gets.
    expect(content).not.toContain("siteMonitor");
    expect(content).toContain("# Homepage supports a native widget for this app");
    expect(content).toContain("#   type: truenas");
  });

  test("groups the TrueNAS tile together with any other Infrastructure apps found", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { scrutiny: "http://10.0.0.5:9090" }, undefined, {}, "homepage", "10.0.0.5"));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");

    const infraBlock = content.slice(content.indexOf('"Infrastructure"'));
    expect(infraBlock).toContain('"Scrutiny"');
    expect(infraBlock.indexOf('"TrueNAS"')).toBeGreaterThan(-1);
  });

  test("no TrueNAS tile when ctx.host isn't available", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).not.toContain("truenas");
  });

  test("no apps found skips cleanly without creating a file", async () => {
    const dir = tempDir("homepage-config-");
    await run(ctxWith(dir, {}));
    const { existsSync } = await import("node:fs");
    expect(existsSync(`${dir}/services.yaml`)).toBe(false);
    expect(existsSync(`${dir}/settings.yaml`)).toBe(false);
  });

  test("never adds its own app as a tile on its own dashboard", async () => {
    const dir = tempDir("homepage-config-");
    // Homepage is a candidate now that other apps can detect it too, but it shouldn't add a
    // "Homepage" tile to its own dashboard - ctx.resourceId says which app this run actually is.
    await run(ctxWith(dir, { homepage: "http://10.0.0.5:3000", sonarr: "http://10.0.0.5:8989" }, undefined, {}, "homepage"));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).not.toContain('"Homepage"');
    expect(content).toContain('"Sonarr"');
  });

  test("a stale self-entry from before this was added is cleaned up rather than kept forever", async () => {
    const dir = tempDir("homepage-config-");
    const previouslyWritten =
      '# --- Added by HexOS\'s "Detect installed apps" action - edits between here and the end marker are overwritten each run ---\n' +
      '- "Infrastructure":\n    # hexos:id=homepage\n    - "Homepage":\n        href: "http://10.0.0.5:3000"\n        icon: "homepage.png"\n        description: "x"\n' +
      "# --- end HexOS detected apps ---\n";
    writeFileSync(`${dir}/services.yaml`, previouslyWritten);

    await run(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }, undefined, {}, "homepage"));
    const content = readFileSync(`${dir}/services.yaml`, "utf-8");
    expect(content).not.toContain('"Homepage"');
    expect(content).toContain('"Sonarr"');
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

  test("balance_rows off uses the max column count as-is, lonely last row and all", async () => {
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
        { balance_rows: false },
      ),
    );
    const settings = readFileSync(`${dir}/settings.yaml`, "utf-8");
    const mediaBlock = settings.slice(settings.indexOf('"Media":'));
    expect(mediaBlock).toContain("columns: 4");
  });

  test("balance_rows is on by default", async () => {
    const dir = tempDir("homepage-config-");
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

describe("Homepage's Export for another server action", () => {
  test("nests this server's apps and categories under the given server name, in both sections", async () => {
    const dir = tempDir("homepage-config-");
    await exportForOtherServers(ctxWith(dir, { plex: "http://10.0.0.5:32400", sonarr: "http://10.0.0.5:8989" }, undefined, { server_name: "Living Room" }));
    const content = readFileSync(`${dir}/export_for_other_servers.yaml`, "utf-8");

    expect(content).toContain('- "Living Room":');
    expect(content).toContain('    - "Media":');
    expect(content).toContain('        - "Plex":');
    expect(content).toContain('            href: "http://10.0.0.5:32400"');

    expect(content).toContain('layout:\n  "Living Room":');
    expect(content).toContain('    "Media":\n      style: row');

    // doesn't touch the real services.yaml/settings.yaml the other hook manages
    const { existsSync } = await import("node:fs");
    expect(existsSync(`${dir}/services.yaml`)).toBe(false);
    expect(existsSync(`${dir}/settings.yaml`)).toBe(false);
  });

  test("falls back to a generic name when no server name is given", async () => {
    const dir = tempDir("homepage-config-");
    await exportForOtherServers(ctxWith(dir, { plex: "http://10.0.0.5:32400" }));
    const content = readFileSync(`${dir}/export_for_other_servers.yaml`, "utf-8");
    expect(content).toContain('- "This server":');
  });

  test("re-running overwrites the file wholesale rather than appending", async () => {
    const dir = tempDir("homepage-config-");
    await exportForOtherServers(ctxWith(dir, { plex: "http://10.0.0.5:32400" }, undefined, { server_name: "Office" }));
    await exportForOtherServers(ctxWith(dir, { sonarr: "http://10.0.0.5:8989" }, undefined, { server_name: "Office" }));
    const content = readFileSync(`${dir}/export_for_other_servers.yaml`, "utf-8");
    expect(content).not.toContain('"Plex"');
    expect(content).toContain('"Sonarr"');
    expect(content.split('- "Office":').length - 1).toBe(1);
  });

  test("no apps found skips cleanly without creating the export file", async () => {
    const dir = tempDir("homepage-config-");
    await exportForOtherServers(ctxWith(dir, {}, undefined, { server_name: "Office" }));
    const { existsSync } = await import("node:fs");
    expect(existsSync(`${dir}/export_for_other_servers.yaml`)).toBe(false);
  });

  test("never exports a TrueNAS tile - this server's own LAN address would be meaningless on another box", async () => {
    const dir = tempDir("homepage-config-");
    await exportForOtherServers(ctxWith(dir, { plex: "http://10.0.0.5:32400" }, undefined, { server_name: "Office" }, "homepage", "10.0.0.5"));
    const content = readFileSync(`${dir}/export_for_other_servers.yaml`, "utf-8");
    expect(content).not.toContain("truenas");
  });
});
