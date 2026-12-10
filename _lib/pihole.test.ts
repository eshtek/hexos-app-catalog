import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addressIsStale, interfaceOf, lineChanges, linesFor, listenFile, probeFor, seedListen, tomlArray, withPassword } from "../pihole/configure";
import type { HookContext } from "./hook_context";

// Pi-hole answers the box's Anywhere names with the box's own address on the owner's network, and
// every other record type for them with nothing. HexOS only ever touches the lines it made itself.

const BOX = "192.168.1.20";
const PHOTOS = linesFor("photos.example.com", BOX);
const FILMS = linesFor("films.example.com", BOX);

test("a name gets the three lines HexOS's own DNS service writes", () => {
  expect(PHOTOS).toEqual(["host-record=photos.example.com,192.168.1.20", "local=/photos.example.com/", "server=/*.photos.example.com/#"]);
});

test("each name gets its lines after the owner's own", () => {
  const theirs = ["address=/printer.home/192.168.1.7"];
  const changes = lineChanges(theirs, [], [], ["photos.example.com", "films.example.com"], BOX);
  expect(changes.lines).toEqual([...theirs, ...PHOTOS, ...FILMS]);
  expect(changes.ours).toEqual([...PHOTOS, ...FILMS]);
  expect(changes.changed).toBe(true);
});

test("a second run changes nothing", () => {
  const changes = lineChanges(PHOTOS, PHOTOS, [], ["photos.example.com"], BOX);
  expect(changes.changed).toBe(false);
  expect(changes.lines).toEqual(PHOTOS);
  expect(changes.ours).toEqual(PHOTOS);
});

test("a name the box stopped answering loses its lines, and the owner's stay where they were", () => {
  const theirs = ["address=/printer.home/192.168.1.7", "dns-forward-max=300"];
  const current = [theirs[0]!, ...PHOTOS, theirs[1]!, ...FILMS];
  const changes = lineChanges(current, [...PHOTOS, ...FILMS], [], ["films.example.com"], BOX);
  expect(changes.lines).toEqual([theirs[0]!, theirs[1]!, ...FILMS]);
  expect(changes.ours).toEqual(FILMS);
});

test("with the direct connection off, every line of HexOS's goes and nothing else", () => {
  const theirs = ["address=/printer.home/192.168.1.7"];
  for (const [names, address] of [[[], BOX], [["photos.example.com"], null]] as const) {
    const changes = lineChanges([...theirs, ...PHOTOS], PHOTOS, [], [...names], address);
    expect(changes.lines).toEqual(theirs);
    expect(changes.ours).toEqual([]);
    expect(changes.changed).toBe(true);
  }
});

test("a new address for the box moves every name", () => {
  const old = linesFor("photos.example.com", "192.168.1.9");
  const changes = lineChanges(old, old, [], ["photos.example.com"], BOX);
  // The two lines without an address stay where they were, and the order means nothing to dnsmasq
  expect(changes.lines).toEqual([PHOTOS[1]!, PHOTOS[2]!, PHOTOS[0]!]);
  expect(changes.ours).toEqual(PHOTOS);
});

test("a line the owner wrote for one of our names wins, whatever kind of line it is", () => {
  for (const theirs of ["host-record=photos.example.com,192.168.1.50", "address=/photos.example.com/192.168.1.50", "cname=photos.example.com,nas.home", "server=/photos.example.com/1.1.1.1"]) {
    const changes = lineChanges([theirs], [], [], ["photos.example.com", "films.example.com"], BOX);
    expect(changes.lines).toEqual([theirs, ...FILMS]);
    expect(changes.ours).toEqual(FILMS);
  }
});

test("a Local DNS record of the owner's for one of our names wins too", () => {
  const changes = lineChanges([], [], ["192.168.1.50 nas photos.example.com"], ["photos.example.com", "films.example.com"], BOX);
  expect(changes.lines).toEqual(FILMS);
});

