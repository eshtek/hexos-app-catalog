// Catalog validator. Every check here corresponds to a way an install script
// can be accepted by GitHub and still fail on a user's box: unparseable JSON,
// a version the backend no longer understands, a $LOCATION the resolver will
// throw on, a $QUESTION with no question behind it, an icon path that 404s.
//
// Run: bun run validate

import { composeScriptProblems } from "./compose";
import { healthGateProblems } from "./compose_health";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import {
  BARE_MACROS,
  CLEAN_STOP_EXIT_CODES_MAX,
  CALL_MACROS,
  HOOK_CONDITION_ROLES,
  HOOK_CONDITION_TYPES,
  HOOK_EVENT_SPECS,
  HOOK_EVENTS,
  HOOK_KINDS,
  HOOK_RERUNS,
  HOOK_SURFACES,
  HOOK_TARGET_TYPES,
  LOCATIONS,
  PERMISSIONS,
  QUESTION_TYPES,
  SPEC_REGEX,
  SUPPORTED_VERSIONS,
  SUPPORTED_WIDGETS_SCHEMA,
  WIDGET_MAX_SETTINGS,
  WIDGET_MAX_SLIDES,
  WIDGET_MAX_SLOTS,
  WIDGET_MIN_REFRESH_S,
  WIDGET_SLOT_TYPES,
} from "./contract";
import {
  catalogFixedPortClashes,
  catalogPreferredPortClashes,
  collectionPortClashes,
  declaredPortsMatchPins,
  networkInsideAppValues,
  portMacrosWellFormed,
  portsCanMove,
  preferredPort,
  publishedPorts,
  reservedPortsWellFormed,
  type Finding,
} from "./ports";
import { hookSummaryProblems, linkRowProblems } from "./hook_summary";
import { videoCardProblems } from "./video_card";
import { instanceRules, linkCopyRules } from "./instances";
import { homeDnsRules, hostIpsRules } from "./home_dns";

type Problem = { file: string; message: string };

const errors: Problem[] = [];
const warnings: Problem[] = [];

const err = (file: string, message: string) => errors.push({ file, message });
const warn = (file: string, message: string) => warnings.push({ file, message });
const report = (file: string, findings: Finding[]) => {
  for (const { level, message } of findings) (level === "error" ? err : warn)(file, message);
};

/** A question key that names a secret: an API key, a token, a password. */
const SECRET_KEY = /token|secret|passw(or)?d|api_?key/i;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Every string leaf in the document, with a dotted path for error messages. */
function* strings(value: unknown, path = ""): Generator<{ path: string; value: string }> {
  if (typeof value === "string") {
    yield { path, value };
  } else if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) yield* strings(v, `${path}[${i}]`);
  } else if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) yield* strings(v, path ? `${path}.${k}` : k);
  }
}

/**
 * A referenced file must exist and must sit inside the repo. Catalog assets are
 * fetched by relative path from the raw GitHub URL, so a leading slash or a
 * `../` escape resolves somewhere that is not the catalog.
 */
function checkAssetPath(file: string, field: string, value: string) {
  // The platform's sync reads every asset as a path in this repository and puts the catalog's own
  // address in front of it, so an address of another site leaves the app with no picture
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    err(file, `${field}: "${value}" is an address on another site; keep the file in this repository and name its path`);
    return;
  }
  if (value.startsWith("/")) {
    err(file, `${field}: "${value}" is an absolute path; asset paths are relative to the repo root`);
    return;
  }
  if (value.split("/").includes("..")) {
    err(file, `${field}: "${value}" escapes the repository`);
    return;
  }
  if (!existsSync(value) || !statSync(value).isFile()) {
    err(file, `${field}: "${value}" does not exist in the repository`);
  }
}

function checkCondition(file: string, where: string, cond: unknown) {
  if (!isObject(cond)) {
    err(file, `${where}: must be an object`);
    return;
  }
  if (typeof cond.role !== "string" || !(HOOK_CONDITION_ROLES as readonly string[]).includes(cond.role)) {
    err(file, `${where}: role must be "visibility" or "availability"`);
  }
  if (typeof cond.type !== "string" || !cond.type.trim()) {
    err(file, `${where}: type is missing`);
    return;
  }
  if ((HOOK_CONDITION_TYPES as readonly string[]).includes(cond.type)) {
    if (cond.type === "appInstalled" || cond.type === "appRunning") {
      if (typeof cond.app !== "string" || !cond.app.trim()) {
        err(file, `${where}: ${cond.type} condition requires an app name`);
      }
    }
    if (cond.type === "appVersion") {
      if (typeof cond.app !== "string" || !cond.app.trim()) {
        err(file, `${where}: appVersion condition requires an app name`);
      }
      if (typeof cond.range !== "string" || !cond.range.trim()) {
        err(file, `${where}: appVersion condition requires a range`);
      }
    }
    if (cond.type === "capabilityPresent") {
      if (typeof cond.capability !== "string" || !cond.capability.trim()) {
        err(file, `${where}: capabilityPresent condition requires a capability name`);
      }
    }
    if (cond.type === "script") {
      if (typeof cond.script !== "string" || !cond.script.trim()) {
        err(file, `${where}: script condition requires a script path`);
      } else {
        checkAssetPath(file, `${where}.script`, cond.script);
      }
    }
  }
}

/** A widget's slots, or a slide's: 1 to 3, each a known type naming a field, rows on a list only. */
function checkWidgetSlots(file: string, where: string, slots: unknown) {
  if (!Array.isArray(slots) || slots.length === 0) {
    err(file, `${where}: slots must be a non-empty array`);
    return;
  }
  if (slots.length > WIDGET_MAX_SLOTS) {
    err(file, `${where}: max ${WIDGET_MAX_SLOTS} slots`);
  }
  for (const [k, slot] of slots.entries()) {
    if (!isObject(slot)) {
      err(file, `${where}.slots[${k}]: must be an object`);
      continue;
    }
    if (slot.type === "image") {
      err(file, `${where}.slots[${k}]: an image is not a slot; name the image field in background instead`);
    } else if (typeof slot.type !== "string" || !(WIDGET_SLOT_TYPES as readonly string[]).includes(slot.type)) {
      err(file, `${where}.slots[${k}]: type "${String(slot.type)}" is not known`);
    }
    if (typeof slot.field !== "string" || !slot.field.trim()) {
      err(file, `${where}.slots[${k}]: field is missing`);
    }
    if (slot.rows !== undefined) {
      if (slot.type !== "list") {
        err(file, `${where}.slots[${k}]: rows applies to a list slot only`);
      } else if (typeof slot.rows !== "number" || ![1, 2, 3].includes(slot.rows)) {
        err(file, `${where}.slots[${k}]: rows must be 1, 2 or 3`);
      }
    }
  }
}

