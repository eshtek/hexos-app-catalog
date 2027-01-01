import { expect, test } from "bun:test";
import script from "../syncthing.json";
import { declaredPortsMatchPins, portsCanMove } from "./ports";

// The chart leaves its discovery port unpublished, so a script that doesn't pin it installs a
// Syncthing that never hears the devices announcing themselves on the home network.

test("a new Syncthing publishes the port devices announce themselves on", () => {
  const { network } = script.app_values;
  expect(network.discovery_port).toEqual({ bind_mode: "published", port_number: "$PORT(21027)" });
  expect(network.host_network).toBe(false);
});

test("discovery is declared as movable and the web port remains first", () => {
  expect(declaredPortsMatchPins(script)).toEqual([]);
  expect(portsCanMove(script)).toEqual([]);
  expect(script.app_values.network.web_port.port_number).toBe(`$PORT(${script.requirements.ports[0]})`);
});
