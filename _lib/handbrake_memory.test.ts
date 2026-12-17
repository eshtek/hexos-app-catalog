import { expect, test } from "bun:test";
import handbrake from "../handbrake.json";
import { run } from "../handbrake/increase_memory";
import type { HookContext } from "./hook_context";

test("HandBrake keeps the legacy fallback and only offers recovery after an explicit click", () => {
  expect(handbrake.app_values.resources.limits.memory).toBe("$MEMORY(10%, 4096)");
  expect(handbrake.requirements.memory_profile).toBe("video-encoding");
  expect(handbrake.hooks).toHaveLength(1);
  expect(handbrake.hooks[0]).toMatchObject({
    id: "increase-memory",
    events: ["userAction"],
    surfaces: ["card"],
    retries: 0,
    conditions: [{ role: "visibility", type: "capabilityPresent", capability: "transcode-memory-recovery" }],
  });
});

test("an older box cannot apply a guessed memory limit", async () => {
  const fail = (message: string): never => { throw new Error(message); };
  await expect(run({ fail } as HookContext)).rejects.toThrow("Update HexOS");
});