function checkMacros(file: string, script: unknown, questionKeys: Set<string>) {
  const raw = JSON.stringify(script);

  // A macro name we do not know is almost always a typo. It survives install
  // untouched and lands in the container as a literal "$LOCATIN(...)".
  for (const match of raw.matchAll(/\$([A-Z_]{3,})/g)) {
    const name = match[1];
    const followedByParen = raw[match.index! + match[0].length] === "(";
    if (followedByParen) {
      if (!(CALL_MACROS as readonly string[]).includes(name)) {
        err(file, `unknown macro $${name}()`);
      }
    } else if (!(BARE_MACROS as readonly string[]).includes(name)) {
      // $LOCATION with no argument list is the same typo class.
      if ((CALL_MACROS as readonly string[]).includes(name)) {
        err(file, `$${name} is used without an argument list`);
      } else {
        err(file, `unknown macro $${name}`);
      }
    }
  }

  // A partner credential is substituted inside app_values only; anywhere else (a hook
  // description, a question) the platform refuses the whole install rather than let a
  // credential land in task data or a label.
  // The platform substitutes `$PARTNER_TOKEN()` or `$PARTNER_TOKEN(<partner id>)`, one lower-case
  // id or nothing; any other spelling survives processing as text and the install is refused.
  const walkStrings = (value: unknown, visit: (s: string) => void): void => {
    if (typeof value === "string") visit(value);
    else if (Array.isArray(value)) for (const v of value) walkStrings(v, visit);
    else if (value && typeof value === "object") for (const v of Object.values(value)) walkStrings(v, visit);
  };
  walkStrings(script, (s) => {
    // Every invocation must be complete within its own string value: "$PARTNER_TOKEN(" with no
    // closing parenthesis in the same value survives processing as text and is refused at install.
    const opened = (s.match(/\$PARTNER_TOKEN\(/g) ?? []).length;
    const complete = [...s.matchAll(/\$PARTNER_TOKEN\(([^)]*)\)/g)];
    if (opened !== complete.length) err(file, `$PARTNER_TOKEN( is not closed within its own value: ${JSON.stringify(s)}`);
    for (const match of complete) {
      if (!/^\s*[a-z0-9-]*\s*$/.test(match[1])) {
        err(file, `$PARTNER_TOKEN(${match[1]}) is not a partner id (lower-case letters, digits and dashes, or nothing)`);
      }
    }
  });
  const { app_values: _appValues, ...outsideAppValues } = script as Record<string, unknown>;
  if (JSON.stringify(outsideAppValues).includes("$PARTNER_TOKEN")) {
    err(file, "$PARTNER_TOKEN() may only appear inside app_values");
  }

  // replaceLocation() throws PROCESS_INSTALL_SCRIPT_UNKNOWN_LOCATION on any
  // name outside LocationPreferenceId, which aborts the whole install.
  for (const match of raw.matchAll(/\$LOCATION\(([^)]+)\)/g)) {
    const name = match[1].trim();
    if (!(LOCATIONS as readonly string[]).includes(name)) {
      err(file, `$LOCATION(${name}) is not a known location`);
    }
  }

  // A $QUESTION with no declaration behind it resolves to nothing.
  for (const match of raw.matchAll(/\$QUESTION\(([^)]+)\)/g)) {
    const key = match[1].trim().replace(/^["']|["']$/g, "").split(",")[0].trim();
    if (!questionKeys.has(key)) {
      err(file, `$QUESTION(${key}) has no matching question key`);
    }
  }

  // Unbalanced parentheses make the tokenizer consume to end-of-input.
  for (const name of CALL_MACROS) {
    for (const match of raw.matchAll(new RegExp(`\\$${name}\\(`, "g"))) {
      let depth = 0;
      let closed = false;
      for (let i = match.index! + match[0].length - 1; i < raw.length; i++) {
        if (raw[i] === "(") depth++;
        else if (raw[i] === ")" && --depth === 0) { closed = true; break; }
      }
      if (!closed) err(file, `$${name}( is never closed`);
    }
  }
}

function validate(file: string, script: Record<string, unknown>) {
  const version = script.version;
  if (typeof version !== "number") {
    err(file, "version is missing or not a number");
    return;
  }
  if (!(SUPPORTED_VERSIONS as readonly number[]).includes(version)) {
    err(
      file,
      `version ${version} is not parsed by the backend (supported: ${SUPPORTED_VERSIONS.join(", ")})`,
    );
    return;
  }

  // --- v7: an app with several containers, whose app_values is a compose document ---
  if (version === 7) {
    for (const problem of composeScriptProblems(script, { processed: false })) err(file, `app_values: ${problem}`);
    for (const problem of healthGateProblems(script.app_values)) err(file, `app_values: ${problem}`);
    if (script.custom !== true) err(file, "a version-7 script is a custom app: set custom to true");
  }

  // --- script block (required from v4 on) ---
  const scriptMeta = script.script;
  if (!isObject(scriptMeta)) {
    err(file, "script block is missing");
  } else if (typeof scriptMeta.version !== "string") {
    err(file, "script.version is missing");
  }

  // --- sign-in: the app's hooks set the one the owner chooses (ctx.signIn) ---
  if (script.default_sign_in !== undefined) {
    err(file, "default_sign_in is gone: declare sign_in, and the hooks set the sign-in the owner chooses");
  }
  const signIn = script.sign_in;
  if (signIn !== undefined) {
    if (!isObject(signIn)) {
      err(file, "sign_in must be an object");
    } else {
      if (signIn.username !== undefined && typeof signIn.username !== "boolean") {
        err(file, "sign_in.username must be true or false");
      }
      // An app with users of its own (Jellyfin, Emby); a platform from before installed apps kept their account reads it
      if (signIn.adds_user !== undefined && typeof signIn.adds_user !== "boolean") {
        err(file, "sign_in.adds_user must be true or false");
      }
      // An app whose first account takes the owner's email: only then does HexOS ask for one
      if (signIn.email !== undefined && typeof signIn.email !== "boolean") {
        err(file, "sign_in.email must be true or false");
      }
      // An installed copy's setup signs in with the admin account it has, which a collection's walk asks for
      if (signIn.existing !== undefined && typeof signIn.existing !== "boolean") {
        err(file, "sign_in.existing must be true or false");
      }
      const extra = Object.keys(signIn).filter((key) => !["username", "adds_user", "email", "existing"].includes(key));
      if (extra.length > 0) err(file, `sign_in: unknown keys ${extra.join(", ")}`);
    }
    // The sign-in is set by a hook; a script with none would promise the owner one it never gets
    if (!Array.isArray(script.hooks) || script.hooks.length === 0) {
      err(file, "sign_in needs a hook that sets the sign-in");
    }
  }

  // --- requirements (required from v4 on) ---
  const req = script.requirements;
  const declaredLocations = new Set<string>();
  if (!isObject(req)) {
    err(file, "requirements block is missing");
  } else {
    for (const key of ["permissions", "specifications", "locations", "ports"]) {
      if (!Array.isArray(req[key])) err(file, `requirements.${key} must be an array`);
    }
    for (const spec of (req.specifications as unknown[]) ?? []) {
      if (typeof spec !== "string" || !SPEC_REGEX.test(spec)) {
        err(file, `requirements.specifications: "${String(spec)}" is not a valid spec`);
      }
    }
    for (const perm of (req.permissions as unknown[]) ?? []) {
      if (typeof perm !== "string" || !(PERMISSIONS as readonly string[]).includes(perm)) {
        err(file, `requirements.permissions: "${String(perm)}" is not a known permission`);
      }
    }
    for (const loc of (req.locations as unknown[]) ?? []) {
      if (typeof loc !== "string" || !(LOCATIONS as readonly string[]).includes(loc)) {
        err(file, `requirements.locations: "${String(loc)}" is not a known location`);
      } else {
        declaredLocations.add(loc);
      }
    }
    for (const port of (req.ports as unknown[]) ?? []) {
      if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
        err(file, `requirements.ports: "${String(port)}" is not a valid port`);
      }
    }
    // The port players join a game on, shown on the app's details pane: one the app publishes
    if (req.game_port !== undefined && !(Array.isArray(req.ports) && req.ports.includes(req.game_port))) {
      err(file, `requirements.game_port: "${String(req.game_port)}" is not one of requirements.ports`);
    }
    // The app works at one address, the answer to this question: HexOS's Launch opens it when it is one of the app's Anywhere addresses
    if (req.one_address !== undefined) {
      const questions = Array.isArray(script.installation_questions) ? (script.installation_questions as unknown[]) : [];
      const question = questions.find((q) => isObject(q) && q.key === req.one_address);
      if (typeof req.one_address !== "string" || !isObject(question) || question.type !== "text") {
        err(file, `requirements.one_address: "${String(req.one_address)}" must be the key of a text question`);
      }
    }
    // One graphics card for a new install, and the hook that sets the app's video settings for it
    for (const problem of videoCardProblems(script)) err(file, problem);
  }

  // TrueNAS refuses an app whose command or entrypoint holds a string longer than this
  const appValues = isObject(script.app_values) ? script.app_values : {};
  for (const key of ["command", "entrypoint"]) {
    const list = appValues[key];
    if (!Array.isArray(list)) continue;
    for (const [i, part] of list.entries()) {
      if (typeof part === "string" && part.length > 1024) {
        err(file, `app_values.${key}[${i}]: ${part.length} characters, and TrueNAS takes at most 1024`);
      }
    }
  }

  // HexOS's own description of a TrueNAS app, shown in place of TrueNAS's
  if (script.description !== undefined && (typeof script.description !== "string" || !script.description.trim())) {
    err(file, "description: must be text when it is given");
  }

  // --- metadata and its assets ---
  const metadata = script.metadata;
  if (isObject(metadata)) {
    for (const key of ["name", "description", "icon", "version"]) {
      if (typeof metadata[key] !== "string" || !(metadata[key] as string).trim()) {
        err(file, `metadata.${key} is missing`);
      }
    }
    if (typeof metadata.icon === "string") checkAssetPath(file, "metadata.icon", metadata.icon);
    for (const [i, shot] of ((metadata.screenshots as unknown[]) ?? []).entries()) {
      if (typeof shot === "string") checkAssetPath(file, `metadata.screenshots[${i}]`, shot);
    }
  }

  // --- questions ---
  const questionKeys = new Set<string>();
  const collectQuestion = (q: unknown, where: string, scopeKeys?: Set<string>) => {
    if (!isObject(q)) return;
    const key = q.key;
    if (typeof key !== "string" || !key.trim()) {
      err(file, `${where}: question is missing a key`);
      return;
    }
    const dupeSet = scopeKeys ?? questionKeys;
    if (dupeSet.has(key)) err(file, `${where}: duplicate question key "${key}"`);
    dupeSet.add(key);
    questionKeys.add(key);
    if (typeof q.type !== "string" || !(QUESTION_TYPES as readonly string[]).includes(q.type)) {
      err(file, `${where}: question "${key}" has invalid type "${String(q.type)}"`);
    }
    if (q.type === "select") {
      const options = q.options;
      if (!Array.isArray(options) || options.length === 0) {
        err(file, `${where}: select question "${key}" has no options`);
      }
    }
    // The deck fills a sourced question's answers itself; it knows one source, for a typed answer
    if (q.source !== undefined && (q.source !== "local-ai-models" || q.type !== "text")) {
      err(file, `${where}: question "${key}" has source "${String(q.source)}", which only a text question may take as "local-ai-models"`);
    }
    // The install asks an attestation as a checkbox Install waits on, so only a required yes will do
    if (q.attestation === true && (q.type !== "boolean" || q.required !== true)) {
      err(file, `${where}: attestation question "${key}" must be a required boolean`);
    }
    // The app's Settings tab shows a text answer as it is and hides a password until asked
    if (q.type === "text" && SECRET_KEY.test(key)) {
      err(file, `${where}: question "${key}" names a secret, so make its type "password"`);
    }
  };

  for (const [i, q] of ((script.installation_questions as unknown[]) ?? []).entries()) {
    collectQuestion(q, `installation_questions[${i}]`);
  }

  // --- ensure_directories_exists ---
  for (const [i, entry] of ((script.ensure_directories_exists as unknown[]) ?? []).entries()) {
    const where = `ensure_directories_exists[${i}]`;
    if (!isObject(entry)) {
      err(file, `${where}: v${version} entries must be objects with a path`);
      continue;
    }
    if (typeof entry.path !== "string" || !entry.path.trim()) {
      err(file, `${where}: path is missing`);
    }
    // owner accepts a bare username string as shorthand for { user }.
    if (entry.owner !== undefined) {
      if (typeof entry.owner === "string") {
        if (!entry.owner.trim()) err(file, `${where}.owner: username is empty`);
      } else if (!isObject(entry.owner)) {
        err(file, `${where}.owner: must be a username string or { "user": "apps" }`);
      } else {
        if (typeof entry.owner.user !== "string" || !entry.owner.user.trim()) {
          err(file, `${where}.owner.user is missing`);
        }
        if (entry.owner.group !== undefined && typeof entry.owner.group !== "string") {
          err(file, `${where}.owner.group must be a string`);
        }
      }
    }
    if (entry.snapshot !== undefined) {
      if (!isObject(entry.snapshot) || typeof entry.snapshot.id !== "string") {
        err(file, `${where}.snapshot: must be an object with an id`);
      }
    }
    if (entry.network_share !== undefined && typeof entry.network_share !== "boolean") {
      err(file, `${where}.network_share must be a boolean`);
    }
    if (entry.start_mount !== undefined) {
      if (typeof entry.start_mount !== "string" || !entry.start_mount.startsWith("/")) {
        err(file, `${where}.start_mount must be an absolute path inside the app`);
      }
      if (entry.owner === undefined) err(file, `${where}.start_mount needs an owner to give the folder to`);
    }
  }

  // --- app_values ---
  if (!isObject(script.app_values)) err(file, "app_values is missing");

  // --- a custom app's image ---
  // A custom app runs on TrueNAS's ix-app chart, so its image is whatever app_values.image names,
  // and a server that already has the app sees another only through a raised script.version, which
  // the platform reads with semver (one it can't read never offers its update). A tag that moves
  // (latest) gives new installs a different image from the servers that have it, and the image
  // watcher has no version in it to follow. An image whose maintainer only publishes latest is
  // pinned by its digest instead (latest@sha256:...): every server then runs the same image, and
  // the watcher leaves it alone, so it moves when a person pins a newer digest. An internal app
  // never reaches a customer's server.
  if (script.custom === true && version === 7) {
    // Each container names its own image, as repository:tag, pinned as a chart's is
    const services = isObject(script.app_values) && isObject(script.app_values.services) ? script.app_values.services : {};
    for (const [name, service] of Object.entries(services)) {
      const ref = isObject(service) && typeof service.image === "string" ? service.image : "";
      const [named, digest] = ref.split("@");
      const tag = named.includes(":") ? named.slice(named.lastIndexOf(":") + 1) : "";
      if (script.internal !== true && !/\d/.test(tag) && digest === undefined) {
        err(file, `app_values.services.${name}.image "${ref}" names no version; pin one, or its digest (latest@sha256:...), so every server runs the same image`);
      }
      if (digest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(digest)) {
        err(file, `app_values.services.${name}.image "${ref}": a pinned digest is the tag, "@", then sha256: and 64 hex digits`);
      }
    }
  } else if (script.custom === true) {
    const image = isObject(script.app_values) ? script.app_values.image : undefined;
    if (!isObject(image) || typeof image.repository !== "string" || !image.repository.trim()) {
      err(file, "app_values.image.repository is missing: a custom app runs the image it names");
    } else if (script.internal !== true) {
      const tag = typeof image.tag === "string" ? image.tag : "";
      const [version, digest] = tag.split("@");
      if (!/\d/.test(version) && digest === undefined) {
        err(file, `app_values.image.tag "${tag}" names no version; pin one (1.4.1), or its digest (latest@sha256:...), so every server runs the same image`);
      }
      if (digest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(digest)) {
        err(file, `app_values.image.tag "${tag}": a pinned digest is the tag, "@", then sha256: and 64 hex digits`);
      }
    }
    if (isObject(scriptMeta) && typeof scriptMeta.version === "string" && !/^\d+\.\d+\.\d+$/.test(scriptMeta.version)) {
      err(file, `script.version "${scriptMeta.version}" must be x.y.z: servers compare it with semver to offer the update`);
    }
  }

  // --- generated_sign_in: a sign-in the app writes to one of its own folders ---
  const generatedSignIn = script.generated_sign_in;
  if (generatedSignIn !== undefined) {
    if (!isObject(generatedSignIn)) {
      err(file, "generated_sign_in must be an object");
    } else {
      // A JSON file that holds the sign-in, or a log that printed it once beside the settings with its hash
      const isLogged = generatedSignIn.log !== undefined;
      const has = (keys: string[]) => keys.some((key) => generatedSignIn[key] !== undefined);
      if (has(["file", "password"]) && has(["log", "settings", "password_hash"])) {
        err(file, "generated_sign_in must use one form: file and password, or log, settings and password_hash");
      }
      for (const key of isLogged ? ["log", "settings", "username", "password_hash"] : ["file", "username", "password"]) {
        if (typeof generatedSignIn[key] !== "string") err(file, `generated_sign_in.${key} must be a string`);
      }
      for (const key of isLogged ? ["log", "settings"] : ["file"]) {
        const path = generatedSignIn[key];
        if (typeof path === "string" && (path.split("/").length < 2 || path.split("/").some((part) => [".", "..", ""].includes(part)))) {
          err(file, `generated_sign_in.${key} must start at one of the app's folders, with no . or .. in it`);
        }
      }
      const changeHook = generatedSignIn.change_hook;
      const hook = ((script.hooks as unknown[]) ?? []).find((each) => isObject(each) && each.id === changeHook);
      if (changeHook !== undefined && !isObject(hook)) {
        err(file, `generated_sign_in.change_hook names no hook: ${String(changeHook)}`);
      } else if (isObject(hook) && !(Array.isArray(hook.surfaces) && hook.surfaces.includes("settings"))) {
        err(file, `generated_sign_in.change_hook "${String(changeHook)}" must have the settings surface`);
      }
    }
  }

  // --- clean_stop_exit_codes: the codes a service's image returns after a completed stop ---
  // App Folders on the box ignores a declaration it can't read whole, and the app then needs exit 0.
  if (script.clean_stop_exit_codes !== undefined) {
    const declared = script.clean_stop_exit_codes;
    const services = version === 7 && isObject(script.app_values) && isObject(script.app_values.services)
      ? new Set(Object.keys(script.app_values.services))
      : null;
    if (!isObject(declared) || Object.keys(declared).length === 0) {
      err(file, "clean_stop_exit_codes must be an object of service names to exit codes");
    } else {
      for (const [service, codes] of Object.entries(declared)) {
        const where = `clean_stop_exit_codes.${service}`;
        if (!service) err(file, "clean_stop_exit_codes: a service name is empty");
        if (services && !services.has(service)) err(file, `${where}: no service of that name in app_values.services`);
        if (!Array.isArray(codes) || codes.length === 0 || codes.length > CLEAN_STOP_EXIT_CODES_MAX) {
          err(file, `${where}: must list 1 to ${CLEAN_STOP_EXIT_CODES_MAX} exit codes`);
        } else if (codes.some((code) => typeof code !== "number" || !Number.isInteger(code) || code < 1 || code > 255)) {
          err(file, `${where}: exit codes are whole numbers from 1 to 255 (0 is always clean)`);
        } else if (new Set(codes).size !== codes.length) {
          err(file, `${where}: an exit code is listed twice`);
        }
      }
    }
  }

  // --- hooks (v5 and v6) ---
  const hookIds = new Set<string>();
  for (const [i, hook] of ((script.hooks as unknown[]) ?? []).entries()) {
    const where = `hooks[${i}]`;
    if (!isObject(hook)) {
      err(file, `${where}: must be an object`);
      continue;
    }
    if (version !== 5 && version !== 6 && version !== 7) err(file, `${where}: hooks require version 5, 6 or 7`);
    const id = hook.id;
    if (typeof id !== "string" || !id.trim()) {
      err(file, `${where}: id is missing`);
    } else {
      if (hookIds.has(id)) err(file, `${where}: duplicate hook id "${id}"`);
      hookIds.add(id);
    }

    if (version === 6 || version === 7) {
      if (typeof hook.title !== "string" || !hook.title.trim()) {
        err(file, `${where}: title is missing`);
      }
      for (const problem of hookSummaryProblems(hook)) err(file, `${where}: ${problem}`);
      for (const problem of linkRowProblems(hook, file.replace(/\.json$/, ""))) err(file, `${where}: ${problem}`);
      if (hook.kind !== undefined) {
        if (typeof hook.kind !== "string" || !(HOOK_KINDS as readonly string[]).includes(hook.kind)) {
          err(file, `${where}: kind "${String(hook.kind)}" is not a known hook kind`);
        }
      }
      // V5's singular field in a V6 entry is rejected by the backend — it
      // would otherwise silently turn a lifecycle hook into a user verb.
      if (hook.event !== undefined) {
        err(file, `${where}: v6 uses events (array) — found v5-style singular event`);
      }

      // Trigger analysis mirrors the backend's superRefine: absent events
      // defaults to ["userAction"], and several fields are legal only for
      // one firing class.
      const upgradeEvents = new Set(["onBeforeUpgrade", "onAfterUpgrade"]);
      const installEvents = new Set(["onBeforeInstall", "onAfterInstall"]);
      const eventKeys: string[] = [];
      let hasVersionGate = false;
      let eventsValid = true;
      if (hook.events !== undefined) {
        if (!Array.isArray(hook.events) || hook.events.length === 0) {
          err(file, `${where}: events must be a non-empty array`);
          eventsValid = false;
        } else {
          for (const [j, ev] of hook.events.entries()) {
            if (typeof ev === "string") {
              if (!(HOOK_EVENT_SPECS as readonly string[]).includes(ev)) {
                err(file, `${where}.events[${j}]: "${ev}" is not a known event spec`);
                eventsValid = false;
              } else {
                eventKeys.push(ev);
              }
            } else if (isObject(ev)) {
              const evName = ev.event;
              if (typeof evName !== "string" || !(HOOK_EVENT_SPECS as readonly string[]).includes(evName) || evName === "userAction") {
                err(file, `${where}.events[${j}]: event object must name a lifecycle event`);
                eventsValid = false;
                continue;
              }
              const extraKeys = Object.keys(ev).filter((k) => !["event", "from", "to"].includes(k));
              if (extraKeys.length > 0) {
                err(file, `${where}.events[${j}]: unknown keys ${extraKeys.join(", ")}`);
              }
              if ((ev.from !== undefined || ev.to !== undefined) && !upgradeEvents.has(evName)) {
                err(file, `${where}.events[${j}]: from/to gate upgrade transitions — legal on upgrade events only`);
              }
              if (ev.from !== undefined || ev.to !== undefined) hasVersionGate = true;
              eventKeys.push(evName);
            } else {
              err(file, `${where}.events[${j}]: must be a string or event object`);
              eventsValid = false;
            }
          }
        }
      } else {
        eventKeys.push("userAction");
      }
      const userTriggerable = eventKeys.includes("userAction");
      const lifecycleCount = eventKeys.filter((k) => k !== "userAction").length;
      const hasInstall = eventKeys.some((k) => installEvents.has(k));

      if (eventsValid) {
        const seen = new Map<string, number>();
        for (const k of eventKeys) seen.set(k, (seen.get(k) ?? 0) + 1);
        for (const [k, count] of seen) {
          if (count > 1) err(file, `${where}: duplicate trigger entries for "${k}"`);
        }
        const keys = [...seen.keys()];
        if (keys.filter((k) => installEvents.has(k)).length > 1) {
          err(file, `${where}: onBeforeInstall and onAfterInstall cannot share a declaration`);
        }
        if (keys.filter((k) => upgradeEvents.has(k)).length > 1) {
          err(file, `${where}: onBeforeUpgrade and onAfterUpgrade cannot share a declaration`);
        }
        if (hasVersionGate && userTriggerable) {
          err(file, `${where}: version-gated triggers cannot share a declaration with "userAction"`);
        }

        // rerun: required iff user-triggerable.
        if (hook.rerun === undefined) {
          if (userTriggerable) err(file, `${where}: rerun is required on user-triggerable hooks`);
        } else {
          if (typeof hook.rerun !== "string" || !(HOOK_RERUNS as readonly string[]).includes(hook.rerun)) {
            err(file, `${where}: rerun "${String(hook.rerun)}" is not a known rerun mode`);
          }
          if (!userTriggerable) err(file, `${where}: rerun applies to user firings only`);
        }
        // The box runs a link again after a change it passes on; one it can't run again has none
        if (hook.rerunsOn !== undefined) {
          const triggers = hook.rerunsOn;
          if (
            !Array.isArray(triggers) ||
            triggers.length === 0 ||
            !triggers.every((trigger) => trigger === "local-ai-model" || trigger === "remote-address" || trigger === "home-addresses")
          ) {
            err(file, `${where}: rerunsOn takes a list of "local-ai-model", "remote-address" and "home-addresses"`);
          }
          // A server from before "remote-address" drops the whole hook, so nothing else may ride on it
          if (Array.isArray(triggers) && triggers.includes("remote-address")) {
            const events = Array.isArray(hook.events) ? hook.events : [];
            if (events.length !== 1 || events[0] !== "userAction") {
              err(file, `${where}: a hook that reruns on "remote-address" takes "userAction" as its only event, in a hook of its own`);
            }
            const needed = ((script.hooks as unknown[]) ?? []).some(
              (other) => isObject(other) && Array.isArray(other.requiresHooks) && other.requiresHooks.includes(hook.id),
            );
            if (needed) err(file, `${where}: another hook requires this one, which a server from before "remote-address" doesn't have`);
          }
          if (hook.rerun !== "converge" && hook.rerun !== "idempotent") err(file, `${where}: rerunsOn needs a hook that may run again`);
        }
        if (hook.optional !== undefined && lifecycleCount === 0) {
          err(file, `${where}: optional requires a lifecycle trigger`);
        }
        if (hook.userOptional !== undefined) {
          if (!hasInstall) {
            err(file, `${where}: userOptional requires an install trigger (onBeforeInstall/onAfterInstall)`);
          }
          if (!isObject(hook.userOptional)) {
            err(file, `${where}: userOptional must be an object`);
          } else if (hook.userOptional.link !== undefined) {
            const link = hook.userOptional.link;
            if (!isObject(link) || typeof link.url !== "string" || !/^https?:\/\//.test(link.url) || typeof link.label !== "string" || !link.label.trim()) {
              err(file, `${where}: userOptional.link needs a valid url and a label`);
            }
          }
        }
        if (hook.target !== undefined && lifecycleCount > 0) {
          err(file, `${where}: file-targeted hooks are user-fired only`);
        }
      }

      if (hook.surfaces !== undefined) {
        if (!Array.isArray(hook.surfaces) || hook.surfaces.length === 0) {
          err(file, `${where}: surfaces must be a non-empty array`);
        } else {
          for (const s of hook.surfaces) {
            if (typeof s !== "string" || !(HOOK_SURFACES as readonly string[]).includes(s)) {
              err(file, `${where}: surface "${String(s)}" is not known`);
            }
          }
        }
      }
      if (hook.conditions !== undefined) {
        if (!Array.isArray(hook.conditions)) {
          err(file, `${where}: conditions must be an array`);
        } else {
          for (const [j, cond] of hook.conditions.entries()) {
            checkCondition(file, `${where}.conditions[${j}]`, cond);
          }
        }
      }
      if (hook.target !== undefined) {
        if (!isObject(hook.target)) {
          err(file, `${where}: target must be an object`);
        } else {
          if (typeof hook.target.type !== "string" || !(HOOK_TARGET_TYPES as readonly string[]).includes(hook.target.type)) {
            err(file, `${where}: target.type "${String(hook.target.type)}" is not known`);
          }
          if (hook.target.type === "files") {
            if (!Array.isArray(hook.target.accepts) || hook.target.accepts.length === 0) {
              err(file, `${where}: target.accepts must be a non-empty array of extensions`);
            } else {
              for (const ext of hook.target.accepts) {
                if (typeof ext !== "string" || !/^\.[a-z0-9]+$/i.test(ext)) {
                  err(file, `${where}: target.accepts "${String(ext)}" — extensions are dot-prefixed (e.g. ".mkv")`);
                }
              }
            }
            if (hook.target.maxFiles !== undefined && (typeof hook.target.maxFiles !== "number" || !Number.isInteger(hook.target.maxFiles) || hook.target.maxFiles <= 0)) {
              err(file, `${where}: target.maxFiles must be a positive integer`);
            }
            if (hook.target.requiresTargetMount !== undefined && typeof hook.target.requiresTargetMount !== "boolean") {
              err(file, `${where}: target.requiresTargetMount must be a boolean`);
            }
          }
        }
      }
      if (hook.requiresHooks !== undefined) {
        if (!Array.isArray(hook.requiresHooks) || hook.requiresHooks.length > 8) {
          err(file, `${where}: requiresHooks must be an array of at most 8 hook ids`);
        }
      }
      if (hook.retries !== undefined && (typeof hook.retries !== "number" || !Number.isInteger(hook.retries) || hook.retries < 0)) {
        err(file, `${where}: retries must be a non-negative integer`);
      }
    } else {
      if (typeof hook.event !== "string" || !(HOOK_EVENTS as readonly string[]).includes(hook.event)) {
        err(file, `${where}: event "${String(hook.event)}" is not a known hook event`);
      }
    }

    const hasFile = typeof hook.script === "string" && hook.script.trim().length > 0;
    const hasInline = typeof hook.scriptContent === "string" && hook.scriptContent.trim().length > 0;
    if (!hasFile && !hasInline) {
      err(file, `${where}: needs either script or scriptContent`);
    } else if (hasFile && hasInline) {
      err(file, `${where}: declares both script and scriptContent`);
    } else if (hasFile) {
      checkAssetPath(file, `${where}.script`, hook.script as string);
    }
    if (typeof hook.entrypoint !== "string" || !hook.entrypoint.trim()) {
      err(file, `${where}: entrypoint is missing`);
    }
    if (hook.timeout !== undefined && (typeof hook.timeout !== "number" || hook.timeout <= 0)) {
      err(file, `${where}: timeout must be a positive number`);
    }
    const hookQuestionScope = version === 6 || version === 7 ? new Set<string>() : undefined;
    for (const [j, input] of ((hook.inputs as unknown[]) ?? []).entries()) {
      if (!isObject(input)) continue;
      if (input.type === "question") collectQuestion(input.question, `${where}.inputs[${j}]`, hookQuestionScope);
    }
  }

  // requiresHooks may forward-reference, so resolve after all ids are known.
  for (const [i, hook] of ((script.hooks as unknown[]) ?? []).entries()) {
    if (!isObject(hook) || !Array.isArray(hook.requiresHooks)) continue;
    for (const ref of hook.requiresHooks) {
      if (typeof ref === "string" && !hookIds.has(ref)) {
        err(file, `hooks[${i}]: requiresHooks references unknown hook id "${ref}"`);
      }
    }
  }

  // --- widgets (v6) ---
  if (script.widgets !== undefined) {
    if (version !== 6 && version !== 7) err(file, "widgets require version 6 or 7");
    if (script.widgetsSchema !== undefined && script.widgetsSchema !== SUPPORTED_WIDGETS_SCHEMA) {
      err(file, `widgetsSchema ${script.widgetsSchema} is not supported (expected ${SUPPORTED_WIDGETS_SCHEMA})`);
    }
    if (!Array.isArray(script.widgets)) {
      err(file, "widgets must be an array");
    } else {
      const widgetIds = new Set<string>();
      for (const [i, widget] of script.widgets.entries()) {
        const where = `widgets[${i}]`;
        if (!isObject(widget)) {
          err(file, `${where}: must be an object`);
          continue;
        }
        const wid = widget.id;
        if (typeof wid !== "string" || !wid.trim()) {
          err(file, `${where}: id is missing`);
        } else {
          if (!/^[a-z0-9_-]+$/.test(wid)) {
            err(file, `${where}: id "${wid}" must be lowercase alphanumeric with hyphens/underscores`);
          }
          if (widgetIds.has(wid)) err(file, `${where}: duplicate widget id "${wid}"`);
          widgetIds.add(wid);
        }
        if (typeof widget.title !== "string" || !widget.title.trim()) {
          err(file, `${where}: title is missing`);
        }
        if (widget.refresh !== undefined) {
          if (typeof widget.refresh !== "number" || !Number.isInteger(widget.refresh) || widget.refresh <= 0) {
            err(file, `${where}: refresh must be a positive integer`);
          } else if (widget.refresh < WIDGET_MIN_REFRESH_S) {
            warn(
              file,
              `${where}: refresh ${widget.refresh} is below the ${WIDGET_MIN_REFRESH_S}s floor; the platform clamps it to ${WIDGET_MIN_REFRESH_S}`,
            );
          }
        }
        const hasFile = typeof widget.script === "string" && widget.script.trim().length > 0;
        const hasInline = typeof widget.scriptContent === "string" && widget.scriptContent.trim().length > 0;
        if (!hasFile && !hasInline) {
          err(file, `${where}: needs either script or scriptContent`);
        } else if (hasFile && hasInline) {
          err(file, `${where}: declares both script and scriptContent`);
        } else if (hasFile) {
          checkAssetPath(file, `${where}.script`, widget.script as string);
        }
        if (typeof widget.entrypoint !== "string" || !widget.entrypoint.trim()) {
          err(file, `${where}: entrypoint is missing`);
        }
        if (widget.timeout !== undefined && (typeof widget.timeout !== "number" || widget.timeout <= 0)) {
          err(file, `${where}: timeout must be a positive number`);
        }
        if (widget.conditions !== undefined) {
          if (!Array.isArray(widget.conditions)) {
            err(file, `${where}: conditions must be an array`);
          } else {
            for (const [j, cond] of widget.conditions.entries()) {
              checkCondition(file, `${where}.conditions[${j}]`, cond);
            }
          }
        }
        // widgetsSchema 3 made the widget the app's card: no sizes, one layout.
        if (widget.sizes !== undefined) {
          err(file, `${where}: sizes is gone in widgetsSchema 3; put slots and background on the widget itself`);
        }
        if (widget.media !== undefined) {
          err(file, `${where}: has no media slot; name an image field in background instead`);
        }
        if (
          widget.background !== undefined &&
          (!isObject(widget.background) ||
            typeof widget.background.field !== "string" ||
            !widget.background.field.trim())
        ) {
          err(file, `${where}.background: field is missing`);
        }
        checkWidgetSlots(file, where, widget.slots);
        if (widget.slides !== undefined) {
          if (!Array.isArray(widget.slides) || widget.slides.length === 0) {
            err(file, `${where}: slides must be a non-empty array`);
          } else {
            if (widget.slides.length > WIDGET_MAX_SLIDES) {
              err(file, `${where}: max ${WIDGET_MAX_SLIDES} slides`);
            }
            for (const [k, slide] of widget.slides.entries()) {
              if (!isObject(slide)) {
                err(file, `${where}.slides[${k}]: must be an object`);
                continue;
              }
              if (typeof slide.title !== "string" || !slide.title.trim()) {
                err(file, `${where}.slides[${k}]: title is missing`);
              }
              if (slide.background !== undefined) {
                err(file, `${where}.slides[${k}]: a slide has no background; the artwork is the widget's`);
              }
              checkWidgetSlots(file, `${where}.slides[${k}]`, slide.slots);
            }
            // The card tells its views apart by title, so a repeated one would never step past.
            const titles = [widget.title, ...widget.slides.map((slide) => (isObject(slide) ? slide.title : undefined))];
            if (new Set(titles).size !== titles.length) {
              err(file, `${where}: each view needs its own title; the widget's and every slide's must differ`);
            }
          }
        }
        // Stat fields the app's Settings tab shows, read-only, each with Copy
        if (widget.settings !== undefined) {
          if (!Array.isArray(widget.settings) || widget.settings.length === 0) {
            err(file, `${where}: settings must be a non-empty array`);
          } else {
            if (widget.settings.length > WIDGET_MAX_SETTINGS) err(file, `${where}: max ${WIDGET_MAX_SETTINGS} settings`);
            for (const [k, setting] of widget.settings.entries()) {
              if (!isObject(setting) || typeof setting.field !== "string" || !setting.field.trim()) {
                err(file, `${where}.settings[${k}]: field is missing`);
              }
            }
          }
        }
        if (widget.buttons !== undefined) {
          if (!Array.isArray(widget.buttons)) {
            err(file, `${where}: buttons must be an array`);
          } else {
            if (widget.buttons.length > 4) err(file, `${where}: max 4 buttons`);
            const seen = new Set<string>();
            for (const btn of widget.buttons) {
              if (typeof btn !== "string") continue;
              if (seen.has(btn)) err(file, `${where}: duplicate button "${btn}"`);
              seen.add(btn);
              if (!hookIds.has(btn)) err(file, `${where}: button "${btn}" references unknown hook id`);
            }
          }
        }
      }
    }
  }

  checkMacros(file, script, questionKeys);

  // A location used by a macro but never declared still installs — the path
  // resolves — but HexOS never prompts for it, so the requirements screen and
  // the permission grant are both wrong.
  const used = new Set(
    [...JSON.stringify(script).matchAll(/\$LOCATION\(([^)]+)\)/g)].map((m) => m[1].trim()),
  );
  for (const loc of used) {
    if ((LOCATIONS as readonly string[]).includes(loc) && !declaredLocations.has(loc)) {
      warn(file, `$LOCATION(${loc}) is used but not declared in requirements.locations`);
    }
  }
}

