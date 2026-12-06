/**
 * reviewer-server-client.ts — Q178 S3a-1 pure core of the main-side reviewer client.
 *
 * NOT INSTALLED and has NO production caller. This is staged source for the owner to
 * review and install by hand; nothing here wires a plugin, a launcher or a service.
 *
 * This module performs bounded at-use filesystem reads only: chain inspection, a
 * no-follow non-blocking open, fstat, a bounded read and close. It opens NO socket
 * and makes NO network request in this slice. The HTTP wire and the two probes are
 * S3a-3; the gated attestation path is absent here.
 *
 * It must never import the isolation-policy leaf or the server-isolation entry module:
 * install-user-files-v2:1247-1253 refuses those two files in the main inventory (r9 :409-410).
 */
import { createHash, createHmac } from "node:crypto";
import { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } from "node:constants";
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** The KDF label and separator are byte-exact with the bootstrap's q178_basic_password_v1. */
const BASIC_KDF_LABEL = "q178-reviewer-basic/v1";
const KDF_SEPARATOR = "\x00";

const RESERVED_MAP_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];
const RECORD_TOP_LEVEL_KEYS: readonly string[] = [
  "agents", "configSha256", "deniedBuiltins", "manifestSha256", "opencodeVersion", "plugins", "schemaVersion", "startID",
];
const AGENT_BINDING_KEYS: readonly string[] = ["id", "promptSha256", "providerID", "variant"];
const RECORD_MAX_BYTES = 65536;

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
  | "anonymous-accepted" | "anonymous-other" | "transport"
  | "authenticated-401" | "authenticated-403" | "version-mismatch"
  | "redirect-refused" | "deadline" | "stream-overflow";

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
}

export function validateAnchorBytes(bytes: Uint8Array, expectedManifestSha256: string): ReviewerClientOutcome<AnchorContract> {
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
  return {
    ok: true,
    value: {
      manifestSha256: expectedManifestSha256,
      opencodeVersion: binary.version,
      configSha256: parsed.configSha256,
      plugins: plugins.value,
      agents: agents.value,
      deniedBuiltins: denied.value,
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

const ANCHOR_RELATIVE = ".q178-reviewer-manifest-v1.anchor";
const RECORD_RELATIVE = "readiness/ready.json";
const SEED_RELATIVE = "secrets/server-password";
const READ_MAX_BYTES = 65536;
const SEED_BYTES = 32;

/** This slice has no wire. A fetching default would be a lie, so the default seam refuses. */
const refuseWire = (): never => {
  throw new Error("S3a-2 has no HTTP wire");
};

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
  fetchImpl?: () => unknown;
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
    fetchImpl: overrides.fetchImpl ?? refuseWire,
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

/** One start instant, sampled before any read. Anchor and record validate first; only then is the seed opened. */
export function readReadinessAtUse(
  anchorRoot: string,
  reviewerRoot: string,
  expectedManifestSha256: string,
  seams: ReviewerClientSeams,
): ReviewerClientOutcome<AcceptedReadiness> {
  const readAtMs = (seams.nowMs ?? Date.now)();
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
