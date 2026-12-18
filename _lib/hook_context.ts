/**
 * HookContext — the runtime context passed to every hook entrypoint.
 *
 * MIRROR: this interface is a hand-maintained copy of the public surface of
 * hexos-platform/packages/backend/src/interface/hooks.ts (class HookContext).
 * Update BOTH files when the contract grows — nothing checks this for you.
 *
 * The actual class is provided by hexos-platform at execution time.
 * Hook scripts import this interface for autocompletion and type safety.
 *
 * @example
 * ```ts
 * import type { HookContext } from "../_lib/hook_context";
 *
 * export async function afterInstall(ctx: HookContext) {
 *   const token = ctx.getInput<PlexOAuthResult>("plex_login").authToken;
 *   await ctx.waitForApp("/identity");
 *   await ctx.emitCheckpoint("ready", "App is ready", 50);
 * }
 * ```
 */
/**
 * One mount entry from the app's live config — the same shape every script
 * surface receives (hooks, actions, widgets).
 */
export interface ContextMount {
  /** Host path (/mnt/...). */
  hostPath: string;
  /**
   * The same directory as the app sees it inside its container — null for
   * chart-style primary storage (config/data/logs) whose container path the
   * chart fixes internally. Match those by hostPath instead.
   */
  containerPath: string | null;
  /**
   * The same directory as THIS script can read it (the local node's host
   * bind-mount). Use for harvesting app config files, e.g. Plex's
   * Preferences.xml — no more hand-walking /host/mnt.
   */
  localPath: string;
}

export interface HookContext {
  /** "app" or "vm" */
  readonly resourceType: string;
  /** The app/vm ID this hook is running for (e.g., "plex", "nextcloud") */
  readonly resourceId: string;
  /** The catalog app this is. `resourceId` is `sonarr-2` on a later copy. Absent on older boxes. */
  readonly catalogAppId?: string;
  /** The lifecycle event that triggered this hook */
  readonly event: "onBeforeInstall" | "onAfterInstall" | "onBeforeUpgrade" | "onAfterUpgrade" | string;
  /** Previous version (upgrade hooks only) */
  readonly fromVersion?: string;
  /** Target version (upgrade hooks only) */
  readonly toVersion?: string;
  /** TrueNAS app config path (e.g., /mnt/.ix-apps/app_configs/plex) */
  readonly configPath?: string;
  /** TrueNAS LAN IP */
  readonly host?: string;
  /** The app's primary port */
  readonly port?: number;
  /** Convenience: http://{host}:{port} — empty string if host/port unavailable */
  readonly baseUrl: string;
  /**
   * User-collected inputs, keyed by input declaration ID.
   * - OAuth inputs: `{ authToken: string, ... }` (shape depends on provider)
   * - Question inputs: the raw answer value (string | number | boolean)
   */
  readonly inputs: Record<string, unknown>;

