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
