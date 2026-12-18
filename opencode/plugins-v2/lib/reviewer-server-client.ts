/**
 * reviewer-server-client.ts — Q178 S3a main-side reviewer client, staged in three slices.
 *
 * NOT INSTALLED and has NO production caller. This is staged source for the owner to
 * review and install by hand; nothing here wires a plugin, a launcher or a service.
 *
 * S3a-1 is the pure core: strict byte validation, KDF and measured comparison.
 * S3a-2 adds bounded at-use readers, the seed read and one-instant invocation binding.
 * S3a-3 adds the gated wire path: an anonymous 401 probe, then one authenticated read,
 * with redirect refused, a streaming body cap and one absolute deadline. No export
 * accepts a credential or a bare status, so the gate cannot be bypassed by a caller.
 *
 * It must never import the isolation-policy leaf or the server-isolation entry module:
 * install-user-files-v2:1247-1253 refuses those two files in the main inventory (r9 :409-410).
 */
import { createHash, createHmac } from "node:crypto";
import { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } from "node:constants";
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

/** The KDF label and separator are byte-exact with the bootstrap's q178_basic_password_v1. */
const BASIC_KDF_LABEL = "q178-reviewer-basic/v1";
const KDF_SEPARATOR = "\x00";

/** Pinned by V2R_WIRE_INFO_VERSION_PATH and the owner's recorded /api/info probe. */
export const REVIEWER_API_PATH = "/api/info";
/** Port source: scripts/secure-launcher-v2-reviewer.conf:82 (V2R_PORT="4198") and spec r9 :363. */
export const REVIEWER_ORIGIN = "http://127.0.0.1:4198";
const WIRE_MAX_BODY_BYTES = 65536;
const WIRE_DEFAULT_DEADLINE_MS = 60_000;
const WIRE_DEADLINE_MAX_MS = 600_000;
const REVIEWER_USERNAME = "opencode";
const PROBE_UNAUTHORIZED_TAG = "UnauthorizedError";

const RESERVED_MAP_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];
const RECORD_TOP_LEVEL_KEYS: readonly string[] = [
  "agents", "configSha256", "deniedBuiltins", "manifestSha256", "opencodeVersion", "plugins", "schemaVersion", "startID",
];
const AGENT_BINDING_KEYS: readonly string[] = ["id", "promptSha256", "providerID", "variant"];
const RECORD_MAX_BYTES = 65536;

/**
 * Q178 S3b-2: the two reviewer roots, derived once. The main profile grants read only the
 * `readiness` directory and read_file only the one seed, and the anchor sits in the main config root.
 * S4's call site derives both roots from here instead of re-spelling them.
 */
export function reviewerTree(home: string): { root: string; anchorRoot: string } {
  if (typeof home !== "string" || home.length === 0) throw new TypeError("home must be a non-empty string");
  return {
    root: join(home, ".local/share/opencode-v2-reviewer"),
    anchorRoot: join(home, ".local/share/opencode-v2/config/opencode"),
  };
}

const isLowerHex = (value: unknown, width: number): value is string =>
  typeof value === "string" && value.length === width && /^[0-9a-f]+$/.test(value);
const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sameKeySet = (left: readonly string[], right: readonly string[]): boolean =>
  JSON.stringify(left.slice().sort()) === JSON.stringify(right.slice().sort());

type FieldResult<T> = { ok: true; value: T } | { ok: false; detail: string };
const fieldFail = (detail: string): FieldResult<never> => ({ ok: false, detail });

/** Canonical relative path: no absolute path, no backslash, no empty/dot/dot-dot segment. */
const relativePath = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  if (value.startsWith("/") || value.includes("\\")) return false;
  return !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
};

function validatePluginMap(value: unknown, what: string): FieldResult<Record<string, string>> {
  if (!isObject(value)) return fieldFail(`${what} plugin map is not an object`);
  const out: Record<string, string> = {};
  for (const [path, digest] of Object.entries(value)) {
    if (RESERVED_MAP_KEYS.includes(path)) return fieldFail(`${what} plugin key is a reserved map key`);
    if (!relativePath(path)) return fieldFail(`${what} plugin path is not an exact relative path`);
    if (!isLowerHex(digest, 64)) return fieldFail(`${what} plugin digest is not 64 lowercase hex`);
    out[path] = digest;
  }
  return { ok: true, value: out };
}

function validateAgentMap(
  value: unknown,
  what: string,
): FieldResult<Record<string, { providerID: string; id: string; variant: string | null; promptSha256: string }>> {
  if (!isObject(value)) return fieldFail(`${what} agent map is not an object`);
  const out: Record<string, { providerID: string; id: string; variant: string | null; promptSha256: string }> = {};
  for (const [agent, raw] of Object.entries(value)) {
    if (RESERVED_MAP_KEYS.includes(agent)) return fieldFail(`${what} agent key is a reserved map key`);
    if (!isObject(raw)) return fieldFail(`${what} agent entry is not an object`);
    if (!sameKeySet(Object.keys(raw), AGENT_BINDING_KEYS)) return fieldFail(`${what} agent entry is not the exact v1 key set`);
    if (!nonEmptyString(raw.providerID)) return fieldFail(`${what} agent providerID is empty`);
    if (!nonEmptyString(raw.id)) return fieldFail(`${what} agent id is empty`);
    if (!(raw.variant === null || nonEmptyString(raw.variant))) return fieldFail(`${what} agent variant is neither null nor a nonempty string`);
    if (!isLowerHex(raw.promptSha256, 64)) return fieldFail(`${what} agent promptSha256 is not 64 lowercase hex`);
    out[agent] = { providerID: raw.providerID, id: raw.id, variant: raw.variant as string | null, promptSha256: raw.promptSha256 };
  }
  return { ok: true, value: out };
}

function validateBuiltins(value: unknown, what: string): FieldResult<string[]> {
  if (!Array.isArray(value)) return fieldFail(`${what} deniedBuiltins is not an array`);
  const out: string[] = [];
  for (const name of value) {
    if (!nonEmptyString(name)) return fieldFail(`${what} denied built-in name is empty`);
    if (RESERVED_MAP_KEYS.includes(name)) return fieldFail(`${what} denied built-in name is a reserved map key`);
    if (out.includes(name)) return fieldFail(`${what} denied built-in set carries a duplicate`);
    out.push(name);
  }
  return { ok: true, value: out };
}

