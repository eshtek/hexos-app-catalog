import { describe, expect, test } from "bun:test";
import script from "../ratelog.json";

// TrueNAS took the chart's own TMDB setting away in 1.0.10 and ignores a name its chart doesn't know,
// so a key sent under the old name never reaches Ratelog.

const [question] = script.installation_questions;

describe("the TMDB key asked for at install", () => {
  test("reaches Ratelog's container once, as the env it reads on its first start", () => {
    const envs = script.app_values.ratelog.additional_envs as { name: string; value: string }[];
    expect(envs).toEqual([{ name: "TMDB_API_KEY", value: `$QUESTION(${question.key})` }]);
  });

  test("isn't sent under the name TrueNAS removed, which its update step would add as a second env", () => {
    expect(script.app_values.ratelog).not.toHaveProperty("tmdb_api_key");
  });

  test("keeps its question's key, and is asked only at install because Ratelog reads the env once", () => {
    expect(question).toMatchObject({ key: "tmdb_api_key", type: "password", required: true, installonly: true });
  });

  test("comes with Ratelog's first sign-in and the advice to change its password", () => {
    expect(question.description).toContain("the username admin and password admin");
    expect(question.description).toContain("change that password");
  });
});

test("the database keeps its password and folder under both names", () => {
  const { ratelog, postgres, storage } = script.app_values;
  const folder = "$HOST_PATH($LOCATION(ApplicationsPerformance)/ratelog/postgres_data)";
  expect([ratelog.db_password, postgres.password]).toEqual(["$SECRET(db, 7)", "$SECRET(db, 7)"]);
  expect([storage.postgres_data, postgres.data]).toEqual([folder, folder]);
});
