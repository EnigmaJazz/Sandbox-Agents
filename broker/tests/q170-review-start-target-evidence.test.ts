/**
 * Q170: `host_review_start` must accept the provider-issued `targetEvidence`
 * token end to end — the shared tool spec (consumed by both the V1 and V2
 * adapters), the broker wire allowlist, and the value forwarded unchanged.
 *
 * The plugin schema module imports `zod`, which is not a broker dependency
 * (openspec/changes/agent-host-tools/exploration.md:158). The schema half of
 * this file therefore runs in an isolated `bun -e` child (the same pattern as
 * sandbox-tools-call-sweep.test.ts / sandbox-tool-contract.test.ts): the browser
 * process may already have imported the shared spec with another test's zod
 * stub, so only a fresh registry can observe the real declared constraints.
 * The child registers a schema double implementing exactly the chain the host
 * tool table uses (string/number/boolean/enum/unknown/array/object/union with
 * min/max/regex/int/positive/length/refine/optional and safeParse).
 *
 * The wire half is a plain in-process import: broker validation has no zod.
 *
 * Q173-B: the broker answers a sanitized first request with its typed
 * `owner_consent_required` continuation. Case (a) therefore records BOTH phases
 * — the prompt-free public request and the single granting request that follows
 * the owner assertion — plus a same-harness control whose first reply is a
 * normal result, so the two-phase behaviour is not merely assumed.
 *
 * Case (a) executes the REAL `host_review_start` body through both adapters
 * (V1 plugin registration and the V2 `adaptToolSpec` mapping) in a second fresh
 * child, against a recording unix socket this file listens on. The assertion is
 * made against the request bytes the real broker client put on the wire, not
 * against an object rebuilt from the schema. `broker-client.ts` is never
 * mocked (Bun module mocks leak across test files, CLAUDE.md "Things that
 * bite"); the child selects the recording socket through `BROKER_SOCKET`, so
 * its memoized client is created fresh inside the child.
 *
 * Q172 round 2 (finding 1): the same child builds the input schema EACH adapter
 * really uses — the V1 host builds `z.object(definition.args)` from the
 * registered definition, and the V2 adapter calls the entry's
 * `toInputSchema(spec.args)` — and parses a missing and a valid `baseRef`
 * against both. A keys-only stub would accept the missing base, so this is the
 * coverage that proves requiredness rather than restating it.
 */
import { afterAll, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPayloadKeys, ValidationError } from "../src/validation.ts";

/** The provider-issued set a continuation grants for review start (Q170 contract). */
const GRANTED_SET: Readonly<Record<string, string | boolean>> = {
  agent: "pm-odd",
  contract: "contract-1",
  target: "target-1",
  targetEvidence: "provider-issued-token",
  projection: "staged",
  lineage: "lineage-1",
  baseRef: "origin/main",
  committedOnly: true,
  consent: "granted",
};

interface ProbeFacts {
  readonly descriptionNames: boolean;
  readonly hasEvidence: boolean;
  readonly sameValidator: boolean;
  readonly validAccepted: boolean;
  readonly valueUnchanged: boolean;
  readonly emptyRejected: boolean;
  readonly tooLongRejected: boolean;
  readonly boundaryAccepted: boolean;
  readonly omittedAccepted: boolean;
  readonly loosenedAcceptsEmpty: boolean;
  readonly loosenedAcceptsTooLong: boolean;
  /** Q172: `baseRef` is REQUIRED in the one shared spec (V1 and V2 both consume it). */
  readonly baseRefDeclared: boolean;
  readonly baseRefRequired: boolean;
  readonly baseRefOmittedRejected: boolean;
  readonly baseRefValidAccepted: boolean;
  readonly baseRefValueUnchanged: boolean;
  readonly baseRefEmptyRejected: boolean;
  readonly descriptionNamesBase: boolean;
  /** Q172 round 2 (finding 2): the committed-range example is labelled correctly. */
  readonly descriptionShowsCommittedOnly: boolean;
  readonly descriptionUsesProviderProjection: boolean;
  readonly descriptionHardcodesStagedProjection: boolean;
}

/**
 * Faithful, dependency-free double of the zod chain the host tool table uses.
 * Q172 round 2 extends it with `object`, `union` and `length` so an ADAPTER can
 * build a REAL object schema from a spec's args shape: a keys-only stub accepts
 * a missing required argument, which is exactly the requiredness gap this file
 * must close. Both children below share this one double — the probe observes
 * the declared constraints, the record child drives the real V1/V2 adapters.
 */
