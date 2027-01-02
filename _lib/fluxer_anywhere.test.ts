import { expect, test } from "bun:test";

import fluxer from "../fluxer.json";
import {
  afterUpdate,
  anywhere,
  applyTarget,
  type FluxerValues,
  planTarget,
  publishedPorts,
  type RelayPorts,
} from "../fluxer/anywhere";

const HOME = "192.168.1.20";
const NAME = "fluxer.k7q2m9.example.com";
const RELAY_IP = "203.0.113.7";

function values(): FluxerValues {
  return {
    envs: [
      { name: "FLUXER_DOMAIN", value: HOME },
      { name: "FLUXER_PUBLIC_SCHEME", value: "http" },
      { name: "FLUXER_PUBLIC_PORT", value: "30649" },
      { name: "FLUXER_LIVEKIT_USE_EXTERNAL_IP", value: "false" },
      { name: "FLUXER_LIVEKIT_NODE_IP", value: HOME },
      { name: "FLUXER_LIVEKIT_TCP_PORT", value: "30650" },
      { name: "FLUXER_LIVEKIT_UDP_PORT", value: "30651" },
    ],
    ports: [
      { port_number: 30649, container_port: 8080, protocol: "tcp" },
      { port_number: 30650, container_port: 30650, protocol: "tcp" },
      { port_number: 30651, container_port: 30651, protocol: "udp" },
    ],
  };
}

const relay = (tcp: number, udp: number): RelayPorts => ({
  ip: RELAY_IP,
  ports: [
    { protocol: "tcp", boxPort: 30650, publicPort: tcp },
    { protocol: "udp", boxPort: 30651, publicPort: udp },
  ],
});

const env = (v: FluxerValues, name: string) => v.envs?.find((e) => e.name === name)?.value;

function makeCtx(start: FluxerValues, names: string[], relayPorts: RelayPorts | null, extra: Record<string, unknown> = {}) {
  let current = structuredClone(start);
  const logs: string[] = [];
  const updates: FluxerValues[] = [];
  const ctx = {
    host: HOME,
    log: (message: string) => logs.push(message),
    fail: (message: string): never => {
      throw new Error(`fail: ${message}`);
    },
    skip: (message: string): never => {
      throw new Error(`skip: ${message}`);
    },
    readRemoteAddresses: async () => ({ names }),
    readRelayPorts: async () => relayPorts,
    getAppValues: async () => structuredClone(current),
    updateAppValues: async (change: (v: Record<string, unknown>) => void) => {
      const copy = structuredClone(current);
      change(copy);
      if (JSON.stringify(copy) === JSON.stringify(current)) return false;
      current = copy;
      updates.push(copy);
      return true;
    },
    ...extra,
  };
  return { ctx, logs, updates, now: () => current };
}

test("the script publishes the web page and both call ports the hook reads", () => {
  const ports = fluxer.app_values.ports.map((row) => ({ ...row, port_number: Number(String(row.port_number).match(/\d+/)?.[0]) }));
  expect(publishedPorts({ ports } as FluxerValues)).toEqual({ web: 30649, tcp: 30650, udp: 30651 });
  expect(fluxer.requirements.relay_ports).toBe(true);
  expect(fluxer.hooks.find((h) => h.id === "anywhere-calls")?.rerunsOn).toEqual(["remote-address"]);
});

test("without an Anywhere name or relay ports, Fluxer stays at home over http", () => {
  const target = planTarget([], null, HOME, { web: 30649, tcp: 30650, udp: 30651 });
  expect(target).toEqual({ domain: HOME, scheme: "http", publicPort: 30649, nodeIp: HOME, tcpPort: 30650, udpPort: 30651 });
});