test("a line about a name's subdomains doesn't count as the name", () => {
  const theirs = ["server=/*.photos.example.com/1.1.1.1", "address=/old.photos.example.com/192.168.1.2"];
  expect(lineChanges(theirs, [], [], ["photos.example.com"], BOX).lines).toEqual([...theirs, ...PHOTOS]);
});

test("a line of ours the owner deleted is no longer counted as ours, and one they kept still is", () => {
  const current = ["local=/photos.example.com/"];
  const changes = lineChanges(current, PHOTOS, [], [], BOX);
  expect(changes.lines).toEqual([]);
  expect(lineChanges([], PHOTOS, [], [], BOX).changed).toBe(false);
});

test("a line HexOS never recorded is never taken out, even one that looks like its own", () => {
  const changes = lineChanges(PHOTOS, [], [], [], BOX);
  expect(changes.lines).toEqual(PHOTOS);
  expect(changes.changed).toBe(false);
});

test("a name that could end its line early is never written", () => {
  const bad = ["photos.example.com\naddn-hosts=/etc/passwd", "films.example.com,10.0.0.1", "a b.example.com", "nodots", "-x.example.com", ""];
  const changes = lineChanges([], [], [], bad, BOX);
  expect(changes.lines).toEqual([]);
  expect(changes.changed).toBe(false);
});

test("an address that isn't one writes nothing", () => {
  expect(lineChanges([], [], [], ["photos.example.com"], "192.168.1.20\nserver=1.2.3.4").lines).toEqual([]);
  expect(lineChanges([], [], [], ["photos.example.com"], "fd00::20").lines).toEqual(linesFor("photos.example.com", "fd00::20"));
});

test("names are written once, in small letters", () => {
  expect(lineChanges([], [], [], ["Photos.Example.com", "photos.example.com"], BOX).lines).toEqual(PHOTOS);
  expect(lineChanges([], [], [], ["Photos.Example.com"], BOX).lines).toEqual(PHOTOS);
});

test("the answer to wait for is an added name's, or else a removed one's", () => {
  expect(probeFor([], PHOTOS)).toEqual({ name: "photos.example.com", address: BOX, answered: true });
  expect(probeFor([...PHOTOS, ...FILMS], FILMS)).toEqual({ name: "photos.example.com", address: BOX, answered: false });
  expect(probeFor(linesFor("photos.example.com", "192.168.1.9"), PHOTOS)).toEqual({ name: "photos.example.com", address: BOX, answered: true });
  expect(probeFor(["dns-forward-max=300"], [])).toBeUndefined();
});

// Pi-hole's settings file as FTL 6.9 writes it: sub-tables indented, a changed list one entry a line.
const TOML = [
  "# Pi-hole configuration file (v6.9)",
  "[dns]",
  "  upstreams = [",
  '    "8.8.8.8",',
  '    "8.8.4.4"',
  "  ] ### CHANGED, default = []",
  "",
  '  # Example: [ "127.0.0.1 mylocal", "192.168.0.1 therouter" ]',
  "  hosts = [",
  '    "192.168.1.1 router"',
  "  ] ### CHANGED, default = []",
  "",
  "  [dns.cache]",
  "    size = 10000",
  "",
  "[dhcp]",
  "  hosts = []",
  "",
  "[misc]",
  "  etc_dnsmasq_d = false",
  "",
  '  # Example: [ "address=/example.com/192.168.0.1" ]',
  "  dnsmasq_lines = [",
  '    "host-record=photos.example.com,192.168.1.20",',
  '    "local=/photos.example.com/",',
  '    "server=/*.photos.example.com/#",',
  '    "txt-record=note,\\"a ] quoted, value\\""',
  "  ] ### CHANGED, default = []",
  "",
  "  [misc.check]",
  "    load = true",
  "",
].join("\n");

test("Pi-hole's dnsmasq lines are read from its settings file as it writes them", () => {
  expect(tomlArray(TOML, "misc", "dnsmasq_lines")).toEqual([...PHOTOS, 'txt-record=note,"a ] quoted, value"']);
});