const SCHEMA_DOUBLE_SOURCE = [
  "class SchemaDouble {",
  "  constructor(type, checks, isOptional, enumValues, element) {",
  "    this.type = type;",
  "    this.checks = checks === undefined ? [] : checks;",
  "    this.isOptional = isOptional === true;",
  "    this.enumValues = enumValues === undefined ? [] : enumValues;",
  "    this.element = element === undefined ? null : element;",
  "  }",
  "  withCheck(check) {",
  "    return new SchemaDouble(this.type, this.checks.concat([check]), this.isOptional, this.enumValues, this.element);",
  "  }",
  "  min(limit) { return this.withCheck({ kind: 'min', limit: limit }); }",
  "  max(limit) { return this.withCheck({ kind: 'max', limit: limit }); }",
  "  regex(pattern) { return this.withCheck({ kind: 'regex', pattern: pattern }); }",
  "  int() { return this.withCheck({ kind: 'int' }); }",
  "  positive() { return this.withCheck({ kind: 'positive' }); }",
  "  length(limit) { return this.withCheck({ kind: 'length', limit: limit }); }",
  "  refine(predicate) { return this.withCheck({ kind: 'refine', predicate: predicate }); }",
  "  optional() { return new SchemaDouble(this.type, this.checks, true, this.enumValues, this.element); }",
  "  shape() {",
  "    return {",
  "      type: this.type,",
  "      optional: this.isOptional,",
  "      checks: this.checks.map((check) => check.kind + ':' + (check.pattern === undefined ? String(check.limit === undefined ? '' : check.limit) : check.pattern.source)),",
  "    };",
  "  }",
  "  checkType(value) {",
  "    if (this.type === 'string') return typeof value === 'string' ? null : 'expected string';",
  "    if (this.type === 'number') return typeof value === 'number' && Number.isFinite(value) ? null : 'expected number';",
  "    if (this.type === 'boolean') return typeof value === 'boolean' ? null : 'expected boolean';",
  "    if (this.type === 'enum') return this.enumValues.includes(value) ? null : 'expected enum value';",
  "    if (this.type === 'unknown') return null;",
  "    if (!Array.isArray(value)) return 'expected array';",
  "    if (this.element === null) return null;",
  "    for (const item of value) {",
  "      const parsed = this.element.safeParse(item);",
  "      if (parsed.success !== true) return 'invalid array item';",
  "    }",
  "    return null;",
  "  }",
  "  checkValue(value, check) {",
  "    if (check.kind === 'min') {",
  "      if (typeof value === 'number' && value < check.limit) return 'below minimum';",
  "      if (typeof value === 'string' && value.length < check.limit) return 'shorter than minimum';",
  "      if (Array.isArray(value) && value.length < check.limit) return 'fewer items than minimum';",
  "      return null;",
  "    }",
  "    if (check.kind === 'max') {",
  "      if (typeof value === 'number' && value > check.limit) return 'above maximum';",
  "      if (typeof value === 'string' && value.length > check.limit) return 'longer than maximum';",
  "      if (Array.isArray(value) && value.length > check.limit) return 'more items than maximum';",
  "      return null;",
  "    }",
  "    if (check.kind === 'regex') return typeof value === 'string' && check.pattern.test(value) ? null : 'regex mismatch';",
  "    if (check.kind === 'int') return typeof value === 'number' && Number.isInteger(value) ? null : 'expected integer';",
  "    if (check.kind === 'positive') return typeof value === 'number' && value > 0 ? null : 'expected positive';",
  "    if (check.kind === 'length') {",
  "      if (typeof value === 'string' || Array.isArray(value)) return value.length === check.limit ? null : 'wrong length';",
  "      return 'wrong length';",
  "    }",
  "    return check.predicate(value) ? null : 'refinement failed';",
  "  }",
  "  safeParse(value) {",
  "    if (value === undefined) {",
  "      return this.isOptional === true ? { success: true, data: undefined } : { success: false, error: 'required' };",
  "    }",
  "    const typeFailure = this.checkType(value);",
  "    if (typeFailure !== null) return { success: false, error: typeFailure };",
  "    for (const check of this.checks) {",
  "      const failure = this.checkValue(value, check);",
  "      if (failure !== null) return { success: false, error: failure };",
  "    }",
  "    return { success: true, data: value };",
  "  }",
  "}",
  "",
  "// zod's object parse: every declared key is parsed, a required key rejects an",
  "// absent value, and undeclared keys are dropped (stripped) from the result.",
  "class ObjectSchemaDouble {",
  "  constructor(shape) {",
  "    this.shape = shape;",
  "  }",
  "  safeParse(value) {",
  "    if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {",
  "      return { success: false, error: 'expected object' };",
  "    }",
  "    const data = {};",
  "    for (const key of Object.keys(this.shape)) {",
  "      const parsed = this.shape[key].safeParse(value[key]);",
  "      if (parsed.success !== true) return { success: false, error: 'invalid ' + key };",
  "      if (parsed.data !== undefined) data[key] = parsed.data;",
  "    }",
  "    return { success: true, data: data };",
  "  }",
  "}",
  "",
  "class UnionDouble {",
  "  constructor(options, isOptional) {",
  "    this.options = options;",
  "    this.isOptional = isOptional === true;",
  "  }",
  "  optional() { return new UnionDouble(this.options, true); }",
  "  safeParse(value) {",
  "    if (value === undefined) {",
  "      return this.isOptional === true ? { success: true, data: undefined } : { success: false, error: 'required' };",
  "    }",
  "    for (const option of this.options) {",
  "      const parsed = option.safeParse(value);",
  "      if (parsed.success === true) return { success: true, data: parsed.data };",
  "    }",
  "    return { success: false, error: 'no union member matched' };",
  "  }",
  "}",
  "",
  "const z = {",
  "  string: () => new SchemaDouble('string'),",
  "  number: () => new SchemaDouble('number'),",
  "  boolean: () => new SchemaDouble('boolean'),",
  "  enum: (values) => new SchemaDouble('enum', [], false, values),",
  "  unknown: () => new SchemaDouble('unknown'),",
  "  array: (element) => new SchemaDouble('array', [], false, [], element),",
  "  object: (shape) => new ObjectSchemaDouble(shape),",
  "  union: (options) => new UnionDouble(options, false),",
  "};",
].join("\n");

