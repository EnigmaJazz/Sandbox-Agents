/**
 * Q178 S2A-4b-1 — isolation entry for the dedicated reviewer OpenCode V2 server: DENY-ONLY start, measured arming and the
 * ONE launcher warm-up stop.
 *
 * Every decision lives in ./lib/reviewer-isolation-policy.ts; this file wires it to the two V2 hooks and performs the
 * bounded file I/O the measured init and the staged record need. Its only filesystem dependency is the Node built-in
 * `node:fs` — the ONE narrow, explicitly reviewed inventory exception (plan C5). No relay core, broker client, spawn,
 * network or path module is imported: every path is built from the canonical reviewer root the launcher exported.
 *
 * DENY-ONLY START (W6c): the context guard is registered FIRST and the blanket tool veto SECOND, while the entry has no
 * authority at all. If EITHER registration rejects, `setup` throws and a context callback already registered stays
 * deny-only — no staging, no special stop, and no reliance on the runtime dropping a hook.
 *
 * ARMING IS LAST: only after both registrations AND the complete measured init validation may the warm-up branch become
 * live. Validation covers the three generation variables, the hash of the EXACT control manifest copy's RAW bytes against
 * OPENCODE_V2_REVIEWER_MANIFEST_SHA256, the measured binary version against OPENCODE_V2_REVIEWER_VERSION, the manifest's
 * plugin digests / six agent bindings (with promptSha256) / denied built-in set, the agent bindings derived from the
 * config actually loaded, the RAW bytes of that config against the manifest's configSha256, and the loaded config's own
 * built-in policy (every manifest-denied built-in present and `disable: true`, no unrecognised non-reviewer row). Every
 * digest is over the bytes on disk; decoding is separate and FATAL, so malformed encoding is a refusal.
 *
 * Every bounded input is opened O_RDONLY | O_NOFOLLOW | O_NONBLOCK and checked with fstat BEFORE a byte is read, so a FIFO
 * at an expected path refuses instead of blocking the open. The two coordination locations (control/warmup/ and
 * readiness-staging/) are revalidated at each use over the WHOLE chain — the reviewer root itself and every component
 * between it and the leaf are each required to be a real directory, owned by this process, EXACTLY 0700 — with every
 * component's dev/ino, type, owner and mode re-checked once the file operation is underway, which is the available
 * substitute for `openat`. Decoding is FATAL and preserves a leading BOM, so a BOM-prefixed input refuses exactly as the
 * launcher refuses one; raw-byte digests are unchanged.
 *
 * The stop branch is the ONLY code path that can stage. It requires the fixed location, the exact configured warm-up agent
 * identity (never the binding of whichever agent the event names), the persisted agent, the launcher-bound session and
 * generation, an ABSENT parent key plus the recorded one-element deny-only policy (S0e-w: absence, never `null`), no relay
 * metadata and the exact one-part marker payload. It writes ONE complete record into
 * readiness-staging/<startID>.json, latches the one stop and throws `reviewer isolation stopped: launcher warm-up`. It
 * NEVER writes readiness/ or readiness-commit/ and never publishes: the launcher is the sole committer (S2A-4b-2).
 *
 * STAGING IS CREATE-ONLY AND DESCRIPTOR-BOUND: the FINAL record name is opened
 * `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_NONBLOCK`, so an entry already at that name — regular file or symlink — makes the
 * open fail and is left untouched. The descriptor is fstat'ed (regular file, owner, one link) and the WHOLE chain is
 * re-checked BEFORE the first byte; the bytes, the fsync and the close all go through that descriptor, so the path is never
 * re-resolved to publish. A failure after the create removes only the inode this call created and reports `removed`,
 * `already absent` or `cleanup failed (<errno>)`, never a silent absence; a failure BEFORE the identity fstat is known
 * closes the descriptor without unlinking (the identity is unproven) and reports `cleanup failed (fstat <errno>)`, and a
 * post-create chain refusal whose name no longer resolves reports `cleanup could not be confirmed (directory changed)`
 * rather than an absence it cannot prove.
 *
 * Explicit refusal, never fall-through: every other warm-up attempt AND all pre-readiness traffic is refused by name, so
 * nothing reaches an ordinary relay acceptance path while no readiness record exists.
 *
 * NOT installed — S17: the OWNER reviews, commits and installs these bytes.
 */
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import {
  type ContextDecision, type ReadinessVerdict,
  buildReadinessRecord, createIsolationGuard, hasAbsentParent, isExactDenyOnlyPolicy, loadReviewerConfig, matchesWarmupIdentity, measuredReadinessBody,
  parseWarmupBindingRecord, REVIEWER_ENV_CONFIG, REVIEWER_ENV_MANIFEST_SHA256, REVIEWER_ENV_START_ID, REVIEWER_ENV_VERSION,
  REVIEWER_ENV_ROOT, REVIEWER_ENV_LOCATION, REVIEWER_REQUIRED_AGENTS, sha256Hex, TOOL_REFUSAL, validateReadinessRecord, WARMUP_AGENT, WARMUP_MARKER,
} from "./lib/reviewer-isolation-policy.ts";

