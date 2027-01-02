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
  // Keeps each setting as a file, as occ would, and clears the callback address as activate-config does
  const php = `#!/bin/sh
[ "$1" = "-r" ] && exit 0
shift
echo "$*" >>"${base}/occ.log"
case "$1" in
  config:app:get) cat "${occ}/$3" 2>/dev/null || exit 1 ;;
  config:app:set) printf '%s' "\${4#--value=}" >"${occ}/$3" ;;
  richdocuments:activate-config) printf '%s' "\${2#--callback-url=}" >"${occ}/wopi_callback_url" ;;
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
    updates: 0,
    restarts: 0,
    messages: [] as string[],
    setting: (key: string) => (existsSync(`${occ}/${key}`) ? readFileSync(`${occ}/${key}`, "utf-8") : ""),
    type: (key: string, value: string) => writeFileSync(`${occ}/${key}`, value),
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/containers/json") return Response.json([{ Id: "collabora" }]);
    if (url.pathname === "/containers/collabora/json") return Response.json({ Config: { Env: box.values.collabora.additional_envs.map(({ name, value }) => `${name}=${value}`) } });
    const nextcloud = url.pathname === "/status.php";
    const https = nextcloud ? box.nextcloudHttps : !!box.values.network.certificate_id;
    if (https !== (url.protocol === "https:")) return new Response("", { status: 400 });
    if (nextcloud) return Response.json({ installed: true, maintenance: false });
    const { server_name, extra_params } = box.values.collabora;
    const scheme = extra_params.includes("--o:ssl.termination=true") ? "https" : "http";
    // TrueNAS's chart adds the app's own port to a name that has none, and Collabora leaves out 443
    const address = (/:\d+$/.test(server_name) ? server_name : `${server_name}:9980`).replace(/:443$/, "");
    return new Response(`<action urlsrc="${box.announced?.() ?? `${scheme}://${address}`}/browser/1/cool.html?"/>`);
  }) as typeof fetch;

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
      additional_envs: [{ name: "HEXOS_ANYWHERE", value: NAME }, EMBED],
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
    expect(box.values.collabora.additional_envs).toEqual([{ name: "HEXOS_ANYWHERE", value: RENAMED }, EMBED]);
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

  test("Nextcloud's own built-in editor is still replaced", async () => {
    const box = server();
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