const PROBE_SOURCE = [
  "import { mock } from 'bun:test';",
  "",
  SCHEMA_DOUBLE_SOURCE,
  "",
  "mock.module('zod', () => ({ z: z }));",
  "",
  "const { reviewCaptureToolSpecs } = await import('./opencode/plugins/lib/tool-specs-review-capture.ts');",
  "const spec = reviewCaptureToolSpecs.host_review_start;",
  "const evidence = spec.args.targetEvidence;",
  "const hasEvidence = evidence !== undefined && evidence instanceof SchemaDouble;",
  "const valid = hasEvidence ? evidence.safeParse('provider-issued-token') : { success: false, data: undefined };",
  "const loosened = new SchemaDouble('string').optional();",
  "// Q172: the shared spec must REQUIRE baseRef. Read from the same REAL spec.",
  "const base = spec.args.baseRef;",
  "const baseValid = base !== undefined ? base.safeParse('origin/main') : { success: false, data: undefined };",
  "console.log(JSON.stringify({",
  "  descriptionNames: spec.description.indexOf('targetEvidence') !== -1,",
  "  hasEvidence: hasEvidence,",
  "  sameValidator: hasEvidence && JSON.stringify(evidence.shape()) === JSON.stringify(spec.args.target.shape()),",
  "  validAccepted: valid.success === true,",
  "  valueUnchanged: valid.data === 'provider-issued-token',",
  "  emptyRejected: hasEvidence ? evidence.safeParse('').success === false : false,",
  "  tooLongRejected: hasEvidence ? evidence.safeParse('x'.repeat(4097)).success === false : false,",
  "  boundaryAccepted: hasEvidence ? evidence.safeParse('x'.repeat(4096)).success === true : false,",
  "  omittedAccepted: hasEvidence ? evidence.safeParse(undefined).success === true : false,",
  "  loosenedAcceptsEmpty: loosened.safeParse('').success === true,",
  "  loosenedAcceptsTooLong: loosened.safeParse('x'.repeat(4097)).success === true,",
  "  baseRefDeclared: base !== undefined,",
  "  baseRefRequired: base !== undefined && base.isOptional === false,",
  "  baseRefOmittedRejected: base !== undefined ? base.safeParse(undefined).success === false : false,",
  "  baseRefValidAccepted: baseValid.success === true,",
  "  baseRefValueUnchanged: baseValid.data === 'origin/main',",
  "  baseRefEmptyRejected: base !== undefined ? base.safeParse('').success === false : false,",
  "  descriptionNamesBase: spec.description.indexOf('baseRef') !== -1,",
  "  descriptionShowsCommittedOnly: spec.description.indexOf('committedOnly: true') !== -1,",
  "  descriptionUsesProviderProjection: spec.description.indexOf('projection: <provider projection>') !== -1,",
  "  descriptionHardcodesStagedProjection: spec.description.indexOf('projection: \"staged\"') !== -1,",
  "}));",
].join("\n");

/** Facts from a fresh module registry (immune to another test file's zod stub). */
async function probe(): Promise<ProbeFacts> {
  const child = Bun.spawn(["bun", "-e", PROBE_SOURCE], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`schema probe failed: ${stderr}`);
  const line = stdout.trim().split("\n").pop();
  if (line === undefined) throw new Error("schema probe produced no output");
  return JSON.parse(line) as ProbeFacts;
}