interface V2IsolationContext {
  location?: { directory?: string };
  session: {
    get(input: { sessionID: string }): Promise<unknown>;
    hook(name: "context", fn: (event: any) => Promise<never | ContextDecision>): Promise<unknown>;
  };
  tool: { hook(name: "execute.before", fn: (event: unknown) => Promise<never>): Promise<unknown> };
}

/** The one terminal refusal the launcher consumes as proof of the warm-up stop. Byte-fixed. */
const STOP_REFUSAL = "reviewer isolation stopped: launcher warm-up";
const MANIFEST_RELATIVE = "control/q178-reviewer-manifest-v1.json";
const BINDING_RELATIVE = "control/warmup";
const STAGING_RELATIVE = "readiness-staging";
const READINESS_RELATIVE = "readiness";
const PLUGINS = ["reviewer-server-isolation.ts", "lib/reviewer-isolation-policy.ts"];
const READ_BOUND = 65536;
const BINDING_BOUND = 4096;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const refuse = (detail: unknown): Error => new Error(`reviewer isolation refused: ${String(detail)}`);

/** `config/opencode/plugins` -> `config/opencode/opencode.json`. Pure string operation: no path module is imported. */
function reviewerConfigPath(pluginDirectory: string): string {
  const trimmed = pluginDirectory.endsWith("/") ? pluginDirectory.slice(0, -1) : pluginDirectory;
  return trimmed.endsWith("/plugins") ? `${trimmed.slice(0, -"/plugins".length)}/opencode.json` : "";
}

/**
 * The identity of ONE trusted component of the coordination path: the SAME directory must still be there, still be a real
 * directory, still be owned by this process and still carry the provisioned mode when the file is used.
 */
interface DirectoryIdentity {
  directory: string;
  dev: number;
  ino: number;
  mode: number;
}

/** The WHOLE trusted chain, root FIRST and the coordination leaf LAST. Every component is checked, not only the leaf. */
type DirectoryChain = readonly DirectoryIdentity[];

/**
 * TEST-ONLY injection. V2 calls `setup(ctx)` with exactly ONE argument, so this can never be supplied to a running
 * server; it exists so this suite can simulate a change INSIDE the check-open window, which no single-threaded sequence of
 * the shipped code could otherwise reach. With no injection the code below is the complete discipline.
 */
interface DirectoryOpenInjection {
  /** Called for every recorded chain component — root first — after the WHOLE chain is recorded and before the open. */
  afterDirectoryIdentity?(directory: string): void;
  /** Called with the FINAL staged-record path once the exclusive create succeeded and before the chain re-check. */
  afterStagedRecordCreate?(path: string): void;
  /** Called with the created descriptor BEFORE the identity fstat, so a failing fstat is exercised as shipped. */
  afterCreatedRecordOpen?(fd: number): void;
}

/**
 * Revalidates ONE trusted component at the moment of use: a REAL directory (lstat, so a directory symlink is never
 * accepted), owned by this process, mode EXACTLY 0700 — not merely "no group/other bits". The recorded identity is what the
 * caller must re-check once the file is open, because Node has no `openat`: a before/after check around the open is the
 * available equivalent under D41 (no hostile owner-side process).
 */
function requireTrustedDirectory(directory: string): DirectoryIdentity {
  const stat = lstatSync(directory);
  if (!stat.isDirectory()) throw new Error("the trusted directory is not a real directory");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("the trusted directory is not owned by this process");
  const mode = stat.mode & 0o7777;
  if (mode !== 0o700) throw new Error("the trusted directory is not exactly mode 0700");
  return { directory, dev: stat.dev, ino: stat.ino, mode };
}

/**
 * Revalidates the WHOLE trusted chain: the reviewer ROOT the launcher exported, then EVERY component down to the
 * coordination leaf named by `segments`. An already-symlinked root, or an authentic leaf reached through a REPLACED or
 * RELABELLED ancestor (`control/`), is refused instead of being trusted because its own leaf looks right. Each component
 * the installer and launcher provision is exactly 0700, so a component in any other mode no longer matches provisioning.
 * The full chain is returned so the post-open re-check covers identity, type, owner and mode for EVERY component.
 */
function requireTrustedDirectoryChain(root: string, segments: readonly string[]): DirectoryChain {
  const chain: DirectoryIdentity[] = [requireTrustedDirectory(root)];
  let directory = root;
  for (const segment of segments) {
    directory = `${directory}/${segment}`;
    chain.push(requireTrustedDirectory(directory));
  }
  return chain;
}