/** Strict UTF-8: fatal rejects malformed bytes, ignoreBOM keeps a leading BOM in the text so the parser refuses it. */
function decodeStrict(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function deriveBasicPassword(seed: Uint8Array, startID: string, manifestSha256: string): string {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new TypeError("seed must be exactly 32 bytes");
  if (!isLowerHex(startID, 32)) throw new TypeError("startID must be exactly 32 lowercase hex characters");
  if (!isLowerHex(manifestSha256, 64)) throw new TypeError("manifestSha256 must be exactly 64 lowercase hex characters");
  const message = `${BASIC_KDF_LABEL}${KDF_SEPARATOR}${startID}${KDF_SEPARATOR}${manifestSha256}`;
  return createHmac("sha256", Buffer.from(seed)).update(message, "ascii").digest("hex");
}

export type ReviewerClientCause =
  | "anchor-hash" | "anchor-shape"
  | "record-unsafe" | "record-bytes" | "record-shape" | "record-digest" | "record-measured-mismatch"
  | "seed-unsafe" | "record-changed" | "record-absent"
  | "anonymous-accepted" | "origin-unpinned" | "anonymous-other" | "transport"
  | "authenticated-401" | "authenticated-403" | "version-mismatch"
  | "redirect-refused" | "deadline" | "stream-overflow" | "capability";

export type ReviewerClientOutcome<T> = { ok: true; value: T } | { ok: false; cause: ReviewerClientCause; detail: string };

const fail = (cause: ReviewerClientCause, detail: string): ReviewerClientOutcome<never> => ({ ok: false, cause, detail });

/**
 * Local reimplementation of the leaf's raw-text scanner. It walks the raw text, records top-level keys and flags any
 * repeated key at ANY depth and any key written with a backslash escape. Returns null for text it cannot walk.
 */
function scanObjectKeys(text: string): { topLevel: string[]; duplicate: boolean; escapedKey: boolean } | null {
  const stack: Array<{ object: boolean; keys: Set<string> }> = [];
  const topLevel: string[] = [];
  let duplicate = false;
  let escapedKey = false;
  let expectKey = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      let value = "";
      let escaped = false;
      while (end < text.length && text[end] !== '"') {
        if (text[end] === "\\") escaped = true;
        const step = text[end] === "\\" ? 2 : 1;
        value += text.slice(end, end + step);
        end += step;
      }
      if (end >= text.length) return null;
      const top = stack[stack.length - 1];
      if (expectKey && top?.object) {
        if (escaped) escapedKey = true;
        if (top.keys.has(value)) duplicate = true;
        top.keys.add(value);
        if (stack.length === 1) topLevel.push(value);
        expectKey = false;
      }
      index = end;
    } else if (char === "{" || char === "[") {
      stack.push({ object: char === "{", keys: new Set() });
      expectKey = char === "{";
    } else if (char === "}" || char === "]") {
      stack.pop();
      expectKey = false;
    } else if (char === "," && stack.length > 0) {
      expectKey = stack[stack.length - 1]!.object;
    }
  }
  return { topLevel, duplicate, escapedKey };
}

export interface AnchorContract {
  manifestSha256: string;
  opencodeVersion: string;
  configSha256: string;
  plugins: Record<string, string>;
  agents: Record<string, { providerID: string; id: string; variant: string | null; promptSha256: string }>;
  deniedBuiltins: string[];
  /** The launcher-measured roots from the same anchor bytes; `location` is the invocation location. */
  roots: { location: string };
}

/**
 * `requireRoots` is the transport's strict mode: an absent, non-object or empty `roots.location` is an
 * `anchor-shape` failure there. Other callers of this pure validator keep the staged fixture contract and
 * receive an empty `location` when the field is absent; no caller can forge a location from the environment.
 */
export function validateAnchorBytes(bytes: Uint8Array, expectedManifestSha256: string, requireRoots = false): ReviewerClientOutcome<AnchorContract> {
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== expectedManifestSha256) return fail("anchor-hash", "anchor bytes do not match the expected manifest digest");

  const text = decodeStrict(bytes);
  if (text === null) return fail("anchor-shape", "anchor bytes are not strict UTF-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("anchor-shape", "anchor bytes are not valid JSON");
  }
  if (!isObject(parsed)) return fail("anchor-shape", "anchor is not a JSON object");
  const binary = parsed.binary;
  if (!isObject(binary) || !nonEmptyString(binary.version)) return fail("anchor-shape", "anchor binary.version is empty");
  if (!isLowerHex(parsed.configSha256, 64)) return fail("anchor-shape", "anchor configSha256 is not 64 lowercase hex");
  const plugins = validatePluginMap(parsed.plugins, "anchor");
  if (!plugins.ok) return fail("anchor-shape", plugins.detail);
  const agents = validateAgentMap(parsed.agents, "anchor");
  if (!agents.ok) return fail("anchor-shape", agents.detail);
  const denied = validateBuiltins(parsed.deniedBuiltins, "anchor");
  if (!denied.ok) return fail("anchor-shape", denied.detail);
  let rootsLocation = "";
  if (parsed.roots !== undefined) {
    if (!isObject(parsed.roots) || !nonEmptyString(parsed.roots.location)) return fail("anchor-shape", "anchor roots.location is empty");
    rootsLocation = parsed.roots.location;
  } else if (requireRoots) {
    return fail("anchor-shape", "anchor roots are absent");
  }
  return {
    ok: true,
    value: {
      manifestSha256: expectedManifestSha256,
      opencodeVersion: binary.version,
      configSha256: parsed.configSha256,
      plugins: plugins.value,
      agents: agents.value,
      deniedBuiltins: denied.value,
      roots: { location: rootsLocation },
    },
  };
}

export interface ReadinessRecord {
  schemaVersion: 1;
  startID: string;
  manifestSha256: string;
  opencodeVersion: string;
  configSha256: string;
  plugins: Record<string, string>;
  agents: Record<string, { providerID: string; id: string; variant: string | null; promptSha256: string }>;
  deniedBuiltins: string[];
}

function measuredValueMismatch(
  record: ReadinessRecord,
  plugins: Record<string, string>,
  agents: Record<string, { providerID: string; id: string; variant: string | null; promptSha256: string }>,
  anchor: AnchorContract,
): string | null {
  if (record.opencodeVersion !== anchor.opencodeVersion) return "opencodeVersion does not match the anchor";
  if (record.configSha256 !== anchor.configSha256) return "configSha256 does not match the anchor";
  for (const name of Object.keys(anchor.plugins)) {
    if (plugins[name] !== anchor.plugins[name]) return `plugin ${name} digest does not match the anchor`;
  }
  for (const name of Object.keys(anchor.agents)) {
    const actual = agents[name]!;
    const expected = anchor.agents[name]!;
    if (actual.providerID !== expected.providerID) return `agent ${name} providerID does not match the anchor`;
    if (actual.id !== expected.id) return `agent ${name} id does not match the anchor`;
    if (actual.variant !== expected.variant) return `agent ${name} variant does not match the anchor`;
    if (actual.promptSha256 !== expected.promptSha256) return `agent ${name} promptSha256 does not match the anchor`;
  }
  return null;
}

export function validateRecordBytes(bytes: Uint8Array, anchor: AnchorContract): ReviewerClientOutcome<ReadinessRecord> {
  const text = decodeStrict(bytes);
  if (text === null) return fail("record-bytes", "record bytes are not strict UTF-8");
  if (bytes.length < 1 || bytes.length > RECORD_MAX_BYTES) return fail("record-bytes", "record byte length is out of range");

  const scan = scanObjectKeys(text);
  if (scan === null) return fail("record-bytes", "record text cannot be scanned");
  if (scan.duplicate) return fail("record-shape", "record carries a duplicate key");
  if (scan.escapedKey) return fail("record-shape", "record carries a key with a backslash escape");
  if (!sameKeySet(scan.topLevel, RECORD_TOP_LEVEL_KEYS)) return fail("record-shape", "record does not carry the exact v1 top-level key set");

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("record-shape", "record is not valid JSON");
  }
  if (!isObject(parsed)) return fail("record-shape", "record is not a JSON object");
  if (parsed.schemaVersion !== 1) return fail("record-shape", "record is not schema version 1");
  if (!isLowerHex(parsed.startID, 32)) return fail("record-shape", "record startID is not 32 lowercase hex");
  if (!isLowerHex(parsed.manifestSha256, 64)) return fail("record-shape", "record manifestSha256 is not 64 lowercase hex");
  if (!isLowerHex(parsed.configSha256, 64)) return fail("record-shape", "record configSha256 is not 64 lowercase hex");
  if (!nonEmptyString(parsed.opencodeVersion)) return fail("record-shape", "record opencodeVersion is empty");
  const plugins = validatePluginMap(parsed.plugins, "record");
  if (!plugins.ok) return fail("record-shape", plugins.detail);
  const agents = validateAgentMap(parsed.agents, "record");
  if (!agents.ok) return fail("record-shape", agents.detail);
  const denied = validateBuiltins(parsed.deniedBuiltins, "record");
  if (!denied.ok) return fail("record-shape", denied.detail);

  if (parsed.manifestSha256 !== anchor.manifestSha256) return fail("record-digest", "record manifestSha256 does not match the anchor digest");

  if (!sameKeySet(Object.keys(plugins.value), Object.keys(anchor.plugins))) return fail("record-measured-mismatch", "plugin key set does not match the anchor");
  if (!sameKeySet(Object.keys(agents.value), Object.keys(anchor.agents))) return fail("record-measured-mismatch", "agent key set does not match the anchor");
  if (!sameKeySet(denied.value, anchor.deniedBuiltins)) return fail("record-measured-mismatch", "denied built-in set does not match the anchor");

  const record: ReadinessRecord = {
    schemaVersion: 1,
    startID: parsed.startID,
    manifestSha256: parsed.manifestSha256,
    opencodeVersion: parsed.opencodeVersion,
    configSha256: parsed.configSha256,
    plugins: plugins.value,
    agents: agents.value,
    deniedBuiltins: denied.value,
  };
  const mismatch = measuredValueMismatch(record, plugins.value, agents.value, anchor);
  if (mismatch !== null) return fail("record-measured-mismatch", mismatch);
  return { ok: true, value: record };
}