  /**
   * The sign-in the owner chose for this install or collection run, for an app whose script
   * declares `sign_in` (a username of at least 3 characters and a password of at least 8). Undefined for a card run outside an
   * install or collection, and from a deck that predates it: a hook then falls back to what it did
   * before, or asks with `askForInputs`. Undefined too for a hook whose own app and linked apps the
   * owner all already had in a collection run, since none of them took it. Never write it to a file
   * of HexOS's own; the app's own settings are where it belongs.
   */
  readonly signIn?: {
    username: string;
    password: string;
    /** The owner's email, for an app whose first account takes one (Seerr's, made through Jellyfin or Emby). */
    email?: string;
  };
  /**
   * Of the hook's own app and the apps it links to, the ones the owner already had in a collection
   * run, by the name each runs under (`resourceId` for its own, `linkedApp(id)?.name ?? id` for one
   * it links to). Each keeps its own sign-in: never try `signIn` against one of them, which it never
   * took. Undefined outside such a run.
   */
  readonly keptApps?: readonly string[];
  /**
   * The admin account each of those apps keeps, by the same name, as the owner typed it for an app
   * whose script declares `sign_in.existing`. `username` is empty for an app that takes a password
   * alone. Sign in with it and never change it or make another account beside it. Undefined outside
   * such a run, and on a box from before it.
   */
  readonly existingSignIns?: Readonly<Record<string, { username: string; password: string }>>;
  /** Those apps whose account a hook earlier in the run found refused: none is tried again. */
  readonly refusedSignIns?: readonly string[];
  /**
   * Sign in to a kept app (one of `keptApps`) with the account the owner gave for it, tried once in
   * the whole run, since an app may lock an account after a few refusals. `signsIn` answers undefined
   * only when the app refuses the account, and throws when it can't be reached. A first refusal asks
   * the owner once to put it right (`ask`'s title and description, `username` false for a password
   * alone, `app` naming the fields), and an account put right is kept for the hooks after; otherwise
   * the run forgets it. Resolves with what `signsIn` gave, "refused" (now or by an earlier hook:
   * stop and say so, naming no username), or undefined when the run gave no account for the app.
   * Present whenever `keptApps` is.
   *
   * @example
   * ```ts
   * const token = await ctx.tryExistingSignIn?.(ctx.resourceId, (account) => logIn(ctx, account), {
   *   title: "Sign in to Kavita",
   *   description: "Kavita refused the account you gave. Enter it again so HexOS can use it.",
   *   username: true,
   *   app: "Kavita",
   * });
   * if (token === "refused") stop(ctx, "Kavita refused the account you gave, so HexOS left it as it is.");
   * ```
   */
  tryExistingSignIn?<T>(
    appId: string,
    signsIn: (account: { username: string; password: string }) => Promise<T | undefined>,
    ask: { title: string; description: string; username: boolean; app: string },
  ): Promise<T | "refused" | undefined>;

  /**
   * File-targeted actions only: the files the user selected. `containerPath`
   * is the same file as THIS app sees it (pre-resolved from its mounts), or
   * null when the file isn't under any of the app's mounts — scripts for
   * requiresTargetMount:false actions must handle null (e.g. deliver the
   * file themselves via the platform mounts).
   */
  readonly target?: {
    type: "files";
    files: Array<{
      path: string;
      containerPath: string | null;
      name: string;
      extension: string;
      size?: number;
    }>;
  };

  /**
   * The app's live mounts, pre-resolved (empty when the app doesn't exist
   * yet, e.g. onBeforeInstall, or mount discovery failed — scripts must
   * tolerate an empty list).
   */
  readonly mounts: ContextMount[];

  /**
   * Type-safe input accessor. Throws if the input is missing.
   *
   * @example
   * ```ts
   * const { authToken } = ctx.getInput<{ authToken: string }>("plex_login");
   * const password = ctx.getInput<string>("admin_password");
   * ```
   */
  getInput<T = unknown>(inputId: string): T;

  /**
   * Pause and ask the owner for what the hook can't find itself (another app's password, a Plex
   * sign-in), in the same form a declared input gets, then carry on with the answers keyed by input
   * id. Rejects with an Error named "HookInputsUnanswered" when the owner skips or after 10
   * minutes. A last resort: try everything the hook can read for itself first.
   *
   * @example
   * ```ts
   * const answers = await ctx.askForInputs(
   *   [{ type: "question", id: "password", question: { question: "qBittorrent password", type: "password", key: "password", required: true } }],
   *   { title: "Sign in to qBittorrent", description: "Enter the password you use for qBittorrent, so Radarr can send it downloads." },
   * );
   * ```
   */
  askForInputs(inputs: HookInputDeclaration[], prompt?: { title?: string; description?: string }): Promise<Record<string, unknown>>;

  /** Log a message (visible in backend logs, not shown to user) */
  log(message: string): void;

  /**
   * Register all checkpoints upfront so the UI shows them as pending from the start.
   * Call this before any async work begins.
   *
   * @example
   * ```ts
   * ctx.registerCheckpoints([
   *   { id: "serverReady", message: "Server started" },
   *   { id: "configured", message: "Preferences configured" },
   * ]);
   * ```
   */
  /**
   * Base URL of another installed app (e.g. "http://192.168.1.50:5055"),
   * or null when it isn't installed or has no known port. Available to app
   * actions; lifecycle hooks may receive null depending on platform version.
   */
  getInstalledAppUrl(appId: string): Promise<string | null>;

