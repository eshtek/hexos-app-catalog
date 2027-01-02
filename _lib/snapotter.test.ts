import { expect, test } from "bun:test";
import script from "../snapotter.json";

const values = script.app_values;

// TrueNAS's chart reads `resources` at the top level and ignores a name it doesn't know, so a block
// inside `snapotter` left every install on the chart's defaults, without its graphics card.
test("SnapOtter's graphics card, cores and memory sit where TrueNAS's chart reads them", () => {
  expect(values).toHaveProperty("resources", {
    gpus: "$GPU_CONFIG()",
    limits: { cpus: "$CPUS(25%, 4)", memory: "$MEMORY(20%, 4096)" },
  });
  expect(values.snapotter).not.toHaveProperty("resources");
});

test("the administrator, the passwords and the folders stay as they were", () => {
  expect(values.snapotter).toMatchObject({
    db_password: "$SECRET(db, 16)",
    redis_password: "$SECRET(redis, 16)",
    additional_envs: [
      { name: "DEFAULT_USERNAME", value: "$QUESTION(DEFAULT_USERNAME)" },
      { name: "DEFAULT_PASSWORD", value: "$QUESTION(DEFAULT_PASSWORD)" },
      { name: "SKIP_MUST_CHANGE_PASSWORD", value: "true" },
    ],
  });
  expect(values.postgres).toEqual({
    password: "$SECRET(db, 16)",
    data: "$HOST_PATH($LOCATION(ApplicationsPerformance)/snapotter/postgres_data)",
  });
  expect(values.redis).toEqual({ password: "$SECRET(redis, 16)" });
  expect(values.storage).toMatchObject({
    data: "$HOST_PATH($LOCATION(ApplicationsCapacity)/snapotter/data)",
    postgres_data: "$HOST_PATH($LOCATION(ApplicationsPerformance)/snapotter/postgres_data)",
  });
});