// ── S3a-2: at-use readers, seed read and invocation binding. No HTTP wire in this slice. ──────────────────────

export const ANCHOR_RELATIVE = ".q178-reviewer-manifest-v1.anchor";
const RECORD_RELATIVE = "readiness/ready.json";
const SEED_RELATIVE = "secrets/server-password";
const READ_MAX_BYTES = 65536;
const SEED_BYTES = 32;

export interface FileStatsLike {
  isFile(): boolean;
  uid: number;
  mode: number;
  nlink: number;
  size: number;
}

/** Override points for deterministic tests. Defaults are the real at-use primitives. */
export interface ReviewerClientSeams {
  nowMs?: () => number;
  openAtUse?: (path: string, flags: number) => number;
  fetchImpl?: ReviewerWireFetch;
  /** The probe/authenticated-info fetch, selected in `wireOnce`; defaults to the real pinned wire transport. */
  fetch?: ReviewerWireFetch;
  setDeadlineAlarm?: (delayMs: number, onExpire: () => void) => () => void;
  fstatAtUse?: (fd: number) => FileStatsLike;
  readAtUseFd?: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null) => number;
  closeAtUse?: (fd: number) => void;
  derivePassword?: (seed: Uint8Array, startID: string, manifestSha256: string) => string;
  onAfterFstat?: () => void;
  onBeforeRead?: () => void;
}

export function makeSeams(overrides: Partial<ReviewerClientSeams> = {}): ReviewerClientSeams {
  return {
    nowMs: overrides.nowMs ?? Date.now,
    openAtUse: overrides.openAtUse ?? ((path, flags) => openSync(path, flags)),
    ...(overrides.fetchImpl === undefined ? {} : { fetchImpl: overrides.fetchImpl }),
    ...(overrides.fetch === undefined ? {} : { fetch: overrides.fetch }),
    setDeadlineAlarm: overrides.setDeadlineAlarm ?? defaultDeadlineAlarm,
    fstatAtUse: overrides.fstatAtUse ?? ((fd) => fstatSync(fd)),
    readAtUseFd: overrides.readAtUseFd ?? ((fd, buffer, offset, length, position) => readSync(fd, buffer, offset, length, position)),
    closeAtUse: overrides.closeAtUse ?? ((fd) => closeSync(fd)),
    derivePassword: overrides.derivePassword ?? deriveBasicPassword,
    onAfterFstat: overrides.onAfterFstat,
    onBeforeRead: overrides.onBeforeRead,
  };
}

interface ChainIdentity {
  dev: number;
  ino: number;
  mode: number;
  uid: number;
}

interface ReadSpec {
  min: number;
  max: number;
  unsafe: ReviewerClientCause;
  absent?: ReviewerClientCause;
  /** Installed main-tree artifact (the anchor): owner-owned, no special bits, not group/other writable (installer
   * policy, install-user-files-v2 require_safe_existing_dir and the 0644 anchor). Record and seed keep exact modes. */
  installed?: boolean;
}

/** Exact mode for reviewer-owned paths; installer policy for an installed artifact path. */
function modeOk(mode: number, exact: number, installed: boolean): boolean {
  const bits = mode & 0o7777;
  return installed ? (bits & 0o7022) === 0 : bits === exact;
}

/** Root and every directory below it down to the file's parent: no ancestor above the trusted root is inspected. */
function chainFor(root: string, relative: string): string[] {
  const parts = relative.split("/");
  const chain = [root];
  for (let index = 0; index < parts.length - 1; index += 1) chain.push(join(root, ...parts.slice(0, index + 1)));
  return chain;
}

