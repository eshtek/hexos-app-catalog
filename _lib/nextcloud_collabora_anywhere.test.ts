import { afterEach, describe, expect, mock, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import collaboraScript from "../collabora.json";
import nextcloudScript from "../nextcloud.json";
import type { ContextMount, HookContext } from "./hook_context";

// Giving a file to Nextcloud's user needs root, so the ownership is checked on a real install
mock.module("node:fs", () => ({ ...require("node:fs"), chownSync: () => {} }));
const { anywhere, collabora: connect, START_FOLDER, writeStartScript } = await import("../nextcloud/startup");
const { follow, useAnywhere, useHome } = await import("../collabora/anywhere");
const { withHttps } = await import("../collabora/configure");

// A document at Nextcloud's Anywhere address loads from the address Collabora announces. At home that is
// http on the LAN, which the browser blocks there. Collabora's hooks move that address on the owner's
// click, and Nextcloud's link follows it, run against the real start-up script with a stand-in for occ.

const HOME = "10.0.0.5:9980";
const NAME = "collabora.k7q2m9.example.com";
const RENAMED = "office.k7q2m9.example.com";
const NEXTCLOUD = "http://10.0.0.5:30027";
const EMBED = { name: "content_security_policy", value: "frame-ancestors https://*.k7q2m9.example.com" };
/** What a Collabora HexOS moved has: where it went, and the policy HexOS added. */
const MOVED = (name: string) => [{ name: "HEXOS_ANYWHERE", value: name }, { name: "HEXOS_ANYWHERE_POLICY", value: EMBED.value }, EMBED];

const realFetch = globalThis.fetch;
const dirs: string[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type CollaboraValues = { collabora: { server_name: string; extra_params: string[]; additional_envs: Array<{ name: string; value: string }> }; network: { certificate_id?: number } };

/** One server with both apps. Collabora announces the address and scheme its own settings say. */
function server() {
  const base = mkdtempSync(join(tmpdir(), "nextcloud-collabora-"));
  dirs.push(base);
  const mount: ContextMount = { hostPath: "/mnt/tank/Applications/nextcloud/startup", containerPath: START_FOLDER, localPath: base };
  writeStartScript(mount);
  const occ = `${base}/occ`;
  const bin = `${base}/bin`;
  for (const dir of [occ, bin]) mkdirSync(dir, { recursive: true });
  // Keeps each setting as a file, as occ would. activate-config clears the callback address and writes
  // what Collabora announces over the public one, as richdocuments' does. `once` is a fault the next call meets
  const php = `#!/bin/sh
once() { rm "${base}/once-$1" 2>/dev/null; }
[ "$1" = "-r" ] && exit 0
shift
echo "$*" >>"${base}/occ.log"
case "$1" in
  config:app:get)
    once "get-$3-fails" && exit 1
    # A key that isn't there is an exit 1 too, unless a default value is given
    cat "${occ}/$3" 2>/dev/null || { [ "$4" = --default-value= ] || exit 1; } ;;
  config:app:set)
    once "set-$3-fails" && exit 1
    if [ "$3" = public_wopi_url ]; then
      once restore-fails && exit 1
      once restore-lost && exit 0
    fi
    printf '%s' "\${4#--value=}" >"${occ}/$3" ;;
  richdocuments:activate-config)
    printf '%s' "\${2#--callback-url=}" >"${occ}/wopi_callback_url"
    once activate-refused && exit 1
    once activate-keeps && exit 0
    cat "${base}/announced" >"${occ}/public_wopi_url"
    once activate-unread && : >"${base}/once-get-public_wopi_url-fails"
    once activate-fails && exit 1 ;;
  config:system:get) cat "${occ}/$2" 2>/dev/null || { [ "$2" = trusted_domains ] && echo localhost; } ;;
  config:system:set) echo "\${4#--value=}" >>"${occ}/$2" ;;
esac
exit 0
`;
  for (const [name, text] of Object.entries({ php, sleep: "#!/bin/sh\n", curl: "#!/bin/sh\n", timeout: '#!/bin/sh\nshift\nexec "$@"\n' })) {
    writeFileSync(`${bin}/${name}`, text);
    chmodSync(`${bin}/${name}`, 0o755);
  }

  const box = {
    base,
    names: { collabora: [] as string[], nextcloud: [] as string[] },
    values: {
      collabora: { server_name: HOME, extra_params: ["--o:welcome.enable=false", "--o:ssl.termination=false"], additional_envs: [] },
      network: {},
    } as CollaboraValues,
    /** Set to hold back what Collabora announces, as while its own step still runs. */
    announced: undefined as (() => string) | undefined,
    nextcloudHttps: false,
    /** How many of the next asks Collabora doesn't answer, as while it restarts. */
    silent: 0,
    /** Whether Docker lists no container for Collabora, as while it is being updated. */
    noContainer: false,
    updates: 0,
    restarts: 0,
    messages: [] as string[],
    setting: (key: string) => (existsSync(`${occ}/${key}`) ? readFileSync(`${occ}/${key}`, "utf-8") : ""),
    type: (key: string, value: string) => writeFileSync(`${occ}/${key}`, value),
    forget: (key: string) => rmSync(`${occ}/${key}`),
    /** One fault of occ: activate-config fails before or after it writes the public address, or keeps it, its restore fails or is lost, the read after it fails, or any read or write fails. */
    once: (fault: "activate-refused" | "activate-fails" | "activate-keeps" | "restore-fails" | "restore-lost" | "activate-unread" | `${"get" | "set"}-${string}-fails`) => writeFileSync(`${base}/once-${fault}`, ""),
    file: (name: string) => (existsSync(`${base}/hexos/${name}`) ? readFileSync(`${base}/hexos/${name}`, "utf-8") : undefined),
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/containers/json") return Response.json(box.noContainer ? [] : [{ Id: "collabora" }]);
    if (url.pathname === "/containers/collabora/json") return Response.json({ Config: { Env: box.values.collabora.additional_envs.map(({ name, value }) => `${name}=${value}`) } });
    const nextcloud = url.pathname === "/status.php";
    const https = nextcloud ? box.nextcloudHttps : !!box.values.network.certificate_id;
    if (https !== (url.protocol === "https:")) return new Response("", { status: 400 });
    if (nextcloud) return Response.json({ installed: true, maintenance: false });
    if (box.silent > 0) {
      box.silent--;
      return new Response("", { status: 503 });
    }
    return new Response(`<action urlsrc="${announces()}/browser/1/cool.html?"/>`);
  }) as typeof fetch;
  const announces = () => {
    const { server_name, extra_params } = box.values.collabora;
    const scheme = extra_params.includes("--o:ssl.termination=true") ? "https" : "http";
    // TrueNAS's chart adds the app's own port to a name that has none, and Collabora leaves out 443
    const address = (/:\d+$/.test(server_name) ? server_name : `${server_name}:9980`).replace(/:443$/, "");
    return box.announced?.() ?? `${scheme}://${address}`;
  };

  const shared = {
    host: "10.0.0.5",
    registerCheckpoints: async () => {},
    emitCheckpoint: async (_id: string, message?: string) => void (message && box.messages.push(message)),
    skipCheckpoint: async (_id: string, message?: string) => void (message && box.messages.push(message)),
    sleep: async () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
  };
  const collabora = {
    ...shared,
    port: 9980,
    readRemoteAddresses: async () => ({ names: box.names.collabora }),
    getAppValues: async () => structuredClone(box.values),
    updateAppValues: async (change: (values: Record<string, unknown>) => void) => {
      const next = structuredClone(box.values);
      change(next);
      const changed = JSON.stringify(next) !== JSON.stringify(box.values);
      if (changed) box.updates++;
      box.values = next;
      return changed;
    },
  } as unknown as HookContext;
  const nextcloud = {
    ...shared,
    port: 30027,
    baseUrl: NEXTCLOUD,
    mounts: [mount],
    getInstalledAppUrl: async () => `http://${HOME}`,
    readRemoteAddresses: async (app?: string) => ({ names: app ? box.names.collabora : box.names.nextcloud }),
    restartApp: async () => {
      box.restarts++;
      writeFileSync(`${base}/announced`, announces());
      writeFileSync(`${base}/run.sh`, readFileSync(`${base}/hexos-start.sh`, "utf-8").replaceAll(START_FOLDER, base));
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      await Bun.spawn(["sh", `${base}/run.sh`, "--work"], { env, stdout: "ignore", stderr: "ignore" }).exited;
    },
  } as unknown as HookContext;
  return Object.assign(box, { ctx: { collabora, nextcloud } });
}

/** Both apps linked at home, and Collabora with an Anywhere address. */
async function linked() {
  const box = server();
  await connect(box.ctx.nextcloud);
  box.names.collabora = [NAME];
  return box;
}

describe("Collabora's address", () => {
  test("the owner's click makes Collabora announce its Anywhere address, and lets the other apps' addresses embed it", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    expect(box.values.collabora).toEqual({
      server_name: `${NAME}:443`,
      extra_params: ["--o:welcome.enable=false", "--o:ssl.termination=true"],
      additional_envs: MOVED(NAME),
    });
    expect(box.messages.at(-1)).toContain("Run Connect to Collabora from Nextcloud's Connections tab");
  });

  test("turning Anywhere on without that click changes nothing, so home stays as it was", async () => {
    const box = await linked();
    await follow(box.ctx.collabora);
    expect(box.updates).toBe(0);
    expect(box.values.collabora.server_name).toBe(HOME);
  });

  test("with no Anywhere address, the click says to turn it on first", async () => {
    const box = server();
    await useAnywhere(box.ctx.collabora);
    expect(box.updates).toBe(0);
    expect(box.messages).toContain("Turn on HexOS Anywhere for Collabora first, then run this again");
  });

  test.each([["useAnywhere", useAnywhere], ["follow", follow], ["useHome", useHome]])("an address the owner typed is left alone by %s", async (_name, hook) => {
    const box = await linked();
    box.values.collabora.server_name = "office.owner.example";
    box.values.collabora.additional_envs = [{ name: "HEXOS_ANYWHERE", value: NAME }];
    await hook(box.ctx.collabora);
    expect(box.updates).toBe(0);
    expect(box.values.collabora.server_name).toBe("office.owner.example");
  });

  test.each([
    ["192.0.2.44:9980", "another IP on the same port"],
    ["10.0.0.5:9981", "the server's IP on another port"],
  ])("%s (%s) is the owner's, so turning it on, following and going back keep it and say so", async (address) => {
    for (const marked of [false, true]) {
      for (const hook of marked ? [useAnywhere, follow, useHome] : [useAnywhere, useHome]) {
        const box = await linked();
        box.values.collabora.server_name = address;
        if (marked) box.values.collabora.additional_envs = MOVED(NAME);
        await hook(box.ctx.collabora);
        expect(box.updates).toBe(0);
        expect(box.values.collabora.server_name).toBe(address);
        expect(box.messages.at(-1)).toContain(`Collabora uses ${address}, which HexOS didn't set, so HexOS leaves it as it is`);
      }
    }
  });

  test("an empty address counts as home", async () => {
    const box = await linked();
    box.values.collabora.server_name = "";
    await useAnywhere(box.ctx.collabora);
    expect(box.values.collabora.server_name).toBe(`${NAME}:443`);
  });

  test("after the server's IP changed, its old address is kept and the step says what to set, and a moved Collabora goes home to the new one", async () => {
    const box = await linked();
    Object.assign(box.ctx.collabora, { host: "10.0.0.9" });
    await useAnywhere(box.ctx.collabora);
    expect(box.values.collabora.server_name).toBe(HOME);
    expect(box.messages.at(-1)).toContain("If that is this server's old address, set Collabora's Server Name to 10.0.0.9:9980");

    const moved = await linked();
    await useAnywhere(moved.ctx.collabora);
    Object.assign(moved.ctx.collabora, { host: "10.0.0.9" });
    await useHome(moved.ctx.collabora);
    expect(moved.values.collabora.server_name).toBe("10.0.0.9:9980");
  });

  test("a second click changes nothing, also after another step added a setting at the end", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    box.values.collabora.extra_params.push("--o:languagetool.enabled=true");
    box.values.collabora.additional_envs.push({ name: "OWNERS", value: "1" });
    await useAnywhere(box.ctx.collabora);
    expect(box.updates).toBe(1);
  });

  test("a rename is followed, and turning the address off moves Collabora home", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    box.names.collabora = [RENAMED];
    await follow(box.ctx.collabora);
    expect(box.values.collabora.server_name).toBe(`${RENAMED}:443`);
    expect(box.values.collabora.additional_envs).toEqual(MOVED(RENAMED));
    box.names.collabora = [];
    await follow(box.ctx.collabora);
    expect(box.values.collabora).toEqual({ server_name: HOME, extra_params: ["--o:welcome.enable=false", "--o:ssl.termination=false"], additional_envs: [] });
  });

  test("a setup update writes the home address back, and the follower sets the Anywhere address again", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    box.values.collabora.server_name = HOME;
    box.values.collabora.extra_params = ["--o:ssl.termination=false"];
    await follow(box.ctx.collabora);
    expect(box.values.collabora.server_name).toBe(`${NAME}:443`);
    expect(box.values.collabora.extra_params).toEqual(["--o:ssl.termination=true"]);
  });

  test("a policy of the owner's own is kept, there and back", async () => {
    const box = await linked();
    const owners = "img-src https://pictures.example";
    box.values.collabora.additional_envs = [{ name: EMBED.name, value: owners }];
    await useAnywhere(box.ctx.collabora);
    await follow(box.ctx.collabora);
    expect(box.values.collabora.additional_envs[0]).toEqual({ name: EMBED.name, value: `${owners}; ${EMBED.value}` });
    await useHome(box.ctx.collabora);
    expect(box.values.collabora.additional_envs).toEqual([{ name: EMBED.name, value: owners }]);
  });

  test("the owner's own frame-ancestors isn't widened: the step changes nothing and says what to add", async () => {
    const box = await linked();
    const owners = [{ name: EMBED.name, value: "img-src *; Frame-Ancestors https://intranet.example" }];
    box.values.collabora.additional_envs = owners;
    await useAnywhere(box.ctx.collabora);
    expect(box.updates).toBe(0);
    expect(box.values.collabora.additional_envs).toEqual(owners);
    expect(box.messages.at(-1)).toContain("nothing was changed. Add https://*.k7q2m9.example.com to its frame-ancestors");
  });

  test("a frame-ancestors of the owner's that lets the Anywhere addresses in is used as it is, there and back", async () => {
    const box = await linked();
    const owners = { name: EMBED.name, value: "frame-ancestors https://intranet.example https://*.k7q2m9.example.com" };
    box.values.collabora.additional_envs = [owners];
    await useAnywhere(box.ctx.collabora);
    expect(box.values.collabora.server_name).toBe(`${NAME}:443`);
    expect(box.values.collabora.additional_envs).toEqual([owners, { name: "HEXOS_ANYWHERE", value: NAME }]);
    // A name somewhere else isn't in the owner's list, so the follower keeps what there is
    box.names.collabora = ["office.owner.example"];
    await follow(box.ctx.collabora);
    expect(box.updates).toBe(1);
    expect(box.messages.at(-1)).toContain("nothing was changed");
    await useHome(box.ctx.collabora);
    expect(box.values.collabora.additional_envs).toEqual([owners]);
  });

  test.each([
    ["the button", (box: Awaited<ReturnType<typeof linked>>) => useHome(box.ctx.collabora)],
    ["turning the address off", (box: Awaited<ReturnType<typeof linked>>) => {
      box.names.collabora = [];
      return follow(box.ctx.collabora);
    }],
  ])("a frame-ancestors of the owner's that is exactly what HexOS would add stays after a rename and the way home by %s", async (_way, goHome) => {
    const box = await linked();
    box.values.collabora.additional_envs = [EMBED];
    await useAnywhere(box.ctx.collabora);
    expect(box.values.collabora.additional_envs).toEqual([EMBED, { name: "HEXOS_ANYWHERE", value: NAME }]);
    box.names.collabora = [RENAMED];
    await follow(box.ctx.collabora);
    await goHome(box);
    expect(box.values.collabora.server_name).toBe(HOME);
    expect(box.values.collabora.additional_envs).toEqual([EMBED]);
  });

  test("the way back keeps the https OpenCloud needs", async () => {
    const box = await linked();
    withHttps(box.values as unknown as Record<string, unknown>);
    const before = structuredClone(box.values);
    await useAnywhere(box.ctx.collabora);
    await useHome(box.ctx.collabora);
    expect(box.values).toEqual(before);
  });

  test("the step says what it costs at home, and that Require sign-in has to be off, before the click", () => {
    const summary = collaboraScript.hooks.find(({ id }) => id === "use-anywhere-address")?.summary;
    expect(summary).toContain("Nextcloud and OpenCloud documents stop opening at their home addresses until you move it back");
    expect(summary).toContain("Turn Require sign-in off for Collabora");
  });

  test("HexOS runs only the follower on its own; moving there and back are the owner's clicks", () => {
    const steps = collaboraScript.hooks.filter((hook) => hook.script === "collabora/anywhere.ts") as Array<{ entrypoint: string; events?: string[]; rerunsOn?: string[] }>;
    expect(steps.map((hook) => [hook.entrypoint, hook.events, hook.rerunsOn])).toEqual([
      ["useAnywhere", ["userAction"], undefined],
      ["follow", ["userAction"], ["remote-address"]],
      ["useHome", ["userAction"], undefined],
    ]);
  });
});

