import { expect, test } from "bun:test";
import sons from "../sons-of-the-forest.json";
import { reservedPorts } from "./ports";

// The image's own dedicatedserver.cfg: GamePort, QueryPort and BlobSyncPort. The game client looks
// for a server on its query port, 27016, so these can't move.
const GAME_PORTS = [8766, 27016, 9700];

const values = sons.app_values as Record<string, unknown>;
const requirements = sons.requirements as Record<string, unknown>;

test("the server runs on the host's network, where players on the owner's network can find it", () => {
  expect(values.host_network).toBe(true);
  expect(values.ports).toBeUndefined();
});

test("the server keeps the game's own ports, so one copy runs on a server", () => {
  expect(requirements.ports).toEqual(GAME_PORTS);
  expect(requirements.game_port).toBe(8766);
  expect(JSON.stringify(sons)).not.toContain("$PORT(");
  expect(requirements.instances).toBeUndefined();
});

// TrueNAS lists no ports for an app on the host's network, so HexOS holds a stopped server's ports
// only through reserved_ports. Without them, another install could take 27016 while it's stopped.
test("HexOS holds the game's ports while the server is stopped", () => {
  expect(reservedPorts(sons)).toEqual(GAME_PORTS);
});

test("the server gets at least 12 GB of memory", () => {
  const memory = (values.resources as { limits: { memory: string } }).limits.memory;
  const floor = Number(/^\$MEMORY\(\d+%, (\d+)\)$/.exec(memory)?.[1]);
  expect(floor).toBeGreaterThanOrEqual(12288);
});