function inspectChain(dirs: readonly string[], unsafe: ReviewerClientCause, installed = false): ReviewerClientOutcome<ChainIdentity[]> {
  const uid = process.getuid?.() ?? -1;
  const out: ChainIdentity[] = [];
  for (const dir of dirs) {
    let stat;
    try {
      stat = lstatSync(dir);
    } catch {
      return fail(unsafe, `directory chain component is absent: ${dir}`);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return fail(unsafe, `directory chain component is not a real directory: ${dir}`);
    if (stat.uid !== uid) return fail(unsafe, `directory chain component is not owned by this process: ${dir}`);
    if (!modeOk(stat.mode, 0o700, installed)) return fail(unsafe, `directory chain component mode is unsafe: ${dir}`);
    out.push({ dev: stat.dev, ino: stat.ino, mode: stat.mode & 0o7777, uid: stat.uid });
  }
  return { ok: true, value: out };
}

function sameChain(left: readonly ChainIdentity[], right: readonly ChainIdentity[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}


/**
 * The one at-use reader: inspect the chain, open no-follow and non-blocking, fstat before any byte, re-check the chain
 * identity, then read into size + 1 and require an EXACT size. closeSync runs in finally on every path.
 */
function readAtUse(root: string, relative: string, spec: ReadSpec, seams: ReviewerClientSeams): ReviewerClientOutcome<Uint8Array> {
  const dirs = chainFor(root, relative);
  const before = inspectChain(dirs, spec.unsafe, spec.installed === true);
  if (!before.ok) return before;
  const path = join(root, relative);
  let fd: number | undefined;
  try {
    fd = (seams.openAtUse ?? ((p, flags) => openSync(p, flags)))(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = (seams.fstatAtUse ?? ((handle) => fstatSync(handle)))(fd);
    if (!stat.isFile() || stat.uid !== (process.getuid?.() ?? -1) || !modeOk(stat.mode, 0o600, spec.installed === true) || stat.nlink !== 1 || stat.size < spec.min || stat.size > spec.max) {
      return fail(spec.unsafe, `file at ${relative} is not a safe regular file of bound size`);
    }
    seams.onAfterFstat?.();
    const after = inspectChain(dirs, spec.unsafe, spec.installed === true);
    if (!after.ok) return after;
    if (!sameChain(before.value, after.value)) return fail(spec.unsafe, `directory chain changed while reading ${relative}`);
    seams.onBeforeRead?.();
    const buffer = Buffer.alloc(stat.size + 1);
    let total = 0;
    const read = seams.readAtUseFd ?? ((handle, buf, offset, length, position) => readSync(handle, buf, offset, length, position));
    while (total < buffer.length) {
      const count = read(fd, buffer, total, buffer.length - total, null);
      if (count <= 0) break;
      total += count;
      if (total > stat.size) return fail(spec.unsafe, `${relative} grew after fstat`);
    }
    if (total !== stat.size) return fail(spec.unsafe, `${relative} ended before its measured size`);
    return { ok: true, value: new Uint8Array(buffer.subarray(0, total)) };
  } catch (error) {
    if (spec.absent !== undefined && (error as { code?: string }).code === "ENOENT") return fail(spec.absent, `${relative} is absent`);
    return fail(spec.unsafe, `at-use read of ${relative} failed`);
  } finally {
    if (fd !== undefined) (seams.closeAtUse ?? ((handle) => closeSync(handle)))(fd);
  }
}

function readSeedAtUse(root: string, seams: ReviewerClientSeams): ReviewerClientOutcome<Uint8Array> {
  return readAtUse(root, SEED_RELATIVE, { min: SEED_BYTES, max: SEED_BYTES, unsafe: "seed-unsafe" }, seams);
}

function readRecordAtUse(root: string, seams: ReviewerClientSeams): ReviewerClientOutcome<Uint8Array> {
  return readAtUse(root, RECORD_RELATIVE, { min: 1, max: READ_MAX_BYTES, unsafe: "record-unsafe", absent: "record-absent" }, seams);
}

export interface AcceptedReadiness {
  anchor: AnchorContract;
  record: ReadinessRecord;
  recordBytes: Uint8Array;
  startID: string;
  password: string;
  manifestSha256: string;
  readAtMs: number;
}

/**
 * Read the anchor through the one validated at-use reader: directory chain, no-follow open, fstat before any byte,
 * owner and mode checks, size bounds and a re-check of the chain identity. A caller that needs the anchor digest
 * must use these bytes; a raw readFile bypasses every one of those checks.
 */
export function readAnchorBytesAtUse(anchorRoot: string, seams: ReviewerClientSeams): ReviewerClientOutcome<Uint8Array> {
  return readAtUse(anchorRoot, ANCHOR_RELATIVE, { min: 1, max: READ_MAX_BYTES, unsafe: "anchor-shape", installed: true }, seams);
}

/** One start instant, sampled before any read. Anchor and record validate first; only then is the seed opened. */
export function readReadinessAtUse(
  anchorRoot: string,
  reviewerRoot: string,
  expectedManifestSha256: string,
  seams: ReviewerClientSeams,
  atMs?: number,
): ReviewerClientOutcome<AcceptedReadiness> {
  const readAtMs = atMs ?? (seams.nowMs ?? Date.now)();
  const anchorBytes = readAtUse(anchorRoot, ANCHOR_RELATIVE, { min: 1, max: READ_MAX_BYTES, unsafe: "anchor-shape", installed: true }, seams);
  if (!anchorBytes.ok) return anchorBytes;
  const anchor = validateAnchorBytes(anchorBytes.value, expectedManifestSha256);
  if (!anchor.ok) return fail(anchor.cause, anchor.detail);
  const recordBytes = readRecordAtUse(reviewerRoot, seams);
  if (!recordBytes.ok) return recordBytes;
  const record = validateRecordBytes(recordBytes.value, anchor.value);
  if (!record.ok) return fail(record.cause, record.detail);
  const seed = readSeedAtUse(reviewerRoot, seams);
  if (!seed.ok) return seed;
  const derive = seams.derivePassword ?? deriveBasicPassword;
  const password = derive(seed.value, record.value.startID, anchor.value.manifestSha256);
  return {
    ok: true,
    value: {
      anchor: anchor.value,
      record: record.value,
      recordBytes: recordBytes.value,
      startID: record.value.startID,
      password,
      manifestSha256: anchor.value.manifestSha256,
      readAtMs,
    },
  };
}

/** Byte binding: identical bytes pass across an inode replacement; any byte change or absence refuses. No re-derive. */
export function recheckRecordBinding(
  accepted: AcceptedReadiness,
  reviewerRoot: string,
  seams: ReviewerClientSeams,
): ReviewerClientOutcome<AcceptedReadiness> {
  const again = readRecordAtUse(reviewerRoot, seams);
  if (!again.ok) return again;
  if (Buffer.compare(Buffer.from(again.value), Buffer.from(accepted.recordBytes)) === 0) return { ok: true, value: accepted };
  return fail("record-changed", "record bytes changed since acceptance");
}

// ── S3a-3: gated wire path. No export accepts a credential or a bare status. ────────────────────────────────────

export interface ReviewerWireInit {
  readonly method: "GET" | "POST" | "DELETE";
  readonly headers: Readonly<Record<string, string>>;
  /** JSON request bytes (S4-1b-2 session routes only); absent for GET and DELETE. */
  readonly body?: Uint8Array;
  /** Pinned by contract: the transport never follows a redirect. */
  readonly redirect: "manual";
  readonly signal: AbortSignal;
}

export interface ReviewerWireResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: AsyncIterable<Uint8Array> | null;
}

export type ReviewerWireFetch = (url: string, init: ReviewerWireInit) => Promise<ReviewerWireResponse>;

function defaultDeadlineAlarm(delayMs: number, onExpire: () => void): () => void {
  const timer = setTimeout(onExpire, delayMs);
  return () => clearTimeout(timer);
}

/**
 * A node:http transport has no proxy path and never follows a redirect. The production caller passes only the pinned
 * origin; this transport additionally asserts the URL host is 127.0.0.1 and the path is REVIEWER_API_PATH, refusing
 * anything else with a TypeError.
 */
function defaultWireFetch(url: string, init: ReviewerWireInit): Promise<ReviewerWireResponse> {
  if (typeof url !== "string" || url.length === 0) throw new TypeError("url must be a non-empty string");
  if (!isObject(init)) throw new TypeError("init must be an object");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError("url is not a valid URL");
  }
  if (parsed.protocol !== "http:") throw new TypeError("the wire transport accepts only http: URLs");
  if (parsed.hostname !== "127.0.0.1" || !pinnedWireRoute(init.method, parsed.pathname, parsed.search)) {
    throw new TypeError("the wire transport accepts only the pinned loopback routes");
  }
  return new Promise<ReviewerWireResponse>((resolve, reject) => {
    const req = request(
      {
        host: parsed.hostname,
        port: parsed.port === "" ? 80 : Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: init.method,
        headers: init.body === undefined ? { ...init.headers }
          : { ...init.headers, "content-type": "application/json", "content-length": String(init.body.byteLength) },
        agent: false,
      },
      (response) => {
        response.on("error", () => {});
        const location = response.headers.location;
        resolve({
          status: response.statusCode ?? 0,
          headers: { location: typeof location === "string" ? location : "" },
          body: response as unknown as AsyncIterable<Uint8Array>,
        });
      },
    );
    req.on("error", reject);
    if (init.signal.aborted) req.destroy();
    else init.signal.addEventListener("abort", () => req.destroy(), { once: true });
    req.end(init.body === undefined ? undefined : Buffer.from(init.body));
  });
}

interface WireAnswer {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly bytes: Uint8Array;
}

const deadlineAbort = (): Error => {
  const error = new Error("wire deadline expired");
  error.name = "DeadlineAbort";
  return error;
};

function wireOnce(
  url: string,
  authorization: string | null,
  deadlineAt: number,
  seams: ReviewerClientSeams,
): Promise<ReviewerClientOutcome<WireAnswer>> {
  // The probe and authenticated-info fetches have their own seam; defaultWireFetch is the real pinned transport.
  const wireSeams = seams.fetch === undefined ? seams : { ...seams, fetchImpl: seams.fetch };
  return wireRequest(url, "GET", undefined, authorization, deadlineAt, WIRE_MAX_BODY_BYTES, wireSeams);
}

async function wireRequest(
  url: string,
  method: ReviewerWireInit["method"],
  body: Uint8Array | undefined,
  authorization: string | null,
  deadlineAt: number,
  maxBytes: number,
  seams: ReviewerClientSeams,
  outer?: AbortSignal,
  readBodyFor?: (status: number) => boolean,
): Promise<ReviewerClientOutcome<WireAnswer>> {
  const now = seams.nowMs ?? Date.now;
  const remaining = deadlineAt - now();
  if (remaining <= 0) return fail("deadline", "absolute deadline expired before the request");
  if (outer?.aborted === true) return fail("transport", "the request was stopped before it started");

  const controller = new AbortController();
  outer?.addEventListener("abort", () => controller.abort(), { once: true });
  let expired = false;
  const disarm = (seams.setDeadlineAlarm ?? defaultDeadlineAlarm)(remaining, () => {
    expired = true;
    controller.abort();
  });
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(deadlineAbort()), { once: true });
  });
  aborted.catch(() => {});

  try {
    const init: ReviewerWireInit = {
      method,
      headers: authorization === null ? {} : { authorization },
      ...(body === undefined ? {} : { body }),
      redirect: "manual",
      signal: controller.signal,
    };
    let answer = await Promise.race([(seams.fetchImpl ?? defaultWireFetch)(url, init), aborted]);
    // A 3xx is refused by the classifiers; it is never followed.

    const chunks: Uint8Array[] = [];
    let total = 0;
    // S4-1b-2: a status the caller does not read is answered with no body, so its size cannot turn it into a readback fault.
    if (readBodyFor !== undefined && !readBodyFor(answer.status)) {
      controller.abort();
      return { ok: true, value: { status: answer.status, headers: answer.headers, bytes: new Uint8Array(0) } };
    }
    if (answer.body !== null) {
      const iterator = answer.body[Symbol.asyncIterator]();
      try {
        while (true) {
          if (now() >= deadlineAt) {
            controller.abort();
            return fail("deadline", "absolute deadline expired while reading the body");
          }
          const pending = iterator.next();
          pending.catch(() => {});
          const step = await Promise.race([pending, aborted]);
          if (now() >= deadlineAt) {
            controller.abort();
            return fail("deadline", "absolute deadline expired after a body read");
          }
          if (step.done === true) break;
          const chunk = step.value;
          total += chunk.byteLength;
          if (total > maxBytes) {
            controller.abort();
            return fail("stream-overflow", "response body exceeded its byte cap");
          }
          chunks.push(chunk);
        }
      } finally {
        try {
          const closing = iterator.return?.();
          if (closing !== undefined) closing.catch(() => {});
        } catch {
          // A closed stream needs no further cleanup.
        }
      }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, value: { status: answer.status, headers: answer.headers, bytes } };
  } catch (error) {
    if (expired || (error as { name?: string } | null)?.name === "DeadlineAbort" || now() >= deadlineAt) {
      return fail("deadline", "absolute deadline expired during the request");
    }
    return fail("transport", "the reviewer wire request failed");
  } finally {
    disarm();
  }
}