/**
 * Runs the test-only seam for EVERY recorded component, root first. Calling it only now — after the whole chain is
 * recorded and before the file is opened or created — is what makes an injected change a genuine check-to-use drift.
 */
function visitRecordedChain(chain: DirectoryChain, injection: DirectoryOpenInjection): void {
  for (const component of chain) injection.afterDirectoryIdentity?.(component.directory);
}

/**
 * The chain recorded before the open is still the SAME set of real, owner-owned 0700 directories, so the check still
 * describes this file. Identity, TYPE, owner and mode are all re-required for every component: a swapped ancestor, a
 * leaf replaced in place, a same-inode chmod and a root that became a symlink all refuse here.
 */
function requireSameChain(chain: DirectoryChain): void {
  for (const expected of chain) {
    const stat = lstatSync(expected.directory);
    if (stat.dev !== expected.dev || stat.ino !== expected.ino) throw new Error("the trusted directory chain changed while the file was used");
    if (!stat.isDirectory()) throw new Error("the trusted directory is not a real directory");
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("the trusted directory is not owned by this process");
    if ((stat.mode & 0o7777) !== expected.mode) throw new Error("the trusted directory mode changed while the file was used");
  }
}

/**
 * One bounded, NONBLOCKING, no-follow read of the RAW bytes: O_NOFOLLOW (the final component is never a symlink) and
 * O_NONBLOCK (a FIFO at the path can never block the open), then fstat and the REGULAR-FILE check BEFORE any byte is
 * read, an owner check, an optional owner-private mode check, and an exact size bound. Bytes are returned undecoded so
 * every digest covers exactly what is on disk; the caller decodes separately with `decodeStrictUtf8`.
 */
function readBoundedFile(path: string, limit: number, options: { private?: boolean } = {}, beforeRead?: () => void): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size <= 0 || stat.size > limit) throw new Error("outside the accepted size bound");
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("not owned by the reader");
    if (options.private && (stat.mode & 0o077) !== 0) throw new Error("not owner-private");
    if (beforeRead) beforeRead();
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length; ) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) throw new Error("short read");
      offset += read;
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/**
 * FATAL UTF-8 that PRESERVES a leading BOM: malformed encoding is a refusal, never a replacement-character decode of
 * different bytes, and a BOM is never silently stripped. `ignoreBOM: true` means "do not remove it", so a BOM-prefixed
 * structured input reaches the strict parser as bytes and is refused there — exactly as the launcher refuses one.
 */
