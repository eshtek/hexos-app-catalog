import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { composeScriptProblems } from "./compose";

const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf-8"));
const script = read("strata-ai.json");
const collection = read("_collections/local-ai.json");
const service = script.app_values.services.strata;
const withService = (over: Record<string, unknown>) => ({
  ...script,
  app_values: { services: { strata: { ...service, ...over } } },
});
const problems = (changed: unknown) => composeScriptProblems(changed, { processed: false }).join("\n");

describe("Strata's script", () => {
  test("asks for the graphics card, and with that its card, locked memory and shared memory are allowed", () => {
    expect(script.requirements.graphics_card).toBe(true);
    expect(composeScriptProblems(script, { processed: false })).toEqual([]);
  });

  test("without that requirement, the same script is refused each of them", () => {
    const { graphics_card: _asked, ...requirements } = script.requirements;
    const refused = problems({ ...script, requirements });
    expect(refused).toContain("strata: a graphics card is refused, a script asks for it with requirements.graphics_card");
    for (const key of ["ulimits", "shm_size", "stop_grace_period"]) {
      expect(refused).toContain(`strata: ${key} is refused, it is only for an app that needs the server’s graphics card`);
    }
  });

  test("nothing wider than the one NVIDIA reservation, locked memory and bounded sizes is allowed", () => {
    const reserve = (devices: unknown) => problems(withService({ deploy: { resources: { reservations: { devices } } } }));
    const refusal = "strata: deploy.resources.reservations may only reserve every NVIDIA card";
    expect(reserve([{ driver: "nvidia", count: "all", capabilities: ["gpu", "compute"] }])).toContain(refusal);
    expect(reserve([{ driver: "nvidia", count: "all", capabilities: ["gpu"], device_ids: ["0"] }])).toContain(refusal);
    expect(reserve([])).toContain(refusal);
    expect(problems(withService({ ulimits: { nofile: 65536 } }))).toContain("strata: ulimits may only set memlock to -1");
    expect(problems(withService({ shm_size: "64g" }))).toContain("strata: shm_size is a size like 512m or 2g, 4g at most");
    expect(problems(withService({ stop_grace_period: "1h" }))).toContain("strata: stop_grace_period is a time like 30s or 2m");
    expect(problems(withService({ deploy: { resources: { limits: { cpus: "4" } } } }))).toBe("");
  });

  test("sets no memory limit, since Strata keeps part of a model in the server's memory", () => {
    expect(service.deploy.resources.limits).toBeUndefined();
  });

  test("is named Strata, under the id strata-ai that TrueNAS's own strata app doesn't take", () => {
    expect(script.metadata.name).toBe("Strata");
    expect(script.metadata.icon).toBe("strata-ai/icon.png");
    expect(readFileSync(new URL("../strata-ai/icon.png", import.meta.url)).length).toBeGreaterThan(1000);
  });

  test("keeps a saved launch per model size, since Strata refuses to start one size on another's", () => {
    // A question's answer fills a whole value only: inside a longer string the box leaves it unread
    expect(service.environment.PRESET).toBe("$QUESTION(pack)");
    expect(service.environment.MODEL).toBe("$QUESTION(pack)");
  });

  test("keeps its key out of its questions, and serves on the port its requirements pin", () => {
    expect(service.environment.API_KEY).toBe("$SECRET(api_key, 48)");
    expect(service.ports).toEqual([{ target: 8080, published: `$PORT(${script.requirements.ports[0]})` }]);
  });
});

describe("the Local AI collection's engines", () => {
  const engine = collection.groups.find((group: { id: string }) => group.id === "engine");
  const strata = collection.localAi.engines["strata-ai"];
  const packs = script.installation_questions.find((question: { key: string }) => question.key === "pack").options.map((option: { value: string }) => option.value);
  const families = script.installation_questions.find((question: { key: string }) => question.key === "family").options.map((option: { value: string }) => option.value);

  test("are a choice of one, Strata or Ollama, in a file an older main drops", () => {
    expect(collection.version).toBe(3);
    expect(engine.type).toBe("single");
    expect(engine.options.map((option: { app: string }) => option.app)).toEqual(["strata-ai", "ollama"]);
  });

  test("every model Strata is offered is a family and a pack its script takes", () => {
    const entries = Object.values(strata.models).flat() as Array<{ model: string; sizeGB: number; minVramGB: number }>;
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const [family, pack] = entry.model.split(":");
      expect(families).toContain(family);
      expect(packs).toContain(pack);
      expect(entry.minVramGB).toBeGreaterThanOrEqual(strata.minVramGB);
    }
    expect(Object.keys(strata.models).every((tier) => collection.localAi.tiers.some((each: { id: string }) => each.id === tier))).toBe(true);
  });

  test("says what each pack takes of the server's memory, and how much to hold back, so the walk can recommend an engine", () => {
    expect(strata.reserveRamGB).toBeGreaterThanOrEqual(12);
    for (const entry of Object.values(strata.models).flat() as Array<{ ramGB?: number }>) expect(entry.ramGB).toBeGreaterThan(0);
    // The recommendation is the walk's, from the server's memory: the file marks neither engine
    for (const option of engine.options) {
      expect(option.recommended).toBeUndefined();
      expect(option.default).toBeUndefined();
    }
  });

  test("the answers the collection gives Strata are ones its questions take", () => {
    const answers = engine.options.find((option: { app: string }) => option.app === "strata-ai").answers;
    expect(families).toContain(answers.family);
    expect(packs).toContain(answers.pack);
  });

  test("the apps that only talk to Ollama are offered beside Ollama alone", () => {
    for (const id of ["chat", "assistant", "coding"]) {
      const group = collection.groups.find((each: { id: string }) => each.id === id);
      for (const option of group.options) expect(option.requires).toEqual(["ollama"]);
    }
  });
});