function probeBodyRefusal(bytes: Uint8Array): string | null {
  const text = decodeStrict(bytes);
  if (text === null) return "anonymous 401 body is not strict UTF-8";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "anonymous 401 body is not valid JSON";
  }
  if (!isObject(parsed)) return "anonymous 401 body is not a JSON object";
  if (parsed._tag !== PROBE_UNAUTHORIZED_TAG) return "anonymous 401 body is not the recorded UnauthorizedError";
  return null;
}

function classifyProbe(answer: WireAnswer): ReviewerClientOutcome<WireAnswer> {
  if (answer.status >= 300 && answer.status < 400) return fail("redirect-refused", "the reviewer server answered a redirect");
  if (answer.status === 401) {
    const refusal = probeBodyRefusal(answer.bytes);
    return refusal === null ? { ok: true, value: answer } : fail("anonymous-other", refusal);
  }
  if (answer.status >= 200 && answer.status < 300) return fail("anonymous-accepted", "the reviewer server accepted an anonymous request");
  return fail("anonymous-other", "the anonymous probe was not the recorded 401");
}

function classifyAuthenticated(answer: WireAnswer, expectedVersion: string): ReviewerClientOutcome<string> {
  if (answer.status >= 300 && answer.status < 400) return fail("redirect-refused", "the authenticated request answered a redirect");
  if (answer.status === 401) return fail("authenticated-401", "the authenticated request was refused with 401");
  if (answer.status === 403) return fail("authenticated-403", "the authenticated request was refused with 403");
  // S4 maps this transport refusal to reviewer_unavailable.
  if (answer.status !== 200) return fail("transport", "the authenticated request answered an unexpected status");
  const text = decodeStrict(answer.bytes);
  if (text === null) return fail("version-mismatch", "the authenticated body is not strict UTF-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("version-mismatch", "the authenticated body is not valid JSON");
  }
  if (!isObject(parsed)) return fail("version-mismatch", "the authenticated body is not a JSON object");
  if (typeof parsed.version !== "string") return fail("version-mismatch", "the authenticated body has no string version");
  if (parsed.version !== expectedVersion) return fail("version-mismatch", "the authenticated version differs from the anchor");
  return { ok: true, value: parsed.version };
}

function pinnedApiUrl(origin: string): ReviewerClientOutcome<string> {
  if (typeof origin !== "string") throw new TypeError("origin must be a string");
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return fail("origin-unpinned", "origin is not a parseable URL");
  }
  if (parsed.protocol !== "http:") return fail("origin-unpinned", "origin scheme is not http:");
  if (parsed.hostname !== "127.0.0.1") return fail("origin-unpinned", "origin host is not exactly 127.0.0.1");
  if (parsed.port === "" || !/^\d+$/.test(parsed.port)) return fail("origin-unpinned", "origin has no explicit numeric port");
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail("origin-unpinned", "origin port is out of range");
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") {
    return fail("origin-unpinned", "origin is not a bare origin");
  }
  if (port !== 4198 || parsed.origin !== REVIEWER_ORIGIN) return fail("origin-unpinned", `origin is not the pinned ${REVIEWER_ORIGIN}`);
  return { ok: true, value: `${REVIEWER_ORIGIN}${REVIEWER_API_PATH}` };
}

function basicAuthorization(password: string): string {
  return `Basic ${Buffer.from(`${REVIEWER_USERNAME}:${password}`, "ascii").toString("base64")}`;
}

export interface AcceptedAttestation extends AcceptedReadiness {
  authorization: string;
  opencodeVersion: string;
}

export interface ReviewerWireOptions {
  deadlineMs?: number;
}

export async function readAttestation(
  anchorRoot: string,
  reviewerRoot: string,
  expectedManifestSha256: string,
  origin: string,
  seams: ReviewerClientSeams,
  options: ReviewerWireOptions = {},
): Promise<ReviewerClientOutcome<AcceptedAttestation>> {
  const entryAt = (seams.nowMs ?? Date.now)();
  const deadlineMs = options.deadlineMs ?? WIRE_DEFAULT_DEADLINE_MS;
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > WIRE_DEADLINE_MAX_MS) {
    throw new TypeError("deadlineMs must be an integer from 1 to 600000");
  }
  const deadlineAt = entryAt + deadlineMs;
  const resolvedUrl = pinnedApiUrl(origin);
  if (!resolvedUrl.ok) return resolvedUrl;
  const url = resolvedUrl.value;
  const readiness = readReadinessAtUse(anchorRoot, reviewerRoot, expectedManifestSha256, seams, entryAt);
  if (!readiness.ok) return readiness;

  const probe = await wireOnce(url, null, deadlineAt, seams);
  if (!probe.ok) return probe;
  const probed = classifyProbe(probe.value);
  if (!probed.ok) return probed;

  const authorization = basicAuthorization(readiness.value.password);
  const authed = await wireOnce(url, authorization, deadlineAt, seams);
  if (!authed.ok) return authed;
  const version = classifyAuthenticated(authed.value, readiness.value.anchor.opencodeVersion);
  if (!version.ok) return version;

  return { ok: true, value: { ...readiness.value, authorization, opencodeVersion: version.value } };
}

export function recheckAttestation(
  accepted: AcceptedAttestation,
  reviewerRoot: string,
  seams: ReviewerClientSeams,
): ReviewerClientOutcome<AcceptedAttestation> {
  const rebound = recheckRecordBinding(accepted, reviewerRoot, seams);
  if (!rebound.ok) return rebound;
  return { ok: true, value: accepted };
}

