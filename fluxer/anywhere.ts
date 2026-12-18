// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Fluxer works at one address, and its voice server tells every caller which IP and ports to send
 * their call to. This keeps both pointed where people actually reach the server:
 *
 * - With an Anywhere address, Fluxer runs at `https://<that name>`, which browsers need before they
 *   allow the microphone and camera. Without one, it runs at its home address over plain HTTP, where
 *   text works and calls don't.
 * - With call ports open on HexOS's game relay, the voice server gives callers the relay's address
 *   and public ports. A voice server announces the port it listens on, so the container listens on
 *   the relay's public port while the box keeps publishing the port the relay forwards to. Without
 *   them, callers get the box's home address and ports.
 *
 * HexOS runs this again when the Anywhere address or the relay ports change, and after an update,
 * which puts the script's own values back. It only changes Fluxer's settings when something differs,
 * since a change restarts the app.
 */

/** Fluxer serves its web app here inside the container (FLUXER_EDGE_MODE=proxy). */
const WEB_CONTAINER_PORT = 8080;
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

export interface Env {
  name: string;
  value: string;
}

export interface PortRow {
  port_number?: unknown;
  container_port?: unknown;
  protocol?: unknown;
  [key: string]: unknown;
}

export interface FluxerValues {
  envs?: Env[];
  ports?: PortRow[];
  [key: string]: unknown;
}

export interface RelayPorts {
  ip: string;
  ports: { protocol: "tcp" | "udp"; boxPort: number; publicPort: number }[];
}

/** What Fluxer is told: where it runs, and where callers send their calls. */
export interface Target {
  domain: string;
  scheme: "https" | "http";
  publicPort: number;
  nodeIp: string;
  tcpPort: number;
  udpPort: number;
}

/** The box ports Fluxer publishes: its web page, and its voice server's TCP and UDP ports. */
export interface PublishedPorts {
  web: number;
  tcp: number;
  udp: number;
}

const asPort = (value: unknown): number | undefined => {
  const port = typeof value === "string" ? Number(value) : value;
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
};

/** The ports the app publishes, read from its values. Undefined when one of the three is missing. */
export function publishedPorts(values: FluxerValues): PublishedPorts | undefined {
  const rows = values.ports ?? [];
  const web = rows.find((row) => row.protocol === "tcp" && asPort(row.container_port) === WEB_CONTAINER_PORT);
  const tcp = rows.find((row) => row.protocol === "tcp" && row !== web);
  const udp = rows.find((row) => row.protocol === "udp");
  const ports = { web: asPort(web?.port_number), tcp: asPort(tcp?.port_number), udp: asPort(udp?.port_number) };
  return ports.web && ports.tcp && ports.udp ? (ports as PublishedPorts) : undefined;
}

/**
 * Where Fluxer should run and where callers should reach it, from the app's Anywhere names, its
 * relay ports and its home address. The relay counts only when it carries both call ports.
 */
export function planTarget(
  names: readonly string[],
  relay: RelayPorts | null,
  home: string,
  published: PublishedPorts,
): Target {
  const name = names.find((candidate) => HOSTNAME.test(candidate))?.toLowerCase();
  const web = name
    ? { domain: name, scheme: "https" as const, publicPort: 443 }
    : { domain: home, scheme: "http" as const, publicPort: published.web };
  const tcp = relay?.ports.find((port) => port.protocol === "tcp" && port.boxPort === published.tcp);
  const udp = relay?.ports.find((port) => port.protocol === "udp" && port.boxPort === published.udp);
  if (relay && tcp && udp) return { ...web, nodeIp: relay.ip, tcpPort: tcp.publicPort, udpPort: udp.publicPort };
  return { ...web, nodeIp: home, tcpPort: published.tcp, udpPort: published.udp };
}

function setEnv(envs: Env[], name: string, value: string) {
  const existing = envs.find((env) => env.name === name);
  if (existing) existing.value = value;
  else envs.push({ name, value });
}

/** Writes the target into a copy of the app's values: Fluxer's settings, and the ports its voice server listens on. */
export function applyTarget(values: FluxerValues, published: PublishedPorts, target: Target): void {
  values.envs ??= [];
  setEnv(values.envs, "FLUXER_DOMAIN", target.domain);
  setEnv(values.envs, "FLUXER_PUBLIC_SCHEME", target.scheme);
  setEnv(values.envs, "FLUXER_PUBLIC_PORT", String(target.publicPort));
  setEnv(values.envs, "FLUXER_LIVEKIT_USE_EXTERNAL_IP", "false");
  setEnv(values.envs, "FLUXER_LIVEKIT_NODE_IP", target.nodeIp);
  setEnv(values.envs, "FLUXER_LIVEKIT_TCP_PORT", String(target.tcpPort));
  setEnv(values.envs, "FLUXER_LIVEKIT_UDP_PORT", String(target.udpPort));
  for (const row of values.ports ?? []) {
    const box = asPort(row.port_number);
    if (row.protocol === "tcp" && box === published.tcp) row.container_port = target.tcpPort;
    if (row.protocol === "udp" && box === published.udp) row.container_port = target.udpPort;
  }
}

/** The owner's card action, and the run HexOS starts when the Anywhere address or the relay ports change. */
export async function anywhere(ctx: HookContext) {
  await sync(ctx, false);
}

/** After an update put the script's values back, puts the address and call ports back. It never fails the update. */
export async function afterUpdate(ctx: HookContext) {
  await sync(ctx, true);
}

async function sync(ctx: HookContext, afterUpdate: boolean) {
  // After an update this only says why it changed nothing, so the update itself never fails
  const stop = (message: string): void => {
    if (afterUpdate) ctx.log(message);
    else ctx.skip ? ctx.skip(message) : ctx.fail(message);
  };
  if (!ctx.getAppValues || !ctx.updateAppValues || !ctx.readRemoteAddresses) {
    return stop("This server needs a HexOS update before Fluxer can follow its Anywhere address.");
  }
  if (!ctx.host) return stop("HexOS couldn't read this server's home address.");
  const home = ctx.host;
  const names = (await ctx.readRemoteAddresses()).names;
  // A box from before relay ports has none to read, so calls keep the home address
  const relay = ctx.readRelayPorts ? await ctx.readRelayPorts() : null;
  const published = publishedPorts((await ctx.getAppValues()) as FluxerValues);
  if (!published) return stop("Fluxer's ports aren't the ones HexOS set up, so HexOS leaves its settings as they are.");
  const target = planTarget(names, relay, home, published);

  const changed = await ctx.updateAppValues((values) => {
    const now = publishedPorts(values as FluxerValues);
    if (!now) return;
    applyTarget(values as FluxerValues, now, planTarget(names, relay, home, now));
  });
  const where = `${target.scheme}://${target.domain}${target.scheme === "http" ? `:${target.publicPort}` : ""}`;
  const calls = target.nodeIp === home ? "calls reach it at home" : `calls from outside go through ${target.nodeIp}`;
  ctx.log(changed ? `Fluxer now runs at ${where}, and ${calls}` : `Fluxer already runs at ${where}, and ${calls}`);
}