// --- collections ---

// A collection (`_collections/<id>.json`) names catalog apps and says how each is chosen: always
// installed (fixed), one of a group (single), or any of a group (multiple). Main reads the same
// rules (hexos-platform shared/eshtek/appCollections.ts) and leaves out a file that breaks them.
const COLLECTIONS_DIR = "_collections";
const COLLECTION_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const GROUP_TYPES = ["fixed", "single", "multiple"];

/** A collection's answers for an app: each one a question the app asks, with a value it accepts. */
function checkAnswers(file: string, at: string, appId: string, answers: unknown) {
  if (!isObject(answers)) {
    err(file, `${at}: answers must map question keys to answers`);
    return;
  }
  let script: unknown;
  try {
    script = JSON.parse(readFileSync(`${appId}.json`, "utf-8"));
  } catch {
    return; // the app's own file reports its problem
  }
  const questions = isObject(script) && Array.isArray(script.installation_questions) ? script.installation_questions : [];
  for (const [key, value] of Object.entries(answers)) {
    const question = questions.find((q) => isObject(q) && q.key === key) as Record<string, unknown> | undefined;
    if (!question) {
      err(file, `${at}: answers "${key}", which ${appId} doesn't ask`);
      continue;
    }
    if (!["string", "number", "boolean"].includes(typeof value)) {
      err(file, `${at}: the answer to "${key}" must be a string, number or boolean`);
      continue;
    }
    const options = Array.isArray(question.options) ? question.options.filter(isObject) : [];
    if (question.type === "select" && !options.some((o) => String(o.value) === String(value))) {
      err(file, `${at}: "${String(value)}" isn't one of the answers ${appId} offers to "${key}"`);
    }
  }
}