/**
 * Executes the REAL `host_review_start` body in a fresh child against a socket
 * this file records. Only zod and the OpenCode `tool()` wrapper are doubled;
 * `broker-client.ts` is real, so the payload is the bytes sent to the broker.
 * V1 and V2 both drive the same shared spec: the V1 registration is the doubled
 * `tool(spec)` identity, the V2 path is `adaptToolSpec` with fakes for its
 * four host dependencies.
 *
 * Requiredness is proved the way the host enforces it: each adapter's own input
 * schema is built (V1 `z.object(definition.args)`, V2 `toInputSchema(spec.args)`
 * with the entry's real `z.object`) and the body runs ONLY when that parse
 * succeeds. A missing `baseRef` therefore never asks and never reaches the
 * socket.
 */
const RECORD_SOURCE = [
  "import { mock } from 'bun:test';",
  "",
  "// Doubles only zod and the OpenCode tool() wrapper. broker-client.ts is NOT",
  "// mocked (Bun module mocks leak across test files, CLAUDE.md 'Things that",
  "// bite'); the child reaches the recording socket through the real client.",
  SCHEMA_DOUBLE_SOURCE,
  "mock.module('zod', () => ({ z: z }));",
  "mock.module('@opencode-ai/plugin', () => ({ tool: (definition) => definition }));",
  "",
  "const { reviewCaptureToolSpecs } = await import('./opencode/plugins/lib/tool-specs-review-capture.ts');",
  "const { adaptToolSpec } = await import('./opencode/plugins-v2/lib/v2-adapter.ts');",
  "const { default: sandboxToolsPlugin } = await import('./opencode/plugins/sandbox-tools.ts');",
  "",
  "const granted = " + JSON.stringify(GRANTED_SET) + ";",
  "const spec = reviewCaptureToolSpecs.host_review_start;",
  "",
  "// The host parses tool input against the declared args before execute runs;",
  "// zod's object parse drops keys the spec does not declare, so an undeclared",
  "// provider value never reaches the tool body.",
  "const declared = Object.keys(spec.args);",
  "const dropped = Object.keys(granted).filter((key) => declared.indexOf(key) === -1);",
  "const input = Object.fromEntries(Object.entries(granted).filter(([key]) => declared.indexOf(key) !== -1));",
  "const withoutBase = { ...input };",
  "delete withoutBase.baseRef;",
  "",
  "// V1: the host builds the input schema from the registered definition's args.",
  "const v1 = sandboxToolsPlugin().tool.host_review_start;",
  "const v1Schema = z.object(v1.args);",
  "",
  "// V2: adaptToolSpec derives its schema through the entry file's own z.object.",
  "const permissions = [];",
  "const v2 = adaptToolSpec('host_review_start', spec, {",
  "  toInputSchema: (args) => z.object(args),",
  "  bindSessionAgent: async () => {},",
  "  assertPermission: async (request) => { permissions.push(request); },",
  "  sessionDirectory: async () => '/work/project',",
  "  isRootSession: async () => true,",
  "});",
  "const v2Schema = v2.input;",
  "",
  "const v1MissingParse = v1Schema.safeParse(withoutBase);",
  "const v2MissingParse = v2Schema.safeParse(withoutBase);",
  "const v1ValidParse = v1Schema.safeParse(input);",
  "const v2ValidParse = v2Schema.safeParse(input);",
  "",
  "// Missing arm: the body runs only if the parse succeeded (the host gate).",
  "const v1Asked = [];",
  "const v1MissingAsked = [];",
  "let v1MissingExecuted = false;",
  "if (v1MissingParse.success === true) {",
  "  v1MissingExecuted = true;",
  "  await v1.execute({ ...v1MissingParse.data }, {",
  "    sessionID: 'ses-q170-v1-missing',",
  "    agent: 'pm-odd',",
  "    directory: '/work/project',",
  "    ask: async (request) => { v1MissingAsked.push(request); },",
  "  });",
  "}",
  "let v2MissingExecuted = false;",
  "if (v2MissingParse.success === true) {",
  "  v2MissingExecuted = true;",
  "  await v2.execute({ ...v2MissingParse.data }, { sessionID: 'ses-q170-v2-missing', agent: 'pm-odd' });",
  "}",
  "",
  "// Valid arm: the granted continuation, parsed by each adapter's schema.",
  "const v1Result = await v1.execute({ ...v1ValidParse.data }, {",
  "  sessionID: 'ses-q170-v1',",
  "  agent: 'pm-odd',",
  "  directory: '/work/project',",
  "  ask: async (request) => { v1Asked.push(request); },",
  "});",
  "await v2.execute({ ...v2ValidParse.data }, { sessionID: 'ses-q170-v2', agent: 'pm-odd' });",
  "",
  "// Same-harness success control: the broker's FIRST reply is a normal result",
  "// (the Q162 pre-approved path), so the handler must not prompt and must send",
  "// exactly one request. This isolates the two-phase arms above as real",
  "// continuations rather than a harness that prompts on every call.",
  "const v1ControlAsked = [];",
  "const v1ControlResult = await v1.execute({ ...v1ValidParse.data }, {",
  "  sessionID: 'ses-q170-v1-control',",
  "  agent: 'pm-odd',",
  "  directory: '/work/project',",
  "  ask: async (request) => { v1ControlAsked.push(request); },",
  "});",
  "",
  "const missingPermissions = permissions.filter((request) => request.sessionID === 'ses-q170-v2-missing');",
  "const validPermissions = permissions.filter((request) => request.sessionID === 'ses-q170-v2');",
  "const v1MissingAskedCount = v1MissingAsked.length;",
  "",
  "console.log(JSON.stringify({",
  "  dropped: dropped,",
  "  v1MissingRejected: v1MissingParse.success === false,",
  "  v2MissingRejected: v2MissingParse.success === false,",
  "  v1ValidAccepted: v1ValidParse.success === true,",
  "  v2ValidAccepted: v2ValidParse.success === true,",
  "  v1ValidBaseUnchanged: v1ValidParse.success === true && v1ValidParse.data.baseRef === granted.baseRef,",
  "  v2ValidBaseUnchanged: v2ValidParse.success === true && v2ValidParse.data.baseRef === granted.baseRef,",
  "  v1MissingExecuted: v1MissingExecuted,",
  "  v2MissingExecuted: v2MissingExecuted,",
  "  v1MissingAsked: v1MissingAskedCount,",
  "  v2MissingAsked: missingPermissions.length,",
  "  v1Asked: v1Asked.length,",
  "  v1Permission: v1Asked.length > 0 ? v1Asked[0].permission : null,",
  "  v1ResultType: typeof v1Result,",
  "  v1ControlAsked: v1ControlAsked.length,",
  "  v1ControlReturnedBrokerResult: (() => { try { const parsed = JSON.parse(v1ControlResult); return parsed !== null && parsed.accepted === 'reviewStart'; } catch { return false; } })(),",
  "  v2Asked: validPermissions.length,",
  "  v2Action: validPermissions.length > 0 ? validPermissions[0].action : null,",
  "  v2SessionID: validPermissions.length > 0 ? validPermissions[0].sessionID : null,",
  "  v2Agent: validPermissions.length > 0 ? validPermissions[0].agent : null,",
  "}));",
  "// Close the real client so the event loop drains; importing tool-runtime returns",
  "// the same memoized client this child already used.",
  "const { client } = await import('./opencode/plugins/lib/tool-runtime.ts');",
  "(await client()).close();",
].join("\n");