  /**
   * Readies the server's GPU for this app's hardware video. On a chip that needs firmware loaded at
   * boot, sets that up for the next restart. A hook named in `rerunHook` runs again after it, and
   * the owner is asked for that restart. Absent on a box whose image predates it.
   */
  prepareHardwareVideo?(options?: { rerunHook?: string }): Promise<{ restartNeeded: boolean }>;
  /**
   * The graphics card this app's own video settings should use, for an app whose script asks for
   * one card (`requirements.gpu: "one"`): the card a new install was given, or the one the owner
   * picked in the app's Customize tab (`picked`). A picked card is one the app's settings follow
   * even when they are already set, and `pciSlot` is null when the owner picked none. The container
   * gets every Intel and AMD card's render node at once, so match `pciSlot` to its node. Resolves
   * null when HexOS names no single card (an older install with several): look for one as before.
   * Absent on a box whose image predates it.
   */
  videoCard?(): Promise<{ pciSlot: string | null; vendor?: "NVIDIA" | "INTEL" | "AMD"; picked: boolean } | null>;
  /**
   * Another installed app's live mounts, resolved as this hook's own `mounts` are: how a link
   * between two apps reads the other one's settings file (an *arr's config.xml for its API key).
   * Empty when the app isn't installed or its mounts can't be read.
   */
  getInstalledAppMounts(appId: string): Promise<ContextMount[]>;
  /**
   * The copy of `appId` this link run works with, on a hook that says `copies`. Null on a run that
   * names none, which works with the app's first copy. `getInstalledAppUrl` and
   * `getInstalledAppMounts` already answer for this copy. Absent on older boxes.
   */
  linkedApp?(appId: string): { name: string; displayName: string } | null;
  /**
   * The TrueNAS name of every installed copy of `appId`, first copy first, for a hook that has to
   * reach them all. `getInstalledAppUrl` and `getInstalledAppMounts` take these names as they are.
   * Absent on older boxes.
   */
  installedCopies?(appId: string): Promise<string[]>;

  /**
   * A request to a partner app's API, authenticated with the credential HexOS
   * issued to this install (the `$PARTNER_TOKEN()` value in the app's
   * env). The platform reads that credential from the install, checks it, and
   * adds whatever the partner's API expects on the request (signed headers, a
   * token header, or query parameters). The script never sees the credential.
   * Rejects when the app has no valid credential for that partner, when the
   * request is not to this app on this server, or when the body is not text.
   *
   * @example
   * ```ts
   * const res = await ctx.partnerRequest("<partner>", `${ctx.baseUrl}/api/status`);
   * ```
   */
  partnerRequest(partnerId: string, url: string, init?: RequestInit): Promise<Response>;

  /**
   * partnerRequest for the common case: a JSON body in (any value, serialised for
   * you), a JSON answer out, typed by the caller. A refused or failed request
   * becomes an Error carrying the status and the partner's own reason text, so
   * a script can simply let it propagate. Use partnerRequest itself when a
   * status needs handling (a 404 that means "not set up yet", a stream, a
   * non-JSON body).
   *
   * @example
   * ```ts
   * const flows = await ctx.partnerRequestJson<Array<{ Uid: string; Name: string }>>("<partner>", `${ctx.baseUrl}/api/flow`);
   * await ctx.partnerRequestJson("<partner>", `${ctx.baseUrl}/api/items`, { method: "POST", body: { name: "x" } });
   * ```
   */
  partnerRequestJson<T>(
    partnerId: string,
    url: string,
    init?: Omit<RequestInit, "body"> & { body?: unknown },
  ): Promise<T>;

  registerCheckpoints(checkpoints: Array<{ id: string; message: string }>): Promise<void>;

  /**
   * Mark a registered checkpoint as completed.
   * If the checkpoint wasn't registered, it's added as completed.
   * Progress auto-calculates from completed/total ratio unless explicitly provided.
   *
   * @param id - Checkpoint identifier (must match a registered ID)
   * @param message - Optional override message
   * @param progress - Optional explicit 0-99 progress percentage
   */
  emitCheckpoint(id: string, message?: string, progress?: number): Promise<void>;