function validateCollection(file: string, collection: Record<string, unknown>, catalogApps: Set<string>) {
  const id = file.slice(COLLECTIONS_DIR.length + 1).replace(/\.json$/, "");
  if (!COLLECTION_ID.test(id)) err(file, "the file name must be the collection id: lowercase words joined by hyphens");
  if (collection.type !== "collection") err(file, 'type must be "collection"');
  if (collection.version !== 1 && collection.version !== 2) err(file, "version must be 1 or 2");
  if (collection.version === 1 && collection.localAi !== undefined) err(file, "localAi needs a file of version 2");
  for (const field of ["name", "description"]) {
    if (typeof collection[field] !== "string" || !(collection[field] as string).trim()) err(file, `${field} is required`);
  }
  if (collection.image !== undefined) {
    if (typeof collection.image !== "string") err(file, "image must be a path");
    else checkAssetPath(file, "image", collection.image);
  }
  const specs = isObject(collection.requirements) ? collection.requirements.specifications : undefined;
  if (specs !== undefined) {
    if (!Array.isArray(specs)) err(file, "requirements.specifications must be an array");
    else for (const spec of specs) if (typeof spec !== "string" || !SPEC_REGEX.test(spec)) err(file, `requirements.specifications: "${spec}" is not a specification`);
  }
  if (!Array.isArray(collection.groups) || collection.groups.length === 0) {
    err(file, "groups must list at least one group");
    return;
  }
  const groupIds = new Set<string>();
  const seen = new Set<string>();
  const requirable = new Set<string>();
  for (const [index, group] of collection.groups.entries()) {
    const where = `groups[${index}]`;
    if (!isObject(group)) {
      err(file, `${where}: must be an object`);
      continue;
    }
    if (typeof group.id !== "string" || !COLLECTION_ID.test(group.id)) err(file, `${where}: id must be lowercase words joined by hyphens`);
    else if (groupIds.has(group.id)) err(file, `${where}: group "${group.id}" appears twice`);
    else groupIds.add(group.id);
    if (typeof group.type !== "string" || !GROUP_TYPES.includes(group.type)) err(file, `${where}: type must be fixed, single or multiple`);
    if (typeof group.title !== "string" || !group.title.trim()) err(file, `${where}: title is required`);
    if (!Array.isArray(group.options) || group.options.length === 0) {
      err(file, `${where}: options must list at least one app`);
      continue;
    }
    for (const [o, option] of group.options.entries()) {
      const at = `${where}.options[${o}]`;
      if (!isObject(option) || typeof option.app !== "string") {
        err(file, `${at}: must name an app`);
        continue;
      }
      if (!catalogApps.has(option.app)) err(file, `${at}: "${option.app}" has no install script in this catalog`);
      if (seen.has(option.app)) err(file, `${at}: "${option.app}" appears in more than one place`);
      seen.add(option.app);
      if (option.summary !== undefined && (typeof option.summary !== "string" || !option.summary.trim())) {
        err(file, `${at}: summary must be a few words on what the app is for`);
      }
      if (option.answers !== undefined && catalogApps.has(option.app)) checkAnswers(file, at, option.app, option.answers);
      if (option.vpnRecommended !== undefined && typeof option.vpnRecommended !== "boolean") {
        err(file, `${at}: vpnRecommended must be true or false`);
      }
      for (const field of ["requires", "requiresAny"] as const) {
        const required = option[field];
        if (required === undefined) continue;
        if (group.type === "fixed") err(file, `${at}: a fixed app can't require another app`);
        else if (!Array.isArray(required)) err(file, `${at}: ${field} must list apps`);
        else for (const app of required) {
          if (!requirable.has(app)) err(file, `${at}: ${field} "${app}", which no earlier group offers`);
        }
      }
    }
    if (group.type === "single" && group.options.filter((option) => isObject(option) && option.default === true).length > 1) {
      err(file, `${where}: a single group has at most one default`);
    }
    if (group.min !== undefined && (group.type !== "multiple" || !Number.isInteger(group.min) || (group.min as number) < 1)) {
      err(file, `${where}: min is a whole number from 1, and only a multiple group sets one`);
    }
    for (const option of group.options) if (isObject(option) && typeof option.app === "string") requirable.add(option.app);
  }
}

