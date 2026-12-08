import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { demux, GAME_PORTS, isIpv4, nestFolder, pointsAt, STARTER_EGGS, wingsBaseConfig } from "../calagopus/setup";
import { composeScriptProblems } from "./compose";

// Calagopus as one app: its all-in-one container (the panel with Wings inside), Postgres and Valkey.
const script = JSON.parse(readFileSync(new URL("../calagopus.json", import.meta.url), "utf-8"));
const services = script.app_values.services;
const data = "$LOCATION(ApplicationsPerformance)/calagopus/wings-data";

describe("Calagopus as one app", () => {
  test("runs the panel, Postgres and Valkey, and passes the compose checks", () => {
    expect(Object.keys(services)).toEqual(["panel", "postgres", "valkey"]);
    expect(composeScriptProblems(script, { processed: false })).toEqual([]);
  });

  test("the panel alone has the Docker socket, and the script asks for it", () => {
    expect(script.requirements.docker_socket).toBe(true);
    expect(services.panel.volumes).toContain("/var/run/docker.sock:/var/run/docker.sock");
    expect(JSON.stringify(services.postgres)).not.toContain("docker.sock");
    const { docker_socket: _asked, ...requirements } = script.requirements;
    expect(composeScriptProblems({ ...script, requirements }, { processed: false }).join(" ")).toContain("the Docker socket is refused");
  });

  test("Wings sees its data folder at the host path it hands to Docker", () => {
    expect(services.panel.volumes).toContain(`${data}:${data}`);
  });

  test("the panel's encryption key is a whole secret, so it's kept across updates", () => {
    // The panel can't read anything it encrypted once this changes
    expect(services.panel.environment.APP_ENCRYPTION_KEY).toMatch(/^\$SECRET\(encryption_key, \d+\)$/);
    expect(services.postgres.environment.POSTGRES_PASSWORD).toMatch(/^\$SECRET\(db, \d+\)$/);
    expect(services.panel.environment.DATABASE_URL).toContain("$SECRET(db, 32)");
    expect(services.valkey.command).toContain("$SECRET(redis, 32)");
    expect(services.panel.environment.REDIS_URL).toContain("$SECRET(redis, 32)");
  });

  test("Postgres keeps its data in the folder its image declares as a volume", () => {
    // postgres:18 declares /var/lib/postgresql; a folder bound anywhere else leaves that one a Docker volume
    expect(services.postgres.volumes).toEqual(["$LOCATION(ApplicationsPerformance)/calagopus/postgres:/var/lib/postgresql"]);
    expect(services.postgres.environment.PGDATA).toBeUndefined();
  });

  test("Postgres runs as the apps user, which the folder's ACL lets in", () => {
    // The postgres user (999) can't get past the root-owned folder to the data folder it makes inside
    expect(services.postgres.user).toBe("568:568");
  });

  test("images are pinned by digest", () => {
    for (const service of Object.values(services) as Array<{ image: string }>) expect(service.image).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  test("the game ports the hook hands out are the ones the script reserves", () => {
    expect(script.requirements.reserved_ports).toEqual([GAME_PORTS]);
  });
});

describe("Calagopus setup", () => {
  test("Wings keeps every folder in its folder in the pool", () => {
    expect(wingsBaseConfig("/mnt/pool/apps/calagopus/wings-data")).toEqual({
      system: { root_directory: "/mnt/pool/apps/calagopus/wings-data", log_directory: "/mnt/pool/apps/calagopus/wings-data/logs" },
    });
  });

  test("reads whether Wings' config already points at its folder, as JSON or the panel's YAML", () => {
    const path = "/mnt/pool/apps/calagopus/wings-data";
    expect(pointsAt(JSON.stringify(wingsBaseConfig(path), null, 2), path)).toBe(true);
    expect(pointsAt(`system:\n  root_directory: ${path}\n  log_directory: ${path}/logs\n`, path)).toBe(true);
    expect(pointsAt(`system:\n  root_directory: '${path}'\n`, path)).toBe(true);
    expect(pointsAt("system:\n  root_directory: /var/lib/calagopus-wings\n", path)).toBe(false);
    expect(pointsAt(`system:\n  root_directory: ${path}/other\n`, path)).toBe(false);
  });

  test("reads stdout and stderr out of Docker's framed output for a command with no terminal", () => {
    const frame = (stream: number, text: string) => {
      const body = new TextEncoder().encode(text);
      const header = new Uint8Array(8);
      header[0] = stream;
      new DataView(header.buffer).setUint32(4, body.length);
      return [...header, ...body];
    };
    expect(demux(new Uint8Array([...frame(1, "1\n"), ...frame(2, "warning\n"), ...frame(1, "done")]))).toBe("1\nwarning\ndone");
    expect(demux(new Uint8Array())).toBe("");
  });

  test("only an IPv4 address goes into SQL as the server's address", () => {
    expect(isIpv4("192.168.1.20")).toBe(true);
    expect(isIpv4("192.168.1.256")).toBe(false);
    expect(isIpv4("1.2.3.4'; DROP TABLE users; --")).toBe(false);
  });

  test("the starter games are pinned to a commit and land in one folder per nest", () => {
    for (const urls of Object.values(STARTER_EGGS)) {
      for (const url of urls) expect(url).toMatch(/^https:\/\/raw\.githubusercontent\.com\/pterodactyl\/[a-z-]+\/[0-9a-f]{40}\/.+\.json$/);
    }
    expect(nestFolder("Steam games")).toBe("steam-games");
  });
});
