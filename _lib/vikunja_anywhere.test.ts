import { expect, test } from "bun:test";

import vikunja from "../vikunja.json";
import { follow, useAnywhere, useHome } from "../vikunja/anywhere";
import type { HookContext } from "./hook_context";

// Vikunja's page calls the one address in its settings, so at its Anywhere address nobody could sign
// in. HexOS moves that address on the owner's click only, and then follows only the address it set.

const HOME = "http://10.0.0.5:30107";
const NAME = "vikunja.k7q2m9.example.net";
const AWAY = `https://${NAME}`;
const RENAMED = "tasks.k7q2m9.example.net";
const OWN = "https://tasks.owner.example";
const SMTP = { name: "VIKUNJA_MAILER_ENABLED", value: "true" };
const ours = (value: string) => ({ name: "HEXOS_ANYWHERE_URL", value });

function box(url: string, names: string[], additional_envs: object[] = [SMTP]) {
  const values = {
    vikunja: { url, max_file_size: 50, jwt_secret: "kept", additional_envs },
    postgres: { password: "kept" },
    storage: { data: { host_path: "/mnt/apps/vikunja/data" } },
  };
  const b = { values, names, updates: 0, said: "" };
  const say = async (_id: string, message?: string) => void (message && (b.said = message));
  const ctx = {
    host: "10.0.0.5",
    port: 30107,
    registerCheckpoints: async () => {},
    emitCheckpoint: say,
    skipCheckpoint: say,
    fail: (message: string) => {
      throw new Error(message);
    },
    readRemoteAddresses: async () => ({ names: b.names }),
    updateAppValues: async (change: (v: Record<string, unknown>) => void) => {
      const next = structuredClone(b.values);
      change(next);
      if (Bun.deepEquals(next, b.values)) return false;
      b.values = next;
      b.updates++;
      return true;
    },
  } as unknown as HookContext;
  return Object.assign(b, { ctx });
}

test("the click moves Vikunja in one update and changes nothing else", async () => {
  const b = box(HOME, [NAME]);
  const before = structuredClone(b.values);
  await useAnywhere(b.ctx);
  expect(b.values).toEqual({ ...before, vikunja: { ...before.vikunja, url: AWAY, additional_envs: [SMTP, ours(AWAY)] } });
  expect(b.said).toContain(AWAY);
  await useAnywhere(b.ctx);
  await follow(b.ctx);
  expect(b.updates).toBe(1);
});

test("without a click, turning Anywhere on, renaming it or turning it off changes nothing", async () => {
  for (const url of [HOME, OWN]) {
    for (const names of [[NAME], [RENAMED], []]) {
      const b = box(url, names);
      await follow(b.ctx);
      expect(b.updates).toBe(0);
    }
  }
});

test("a moved Vikunja follows a rename, and goes home when Anywhere is turned off", async () => {
  const b = box(HOME, [NAME]);
  await useAnywhere(b.ctx);
  b.names = [RENAMED];
  await follow(b.ctx);
  expect(b.values.vikunja).toMatchObject({ url: `https://${RENAMED}`, additional_envs: [SMTP, ours(`https://${RENAMED}`)] });
  b.names = [];
  await follow(b.ctx);
  expect(b.values.vikunja).toMatchObject({ url: HOME, additional_envs: [SMTP] });
  expect(b.updates).toBe(3);
});

test("Use its home address moves it back while the Anywhere address is still on, and it stays there", async () => {
  const b = box(HOME, [NAME]);
  const before = structuredClone(b.values);
  await useAnywhere(b.ctx);
  await useHome(b.ctx);
  expect(b.values).toEqual(before);
  await follow(b.ctx);
  await useHome(b.ctx);
  expect(b.updates).toBe(2);
});

test("Use its home address replaces an address the owner typed, and its row says so before the click", async () => {
  const b = box(OWN, [NAME]);
  await useHome(b.ctx);
  expect(b.values.vikunja.url).toBe(HOME);
  const row = vikunja.hooks.find((hook) => hook.entrypoint === "useHome");
  expect(row?.summary).toContain("This can replace a Web address you entered yourself.");
});

test("Use its home address leaves an http address with an IP as it is, also one the owner typed", async () => {
  const typed = "http://192.168.1.9:8080";
  const b = box(typed, [NAME]);
  await useHome(b.ctx);
  expect(b.updates).toBe(0);
  expect(b.values.vikunja.url).toBe(typed);
  expect(b.said).toContain("already uses its home address");
});

test("an address the owner typed is left alone by the click, and by a follow after a move", async () => {
  const typed = box(OWN, [NAME]);
  await useAnywhere(typed.ctx);
  expect(typed.updates).toBe(0);
  expect(typed.said).toContain("address of your own");

  const since = box(OWN, [RENAMED], [ours(AWAY)]);
  await follow(since.ctx);
  expect(since.updates).toBe(0);
});

test("the click moves an install whose server had another IP, or that already has the Anywhere address", async () => {
  for (const url of ["http://192.168.1.9:30107", `${AWAY}/`]) {
    const b = box(url, [NAME]);
    await useAnywhere(b.ctx);
    expect(b.values.vikunja.additional_envs).toContainEqual(ours(AWAY));
    b.names = [RENAMED];
    await follow(b.ctx);
    expect(b.values.vikunja.url).toBe(`https://${RENAMED}`);
  }
});

test("with no Anywhere address, or only a name that isn't a hostname, the click changes nothing", async () => {
  for (const names of [[], ["bad name/evil"]]) {
    const b = box(HOME, names);
    await useAnywhere(b.ctx);
    expect(b.updates).toBe(0);
    expect(b.said).toContain("Turn on HexOS Anywhere");
  }
});

test("a server whose HexOS is too old is told so, and nothing changes", async () => {
  const b = box(HOME, [NAME]);
  (b.ctx as { updateAppValues?: unknown }).updateAppValues = undefined;
  await expect(useAnywhere(b.ctx)).rejects.toThrow("needs an update");
});

test("a new install keeps today's home address, and Launch knows which answer is the address", () => {
  const question = vikunja.installation_questions.find(({ key }) => key === vikunja.requirements.one_address);
  expect(question).toMatchObject({ type: "text", default: "http://$SERVER_LAN_IP:$PORT(30107)" });
  expect(vikunja.app_values.vikunja.url).toBe("$QUESTION(address)");
  // A script update writes a list the script has, and would take HexOS's note with it
  expect(vikunja.app_values.vikunja).not.toHaveProperty("additional_envs");
});

test("only the hook that follows runs by itself, when the Anywhere names change", () => {
  const triggers = Object.fromEntries(vikunja.hooks.map((hook) => [hook.entrypoint, [hook.events, hook.rerunsOn]]));
  expect(triggers).toEqual({
    useAnywhere: [["userAction"], undefined],
    follow: [["userAction"], ["remote-address"]],
    useHome: [["userAction"], undefined],
  });
});