// --- run ---

const files = readdirSync(".")
  .filter((f) => f.endsWith(".json"))
  .sort();

if (files.length === 0) {
  console.error("No install scripts found. Is the working directory the repo root?");
  process.exit(1);
}

for (const file of files) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await Bun.file(file).text());
  } catch (cause) {
    err(file, `is not valid JSON: ${(cause as Error).message}`);
    continue;
  }
  if (!isObject(parsed)) {
    err(file, "top level must be an object");
    continue;
  }
  validate(file, parsed);
}

// A hook reaches an app at the box's LAN IP and the app's requirements.ports[0] (getInstalledAppUrl,
// ctx.baseUrl), so an app a hook runs on or names must publish its web UI on that port, pinned in
// app_values.network (web_port, or http_port for Emby), or a custom app's app_values.ports,
// as a number or $PORT(n). A container's own port (Radarr's 7878) is not where TrueNAS publishes it.
const parsedScripts = new Map<string, Record<string, unknown>>();
for (const file of files) {
  try {
    const parsed = JSON.parse(await Bun.file(file).text());
    if (isObject(parsed)) parsedScripts.set(file.replace(/\.json$/, ""), parsed);
    // TrueNAS installs an app under its id, and takes only a name that starts with a letter
    if (isObject(parsed) && parsed.custom === true && !/^[a-z]([-a-z0-9]*[a-z0-9])?$/.test(file.replace(/\.json$/, "")))
      err(file, `"${file.replace(/\.json$/, "")}" isn't a name TrueNAS installs an app under: lower-case letters, numbers and hyphens, starting with a letter`);
  } catch { /* already reported as a parse error */ }
}
const linkedApps = new Set<string>();
for (const [appId, script] of parsedScripts) {
  const hooks = Array.isArray(script.hooks) ? script.hooks.filter(isObject) : [];
  if (hooks.length > 0) linkedApps.add(appId);
  for (const hook of hooks) {
    for (const cond of Array.isArray(hook.conditions) ? hook.conditions.filter(isObject) : []) {
      if (typeof cond.app === "string") linkedApps.add(cond.app);
    }
  }
}
for (const appId of [...linkedApps].sort()) {
  const script = parsedScripts.get(appId);
  if (!script) continue;
  const requirements = isObject(script.requirements) ? script.requirements : {};
  const declared = Array.isArray(requirements.ports) ? requirements.ports[0] : undefined;
  const appValues = isObject(script.app_values) ? script.app_values : {};
  const network = isObject(appValues.network) ? appValues.network : {};
  const namedPins = Object.values(network)
    .filter(isObject)
    .map((port) => preferredPort(port.port_number))
    .filter((port) => port !== undefined);
  const customPins = script.custom === true
    ? publishedPorts(script).flatMap((pin) =>
        "port" in pin && (pin.path.startsWith("app_values.ports[") || pin.path.startsWith("app_values.services."))
          ? [pin.port]
          : [],
      )
    : [];
  const pinned = [...namedPins, ...customPins];
  const pinLocation =
    script.version === 7 ? "a service's ports" : script.custom === true ? "app_values.ports" : "app_values.network";
  if (pinned.length === 0) {
    warn(`${appId}.json`, `takes part in a hook, so pin its web port in ${pinLocation} (requirements.ports[0] is ${declared ?? "missing"})`);
  } else if (!pinned.includes(declared)) {
    err(`${appId}.json`, `takes part in a hook, so requirements.ports[0] (${declared ?? "missing"}) must be a port it pins in ${pinLocation} (${pinned.join(", ")})`);
  }
}

