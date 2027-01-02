import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { composeScriptProblems } from "./compose";

// Pelican as one app: the panel and Wings, with Wings given the Docker socket it starts each game
// server through, and its data folder at the host path it hands to Docker.

const script = JSON.parse(readFileSync(new URL("../pelican.json", import.meta.url), "utf-8"));

describe("Pelican as one app", () => {
  test("runs the panel and Wings, and passes the compose checks", () => {
    expect(Object.keys(script.app_values.services)).toEqual(["panel", "wings"]);
    expect(composeScriptProblems(script, { processed: false })).toEqual([]);
  });

  test("Wings alone has the Docker socket, and the script asks for it", () => {
    expect(script.requirements.docker_socket).toBe(true);
    expect(script.app_values.services.wings.volumes).toContain("/var/run/docker.sock:/var/run/docker.sock");
    expect(JSON.stringify(script.app_values.services.panel)).not.toContain("docker.sock");
    const { docker_socket: _asked, ...requirements } = script.requirements;
    expect(composeScriptProblems({ ...script, requirements }, { processed: false }).join(" ")).toContain("the Docker socket is refused");
  });

  test("Wings sees its data folder at the host path it hands to Docker", () => {
    const data = "$LOCATION(ApplicationsPerformance)/pelican/wings-data";
    expect(script.app_values.services.wings.volumes).toContain(`${data}:${data}`);
  });
});

// Pelican Panel as the older separate app. Launch opens what the script lists under portals, so the
// portal has to be there and follow the port the panel is published on. The panel sends every visitor
// to the home address in APP_URL, so HexOS must not offer it an Anywhere address.
describe("Pelican Panel as a separate app", () => {
  const panel = JSON.parse(readFileSync(new URL("../pelican-panel.json", import.meta.url), "utf-8"));

  test("Launch opens the port the panel is published on", () => {
    const [published] = panel.app_values.ports;
    expect(published.port_number).toMatch(/^\$PORT\(\d+\)$/);
    expect(panel.app_values.portals).toEqual([
      { name: "Web UI", scheme: "http", use_node_ip: true, host: "", port: published.port_number, path: "/" },
    ]);
  });

  test("is kept to the home network while its links use the home address", () => {
    const appUrl = panel.app_values.envs.find((env: { name: string }) => env.name === "APP_URL").value;
    expect(appUrl).toContain("$SERVER_LAN_IP");
    expect(panel.requirements.local_only).toBe(true);
  });
});

// Pterodactyl as one app: the panel, its database and cache, and Wings, with one database password
// the panel and MariaDB share through $SECRET.
const pterodactyl = JSON.parse(readFileSync(new URL("../pterodactyl.json", import.meta.url), "utf-8"));

describe("Pterodactyl as one app", () => {
  test("runs the panel, MariaDB, Valkey and Wings, and passes the compose checks", () => {
    expect(Object.keys(pterodactyl.app_values.services)).toEqual(["panel", "mariadb", "redis", "wings"]);
    expect(composeScriptProblems(pterodactyl, { processed: false })).toEqual([]);
    expect(pterodactyl.requirements.docker_socket).toBe(true);
  });

  test("the panel signs in to the database and the cache with the secrets they were given", () => {
    const { panel, mariadb, redis } = pterodactyl.app_values.services;
    expect(panel.environment.DB_PASSWORD).toBe(mariadb.environment.MARIADB_PASSWORD);
    expect(panel.environment.DB_PASSWORD).toMatch(/^\$SECRET\(db, \d+\)$/);
    expect(redis.command).toContain(panel.environment.REDIS_PASSWORD);
  });
});

describe("Pterodactyl Wings' game network", () => {
  test("takes an IPv6 range of its own beside its /24, never the one both Wings default to", async () => {
    const { v6Beside } = await import("../pterodactyl/setup");
    expect(v6Beside(254)).toEqual({ subnet: "fdba:17c8:6dfe::/64", gateway: "fdba:17c8:6dfe::1011" });
    expect(v6Beside(3).subnet).toBe("fdba:17c8:6d03::/64");
    expect(new Set([0, 1, 254, 255].map((third) => v6Beside(third).subnet)).size).toBe(4);
    expect([0, 254].map((third) => v6Beside(third).subnet)).not.toContain("fdba:17c8:6c94::/64");
  });
});