// ---- Q178 S4-1a-3: the closed refusal codes and the total cause → code mapping (spec r9 :500-518, plan §3) ----
export const Q178_REFUSAL_CODES = Object.freeze([
  "local_reviewer_refused", "permission_denied", "capability", "auth", "reviewer_unavailable",
  "model_failed", "readback_invalid", "deadline", "aborted", "cleanup_blocked",
  "reviewer_relay_frame_refused",
] as const);
export type Q178RefusalCode = (typeof Q178_REFUSAL_CODES)[number];

/** Total over every client cause except the stage-dependent redirect; a new cause fails the type check. */
const CAUSE_CODE: Readonly<Record<Exclude<ReviewerClientCause, "redirect-refused">, Q178RefusalCode>> = Object.freeze({
  "anchor-hash": "capability", "record-digest": "capability", "record-measured-mismatch": "capability",
  "record-changed": "capability", "version-mismatch": "capability", "origin-unpinned": "capability",
  "anchor-shape": "readback_invalid", "record-bytes": "readback_invalid", "record-shape": "readback_invalid",
  "record-absent": "readback_invalid", "record-unsafe": "readback_invalid", "stream-overflow": "readback_invalid",
  "seed-unsafe": "auth", "anonymous-accepted": "auth", "anonymous-other": "auth",
  "authenticated-401": "auth", "authenticated-403": "auth",
  "transport": "reviewer_unavailable", "deadline": "deadline", "capability": "capability",
});

/** Authenticated-stage redirect ⇒ capability; probe-stage redirect ⇒ auth (plan §3 judgement call). */
export function refusalCodeFor(cause: ReviewerClientCause, stage: "probe" | "authenticated"): Q178RefusalCode {
  if (cause === "redirect-refused") return stage === "authenticated" ? "capability" : "auth";
  const code = (CAUSE_CODE as Record<string, Q178RefusalCode | undefined>)[cause];
  return code ?? "capability";
}

/** Fixed, content-free messages: no path, session id, cursor, secret, prompt, result or upstream byte. */
const REFUSAL_MESSAGES: Readonly<Record<Q178RefusalCode, string>> = Object.freeze({
  local_reviewer_refused: "Q178 reviewer: local reviewer execution refused.",
  permission_denied: "Q178 reviewer: permission denied.",
  capability: "Q178 reviewer: capability or attestation check failed.",
  auth: "Q178 reviewer: reviewer authentication failed.",
  reviewer_unavailable: "Q178 reviewer: reviewer server unavailable.",
  model_failed: "Q178 reviewer: the model run failed.",
  readback_invalid: "Q178 reviewer: reviewer readback invalid.",
  deadline: "Q178 reviewer: deadline expired.",
  aborted: "Q178 reviewer: aborted.",
  cleanup_blocked: "Q178 reviewer: cleanup not proved; dispatch blocked.",
  reviewer_relay_frame_refused: "Q178 reviewer: the relay frame was refused.",
});
export function refusalMessage(code: Q178RefusalCode): string {
  return REFUSAL_MESSAGES[code];
}
/** A client outcome becomes a code and a fixed message; the outcome's free-text detail is dropped. */
export function refusalFor(outcome: { cause: ReviewerClientCause; detail?: string }, stage: "probe" | "authenticated"): { code: Q178RefusalCode; message: string } {
  const code = refusalCodeFor(outcome.cause, stage);
  return { code, message: refusalMessage(code) };
}

// ---- Q178 S4-1b-1: pinned session wire shapes (Tier 2 probe on opencode v2.4.5, 10/12/26; fixture
// broker/tests/fixtures/q178-s4-session-wire-v1.json). Anything outside these shapes is refused, never guessed. ----
export const SESSION_ID_PATTERN = /^ses_[0-9A-Za-z]{26}$/;
// `outcome` appears once a session has run (pinned readback probe 10/12/26: "succeeded", "interrupted").
// `permissions` is the persisted deny-only policy the relay sends at create (2.5.1 readback probe, and S0e-w).
const SESSION_ITEM_KEYS = new Set(["id", "parentID", "projectID", "agent", "model", "cost", "tokens", "time", "title", "metadata", "location", "outcome", "permissions"]);
const MAX_CURSOR_CHARS = 2048;
const MAX_PAGE_ITEMS = 1000;
export interface ReviewerSessionItem {
  readonly id: string;
  readonly agent: unknown;
  /** The persisted `model` value, unvalidated; the invocation compares it exactly. */
  readonly model?: unknown;
  readonly title?: unknown;
  /** The persisted policy and run outcome, unvalidated; the invocation compares them exactly. */
  readonly permissions?: unknown;
  readonly outcome?: unknown;
  /** True only when the `parentID` key is absent: the pinned list form of a root session. */
  readonly noParent: boolean;
  readonly directory: unknown;
  readonly metadata: unknown;
  /** `time.created` (ms). */
  readonly created: number | undefined;
  /** `time.updated` (ms); the pinned list cursor anchors on it (S4-3f). */
  readonly updated: number | undefined;
}
export interface ReviewerSessionPage { readonly items: readonly ReviewerSessionItem[]; readonly next: string | null; readonly previous: string | null; }
const exactKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(v, k));
const cursorOk = (c: unknown): c is string | null => c === null || (typeof c === "string" && c.length > 0 && c.length <= MAX_CURSOR_CHARS);

/** One session as listed or read back. Unknown keys, a bad id or a non-object refuse. */
export function parseSessionItem(value: unknown): ReviewerSessionItem | undefined {
  if (!isObject(value) || !Object.keys(value).every((k) => SESSION_ITEM_KEYS.has(k))) return undefined;
  if (typeof value.id !== "string" || !SESSION_ID_PATTERN.test(value.id)) return undefined;
  const location = value.location;
  return {
    id: value.id,
    agent: value.agent,
    model: value.model,
    title: value.title,
    permissions: value.permissions,
    outcome: value.outcome,
    noParent: !Object.prototype.hasOwnProperty.call(value, "parentID"),
    directory: isObject(location) && exactKeys(location, ["directory"]) ? location.directory : undefined,
    metadata: value.metadata,
    created: isObject(value.time) && typeof value.time.created === "number" ? value.time.created : undefined,
    updated: isObject(value.time) && typeof value.time.updated === "number" ? value.time.updated : undefined,
  };
}

/** `GET /api/session` page: exactly `{data, cursor:{previous, next}}`, newest first. */
export function parseSessionPage(value: unknown): ReviewerSessionPage | undefined {
  if (!isObject(value) || !exactKeys(value, ["data", "cursor"]) || !Array.isArray(value.data) || value.data.length > MAX_PAGE_ITEMS) return undefined;
  const cursor = value.cursor;
  if (!isObject(cursor) || !exactKeys(cursor, ["previous", "next"]) || !cursorOk(cursor.previous) || !cursorOk(cursor.next)) return undefined;
  const items: ReviewerSessionItem[] = [];
  for (const raw of value.data) {
    const item = parseSessionItem(raw);
    if (item === undefined) return undefined;
    items.push(item);
  }
  return { items, next: cursor.next, previous: cursor.previous };
}

/** `GET /api/session/active`: exactly `{data:{<id>:{type:string}}}`. Returns the listed ids. */
export function parseActiveSessions(value: unknown): ReadonlySet<string> | undefined {
  if (!isObject(value) || !exactKeys(value, ["data"]) || !isObject(value.data)) return undefined;
  const ids = new Set<string>();
  for (const [id, entry] of Object.entries(value.data)) {
    if (!SESSION_ID_PATTERN.test(id) || !isObject(entry) || !exactKeys(entry, ["type"]) || typeof entry.type !== "string") return undefined;
    ids.add(id);
  }
  return ids;
}