// What each script publishes, and what scripts would fight over on one box (see ports.ts)
for (const [appId, script] of parsedScripts) {
  report(`${appId}.json`, [...declaredPortsMatchPins(script), ...networkInsideAppValues(script), ...portMacrosWellFormed(script), ...portsCanMove(script), ...reservedPortsWellFormed(script), ...instanceRules(appId, script)]);
}
const runsInCopies = (appId: string) =>
  (parsedScripts.get(appId)?.requirements as { instances?: unknown } | undefined)?.instances === "many";
for (const [appId, script] of parsedScripts) report(`${appId}.json`, linkCopyRules(appId, script, runsInCopies));
// An app that answers the home's DNS, and apps that can't share a server (see home_dns.ts)
for (const [appId, script] of parsedScripts) report(`${appId}.json`, [...homeDnsRules(appId, script, parsedScripts), ...hostIpsRules(script)]);
report("catalog", [...catalogFixedPortClashes(parsedScripts), ...catalogPreferredPortClashes(parsedScripts)]);

const catalogApps = new Set(files.map((f) => f.replace(/\.json$/, "")));
const collectionFiles = existsSync(COLLECTIONS_DIR)
  ? readdirSync(COLLECTIONS_DIR)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => `${COLLECTIONS_DIR}/${f}`)
  : [];