describe("Nextcloud's link to Collabora", () => {
  test("at home it writes what it always did, so a Nextcloud connected before this doesn't restart", async () => {
    const box = await linked();
    expect(readFileSync(`${box.base}/hexos/collabora.applied`, "utf-8")).toBe(`url=http://${HOME}\n`);
    expect(box.setting("wopi_callback_url")).toBe("");
    await connect(box.ctx.nextcloud);
    expect(box.restarts).toBe(1);
  });

  test("once Collabora announces its Anywhere address, Nextcloud uses it and has Collabora call it at home", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("wopi_url")).toBe(`http://${HOME}`);
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
    expect(box.setting("wopi_callback_url")).toBe(NEXTCLOUD);
  });

  test("a Nextcloud with a certificate is called over https", async () => {
    const box = await linked();
    box.nextcloudHttps = true;
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("wopi_callback_url")).toBe("https://10.0.0.5:30027");
  });

  test("a rename is waited for while Collabora still announces the old address", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    box.names.collabora = [RENAMED];
    let asked = 0;
    box.announced = () => (++asked < 4 ? `https://${NAME}` : `https://${RENAMED}`);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe(`https://${RENAMED}`);
  });

  test("a Collabora with a certificate that is restarting is asked over https again once it is back", async () => {
    const box = await linked();
    withHttps(box.values as unknown as Record<string, unknown>);
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    box.names.collabora = [RENAMED];
    await follow(box.ctx.collabora);
    const up = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/hosting/discovery") && ++asked < 4 ? Promise.reject(new Error("restarting")) : up(input, init)) as typeof fetch;
    await connect(box.ctx.nextcloud);
    expect(box.setting("wopi_url")).toBe(`https://${HOME}`);
    expect(box.setting("public_wopi_url")).toBe(`https://${RENAMED}`);
  });

  test("one missed answer on a first connection isn't taken for home", async () => {
    const box = server();
    box.names.collabora = [NAME];
    await useAnywhere(box.ctx.collabora);
    box.silent = 1;
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
    expect(box.setting("wopi_callback_url")).toBe(NEXTCLOUD);
  });

  test("nor is one on the way from home to its Anywhere address, or a container that isn't there yet", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    box.silent = 1;
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);

    const updating = await linked();
    await useAnywhere(updating.ctx.collabora);
    updating.noContainer = true;
    let asked = 0;
    updating.announced = () => {
      if (++asked === 3) updating.noContainer = false;
      return asked < 4 ? `http://${HOME}` : `https://${NAME}`;
    };
    await connect(updating.ctx.nextcloud);
    expect(updating.setting("public_wopi_url")).toBe(`https://${NAME}`);
  });

  test("a Collabora that was public and never answers leaves Nextcloud's settings as they were", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    const wanted = readFileSync(`${box.base}/hexos/collabora.wanted`, "utf-8");
    box.silent = Number.POSITIVE_INFINITY;
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("couldn't read which address Collabora uses, so Nextcloud keeps its settings");
    expect(box.restarts).toBe(2);
    expect(readFileSync(`${box.base}/hexos/collabora.wanted`, "utf-8")).toBe(wanted);
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
  });

  test("a Collabora that is truly at home connects at home after a missed answer, over https when it has a certificate", async () => {
    const box = server();
    box.silent = 1;
    await connect(box.ctx.nextcloud);
    expect(readFileSync(`${box.base}/hexos/collabora.applied`, "utf-8")).toBe(`url=http://${HOME}\n`);

    const secure = server();
    withHttps(secure.values as unknown as Record<string, unknown>);
    secure.silent = 1;
    await connect(secure.ctx.nextcloud);
    expect(readFileSync(`${secure.base}/hexos/collabora.applied`, "utf-8")).toBe(`url=https://${HOME}\n`);
  });

  test("the address Collabora answered at is the one Nextcloud gets, also when the next answer is missed", async () => {
    const box = server();
    withHttps(box.values as unknown as Record<string, unknown>);
    let asked = 0;
    box.announced = () => {
      if (++asked === 2) box.silent = 1;
      return `https://${HOME}`;
    };
    await connect(box.ctx.nextcloud);
    expect(box.setting("wopi_url")).toBe(`https://${HOME}`);
  });

  test("an IP the owner gave a Collabora that was moved before is used as it is, without waiting", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    box.values.collabora.server_name = "192.0.2.44:9980";
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe("https://192.0.2.44:9980");
  });

  test("a setup update that writes Collabora's home address back is waited out, so Nextcloud isn't moved home", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    let asked = 0;
    box.announced = () => (++asked < 4 ? `http://${HOME}` : `https://${NAME}`);
    await connect(box.ctx.nextcloud);
    expect(box.restarts).toBe(2);
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
  });

  test("after the way back, Nextcloud goes home at once although Collabora's Anywhere is still on", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    await useHome(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe(`http://${HOME}`);
  });

  test("a Collabora that keeps an old address stops the link instead of saving it", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    box.names.collabora = [];
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("still uses an old Anywhere address");
    expect(box.restarts).toBe(2);
  });

  test("back home, the Anywhere address and the callback HexOS set are gone", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    box.names.collabora = [];
    await follow(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe(`http://${HOME}`);
    expect(box.setting("wopi_callback_url")).toBe("");
  });

  test("an editor address the owner typed in Nextcloud is never changed, and the link says so", async () => {
    const box = await linked();
    box.type("wopi_url", "https://office.owner.example");
    box.type("public_wopi_url", "https://office.owner.example");
    await useAnywhere(box.ctx.collabora);
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("an editor address you set yourself");
    expect(box.setting("wopi_url")).toBe("https://office.owner.example");
    expect(box.setting("public_wopi_url")).toBe("https://office.owner.example");
    // Nor does a later start connect it by itself, once the owner cleared the address
    box.type("wopi_url", "");
    await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
    expect(box.setting("wopi_url")).toBe("");
  });

  test("a public editor address the owner typed beside HexOS's own editor address is kept both ways, and the link says so", async () => {
    const box = await linked();
    box.type("public_wopi_url", "https://office.owner.example/");
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe("https://office.owner.example");
    expect(box.setting("wopi_callback_url")).toBe(NEXTCLOUD);
    expect(box.messages.at(-1)).toBe("Documents still load from https://office.owner.example, a public address in Nextcloud that HexOS has no record of setting, so HexOS left it as it is.");
    await useHome(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe("https://office.owner.example");
  });

  test("a public address Nextcloud took from Collabora itself isn't the owner's, so it still follows", async () => {
    const box = server();
    // Collabora announces another address than the one HexOS connects to, and Nextcloud saves that one
    box.announced = () => "http://192.0.2.44:9980";
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe("http://192.0.2.44:9980");
    box.announced = undefined;
    box.names.collabora = [NAME];
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
  });

  test.each([
    ["activate-config writes the announced address and then fails", "activate-fails"],
    ["the restore fails", "restore-fails"],
    ["the restore reports success and saves nothing", "restore-lost"],
  ] as const)("when %s, the owner's public address is put back at the next start", async (_case, fault) => {
    const box = await linked();
    box.type("public_wopi_url", "https://office.owner.example");
    await useAnywhere(box.ctx.collabora);
    box.once(fault);
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
    expect(box.file("collabora.public")).toBe("https://office.owner.example\n");
    await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
    expect(box.setting("public_wopi_url")).toBe("https://office.owner.example");
    expect(box.file("collabora.applied")).toContain(`public=https://${NAME}`);
    expect(box.file("collabora.public")).toBeUndefined();
  });

  test.each(["activate-fails", "restore-fails", "restore-lost"] as const)("after %s, a start that can't read the editor address changes nothing, and the next one puts the owner's public address back", async (fault) => {
    const box = await linked();
    box.type("public_wopi_url", "https://office.owner.example");
    await useAnywhere(box.ctx.collabora);
    box.once(fault);
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    const start = box.ctx.nextcloud.restartApp as () => Promise<void>;
    box.once("get-wopi_url-fails");
    await start();
    expect(box.file("collabora.public")).toBe("https://office.owner.example\n");
    expect(box.file("collabora.applied")).toBeUndefined();
    await start();
    expect(box.setting("public_wopi_url")).toBe("https://office.owner.example");
    expect(box.file("collabora.applied")).toContain(`public=https://${NAME}`);
    expect(box.file("collabora.public")).toBeUndefined();
  });

  test.each([
    ["the owner cleared", (box: ReturnType<typeof server>) => box.type("wopi_url", "")],
    ["that isn't there", (box: ReturnType<typeof server>) => box.forget("wopi_url")],
  ] as const)("an editor address %s is told from a failed read: only a start that can read it drops the public address", async (_case, clear) => {
    const box = await linked();
    box.type("public_wopi_url", "https://office.owner.example");
    await useAnywhere(box.ctx.collabora);
    box.once("activate-fails");
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    clear(box);
    const start = box.ctx.nextcloud.restartApp as () => Promise<void>;
    box.once("get-wopi_url-fails");
    await start();
    expect(box.file("collabora.public")).toBe("https://office.owner.example\n");
    await start();
    expect(box.setting("wopi_url")).toBe(`http://${HOME}`);
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
    expect(box.file("collabora.public")).toBeUndefined();
  });

  test.each([
    ["public_wopi_url", "https://office.owner.example"],
    ["wopi_callback_url", "http://nextcloud.lan"],
  ] as const)("a failed read of %s doesn't lose the address the owner typed there", async (key, address) => {
    const box = await linked();
    box.type(key, address);
    await useAnywhere(box.ctx.collabora);
    box.once(`get-${key}-fails`);
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    expect(box.setting(key)).toBe(address);
    await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
    expect(box.setting(key)).toBe(address);
    expect(box.file("collabora.applied")).toContain(`public=https://${NAME}`);
  });

  test.each([
    ["the callback address can't be read", "get-wopi_callback_url-fails"],
    ["the editor address can't be written", "set-wopi_url-fails"],
  ] as const)("when %s, no address is saved, so the one the owner changes it to before the next start is kept", async (_case, fault) => {
    const box = await linked();
    box.type("public_wopi_url", "https://office.owner.example");
    await useAnywhere(box.ctx.collabora);
    box.once(fault);
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    expect(box.file("collabora.public")).toBeUndefined();
    box.type("public_wopi_url", "https://new.owner.example");
    await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
    expect(box.setting("public_wopi_url")).toBe("https://new.owner.example");
    expect(box.file("collabora.applied")).toContain(`public=https://${NAME}`);
  });

  test.each([
    ["the owner clears", (box: ReturnType<typeof server>) => box.type("public_wopi_url", "")],
    ["that is gone", (box: ReturnType<typeof server>) => box.forget("public_wopi_url")],
  ] as const)("a public address %s after a failed callback read isn't put back", async (_case, clear) => {
    const box = await linked();
    box.type("public_wopi_url", "https://office.owner.example");
    await useAnywhere(box.ctx.collabora);
    box.once("get-wopi_callback_url-fails");
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    clear(box);
    await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
  });

  test.each([
    ["changes the public address", (box: ReturnType<typeof server>) => box.type("public_wopi_url", "https://new.owner.example"), "https://new.owner.example"],
    ["clears it", (box: ReturnType<typeof server>) => box.type("public_wopi_url", ""), `https://${NAME}`],
    ["leaves it", () => {}, "https://office.owner.example"],
  ] as const)("when activate-config can't reach Collabora and the owner then %s, the next start goes by what Nextcloud has", async (_case, change, expected) => {
    const box = await linked();
    box.type("public_wopi_url", "https://office.owner.example/");
    await useAnywhere(box.ctx.collabora);
    box.once("activate-refused");
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    expect(box.setting("public_wopi_url")).toBe("https://office.owner.example/");
    expect(box.file("collabora.public")).toBeUndefined();
    change(box);
    await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
    expect(box.setting("public_wopi_url")).toBe(expected);
    expect(box.file("collabora.applied")).toContain(`public=https://${NAME}`);
    expect(box.file("collabora.public")).toBeUndefined();
  });

  test.each([
    ["the owner's public address is put back", "activate-fails", "https://office.owner.example"],
    ["the owner's public address is put back", "restore-fails", "https://office.owner.example"],
    ["Nextcloud gets the home address", "activate-fails", undefined],
  ] as const)("when Collabora goes home after an Anywhere address didn't finish, %s (%s, %s)", async (_case, fault, owner) => {
    for (const interrupted of [false, true]) {
      const box = await linked();
      if (owner) box.type("public_wopi_url", owner);
      await useAnywhere(box.ctx.collabora);
      box.once(fault);
      await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
      expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
      await useHome(box.ctx.collabora);
      if (interrupted) {
        box.once("get-wopi_url-fails");
        await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
        await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
      } else await connect(box.ctx.nextcloud);
      expect(box.setting("public_wopi_url")).toBe(owner ?? `http://${HOME}`);
      expect(box.setting("wopi_callback_url")).toBe("");
      expect(box.file("collabora.applied")).toBe(`url=http://${HOME}\n`);
    }
  });

  test("an address only the last record names is still HexOS's after a try that didn't finish", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    rmSync(`${box.base}/hexos/collabora.set`);
    box.names.collabora = [RENAMED];
    await useAnywhere(box.ctx.collabora);
    box.once("set-wopi_url-fails");
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
    expect(box.setting("public_wopi_url")).toBe(`https://${RENAMED}`);
  });

  test("a saved public address dropped with the editor address stays dropped when that start stops before activate-config", async () => {
    const box = await linked();
    box.type("public_wopi_url", "https://office.owner.example");
    await useAnywhere(box.ctx.collabora);
    box.once("activate-fails");
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    box.type("wopi_url", "");
    const start = box.ctx.nextcloud.restartApp as () => Promise<void>;
    box.once("set-public_wopi_url-fails");
    await start();
    await start();
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
  });

  const OWNER = "https://office.owner.example";
  test.each([
    ["nothing changed, so it follows", () => {}, `https://${RENAMED}`],
    ["the owner typed one, so it is kept", (box: ReturnType<typeof server>) => box.type("public_wopi_url", OWNER), OWNER],
    ["the owner typed the one Collabora announced, so it is kept", (box: ReturnType<typeof server>) => box.type("public_wopi_url", "http://192.0.2.44:9980"), "http://192.0.2.44:9980"],
    ["the owner cleared it, so it follows", (box: ReturnType<typeof server>) => box.type("public_wopi_url", ""), `https://${RENAMED}`],
    ["it is gone, so it follows", (box: ReturnType<typeof server>) => box.forget("public_wopi_url"), `https://${RENAMED}`],
  ] as const)("the public address can't be read after activate-config, which wrote one HexOS doesn't know; before the next start %s", async (_case, change, expected) => {
    const box = server();
    box.announced = () => "http://192.0.2.44:9980";
    box.once("activate-unread");
    await expect(connect(box.ctx.nextcloud)).rejects.toThrow("didn't finish connecting");
    expect(box.file("collabora.applied")).toBeUndefined();
    change(box);
    await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
    expect(box.file("collabora.applied")).toBe(`url=http://${HOME}\n`);
    box.announced = undefined;
    box.names.collabora = [RENAMED];
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe(expected);
  });

  test("a public address activate-config leaves in place isn't listed as HexOS's, so a later rename keeps it", async () => {
    const box = await linked();
    box.type("public_wopi_url", "https://office.owner.example");
    await useAnywhere(box.ctx.collabora);
    box.once("activate-keeps");
    await connect(box.ctx.nextcloud);
    expect(box.file("collabora.set")).not.toContain("office.owner.example");
    expect(box.file("collabora.public")).toBeUndefined();
    box.names.collabora = [RENAMED];
    await follow(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe("https://office.owner.example");
  });

  test("a public address only the last collabora.applied records is HexOS's, so it still follows a rename", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    rmSync(`${box.base}/hexos/collabora.set`);
    box.names.collabora = [RENAMED];
    await follow(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe(`https://${RENAMED}`);
  });

  test("once the owner clears the editor address, the public one left beside it is replaced", async () => {
    const box = await linked();
    box.type("wopi_url", "");
    box.type("public_wopi_url", "https://office.owner.example");
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("public_wopi_url")).toBe(`https://${NAME}`);
  });

  test("Nextcloud's own built-in editor is still replaced", async () => {
    const box = server();
    box.type("public_wopi_url", "https://10.0.0.5");
    box.type("wopi_url", "https://10.0.0.5/custom_apps/richdocumentscode/proxy.php?req=");
    await connect(box.ctx.nextcloud);
    expect(box.setting("wopi_url")).toBe(`http://${HOME}`);
  });

  test("a callback address the owner typed is kept both ways", async () => {
    const box = await linked();
    box.type("wopi_callback_url", "http://nextcloud.lan");
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("wopi_callback_url")).toBe("http://nextcloud.lan");
    await useHome(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(box.setting("wopi_callback_url")).toBe("http://nextcloud.lan");
  });

  test("a start that stops halfway home doesn't make HexOS's own callback look like the owner's", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    await useHome(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    // As it was left before the last command cleared it
    box.type("wopi_callback_url", NEXTCLOUD);
    rmSync(`${box.base}/hexos/collabora.applied`);
    await (box.ctx.nextcloud.restartApp as () => Promise<void>)();
    expect(box.setting("wopi_callback_url")).toBe("");
  });

  test("HexOS runs the link again when an address changes", () => {
    const link = nextcloudScript.hooks.find(({ id }) => id === "connect-collabora") as { rerunsOn?: string[] };
    expect(link.rerunsOn).toEqual(["remote-address"]);
  });
});

describe("Enable Anywhere for Nextcloud", () => {
  const needs = async (box: ReturnType<typeof server>) => {
    box.names.nextcloud = ["nextcloud.k7q2m9.example.com"];
    await anywhere(box.ctx.nextcloud);
    return box.messages.find((message) => message.startsWith("To open documents"));
  };

  test("says Collabora needs Anywhere too", async () => {
    const box = await linked();
    box.names.collabora = [];
    expect(await needs(box)).toBe("To open documents at this address, turn on HexOS Anywhere for Collabora too, then run Enable Anywhere for Collabora from Collabora's page.");
  });

  test("says which step is left when Collabora's Anywhere is already on", async () => {
    expect(await needs(await linked())).toBe("To open documents at this address, run Enable Anywhere for Collabora from Collabora's page.");
  });

  test("says nothing about Collabora once it is moved, or when it isn't linked", async () => {
    const box = await linked();
    await useAnywhere(box.ctx.collabora);
    await connect(box.ctx.nextcloud);
    expect(await needs(box)).toBeUndefined();
    expect(await needs(server())).toBeUndefined();
  });
});
