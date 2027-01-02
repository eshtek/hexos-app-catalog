import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `generated_sign_in` has two forms, and HexOS reads the file form when a script holds both. So a
// script that mixes them would show a sign-in from the form its author gave up.
describe("validate.ts on generated_sign_in", () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-sign-in-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const fileForm = { file: "config/creds.txt", username: "username", password: "password" };
  const logForm = { log: "config/logs/app.log", settings: "config/config.ini", username: "http_username", password_hash: "http_password" };

  const run = (generated_sign_in: Record<string, unknown>) => {
    const catalog = mkdtempSync(join(dir, "run-"));
    writeFileSync(
      join(catalog, "app.json"),
      JSON.stringify({
        version: 6,
        script: { version: "1.0.0" },
        requirements: { permissions: [], specifications: [], locations: [], ports: [30025] },
        app_values: { network: { web_port: { bind_mode: "published", port_number: "$PORT(30025)" } } },
        generated_sign_in,
      }),
    );
    const result = Bun.spawnSync(["bun", join(import.meta.dir, "validate.ts")], { cwd: catalog });
    return { code: result.exitCode, output: result.stdout.toString() };
  };

  test.each([
    ["file", fileForm],
    ["log", logForm],
  ])("passes the %s form by itself", (_form, declaration) => {
    const { code, output } = run(declaration);
    expect(output).toContain("0 error(s), 0 warning(s)");
    expect(code).toBe(0);
  });

  test.each([
    ["both forms whole", { ...fileForm, ...logForm }],
    ["the log form with a leftover file", { ...logForm, file: "config/creds.txt" }],
    ["the log form with a leftover password", { ...logForm, password: "password" }],
    ["the file form with a leftover settings", { ...fileForm, settings: "config/config.ini" }],
    ["the file form with a leftover password_hash", { ...fileForm, password_hash: "http_password" }],
  ])("refuses %s", (_case, declaration) => {
    const { code, output } = run(declaration);
    expect(output).toContain("generated_sign_in must use one form");
    expect(code).toBe(1);
  });
});