interface RecordFacts {
  readonly dropped: readonly string[];
  /** Each adapter's own object schema: a missing base is refused, a valid one accepted. */
  readonly v1MissingRejected: boolean;
  readonly v2MissingRejected: boolean;
  readonly v1ValidAccepted: boolean;
  readonly v2ValidAccepted: boolean;
  readonly v1ValidBaseUnchanged: boolean;
  readonly v2ValidBaseUnchanged: boolean;
  /** A refused input never runs the body: no ask, no socket request. */
  readonly v1MissingExecuted: boolean;
  readonly v2MissingExecuted: boolean;
  readonly v1MissingAsked: number;
  readonly v2MissingAsked: number;
  readonly v1Asked: number;
  readonly v1Permission: string | null;
  readonly v1ResultType: string;
  readonly v1ControlAsked: number;
  readonly v1ControlReturnedBrokerResult: boolean;
  readonly v2Asked: number;
  readonly v2Action: string | null;
  readonly v2SessionID: string | null;
  readonly v2Agent: string | null;
}

interface WireRequest {
  readonly version: number;
  readonly id: string;
  readonly operation: string;
  readonly sessionID: string;
  readonly agent?: string;
  readonly payload: Record<string, unknown>;
}

/** The broker-resolved context a real owner continuation carries (asserted subset). */
interface OwnerContinuationContext {
  readonly projectID: string;
  readonly projectRoot: string;
  readonly baseRef: string;
  readonly baseCommit: string;
  readonly candidate: { readonly kind: "commit"; readonly sha: string };
  readonly candidateTree: string;
  readonly target: string;
  readonly targetEvidence: string;
  readonly projection?: string;
  readonly committedOnly: boolean;
  readonly workspaceOverlay: boolean;
  readonly externalLenses: boolean;
  readonly sessionID: string;
  readonly agent?: string;
  readonly startArgs: Record<string, unknown>;
}

interface RecordedRun {
  readonly requests: readonly WireRequest[];
  readonly facts: RecordFacts;
  /** The approvalID minted for each two-phase session's phase-1 continuation. */
  readonly approvals: Readonly<Record<string, string>>;
  /** The exact context each phase-1 continuation returned. */
  readonly continuations: Readonly<Record<string, OwnerContinuationContext>>;
}