test("an Anywhere name moves the web address to https, and the relay carries the calls", () => {
  const target = planTarget(["*.wild", NAME.toUpperCase()], relay(20000, 20001), HOME, { web: 30649, tcp: 30650, udp: 30651 });
  expect(target).toEqual({ domain: NAME, scheme: "https", publicPort: 443, nodeIp: RELAY_IP, tcpPort: 20000, udpPort: 20001 });
});

test("a relay that carries only one of the call ports leaves calls at home", () => {
  const half: RelayPorts = { ip: RELAY_IP, ports: [{ protocol: "tcp", boxPort: 30650, publicPort: 20000 }] };
  const target = planTarget([NAME], half, HOME, { web: 30649, tcp: 30650, udp: 30651 });
  expect(target.nodeIp).toBe(HOME);
  expect(target.tcpPort).toBe(30650);
});

test("the container listens on the relay's public port while the box keeps its own", () => {
  const v = values();
  const published = publishedPorts(v)!;
  applyTarget(v, published, planTarget([NAME], relay(20000, 20001), HOME, published));
  expect(v.ports).toEqual([
    { port_number: 30649, container_port: 8080, protocol: "tcp" },
    { port_number: 30650, container_port: 20000, protocol: "tcp" },
    { port_number: 30651, container_port: 20001, protocol: "udp" },
  ]);
  expect(env(v, "FLUXER_LIVEKIT_TCP_PORT")).toBe("20000");
  expect(env(v, "FLUXER_LIVEKIT_UDP_PORT")).toBe("20001");
  expect(env(v, "FLUXER_LIVEKIT_NODE_IP")).toBe(RELAY_IP);
  expect(env(v, "FLUXER_DOMAIN")).toBe(NAME);
  expect(env(v, "FLUXER_PUBLIC_SCHEME")).toBe("https");
  expect(env(v, "FLUXER_PUBLIC_PORT")).toBe("443");
});

test("closing the relay ports and turning the address off moves Fluxer home again", async () => {
  const v = values();
  const published = publishedPorts(v)!;
  applyTarget(v, published, planTarget([NAME], relay(20000, 20001), HOME, published));
  const { ctx, now } = makeCtx(v, [], null);
  await anywhere(ctx as never);
  expect(now()).toEqual(values());
});

test("a run with nothing to change doesn't update the app", async () => {
  const { ctx, updates, logs } = makeCtx(values(), [], null);
  await anywhere(ctx as never);
  expect(updates).toHaveLength(0);
  expect(logs[0]).toContain("already runs at http://192.168.1.20:30649");
});

test("a run updates the app once with the relay's address and ports", async () => {
  const { ctx, updates, logs } = makeCtx(values(), [NAME], relay(20000, 20001));
  await anywhere(ctx as never);
  expect(updates).toHaveLength(1);
  expect(logs[0]).toBe(`Fluxer now runs at https://${NAME}, and calls from outside go through ${RELAY_IP}`);
});

test("a box from before relay ports moves the address and keeps calls at home", async () => {
  const { ctx, now } = makeCtx(values(), [NAME], null, { readRelayPorts: undefined });
  await anywhere(ctx as never);
  expect(env(now(), "FLUXER_DOMAIN")).toBe(NAME);
  expect(env(now(), "FLUXER_LIVEKIT_NODE_IP")).toBe(HOME);
});

test("ports the owner changed by hand are left alone", async () => {
  const changed = values();
  changed.ports = changed.ports?.filter((row) => row.protocol !== "udp");
  const { ctx, updates } = makeCtx(changed, [NAME], relay(20000, 20001));
  await expect(anywhere(ctx as never)).rejects.toThrow("skip: Fluxer's ports aren't the ones HexOS set up");
  expect(updates).toHaveLength(0);
});

test("after an update, a box without the methods it needs logs why and never fails", async () => {
  const { ctx, logs, updates } = makeCtx(values(), [NAME], null, { updateAppValues: undefined });
  await afterUpdate(ctx as never);
  expect(updates).toHaveLength(0);
  expect(logs[0]).toContain("needs a HexOS update");
});