  /**
   * Update a checkpoint's message without marking it completed.
   * Useful for showing real-time progress within a long-running step.
   *
   * @param id - Checkpoint identifier (must match a registered ID)
   * @param message - New message to display
   *
   * @example
   * ```ts
   * await ctx.updateCheckpointMessage("librariesCreated", "Creating library 3 of 5: Music");
   * ```
   */
  updateCheckpointMessage(id: string, message: string): Promise<void>;

  /**
   * Drive the task's progress bar directly (clamped 0-99) without touching
   * checkpoints. For long-running work whose real progress the script can
   * measure — e.g. frames encoded out of a known total. A later
   * emitCheckpoint WITHOUT an explicit progress reverts the bar to
   * checkpoint-fraction math, so pass explicit progress on the final
   * checkpoint when using this.
   *
   * @example
   * ```ts
   * await ctx.setProgress(42);
   * ```
   */
  setProgress(percent: number): Promise<void>;

  /**
   * Fail the hook with a structured error. The message is shown as the primary error,
   * and context items are rendered as labeled key-value pairs in the UI.
   *
   * @param message - Human-readable error message
   * @param context - Diagnostic details: endpoint, status, response body, suggestions, etc.
   *
   * @example
   * ```ts
   * ctx.fail("Library creation rejected by Plex", [
   *   { label: "Endpoint", value: "POST /library/sections" },
   *   { label: "Status", value: "400 Bad Request" },
   *   { label: "Response", value: "Couldn't create section: 'language' is invalid" },
   * ]);
   * ```
   */
  fail(message: string, context?: Array<{ label: string; value: string }>): never;

  /**
   * End the hook without its work because the owner skipped something it needs (Plex's sign-in, so
   * Seerr was never set up), which trying again won't change. A collection run skips the step with
   * the message and goes on; anywhere else the hook fails with it, as fail() does. Missing on a box
   * from before it: call `ctx.skip ? ctx.skip(message) : ctx.fail(message)`.
   */
  skip?(message: string, context?: Array<{ label: string; value: string }>): never;

  /**
   * Pause the hook at a failed checkpoint and wait for the user to retry or skip.
   * The error and context are surfaced in the UI exactly like `fail()`, but the hook
   * stays alive — it resumes when the user acts.
   *
   * @returns "retry" if the user chose to retry, "skip" if they chose to skip
   */
  awaitCheckpointRetry(
    checkpointId: string,
    error: string,
    context?: Array<{ label: string; value: string }>,
  ): Promise<"retry" | "skip">;

  /**
   * Mark a checkpoint as skipped (distinct from completed).
   * The UI renders a skip icon instead of a check mark.
   */
  skipCheckpoint(id: string, message?: string): Promise<void>;

  /**
   * Restart this app, and only this app, for a setting it reads at start. Resolves once the app has
   * been stopped and started; the app may still be coming up. Missing on a box from before it.
   */
  restartApp?(): Promise<void>;

  /** Raise this app’s limit after a confirmed memory kill, if the host still has room. */
  increaseTranscodeMemory?(): Promise<void>;

  /**
   * Change this app's own TrueNAS settings, for a value only an update can carry: `change` edits a
   * copy of the app's current values, and the app is updated when anything differs, which restarts
   * it. Resolves to whether it changed. The app's graphics card stays as it is. A later script
   * update writes the script's own values back, so a link that uses this runs again after one.
   * Missing on a box from before it.
   */
  updateAppValues?(change: (values: Record<string, unknown>) => void): Promise<boolean>;

  /**
   * The Anywhere names this app answers at, or those of `appId` for a link to it. Empty while the
   * app has no address turned on. A hook that declares `rerunsOn: ["remote-address"]` is run again
   * when they change. Missing on a box from before it.
   */
  readRemoteAddresses?(appId?: string): Promise<{ names: string[] }>;