function decodeStrictUtf8(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

/**
 * A bounded RAW read from inside a trusted coordination location: the WHOLE chain from the reviewer root is revalidated at
 * use and recorded, the file is opened, and every recorded component's identity, type, owner and mode re-checked BEFORE a
 * single byte is handed back.
 */
function readBoundedInDirectory(
  root: string,
  segments: readonly string[],
  name: string,
  limit: number,
  options: { private?: boolean },
  injection: DirectoryOpenInjection,
): Buffer {
  const chain = requireTrustedDirectoryChain(root, segments);
  const directory = chain[chain.length - 1]!.directory;
  visitRecordedChain(chain, injection);
  return readBoundedFile(`${directory}/${name}`, limit, options, () => requireSameChain(chain));
}

/**
 * A staged-record write failure that carries the COMPLETE refusal body for its own outcome. Failures raised before the
 * record name exists (the chain checks) propagate as plain errors and keep the unchanged generic refusal, so the only new
 * observable text is the one each new outcome needs: an occupied name, or a post-create failure naming its cleanup.
 */
interface StagedRecordFailure extends Error {
  detail: string;
}

function stagedRecordFailure(detail: string): StagedRecordFailure {
  const error = new Error(detail) as StagedRecordFailure;
  error.detail = detail;
  return error;
}

/**
 * Removes ONLY the inode this call created and reports WHICH of the three outcomes happened, never swallowing an error:
 *
 *  - `removed`          — the name still resolved to the created inode and unlink succeeded; absence is confirmed by a
 *                         further lstat, so a silent failure cannot be reported as a clean removal;
 *  - `already absent`   — nothing of this call survives at the name: either lstat reports ENOENT, or the name now resolves
 *                         to a DIFFERENT inode, which this call must never unlink;
 *  - `cleanup failed`   — with the failing operation and its errno, so an incomplete cleanup is never reported as a
 *                         confirmed absence.
 *
 * `chainDrift` is set when the POST-CREATE chain check is what refused (R4-2). The recorded directory may have been moved
 * with this call's record inside it, so a name that no longer resolves — or resolves to another inode — is NOT proof of
 * absence. No extra lookup is made and the moved directory is never followed: the outcome is reported as unconfirmed.
 */
function cleanupStagedRecord(path: string, created: { dev: number; ino: number }, chainDrift: boolean): string {
  const unconfirmed = "cleanup could not be confirmed (directory changed)";
  let current: ReturnType<typeof lstatSync>;
  try {
    current = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") return `cleanup failed (lstat ${code ?? "unknown"})`;
    return chainDrift ? unconfirmed : "the staged record was already absent";
  }
  // A different inode is not this call's record: report absence rather than unlinking an entry this call did not create.
  if (current.dev !== created.dev || current.ino !== created.ino) return chainDrift ? unconfirmed : "the staged record was already absent";
  try {
    unlinkSync(path);
  } catch (error) {
    return `cleanup failed (unlink ${(error as NodeJS.ErrnoException).code ?? "unknown"})`;
  }
  try {
    lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "the staged record was removed";
    return `cleanup failed (confirm ${code ?? "unknown"})`;
  }
  return "cleanup failed (the staged record is still present)";
}

/**
 * Stages ONE complete record with a DIRECT, create-only open of the FINAL record name — no temp file and no rename:
 *
 * 1. the whole trusted chain is revalidated and its identity recorded;
 * 2. the FINAL name is opened `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_NONBLOCK` with mode 0600, so an entry already there
 *    (even a symlink, which O_NOFOLLOW refuses) makes the open FAIL and that entry is left byte-for-byte untouched (NEW-2);
 * 3. the descriptor is fstat'ed (regular file, owner, exactly one link) and the WHOLE chain re-checked before the first byte,
 *    then the bytes, the fsync and the close all go through THAT descriptor — the path is never re-resolved to publish, so
 *    nothing observed after the create can redirect the bytes (NEW-3);
 * 4. any failure after the create removes the created inode through {@link cleanupStagedRecord} and carries that outcome;
 *    a failure before the identity fstat is known closes the descriptor WITHOUT unlinking and reports the fstat errno.
 */
function writeStagedRecord(
  root: string, segments: readonly string[], name: string, text: string, injection: DirectoryOpenInjection,
): void {
  const chain = requireTrustedDirectoryChain(root, segments);
  const directory = chain[chain.length - 1]!.directory;
  visitRecordedChain(chain, injection);
  const path = `${directory}/${name}`;
  const bytes = Buffer.from(text, "utf8");

  // Create-only: the mode is 0600, O_NOFOLLOW refuses a symlink planted at the name, and O_EXCL means an existing entry —
  // of any type — makes this open fail instead of being replaced.
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch (error) {
    // EEXIST is the create-only refusal and must be distinguishable; every other create failure reports the unchanged
    // generic outcome, because no record of ours exists to describe and no cleanup is possible.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw stagedRecordFailure("the staged record name is already occupied");
    throw stagedRecordFailure("the staged readiness record could not be written");
  }

  let created: { dev: number; ino: number } | null = null;
  let chainDrift = false;
  let closed = false;
  try {
    // R4-1 seam: the identity fstat is what proves the created name is OURS, so a failure here is never treated as a
    // pre-create failure and never unlinks.
    injection.afterCreatedRecordOpen?.(fd);
    const stat = fstatSync(fd);
    created = { dev: stat.dev, ino: stat.ino };
    if (!stat.isFile()) throw new Error("the created staged record is not a regular file");
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("the created staged record is not owned by this process");
    if (stat.nlink !== 1) throw new Error("the created staged record does not have exactly one link");
    injection.afterStagedRecordCreate?.(path);
    // The chain re-check is the only thing that can tell a swapped-in ancestor, a replaced leaf or a same-inode chmod
    // apart, and it must run BEFORE any byte is written.
    chainDrift = true;
    requireSameChain(chain);
    chainDrift = false;
    for (let offset = 0; offset < bytes.length; ) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // The descriptor is unusable: the outcome below is what decides the reported detail.
      }
    }
    // R4-1: `created` is set only once fstat succeeded. A failure BEFORE that leaves the name's identity unproven, so it
    // is closed but NEVER unlinked — unlinking could delete an entry this call cannot prove it created — and the outcome
    // names the fstat errno instead of claiming a clean absence.
    if (created === null) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      throw stagedRecordFailure(`the staged readiness record could not be written (cleanup failed (fstat ${code}))`);
    }
    // `created` identifies the inode this call created, so ANY later failure reports which cleanup outcome applies.
    const cleanup = cleanupStagedRecord(path, created, chainDrift);
    throw stagedRecordFailure(`the staged readiness record could not be written (${cleanup})`);
  }
}

/** Exactly one user message with exactly one text part; anything else is null (an extra part is never tolerated). */
function soleUserText(messages: unknown): string | null {
  if (!Array.isArray(messages) || messages.length !== 1) return null;
  const message = messages[0];
  if (!isRecord(message) || message.role !== "user") return null;
  const content = message.content;
  if (!Array.isArray(content) || content.length !== 1) return null;
  const part = content[0];
  return isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : null;
}