test("a list is read from its own table, not from another table's key of the same name", () => {
  expect(tomlArray(TOML, "dns", "hosts")).toEqual(["192.168.1.1 router"]);
  expect(tomlArray(TOML, "dhcp", "hosts")).toEqual([]);
});

test("a list on one line reads the same, with a comment after it", () => {
  expect(tomlArray('[misc]\n  dnsmasq_lines = [ "a=1", "b=2" ] # mine\n', "misc", "dnsmasq_lines")).toEqual(["a=1", "b=2"]);
});

test("a file without the list, or with one this can't read, gives nothing to build on", () => {
  expect(tomlArray("", "misc", "dnsmasq_lines")).toBeUndefined();
  expect(tomlArray("[misc]\n  etc_dnsmasq_d = false\n", "misc", "dnsmasq_lines")).toBeUndefined();
  expect(tomlArray("[misc]\n  dnsmasq_lines = [ 'a=1' ]\n", "misc", "dnsmasq_lines")).toBeUndefined();
  expect(tomlArray('[misc]\n  dnsmasq_lines = [\n    "a=1",\n', "misc", "dnsmasq_lines")).toBeUndefined();
});

test("the password goes into the app's values and leaves the rest alone", () => {
  const values: Record<string, unknown> = { pihole: { web_password: "old", additional_envs: [{ name: "PIHOLE_UID", value: "568" }] }, network: { host_network: false } };
  withPassword(values, "chosen-by-owner");
  expect(values).toEqual({ pihole: { web_password: "chosen-by-owner", additional_envs: [{ name: "PIHOLE_UID", value: "568" }] }, network: { host_network: false } });
});

// On the server's own network Pi-hole would listen on every address and lose port 53 to the mesh
// client. The file HexOS writes before its first start keeps it on the server's own connection.

const CONNECTIONS = {
  lo: [{ address: "127.0.0.1" }, { address: "::1" }],
  enp6s18: [{ address: BOX }, { address: "fe80::be24:11ff:fe0d:ec12" }],
  hexos0: [{ address: "100.67.242.239" }],
  docker0: undefined,
};

test("the server's connection is the one that holds its address", () => {
  expect(interfaceOf(CONNECTIONS, BOX)).toBe("enp6s18");
  expect(interfaceOf(CONNECTIONS, "100.67.242.239")).toBe("hexos0");
  expect(interfaceOf(CONNECTIONS, "192.168.1.99")).toBeUndefined();
});

test("the file names the server's connection, so Pi-hole follows it to a new address", () => {
  expect(listenFile("enp6s18", BOX)).toBe(
    [
      "# Kept by HexOS. Pi-hole answers DNS on this server's own address and its VM connection, and nowhere else.",
      "interface=enp6s18",
      "interface=mac-hexos-shim",
      "bind-dynamic",
      "",
    ].join("\n"),
  );
});

test("a server whose connection has no name gets its address and Pi-hole's own loopback instead", () => {
  expect(listenFile(undefined, BOX)?.split("\n").slice(1)).toEqual([`listen-address=${BOX}`, "listen-address=127.0.0.1", "interface=mac-hexos-shim", "bind-dynamic", ""]);
});

// A VM on a server with no bridge can't reach the server's own address. It asks at HexOS's VM
// connection instead, and Pi-hole drops a question that arrives on a connection the file doesn't name.
test("either way Pi-hole answers the server's VMs at its VM connection", () => {
  for (const file of [listenFile("enp6s18", BOX), listenFile(undefined, BOX), listenFile("br0", BOX)]) {
    expect(file!.split("\n")).toContain("interface=mac-hexos-shim");
  }
});

test("the VM connection is never taken for the server's own", () => {
  expect(listenFile("mac-hexos-shim", BOX)).toBe(listenFile(undefined, BOX));
});

test("either way Pi-hole binds address by address, never every address at once", () => {
  for (const file of [listenFile("enp6s18", BOX), listenFile(undefined, BOX)]) {
    const lines = file!.split("\n");
    expect(lines).toContain("bind-dynamic");
    // dnsmasq refuses the two together, and bind-interfaces stops Pi-hole when the file goes stale
    expect(lines).not.toContain("bind-interfaces");
    expect(lines.some((line) => line.includes("0.0.0.0") || line === "listen-address=::")).toBe(false);
  }
});

