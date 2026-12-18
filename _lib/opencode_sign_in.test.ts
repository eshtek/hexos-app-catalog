import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// OpenCode's web interface asks for a username and a password. The username is OPENCODE_SERVER_USERNAME,
// "opencode" when it's unset (packages/opencode/src/server/auth.ts, OpenCode 1.19). The script only
// asked for a password, so the Settings tab never showed the username, and an owner who signed in
// with Hermes's "admin" was refused.

type Script = {
  installation_questions: Array<{ key: string; type: string; default?: unknown; installonly?: boolean }>;
  app_values: { envs: Array<{ name: string; value: string }> };
};

const script = JSON.parse(readFileSync(join(import.meta.dir, "..", "opencode.json"), "utf-8")) as Script;
const env = (name: string) => script.app_values.envs.find((each) => each.name === name)?.value;
const question = (key: string) => script.installation_questions.find((each) => each.key === key);

describe("OpenCode's sign-in", () => {
  test("the username is a question of its own, so the Settings tab shows it", () => {
    const username = question("username");
    expect(username?.type).toBe("text");
    expect(username?.installonly).toBeUndefined();
    expect(env("OPENCODE_SERVER_USERNAME")).toBe("$QUESTION(username)");
  });

  test("the username starts as OpenCode's own default, so an install from before it signs in the same", () => {
    expect(question("username")?.default).toBe("opencode");
  });

  test("the password is still the password question", () => {
    expect(env("OPENCODE_SERVER_PASSWORD")).toBe("$QUESTION(password)");
  });
});