/**
 * A warm-up ATTEMPT is selected ONLY by the reserved marker text. S2A-5 (r3 B2): the configured warm-up agent is
 * `asi-review-risk`, one of the six ordinary reviewer identities, so selecting by agent name would route a valid risk
 * review into the stop branch. The marker is the one selector, and a marker event never falls through to acceptance.
 */
function warmupAttempt(event: Record<string, unknown>): boolean {
  if (!Array.isArray(event.messages)) return false;
  return event.messages.some((message) => {
    const content = isRecord(message) ? message.content : undefined;
    return Array.isArray(content) && content.some((part) => isRecord(part) && part.text === WARMUP_MARKER);
  });
}

/** The measured state that exists ONLY after both registrations and the complete init validation have passed. */
interface ArmedState {
  startID: string;
  manifestSha256: string;
  opencodeVersion: string;
  body: Parameters<typeof buildReadinessRecord>[1];
  contract: Parameters<typeof buildReadinessRecord>[2];
  location: string;
  /** The validated reviewer root: the anchor the trusted coordination paths are revalidated against at each use. */
  root: string;
  bindingSegments: readonly string[];
  stagingSegments: readonly string[];
  plugins: Record<string, string>;
}

export default {
  id: "reviewer-server-isolation",
  async setup(ctx: V2IsolationContext, injection: DirectoryOpenInjection = {}) {
    // `import.meta.dir` is the evidence of where V2 loaded these bytes from, and the only source of the config path.
    const pluginDirectory = typeof import.meta.dir === "string" ? import.meta.dir : "";
    const configPath = reviewerConfigPath(pluginDirectory);
    const declaredConfigPath = process.env[REVIEWER_ENV_CONFIG];
    const environment = process.env as Record<string, string | undefined>;
    let armed: ArmedState | null = null;
    let stopLatched = false;

    /** The ACTUAL reviewer config bytes, bounded and no-follow, as RAW bytes (the digest covers exactly these). */
    const readConfigRaw = (): Buffer => {
      if (configPath.length === 0) throw refuse("the reviewer config path cannot be derived from the plugin directory");
      if (declaredConfigPath !== undefined && declaredConfigPath !== configPath) {
        throw refuse("the declared reviewer config path disagrees with the plugin directory");
      }
      return readBoundedFile(configPath, READ_BOUND);
    };

    /** The same bytes, decoded with FATAL UTF-8 for the structured checks (malformed encoding is a refusal). */
    const readConfigBytes = (): string => decodeStrictUtf8(readConfigRaw());

    // S2A-5: the normal-path readiness supplier is installed after measured arming. The guard receives a stable
    // delegate, so an early callback (before arming) still refuses through the deny-only state check below.
    let readinessSupplier: (sessionID: string) => ReadinessVerdict = () => ({
      ok: false, refusal: "the readiness record cannot be read before the measured init validation",
    });

    /** The context hook: deny-only until `armed`, then either the normal relay path or the ONE warm-up stop. */
    const contextHook = async (event: any): Promise<never | ContextDecision> => {
      const state = armed;
      if (state === null) throw refuse("the entry is deny-only: its measured init validation has not passed");
      if (!isRecord(event)) throw refuse("malformed context event");

      // S2A-5 (r3 B3): the LIVE location is checked on every path, before either branch runs. The leaf checks the
      // PERSISTED location; this is the live `ctx.location.directory`, refused identically when missing or wrong.
      const directory = isRecord(ctx.location) ? ctx.location.directory : undefined;
      if (typeof directory !== "string" || directory !== state.location) {
        throw refuse("the live context location is not the fixed reviewer location");
      }

      if (!warmupAttempt(event)) {
        // S2A-5 (D1/D4): the normal path. The guard's own synchronous readiness gate runs inside `context()`, after
        // the last await; the entry only supplies it.
        return guard.context(event);
      }

      // 2. The launcher-bound session, read from the persisted record.
      const { sessionID } = event;
      if (typeof sessionID !== "string" || sessionID.length === 0) throw refuse("malformed session id");
      let record: unknown;
      try {
        record = await ctx.session.get({ sessionID });
      } catch {
        throw refuse("the persisted warm-up session could not be read");
      }
      if (!isRecord(record)) throw refuse("the persisted warm-up session could not be read");

      // 3. The EXACT configured warm-up identity and ITS measured binding — never the binding of the named agent.
      const expectation = { agent: WARMUP_AGENT, binding: (state.body.agents as Record<string, unknown>)[WARMUP_AGENT] };
      if (!matchesWarmupIdentity(event, expectation)) throw refuse("the warm-up event is not the configured warm-up agent identity");
      if (record.agent !== WARMUP_AGENT) throw refuse("the persisted warm-up agent differs from the configured agent");
      // S0e-w: the recorded session has NO parent KEY (not `null`), so absence is the only accepted no-parent state.
      if (!hasAbsentParent(record)) throw refuse("the warm-up session must not have a parent");
      // S0e-w: the recorded session carries EXACTLY the one-element deny-all policy; any other shape refuses here.
      if (!isExactDenyOnlyPolicy(record.permissions)) throw refuse("the warm-up session does not carry the recorded deny-only policy");
      if (record.metadata !== undefined && record.metadata !== null) throw refuse("the warm-up session must not carry relay metadata");

      // 4. The launcher-written generation binding, read from the REVALIDATED control/warmup/ directory: bounded,
      // no-follow, nonblocking, owner-private, RAW bytes strictly decoded. Any binding failing strict parse — including a
      // partial one — is unauthorised, so the entry refuses and stages nothing.
      let bindingText: string;
      try {
        bindingText = decodeStrictUtf8(
          readBoundedInDirectory(state.root, state.bindingSegments, `${state.startID}.binding.json`, BINDING_BOUND, { private: true }, injection),
        );
      } catch {
        throw refuse("the warm-up binding record is unreadable");
      }
      const binding = parseWarmupBindingRecord(bindingText);
      if (typeof binding === "string") throw refuse(binding);
      if (binding.startID !== state.startID) throw refuse("the warm-up binding start ID differs from this generation");
      if (binding.manifestSha256 !== state.manifestSha256) throw refuse("the warm-up binding manifest digest differs from this generation");
      if (binding.sessionID !== sessionID) throw refuse("the warm-up session is not the launcher-bound session");

      // 5. The payload: exactly one text part, byte-equal to the marker (no trimming, no second part).
      if (soleUserText(event.messages) !== WARMUP_MARKER) throw refuse("the warm-up payload is not the exact marker");

      // 6. Stage ONE complete record, latch the ONE stop, then throw the fixed terminal refusal.
      if (stopLatched) throw refuse("the warm-up stop is already latched for this generation");
      const built = buildReadinessRecord(
        { startID: state.startID, manifestSha256: state.manifestSha256, opencodeVersion: state.opencodeVersion },
        state.body,
        state.contract,
      );
      if (typeof built === "string") throw refuse(built);
      try {
        writeStagedRecord(state.root, state.stagingSegments, `${state.startID}.json`, JSON.stringify(built), injection);
      } catch (error) {
        // Only a failure with its OWN decided detail replaces the generic refusal text: an occupied name, or a post-create
        // failure whose cleanup outcome (`removed`, `already absent`, `cleanup failed (<errno>)`) must stay visible.
        const detail = (error as Partial<StagedRecordFailure>).detail;
        throw refuse(typeof detail === "string" ? detail : "the staged readiness record could not be written");
      }
      stopLatched = true;
      throw new Error(STOP_REFUSAL);
    };

    /** The blanket tool veto: unconditional, for built-ins, plugin tools and unknown future tools alike. */
    const toolHook = async (): Promise<never> => {
      throw new Error(TOOL_REFUSAL);
    };

    // S2A-5: the guard is constructed BEFORE registration so the context callback can close over it. `armed` is still
    // null here, so an early callback refuses through the deny-only state check, never through the normal path.
    const guard = createIsolationGuard({
      pluginDirectory,
      env: environment,
      session: async (sessionID: string) => await ctx.session.get({ sessionID }),
      readReviewerConfig: readConfigBytes,
      readiness: (sessionID) => readinessSupplier(sessionID),
    });

    // DENY-ONLY START: the context guard first, the blanket veto second, while `armed` is still null. A rejection throws
    // out of `setup`, and a context callback already registered stays deny-only.
    await ctx.session.hook("context", contextHook);
    await ctx.tool.hook("execute.before", toolHook);

    // Both registrations completed. Only now does the measured init validation run, and only its full pass arms.
    if (!guard.armed) throw refuse(`the isolation guard is not armed${guard.armingRefusal ? ` (${guard.armingRefusal})` : ""}`);

    const startID = environment[REVIEWER_ENV_START_ID];
    if (typeof startID !== "string" || !/^[a-f0-9]{32}$/.test(startID)) throw refuse(`${REVIEWER_ENV_START_ID} is not 32 lowercase hex`);
    const manifestSha256 = environment[REVIEWER_ENV_MANIFEST_SHA256];
    if (typeof manifestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifestSha256)) throw refuse(`${REVIEWER_ENV_MANIFEST_SHA256} is not 64 lowercase hex`);
    const declaredVersion = environment[REVIEWER_ENV_VERSION];
    if (typeof declaredVersion !== "string" || declaredVersion.length === 0) throw refuse(`${REVIEWER_ENV_VERSION} is missing or empty`);

    // The EXACT control manifest copy: bounded, no-follow, owner-owned; its RAW bytes must hash to the generation digest.
    let manifestBytes: Buffer;
    try {
      manifestBytes = readBoundedFile(`${environment[REVIEWER_ENV_ROOT]}/${MANIFEST_RELATIVE}`, READ_BOUND);
    } catch {
      throw refuse("the control manifest is unreadable");
    }
    if (sha256Hex(manifestBytes) !== manifestSha256) throw refuse("the control manifest bytes differ from the generation digest");
    let manifestText: string;
    try {
      manifestText = decodeStrictUtf8(manifestBytes);
    } catch {
      throw refuse("the control manifest is not valid UTF-8");
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestText);
    } catch {
      throw refuse("the control manifest is not valid JSON");
    }
    const measured = measuredReadinessBody(manifest);
    if (typeof measured === "string") throw refuse(measured);
    if (measured.opencodeVersion !== declaredVersion) throw refuse(`${REVIEWER_ENV_VERSION} differs from the measured manifest binary version`);

    // The plugin digests: the RAW bytes V2 actually loaded are the bytes the manifest binds.
    const manifestPlugins = (manifest as Record<string, unknown>).plugins as Record<string, string>;
    for (const relative of PLUGINS) {
      let loadedBytes: Buffer;
      try {
        loadedBytes = readBoundedFile(`${pluginDirectory}/${relative}`, READ_BOUND);
      } catch {
        throw refuse(`the loaded plugin bytes are unreadable: ${relative}`);
      }
      if (sha256Hex(loadedBytes) !== manifestPlugins[relative]) throw refuse(`the loaded plugin bytes differ from the measured manifest: ${relative}`);
    }

    // The ACTUAL loaded config bytes — RAW — plus the agent bindings and prompt digests derived from the decoded bytes.
    let configRaw: Buffer;
    try {
      configRaw = readConfigRaw();
    } catch {
      throw refuse("the reviewer config could not be read");
    }
    if (sha256Hex(configRaw) !== measured.body.configSha256) throw refuse("the loaded reviewer config bytes differ from the manifest config digest");
    let configText: string;
    try {
      configText = decodeStrictUtf8(configRaw);
    } catch {
      throw refuse("the reviewer config is not valid UTF-8");
    }
    const loadedConfig = loadReviewerConfig(configText);
    if (typeof loadedConfig === "string") throw refuse(loadedConfig);
    const configAgents = loadedConfig.raw.agent as Record<string, Record<string, unknown>>;
    for (const [agent, binding] of Object.entries(measured.body.agents)) {
      const identity = loadedConfig.identities.get(agent);
      const prompt = configAgents[agent]?.prompt;
      if (!identity || typeof prompt !== "string" || prompt.length === 0) throw refuse(`the loaded reviewer config carries no identity for ${agent}`);
      if (
        identity.providerID !== binding.providerID || identity.model !== binding.id ||
        identity.variant !== binding.variant || sha256Hex(prompt) !== binding.promptSha256
      ) {
        throw refuse(`the loaded reviewer identity differs from the measured manifest: ${agent}`);
      }
    }

    // B4: the BUILT-IN policy in the loaded configuration, not merely the manifest's list. Exactly the seven
    // manifest-denied built-ins must be present, each neutralized with `disable: true`, and no unrecognised
    // non-reviewer row may exist — the launcher's own rule, applied here so a matched config digest cannot buy a policy
    // without the required disabling.
    const deniedBuiltins = measured.body.deniedBuiltins;
    const nonReviewerRows = Object.keys(configAgents).filter((name) => !REVIEWER_REQUIRED_AGENTS.includes(name)).sort();
    for (const name of nonReviewerRows) {
      if (!deniedBuiltins.includes(name)) throw refuse(`the loaded reviewer config declares an unrecognised agent row: ${name}`);
    }
    for (const name of deniedBuiltins) {
      if (!nonReviewerRows.includes(name)) throw refuse(`the pinned built-in ${name} is missing from the loaded reviewer config`);
      const row = configAgents[name];
      if (!isRecord(row) || row.disable !== true) throw refuse(`the pinned built-in ${name} is not disabled in the loaded reviewer config`);
    }

    // Every check passed: the warm-up branch becomes the only code path that can stage.
    armed = {
      startID, manifestSha256, opencodeVersion: measured.opencodeVersion, body: measured.body, contract: measured.contract,
      location: environment[REVIEWER_ENV_LOCATION]!,
      root: environment[REVIEWER_ENV_ROOT]!,
      bindingSegments: BINDING_RELATIVE.split("/"),
      stagingSegments: STAGING_RELATIVE.split("/"),
      plugins: manifestPlugins,
    };

    /**
     * S2A-5 (D2): the fixed readiness record is checked AT USE, on every call, with no cache. Chain and mode are
     * revalidated, the leaf is opened non-blocking and no-follow, the descriptor is checked before any byte, the chain
     * identity is rechecked, the bytes are read to EOF at exactly the stat size, and the record must be byte-identical
     * to what this generation's staged encoder produces.
     */
    const readinessVerdict = (sessionID: string): ReadinessVerdict => {
      const state = armed;
      if (state === null) return { ok: false, refusal: "the readiness record cannot be read before the measured init validation" };
      let fd: number | undefined;
      try {
        const chain = requireTrustedDirectoryChain(state.root, [READINESS_RELATIVE]);
        const directory = chain[chain.length - 1]!.directory;
        try {
          fd = openSync(`${directory}/ready.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") return { ok: false, refusal: "no readiness record is published" };
          if (code === "ELOOP") return { ok: false, refusal: "the readiness record is a symlink (refused, never followed)" };
          return { ok: false, refusal: "the readiness record could not be opened" };
        }
        const stat = fstatSync(fd);
        const mode = stat.mode & 0o7777;
        if (!stat.isFile()) return { ok: false, refusal: "the readiness record is not a regular file (refused before any read)" };
        if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return { ok: false, refusal: "the readiness record is not owned by this process (refused before any read)" };
        if (mode !== 0o600) return { ok: false, refusal: `the readiness record is not exactly mode 0600 (found 0${mode.toString(8)}), refused before any read` };
        if (stat.nlink !== 1) return { ok: false, refusal: `the readiness record carries ${stat.nlink} links (refused, expected exactly 1)` };
        if (stat.size <= 0 || stat.size > READ_BOUND) return { ok: false, refusal: "the readiness record is outside the accepted size bound" };
        requireSameChain(chain);
        // The extra byte is only an overflow probe: EOF is a 0-return at exactly st_size, never a full buffer.
        const buffer = Buffer.alloc(stat.size + 1);
        let total = 0;
        for (;;) {
          const got = readSync(fd, buffer, total, stat.size + 1 - total, total);
          if (got === 0) break;
          total += got;
        }
        if (total !== stat.size) return { ok: false, refusal: "the readiness record is not exactly the recorded size (short or grown)" };
        const bytes = buffer.subarray(0, total);
        let text: string;
        try { text = decodeStrictUtf8(bytes); } catch { return { ok: false, refusal: "the readiness record is not valid UTF-8" }; }
        const validated = validateReadinessRecord(text, state.contract);
        if (typeof validated === "string") return { ok: false, refusal: validated };
        if (validated.startID !== state.startID) return { ok: false, refusal: "the readiness record names a different generation start ID" };
        if (validated.manifestSha256 !== state.manifestSha256) return { ok: false, refusal: "the readiness record names a different manifest digest" };
        const rebuilt = buildReadinessRecord(
          { startID: state.startID, manifestSha256: state.manifestSha256, opencodeVersion: state.opencodeVersion },
          state.body,
          state.contract,
        );
        if (typeof rebuilt === "string") return { ok: false, refusal: rebuilt };
        const expected = Buffer.from(JSON.stringify(rebuilt), "utf8");
        if (Buffer.compare(expected, bytes) !== 0) return { ok: false, refusal: "the readiness record differs from the exact staged bytes for this generation" };
        // Integrated review B: the readiness digest is evidence for the config measured at init only. The live config
        // bytes are measured again at use, so a changed config is refused even while the old record still matches.
        let liveConfig: Buffer;
        try { liveConfig = readConfigRaw(); } catch { return { ok: false, refusal: "the reviewer config could not be read at use" }; }
        if (sha256Hex(liveConfig) !== state.body.configSha256) return { ok: false, refusal: "the reviewer config bytes changed after the measured init validation" };
        // S2A-5 (D4): the bound warm-up session is refused on the normal path, and an absent or invalid binding refuses
        // outright rather than degrading into "no bound session, therefore allow".
        let bindingText: string;
        try {
          bindingText = decodeStrictUtf8(readBoundedInDirectory(state.root, state.bindingSegments, `${state.startID}.binding.json`, BINDING_BOUND, { private: true }, {}));
        } catch {
          return { ok: false, refusal: "the warm-up binding record is unreadable" };
        }
        const binding = parseWarmupBindingRecord(bindingText);
        if (typeof binding === "string") return { ok: false, refusal: binding };
        if (binding.startID !== state.startID) return { ok: false, refusal: "the warm-up binding start ID differs from this generation" };
        if (binding.manifestSha256 !== state.manifestSha256) return { ok: false, refusal: "the warm-up binding manifest digest differs from this generation" };
        if (binding.sessionID === sessionID) return { ok: false, refusal: "the bound warm-up session cannot reach normal inference" };
        return { ok: true };
      } catch (error) {
        return { ok: false, refusal: (error as Error).message || "the readiness record could not be checked" };
      } finally {
        if (fd !== undefined) { try { closeSync(fd); } catch { /* the descriptor is already unusable */ } }
      }
    };
    readinessSupplier = readinessVerdict;

    console.log("[reviewer-isolation] armed=true");
  },
};