test("a connection name that could end its line early, or the loopback, falls back to the address", () => {
  for (const name of ["enp6s18\nbind-interfaces", "a b", "lo", "", "x".repeat(16)]) {
    expect(listenFile(name, BOX)).toBe(listenFile(undefined, BOX));
  }
});

test("with no usable name and no address there is no file to write", () => {
  expect(listenFile(undefined, undefined)).toBeUndefined();
  expect(listenFile("a b", "192.168.1.20\nserver=1.2.3.4")).toBeUndefined();
});

// HexOS's record of the server's address lags a new one from the router until it heals itself. A
// file naming the old address would leave Pi-hole starting cleanly and answering nowhere on the network.
test("an address none of the server's connections holds is stale", () => {
  expect(addressIsStale(CONNECTIONS, "192.168.1.99")).toBe(true);
  expect(addressIsStale(CONNECTIONS, BOX)).toBe(false);
});

test("connections that couldn't be read, or hold only the loopback, never make an address stale", () => {
  expect(addressIsStale(undefined, BOX)).toBe(false);
  expect(addressIsStale({ lo: [{ address: "127.0.0.1" }, { address: "::1" }] }, BOX)).toBe(false);
  expect(addressIsStale(CONNECTIONS, undefined)).toBe(false);
});

/** A hook context for seedListen, with Pi-hole's dnsmasq folder in a fresh temporary folder. */
function seedContext(event: string, host: string, values?: Record<string, unknown>) {
  const folder = mkdtempSync(join(tmpdir(), "pihole-"));
  const skipped: string[] = [];
  const ctx = {
    event,
    host,
    mounts: [{ hostPath: "/mnt/apps/pihole/dnsmasq", containerPath: "/etc/dnsmasq.d", localPath: folder }],
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async (id: string) => void skipped.push(id),
    getAppValues: async () => values ?? {},
    fail: (message: string): never => {
      throw new Error(message);
    },
  } as unknown as HookContext;
  return { ctx, folder, skipped };
}

// No connection of the machine running the test holds an address from TEST-NET-3
const GONE = "203.0.113.9";

test("a stale address keeps the file a Pi-hole already has", async () => {
  const { ctx, folder } = seedContext("onBeforeUpgrade", GONE);
  const kept = "interface=enp6s18\ninterface=mac-hexos-shim\nbind-dynamic\n";
  writeFileSync(join(folder, "hexos-listen.conf"), kept);
  await seedListen(ctx);
  expect(readFileSync(join(folder, "hexos-listen.conf"), "utf-8")).toBe(kept);
});

test("a stale address fails a first install instead of writing a file that answers nowhere", async () => {
  const { ctx, folder } = seedContext("onBeforeInstall", GONE);
  await expect(seedListen(ctx)).rejects.toThrow("out of date");
  expect(existsSync(join(folder, "hexos-listen.conf"))).toBe(false);
});

test("an update leaves alone a Pi-hole moved off the server's own network", async () => {
  const { ctx, folder, skipped } = seedContext("onBeforeUpgrade", GONE, { network: { host_network: false } });
  await seedListen(ctx);
  expect(skipped).toEqual(["listen"]);
  expect(existsSync(join(folder, "hexos-listen.conf"))).toBe(false);
});

// An update restarts Pi-hole, which reads the file as it starts. That is how a Pi-hole installed
// before a change to the file gets the new one without a reinstall.
test("the listen file is kept before each update as well as before the first start", () => {
  const script = JSON.parse(readFileSync(join(import.meta.dir, "../pihole.json"), "utf-8")) as { hooks: Array<{ id: string; events: string[]; entrypoint: string }> };
  const seed = script.hooks.find((hook) => hook.entrypoint === "seedListen");
  expect(seed?.events).toEqual(["onBeforeInstall", "onBeforeUpgrade"]);
});