  /**
   * This app's ports open on HexOS's game relay, or those of `appId` for a link to it: the relay's
   * public address, and which box port each public port reaches. Null while none are open. An app
   * whose script sets `requirements.relay_ports` opens them with its Anywhere switch. A hook that
   * declares `rerunsOn: ["remote-address"]` is run again when they open, close or move. Missing on
   * a box from before it.
   */
  readRelayPorts?(appId?: string): Promise<{
    ip: string;
    ports: Array<{ protocol: "tcp" | "udp"; boxPort: number; publicPort: number }>;
  } | null>;

  /** This app's current TrueNAS values, to read a setting from. Missing on a box from before it. */
  getAppValues?(): Promise<Record<string, unknown>>;

  /**
   * This app's running containers, by the compose project TrueNAS names after it: each one's id,
   * name, compose `service`, state, and addresses on the app's network, which the HexOS container
   * reaches. Read through the Docker socket. Missing on a box from before it.
   */
  appContainers?(): Promise<
    Array<{ id: string; name: string; service: string | null; state: string; addresses: string[] }>
  >;

  /**
   * Writes `text` to the console of this app's container, as typing at it would: include the
   * newline or carriage return a line ends with. `service` picks the container when the app runs
   * several. The container keeps its stdin open (`stdin_open`). Missing on a box from before it.
   */
  writeAppStdin?(text: string, options?: { service?: string }): Promise<void>;

  /** What this server's graphics cards can run, for a hook that offers models. Missing on a box from before it. */
  readLocalAiHardware?(): Promise<{
    cards: Array<{ pciSlot: string; name: string; memoryGB: number | null }>;
    ollama?: {
      pciSlot?: string;
      models: string[];
      wanted?: string;
      /** The context it runs models at, in tokens (its OLLAMA_CONTEXT_LENGTH). Absent on a box from before it. */
      contextLength?: number;
    };
  }>;

  /**
   * The Anywhere names a device on the owner's network reaches at the box itself, with the box's
   * address: what a DNS server's link answers them with. No names while TrueNAS holds the standard
   * web ports. A link that reads it says `rerunsOn: ["home-addresses"]`. Missing on a box from before it.
   */
  readHomeAddresses?(): Promise<{ address: string | null; names: string[] }>;

  /** Async sleep helper */
  sleep(ms: number): Promise<void>;

  /**
   * Poll an app endpoint until it responds with the expected status.
   * Useful for waiting for an app to start after container creation.
   *
   * @param path - URL path relative to baseUrl (e.g., "/identity")
   * @param opts - Polling options
   * @returns The successful Response object
   * @throws After maxAttempts if the app never responds
   */
  waitForApp(path: string, opts?: WaitForAppOptions): Promise<Response>;
}

export interface WaitForAppOptions {
  /** Expected HTTP status code (default: 200) */
  expectedStatus?: number;
  /** Maximum number of poll attempts (default: 40) */
  maxAttempts?: number;
  /** Initial delay between attempts in ms (default: 5000) */
  initialDelayMs?: number;
  /** Maximum delay between attempts in ms (default: 15000) */
  maxDelayMs?: number;
  /** Request timeout in ms (default: 5000) */
  timeoutMs?: number;
  /** Additional fetch headers */
  headers?: Record<string, string>;
}

/** An input a hook asks for: the same shape as an entry of a hook's declared `inputs`. */
export type HookInputDeclaration =
  | {
      type: "question";
      id: string;
      question: {
        question: string;
        type: "text" | "password" | "number" | "boolean" | "select";
        key: string;
        required?: boolean;
        description?: string;
        placeholder?: string;
        default?: string | number | boolean;
        /** A select question's choices. */
        options?: Array<{ text: string; value: string }>;
      };
    }
  | {
      type: "oauth";
      id: string;
      name: string;
      description?: string;
      provider: string;
      flow: Record<string, unknown>;
    };

/**
 * Common OAuth result shapes for type-safe input access.
 */
export interface PlexOAuthResult {
  authToken: string;
}

export interface GenericOAuthResult {
  authToken: string;
  refreshToken?: string;
  idToken?: string;
}