/** `POST /api/session/:id/interrupt?resume=false`: exactly `{interrupted: boolean}`. An acknowledgement is not proof. */
export function parseInterrupt(value: unknown): { interrupted: boolean } | undefined {
  return isObject(value) && exactKeys(value, ["interrupted"]) && typeof value.interrupted === "boolean" ? { interrupted: value.interrupted } : undefined;
}

/**
 * Absence proof: an AUTHENTICATED 404 whose body is exactly the pinned SessionNotFoundError naming the same id.
 * A 401, another tag, another id or any other 404 is not proof.
 */
export function isSessionNotFound(status: number, value: unknown, sessionID: string, authenticated: boolean): boolean {
  return authenticated && status === 404 && isObject(value) && exactKeys(value, ["_tag", "sessionID", "message"])
    && value._tag === "SessionNotFoundError" && value.sessionID === sessionID && typeof value.message === "string";
}

/**
 * The anchor id of a pinned session-list cursor: base64url JSON exactly `{anchor:{id, time, direction}}`.
 * The sweep requires each `next` cursor to anchor on the last item of its page (same id AND same `time.updated`),
 * so no page can be skipped.
 */
export function sessionCursorAnchor(cursor: string): { id: string; time: number } | undefined {
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(cursor)) return undefined;
  let value: unknown;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { return undefined; }
  if (!isObject(value) || !exactKeys(value, ["anchor"]) || !isObject(value.anchor)) return undefined;
  const a = value.anchor;
  if (!exactKeys(a, ["id", "time", "direction"]) || typeof a.id !== "string" || !SESSION_ID_PATTERN.test(a.id)
    || typeof a.time !== "number" || a.direction !== "next") return undefined;
  return { id: a.id, time: a.time };
}

// ---- Q178 S4-1b-2: pinned routes, message readback shapes and the session HTTP binding. Wire shapes from the
// Tier 2 readback probe on opencode v2.5.1 (the installed pin since 10/12/26 06:46 UTC), stub provider, zero real model
// calls; fixture q178-s4-readback-wire-v1.json. The 1b-1 session shapes were re-run on v2.5.1 and are unchanged. ----
const SID_RE = "ses_[0-9A-Za-z]{26}";
const CURSOR_RE = "[A-Za-z0-9_-]{1,2048}";
const ROUTES: ReadonlyArray<readonly [ReviewerWireInit["method"], RegExp, RegExp]> = [
  ["GET", /^\/api\/info$/, /^$/],
  ["GET", /^\/api\/session$/, new RegExp(`^(\\?cursor=${CURSOR_RE})?$`)],
  ["POST", /^\/api\/session$/, /^$/],
  ["GET", /^\/api\/session\/active$/, /^$/],
  ["GET", new RegExp(`^/api/session/${SID_RE}$`), /^$/],
  ["DELETE", new RegExp(`^/api/session/${SID_RE}$`), /^$/],
  ["POST", new RegExp(`^/api/session/${SID_RE}/interrupt$`), /^\?resume=false$/],
  ["POST", new RegExp(`^/api/session/${SID_RE}/prompt$`), /^$/],
  ["POST", new RegExp(`^/api/experimental/session/${SID_RE}/wait$`), /^$/],
  ["GET", new RegExp(`^/api/session/${SID_RE}/message$`), new RegExp(`^\\?limit=([1-9]|[1-5][0-9]|6[0-4])(&cursor=${CURSOR_RE})?$`)],
];
/** The transport sends only these method, path and query forms; anything else is a TypeError before any socket. */
export function pinnedWireRoute(method: string, pathname: string, search: string): boolean {
  return ROUTES.some(([m, p, q]) => m === method && p.test(pathname) && q.test(search));
}

export const MESSAGE_ID_PATTERN = /^msg_[0-9A-Za-z]{26}$/;
export const MESSAGE_PAGE_LIMIT = 64;
export type ReviewerMessage =
  | { readonly kind: "user"; readonly id: string; readonly text: string }
  | { readonly kind: "assistant" | "idle"; readonly id: string; readonly raw: Readonly<Record<string, unknown>> }
  | { readonly kind: "other"; readonly id: string };
export interface ReviewerMessagePage { readonly records: readonly ReviewerMessage[]; readonly next: string | null; readonly previous: string | null; }

/** One message record. A bad id or time refuses the page; an unknown `type` is kept as `other` and refused later. */
export function parseMessage(value: unknown): ReviewerMessage | undefined {
  if (!isObject(value) || typeof value.id !== "string" || !MESSAGE_ID_PATTERN.test(value.id)) return undefined;
  if (!isObject(value.time) || typeof value.time.created !== "number") return undefined;
  if (value.type === "user") {
    return exactKeys(value, ["id", "time", "text", "type"]) && exactKeys(value.time, ["created"]) && typeof value.text === "string"
      ? { kind: "user", id: value.id, text: value.text } : undefined;
  }
  if (value.type === "assistant" || value.type === "idle") return { kind: value.type, id: value.id, raw: value };
  return { kind: "other", id: value.id };
}

/** `GET /api/session/:id/message`: exactly `{data, cursor:{previous, next}}`, newest first, at most 64 records. */
export function parseMessagePage(value: unknown): ReviewerMessagePage | undefined {
  if (!isObject(value) || !exactKeys(value, ["data", "cursor"]) || !Array.isArray(value.data) || value.data.length > MESSAGE_PAGE_LIMIT) return undefined;
  const cursor = value.cursor;
  if (!isObject(cursor) || !exactKeys(cursor, ["previous", "next"]) || !cursorOk(cursor.previous) || !cursorOk(cursor.next)) return undefined;
  const records: ReviewerMessage[] = [];
  for (const raw of value.data) {
    const record = parseMessage(raw);
    if (record === undefined) return undefined;
    records.push(record);
  }
  return { records, next: cursor.next, previous: cursor.previous };
}

/** A message `next` cursor: base64url JSON exactly `{id, order:"desc", direction:"next"}`; returns the anchor id. */
export function messageCursorAnchor(cursor: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(cursor)) return undefined;
  let value: unknown;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { return undefined; }
  if (!isObject(value) || !exactKeys(value, ["id", "order", "direction"]) || typeof value.id !== "string"
    || !MESSAGE_ID_PATTERN.test(value.id) || value.order !== "desc" || value.direction !== "next") return undefined;
  return value.id;
}

/** The pinned prompt acknowledgement: `{data:{id, sessionID, time:{created}, type:"user", payload:{text}, delivery:"steer"}}`. */
export function parsePromptAck(value: unknown): { messageID: string; sessionID: string; text: string } | undefined {
  if (!isObject(value) || !exactKeys(value, ["data"]) || !isObject(value.data)) return undefined;
  const d = value.data;
  if (!exactKeys(d, ["id", "sessionID", "time", "type", "payload", "delivery"]) || typeof d.id !== "string" || !MESSAGE_ID_PATTERN.test(d.id)
    || typeof d.sessionID !== "string" || !isObject(d.time) || !exactKeys(d.time, ["created"]) || typeof d.time.created !== "number"
    || d.type !== "user" || d.delivery !== "steer" || !isObject(d.payload) || !exactKeys(d.payload, ["text"])
    || typeof d.payload.text !== "string") return undefined;
  return { messageID: d.id, sessionID: d.sessionID, text: d.payload.text };
}

/**
 * Structurally the same as reviewer-ownership's ApiAnswer. `absent` is only an authenticated SessionNotFoundError
 * for the same id; `invalid` is the expected status with a body that is over its cap or outside the pinned shape
 * (readback_invalid); `auth` is an authenticated 401 or 403 (spec r9 :511); `failed` is everything else (transport,
 * deadline, another status). Only the expected status, and a 404 for an id-bound route, have their body read.
 */
