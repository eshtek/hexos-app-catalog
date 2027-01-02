import { describe, expect, test } from "bun:test";
import script from "../wiki-js.json";

// Wiki.js 3 has no setup page. On its first start it makes the administrator from ADMIN_EMAIL and
// ADMIN_PASS, or with a published email and password when they're missing (requarks/wiki 3.14.0,
// backend/models/users.ts).

const question = (key: string) => script.installation_questions.find((each) => each.key === key);

describe("Wiki.js's administrator", () => {
  test.each(["ADMIN_EMAIL", "ADMIN_PASS"])("%s is asked at the install, only there, and reaches the app", (key) => {
    expect(question(key)).toMatchObject({ required: true, installonly: true });
    expect(script.app_values.wiki_js.additional_envs).toContainEqual({ name: key, value: `$QUESTION(${key})` });
  });

  test("the password is the owner's or a random one, never a published one", () => {
    expect(question("ADMIN_PASS")).toMatchObject({ type: "password", default: "$RANDOM_STRING(16)" });
  });

  // A server that has Wiki.js has no answer for the email. Without a default, Reset App Curation is refused there.
  test("the email has a default, so an installed Wiki.js can still be reset", () => {
    expect(question("ADMIN_EMAIL")?.default).toBeTruthy();
  });

  test("the folder mounted at /data stays, for an owner who keeps files there", () => {
    expect(script.app_values.storage.additional_storage).toContain("$MOUNTED_HOST_PATH($LOCATION(ApplicationsCapacity)/wiki_js/data, /data)");
  });
});