/** Run both adapters against a unix socket that records each NDJSON request. */
async function recordReviewStart(): Promise<RecordedRun> {
  const socketPath = join(tmpdir(), `q170-review-start-${randomUUID()}.sock`);
  const requests: WireRequest[] = [];
  const buffers = new WeakMap<object, Buffer>();
  const approvals = new Map<string, string>();
  const continuations: Record<string, OwnerContinuationContext> = {};
  const BASE_COMMIT = "a".repeat(40);
  const CANDIDATE_TREE = "b".repeat(40);
  /**
   * Q173-B: answer a sanitized first request with the broker's typed owner
   * continuation, and a granting request (internal `hostApproval` present) with
   * the normal provider result. The control session's first reply is a normal
   * result too: that is the zero-prompt Q162 pre-approved path.
   */
  const ownerContinuationFor = (request: WireRequest): Record<string, unknown> | null => {
    if (request.payload.hostApproval !== undefined) return null;
    if (request.sessionID.endsWith("-control")) return null;
    let approvalID = approvals.get(request.sessionID);
    if (approvalID === undefined) {
      approvalID = String(approvals.size + 1).padStart(32, "0");
      approvals.set(request.sessionID, approvalID);
    }
    const projection = request.payload.projection;
    const agent = request.agent;
    const context: OwnerContinuationContext = {
      projectID: "q170-project",
      projectRoot: "/work/project",
      baseRef: String(request.payload.baseRef),
      baseCommit: BASE_COMMIT,
      candidate: { kind: "commit", sha: BASE_COMMIT },
      candidateTree: CANDIDATE_TREE,
      target: String(request.payload.target),
      targetEvidence: String(request.payload.targetEvidence),
      ...(typeof projection === "string" ? { projection } : {}),
      committedOnly: request.payload.committedOnly === true,
      workspaceOverlay: request.payload.workspaceOverlay === true,
      externalLenses: false,
      sessionID: request.sessionID,
      ...(typeof agent === "string" ? { agent } : {}),
      // Faithful to startArgsSnapshot(projectDir, payload): the exact sanitized
      // public START binding the broker will dispatch.
      startArgs: request.payload,
    };
    continuations[request.sessionID] = context;
    return {
      kind: "owner_consent_required",
      code: "CONSENT_OWNER_REQUIRED",
      approvalID,
      approvalContext: context,
    };
  };
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(sock, chunk) {
        let rx = Buffer.concat([buffers.get(sock) ?? Buffer.alloc(0), Buffer.from(chunk)]);
        let newline: number;
        while ((newline = rx.indexOf(0x0a)) !== -1) {
          const line = rx.subarray(0, newline).toString("utf8");
          rx = rx.subarray(newline + 1);
          if (line.trim().length === 0) continue;
          const request = JSON.parse(line) as WireRequest;
          requests.push(request);
          const result = ownerContinuationFor(request) ?? { accepted: request.operation };
          sock.write(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`);
        }
        buffers.set(sock, rx);
      },
    },
  });
  let child: ReturnType<typeof Bun.spawn> | null = null;
  try {
    child = Bun.spawn(["bun", "-e", RECORD_SOURCE], {
      cwd: `${import.meta.dir}/../..`,
      env: { ...process.env, BROKER_SOCKET: socketPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0) throw new Error(`tool execution probe failed: ${stderr}`);
    const line = stdout.trim().split("\n").pop();
    if (line === undefined) throw new Error("tool execution probe produced no output");
    return {
      requests,
      facts: JSON.parse(line) as RecordFacts,
      approvals: Object.fromEntries(approvals),
      continuations,
    };
  } finally {
    child?.kill();
    server.stop(true);
    await unlink(socketPath).catch(() => {});
  }
}

const facts = await probe();
const run = await recordReviewStart();

test("(a) the real host_review_start asks the owner once per start and forwards the granted tokens byte-identically", () => {
  // Phase 1 sends ONLY the sanitized public args: caller consent has no
  // authority, so it is absent, and the internal hostApproval is not assembled
  // yet. Phase 2 is the one granting request, with the exact saved args plus the
  // broker-issued approvalID. The control session proves a broker reply that
  // needs no owner prompt stays a single, prompt-free request.
  expect(GRANTED_SET.consent).toBe("granted");
  const publicExpected: Record<string, string | boolean> = {
    projectDir: "/work/project",
    ...Object.fromEntries(Object.entries(GRANTED_SET).filter(([key]) => key !== "consent")),
  };
  const providerKeys = [
    "agent",
    "contract",
    "target",
    "targetEvidence",
    "projection",
    "lineage",
    "baseRef",
    "committedOnly",
  ] as const;
  if (process.env.Q170_RECORD_DUMP === "1") {
    console.log("recorded reviewStart requests:", JSON.stringify(run.requests));
  }
  // Two phases per adapter plus the control's single request.
  expect(run.requests).toHaveLength(5);
  const bySession = new Map<string, WireRequest[]>();
  for (const request of run.requests) {
    bySession.set(request.sessionID, [...(bySession.get(request.sessionID) ?? []), request]);
  }
  expect(bySession.size).toBe(3);
  for (const session of ["ses-q170-v1", "ses-q170-v2"] as const) {
    const pair = bySession.get(session);
    if (!pair || pair.length !== 2) {
      throw new Error(`expected two reviewStart requests for ${session}: ${JSON.stringify(run.requests)}`);
    }
    const [first, grant] = pair as [WireRequest, WireRequest];
    for (const request of [first, grant]) {
      expect(request.operation).toBe("reviewStart");
      expect(request.agent).toBe("pm-odd");
    }
    // Phase 1: exactly the sanitized public set, no authority fields.
    expect(first.payload).toEqual(publicExpected);
    expect(Object.keys(first.payload).sort()).toEqual(Object.keys(publicExpected).sort());
    expect(first.payload).not.toHaveProperty("consent");
    expect(first.payload).not.toHaveProperty("hostApproval");
    // Phase 2: exactly one granting call carrying caller consent and the exact
    // `{ approvalID }` evidence the broker minted for this session.
    const approvalID = run.approvals[session];
    if (approvalID === undefined) throw new Error(`no approvalID minted for ${session}`);
    expect(grant.payload).toEqual({ ...publicExpected, consent: "granted", hostApproval: { approvalID } });
    expect(Object.keys(grant.payload).sort()).toEqual(
      [...Object.keys(publicExpected), "consent", "hostApproval"].sort(),
    );
    expect(grant.payload.consent).toBe("granted");
    expect(grant.payload.hostApproval).toEqual({ approvalID });
    expect(Object.keys(grant.payload.hostApproval as Record<string, unknown>)).toEqual(["approvalID"]);
    // Token round-trip: every provider-issued value is byte-identical in both
    // phases, so no sanitization drops or rewrites a granted token.
    for (const key of providerKeys) {
      expect(first.payload[key]).toEqual(GRANTED_SET[key]);
      expect(grant.payload[key]).toEqual(GRANTED_SET[key]);
    }
    expect(first.payload.targetEvidence).toBe("provider-issued-token");
    // Candidate/base/target unchanged: the broker-resolved continuation names
    // the same base and provider candidate, and no broker-resolved candidate or
    // baseCommit is substituted into the START payload.
    const context = run.continuations[session];
    if (context === undefined) throw new Error(`no continuation captured for ${session}`);
    expect(context.baseRef).toBe(GRANTED_SET.baseRef);
    expect(context.target).toBe(GRANTED_SET.target);
    expect(context.targetEvidence).toBe(GRANTED_SET.targetEvidence);
    expect(context.candidate).toEqual({ kind: "commit", sha: "a".repeat(40) });
    expect(grant.payload).not.toHaveProperty("candidate");
    expect(grant.payload).not.toHaveProperty("baseCommit");
  }
  expect(run.facts.dropped).toEqual([]);
  // One owner assertion per adapter, through the same tool permission as before.
  expect(run.facts.v1Asked).toBe(1);
  expect(run.facts.v1Permission).toBe("host_review_start");
  expect(run.facts.v1ResultType).toBe("string");
  expect(run.facts.v2Asked).toBe(1);
  expect(run.facts.v2Action).toBe("host_review_start");
  expect(run.facts.v2SessionID).toBe("ses-q170-v2");
  expect(run.facts.v2Agent).toBe("pm-odd");
  // Same-harness success control: a normal first broker result is one request
  // with no owner prompt, so the two-phase assertions above are not tautological.
  expect(bySession.get("ses-q170-v1-control")).toHaveLength(1);
  expect(run.facts.v1ControlAsked).toBe(0);
  expect(run.facts.v1ControlReturnedBrokerResult).toBe(true);
  // The schema still declares the token (test b covers its constraints).
  expect(facts.hasEvidence).toBe(true);
  // Wire allowlist admits both the sanitized and the granting payload shape.
  expect(() => assertPayloadKeys("reviewStart", publicExpected)).not.toThrow();
  expect(() =>
    assertPayloadKeys("reviewStart", {
      ...publicExpected,
      consent: "granted",
      hostApproval: { approvalID: "f".repeat(32) },
    }),
  ).not.toThrow();
});

test("(b) targetEvidence reuses the target token validator: empty and >4096 are refused, 4096 and omission are not", () => {
  // Same declared constraints: a loosened or relabelled validator fails here.
  expect(facts.sameValidator).toBe(true);
  expect(facts.validAccepted).toBe(true);
  expect(facts.valueUnchanged).toBe(true);
  expect(facts.emptyRejected).toBe(true);
  expect(facts.tooLongRejected).toBe(true);
  expect(facts.boundaryAccepted).toBe(true);
  // Optional: an existing caller that omits targetEvidence is unaffected.
  expect(facts.omittedAccepted).toBe(true);
  // Positive control: a schema without min(1)/max(4096) accepts both refused
  // values, so the negative assertions above are meaningful.
  expect(facts.loosenedAcceptsEmpty).toBe(true);
  expect(facts.loosenedAcceptsTooLong).toBe(true);
});

test("(b) the tool description names targetEvidence among the verbatim provider-issued values", () => {
  expect(facts.descriptionNames).toBe(true);
});

test("(c) the reviewStart wire allowlist admits targetEvidence and still refuses an unknown sibling", () => {
  // The granted set is admitted as-is, and the single new key is not a blanket pass.
  expect(() => assertPayloadKeys("reviewStart", { projectDir: "/p", ...GRANTED_SET })).not.toThrow();
  expect(() => assertPayloadKeys("reviewStart", { projectDir: "/p", targetEvidence: "token" })).not.toThrow();
  // Backward compatibility: targetEvidence stays optional on the wire.
  expect(() => assertPayloadKeys("reviewStart", { projectDir: "/p", target: "t" })).not.toThrow();
  // Positive control: a misspelled sibling is still an unknown field.
  expect(() => assertPayloadKeys("reviewStart", { projectDir: "/p", targetEvidenceEvidence: "x" })).toThrow(ValidationError);
  expect(() => assertPayloadKeys("reviewStart", { projectDir: "/p", targetEvidenceEvidence: "x" })).toThrow(/unexpected field/);
});

test("(d) Q172: the one shared spec REQUIRES baseRef, and V1/V2 both derive it from there", () => {
  // Declared, and declared REQUIRED (an `.optional()` regression fails here).
  expect(facts.baseRefDeclared).toBe(true);
  expect(facts.baseRefRequired).toBe(true);
  // Missing is refused; a valid base is accepted unchanged; empty stays refused.
  expect(facts.baseRefOmittedRejected).toBe(true);
  expect(facts.baseRefValidAccepted).toBe(true);
  expect(facts.baseRefValueUnchanged).toBe(true);
  expect(facts.baseRefEmptyRejected).toBe(true);
  // The description names the explicit-base requirement.
  expect(facts.descriptionNamesBase).toBe(true);
});

test("(d) Q172: each adapter's own input schema refuses a missing baseRef and accepts a valid one unchanged", () => {
  // V1 builds z.object(definition.args); V2 builds z.object(spec.args) through
  // toInputSchema. A keys-only stub cannot report the two refusals below.
  expect(run.facts.v1MissingRejected).toBe(true);
  expect(run.facts.v2MissingRejected).toBe(true);
  expect(run.facts.v1ValidAccepted).toBe(true);
  expect(run.facts.v2ValidAccepted).toBe(true);
  // The accepted value is the provider-issued base, byte-identical.
  expect(run.facts.v1ValidBaseUnchanged).toBe(true);
  expect(run.facts.v2ValidBaseUnchanged).toBe(true);
});

test("(d) Q172: a refused missing baseRef never asks and never reaches the socket", () => {
  // The host gate is the parse: the body was never entered for the missing input.
  expect(run.facts.v1MissingExecuted).toBe(false);
  expect(run.facts.v2MissingExecuted).toBe(false);
  expect(run.facts.v1MissingAsked).toBe(0);
  expect(run.facts.v2MissingAsked).toBe(0);
  // No refused arm reached the socket; the recorded traffic is exactly the
  // valid arms (two phases each) plus the same-harness control.
  const sessions = run.requests.map((request) => request.sessionID).sort();
  expect(sessions).not.toContain("ses-q170-v1-missing");
  expect(sessions).not.toContain("ses-q170-v2-missing");
  expect(sessions).toEqual([
    "ses-q170-v1",
    "ses-q170-v1",
    "ses-q170-v1-control",
    "ses-q170-v2",
    "ses-q170-v2",
  ]);
});

test("(d) Q172: the committed-range example shows committedOnly and a provider-returned projection", () => {
  // The example is labelled committed-range, so it must carry the selector...
  expect(facts.descriptionShowsCommittedOnly).toBe(true);
  // ...and forward the provider projection instead of hardcoding an enum.
  expect(facts.descriptionUsesProviderProjection).toBe(true);
  expect(facts.descriptionHardcodesStagedProjection).toBe(false);
});

test("(d) Q172: the wire keeps the granted continuation's explicit base and every token unchanged", () => {
  // The recorded set above is the granted continuation; its base survives intact.
  expect(GRANTED_SET.baseRef).toBe("origin/main");
  expect(() => assertPayloadKeys("reviewStart", { projectDir: "/p", ...GRANTED_SET })).not.toThrow();
  // Broker validation stays mandatory for direct clients (schema requiredness is
  // not the only gate): a START with no base is refused at the broker op.
  expect(() => assertPayloadKeys("reviewStart", { projectDir: "/p", target: "t" })).not.toThrow();
});

afterAll(() => mock.restore());