/**
 * Q178 S4-3j: why a session answer is `invalid`. `unsent`: the body was over its cap and never sent. `overflow`: the
 * response passed its byte cap. `decode`: the bytes were not strict UTF-8 JSON. `shape`: valid JSON outside the pinned shape.
 */
export type SessionInvalidWhy = "unsent" | "overflow" | "decode" | "shape";
export type SessionAnswer<T> = { kind: "ok"; value: T } | { kind: "absent" } | { kind: "invalid"; why: SessionInvalidWhy } | { kind: "auth" } | { kind: "failed" };
export interface CreateSessionBody {
  agent: string; title: string; location: { directory: string };
  model: { providerID: string; id: string; variant?: string };
  /** The owner-proved no-parent encoding: an explicit null, persisted as an absent key. */
  parentID: null;
  permissions: ReadonlyArray<{ action: string; resource: string; effect: string }>;
  metadata: { expectedSha256: string; relayOwner: string; relayGeneration: string; invocationID: string };
}
export interface ReviewerSessionHttp {
  listPage(cursor: string | null, signal: AbortSignal): Promise<SessionAnswer<ReviewerSessionPage>>;
  get(sessionID: string, signal: AbortSignal): Promise<SessionAnswer<ReviewerSessionItem>>;
  active(signal: AbortSignal): Promise<SessionAnswer<ReadonlySet<string>>>;
  interrupt(sessionID: string, signal: AbortSignal): Promise<SessionAnswer<{ interrupted: boolean }>>;
  remove(sessionID: string, signal: AbortSignal): Promise<SessionAnswer<null>>;
  create(body: CreateSessionBody, signal: AbortSignal): Promise<SessionAnswer<ReviewerSessionItem>>;
  prompt(sessionID: string, text: string, signal: AbortSignal): Promise<SessionAnswer<{ messageID: string; sessionID: string; text: string }>>;
  wait(sessionID: string, signal: AbortSignal): Promise<SessionAnswer<null>>;
  /** `maxBytes` caps this body below the default, so a readback cannot buffer past its remaining aggregate budget. */
  messages(sessionID: string, limit: number, cursor: string | null, signal: AbortSignal, maxBytes?: number): Promise<SessionAnswer<ReviewerMessagePage & { bytes: number }>>;
}
export const PROMPT_BODY_MAX_BYTES = 16 * 1024 * 1024;
const MESSAGE_BODY_MAX_BYTES = 16 * 1024 * 1024;
const SESSION_BODY_MAX_BYTES = 1024 * 1024;
/** The prompt acknowledgement echoes the whole text: the prompt cap plus a fixed envelope allowance. */
const PROMPT_ACK_MAX_BYTES = PROMPT_BODY_MAX_BYTES + 64 * 1024;
/** A per-request ceiling only. The caller's AbortSignal carries the real budget (invocation deadline or 5 s cleanup). */
export const SESSION_CALL_CEILING_MS = 2_700_000;

/**
 * The session HTTP binding over the pinned transport: authenticated, no redirect, a byte cap on every body. It holds
 * no deadline of its own beyond a per-request ceiling, so cleanup after the invocation deadline can still run under its
 * own signal. No status, body or upstream text is kept in an answer.
 */
export function createReviewerSessionHttp(authorization: string, seams: ReviewerClientSeams): ReviewerSessionHttp {
  const now = seams.nowMs ?? Date.now;
  const send = async <T>(
    method: ReviewerWireInit["method"], path: string, body: unknown, cap: number, signal: AbortSignal,
    expected: number, accept: (json: unknown, bytes: number) => T | undefined, sessionID?: string,
  ): Promise<SessionAnswer<T>> => {
    let bytes: Uint8Array | undefined;
    if (body !== undefined) {
      bytes = new TextEncoder().encode(JSON.stringify(body));
      if (bytes.byteLength > PROMPT_BODY_MAX_BYTES) return { kind: "invalid", why: "unsent" }; // UTF-8 bytes after escaping; never sent
    }
    const readBody = (st: number): boolean => st === expected || (st === 404 && sessionID !== undefined);
    const answer = await wireRequest(`${REVIEWER_ORIGIN}${path}`, method, bytes, authorization, now() + SESSION_CALL_CEILING_MS, cap, seams, signal, readBody);
    if (!answer.ok) return answer.cause === "stream-overflow" ? { kind: "invalid", why: "overflow" } : { kind: "failed" }; // overflow only on a read status
    const { status } = answer.value;
    if (status === 401 || status === 403) return { kind: "auth" };
    let json: unknown = null;
    let parsed = true;
    if (answer.value.bytes.byteLength > 0) {
      const text = decodeStrict(answer.value.bytes);
      if (text === null) parsed = false;
      else { try { json = JSON.parse(text); } catch { parsed = false; } }
    }
    if (parsed && sessionID !== undefined && isSessionNotFound(status, json, sessionID, true)) return { kind: "absent" };
    if (status !== expected) return { kind: "failed" };
    if (!parsed) return { kind: "invalid", why: "decode" };
    const value = accept(json, answer.value.bytes.byteLength);
    return value === undefined ? { kind: "invalid", why: "shape" } : { kind: "ok", value };
  };
  const dataItem = (json: unknown): ReviewerSessionItem | undefined => (isObject(json) && exactKeys(json, ["data"]) ? parseSessionItem(json.data) : undefined);
  const empty = (json: unknown, n: number): null | undefined => (n === 0 && json === null ? null : undefined);
  const sid = (id: string): string => { if (!SESSION_ID_PATTERN.test(id)) throw new TypeError("bad session id"); return id; };
  return {
    listPage: (cursor, signal) => send("GET", `/api/session${cursor === null ? "" : `?cursor=${cursor}`}`, undefined, MESSAGE_BODY_MAX_BYTES, signal, 200, (j) => parseSessionPage(j)),
    get: (id, signal) => send("GET", `/api/session/${sid(id)}`, undefined, SESSION_BODY_MAX_BYTES, signal, 200, dataItem, id),
    active: (signal) => send("GET", "/api/session/active", undefined, SESSION_BODY_MAX_BYTES, signal, 200, (j) => parseActiveSessions(j)),
    interrupt: (id, signal) => send("POST", `/api/session/${sid(id)}/interrupt?resume=false`, undefined, SESSION_BODY_MAX_BYTES, signal, 200, (j) => parseInterrupt(j), id),
    remove: (id, signal) => send("DELETE", `/api/session/${sid(id)}`, undefined, SESSION_BODY_MAX_BYTES, signal, 204, empty, id),
    create: (body, signal) => send("POST", "/api/session", body, SESSION_BODY_MAX_BYTES, signal, 200, dataItem),
    // 200 means queued; a 204 or any other status is not success (spec r9 :453).
    prompt: (id, text, signal) => send("POST", `/api/session/${sid(id)}/prompt`, { text }, PROMPT_ACK_MAX_BYTES, signal, 200, (j) => parsePromptAck(j), id),
    // The pinned wait blocks while the session runs and answers 204 when it is idle: a wake-up hint only.
    wait: (id, signal) => send("POST", `/api/experimental/session/${sid(id)}/wait`, undefined, SESSION_BODY_MAX_BYTES, signal, 204, empty, id),
    messages: (id, limit, cursor, signal, maxBytes = MESSAGE_BODY_MAX_BYTES) => {
      if (!Number.isInteger(limit) || limit < 1 || limit > MESSAGE_PAGE_LIMIT) throw new TypeError("bad message limit");
      if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new TypeError("bad byte cap");
      return send("GET", `/api/session/${sid(id)}/message?limit=${limit}${cursor === null ? "" : `&cursor=${cursor}`}`, undefined, Math.min(MESSAGE_BODY_MAX_BYTES, maxBytes), signal, 200,
        (j, n) => { const p = parseMessagePage(j); return p === undefined ? undefined : { ...p, bytes: n }; }, id);
    },
  };
}