for (const file of collectionFiles) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await Bun.file(file).text());
  } catch (cause) {
    err(file, `is not valid JSON: ${(cause as Error).message}`);
    continue;
  }
  if (!isObject(parsed)) {
    err(file, "top level must be an object");
    continue;
  }
  validateCollection(file, parsed, catalogApps);
  report(file, collectionPortClashes(parsed, parsedScripts));
}

// Assets are cheap to orphan and invisible when they rot, so name the ones
// nothing points at rather than letting them accumulate.
const referenced = new Set<string>();
for (const file of files) {
  try {
    for (const { value } of strings(JSON.parse(await Bun.file(file).text()))) {
      if (value.includes("/") && !/^[a-z][a-z0-9+.-]*:/i.test(value) && existsSync(value)) {
        referenced.add(value);
      }
    }
  } catch { /* already reported as a parse error */ }
}

const group = (problems: Problem[]) => {
  const byFile = new Map<string, string[]>();
  for (const p of problems) {
    if (!byFile.has(p.file)) byFile.set(p.file, []);
    byFile.get(p.file)!.push(p.message);
  }
  return byFile;
};

for (const [file, messages] of group(warnings)) {
  console.log(`\n⚠ ${file}`);
  for (const m of messages) console.log(`    ${m}`);
}

for (const [file, messages] of group(errors)) {
  console.log(`\n✗ ${file}`);
  for (const m of messages) console.log(`    ${m}`);
}

console.log(
  `\n${files.length} install scripts and ${collectionFiles.length} collections checked — ` +
    `${errors.length} error(s), ${warnings.length} warning(s)`,
);

process.exit(errors.length > 0 ? 1 : 0);
