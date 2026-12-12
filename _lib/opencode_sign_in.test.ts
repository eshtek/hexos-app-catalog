import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// OpenCode's web interface asks for a username and a password. The username is OPENCODE_SERVER_USERNAME,
// "opencode" when it's unset (packages/opencode/src/server/auth.ts, OpenCode 1.19). The Settings tab
// only said "this password", so an owner who signed in with Hermes's "admin" was refused.

type Script = {
  installation_questions: Array<{ key: string; description?: string }>;
  app_values: { envs: Array<{ name: string; value: string }> };
};

const script = JSON.parse(readFileSync(join(import.meta.dir, "..", "opencode.json"), "utf-8")) as Script;
const env = (name: string) => script.app_values.envs.find((each) => each.name === name)?.value;

describe("OpenCode's sign-in", () => {
  test("the script sets the username itself, so it can't move with OpenCode's default", () => {
    expect(env("OPENCODE_SERVER_USERNAME")).toBe("opencode");
    expect(env("OPENCODE_SERVER_PASSWORD")).toBe("$QUESTION(password)");
  });

  test("the password question names that username", () => {
    const password = script.installation_questions.find((question) => question.key === "password");
    expect(password?.description).toContain(`username ${env("OPENCODE_SERVER_USERNAME")} `);
  });
});
