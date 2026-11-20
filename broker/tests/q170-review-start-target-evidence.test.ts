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
 * The child registers a schema double implementing exactly the chain the
 * reviewStart spec uses (string/number/boolean/enum/unknown/array with
 * min/max/regex/int/positive/refine/optional and safeParse).
 *
 * The wire half is a plain in-process import: broker validation has no zod.
 *
 * Case (a) executes the REAL `host_review_start` body through both adapters
 * (V1 plugin registration and the V2 `adaptToolSpec` mapping) in a second fresh
 * child, against a recording unix socket this file listens on. The assertion is
 * made against the request bytes the real broker client put on the wire, not
 * against an object rebuilt from the schema. `broker-client.ts` is never
 * mocked (Bun module mocks leak across test files, CLAUDE.md "Things that
 * bite"); the child selects the recording socket through `BROKER_SOCKET`, so
 * its memoized client is created fresh inside the child.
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
}

const PROBE_SOURCE = [
  "import { mock } from 'bun:test';",
  "",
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
  "const z = {",
  "  string: () => new SchemaDouble('string'),",
  "  number: () => new SchemaDouble('number'),",
  "  boolean: () => new SchemaDouble('boolean'),",
  "  enum: (values) => new SchemaDouble('enum', [], false, values),",
  "  unknown: () => new SchemaDouble('unknown'),",
  "  array: (element) => new SchemaDouble('array', [], false, [], element),",
  "};",
  "mock.module('zod', () => ({ z: z }));",
  "",
  "const { reviewCaptureToolSpecs } = await import('./opencode/plugins/lib/tool-specs-review-capture.ts');",
  "const spec = reviewCaptureToolSpecs.host_review_start;",
  "const evidence = spec.args.targetEvidence;",
  "const hasEvidence = evidence !== undefined && evidence instanceof SchemaDouble;",
  "const valid = hasEvidence ? evidence.safeParse('provider-issued-token') : { success: false, data: undefined };",
  "const loosened = new SchemaDouble('string').optional();",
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
 */
const RECORD_SOURCE = [
  "import { mock } from 'bun:test';",
  "",
  "// Doubles only zod and the OpenCode tool() wrapper. broker-client.ts is NOT",
  "// mocked (Bun module mocks leak across test files, CLAUDE.md 'Things that",
  "// bite'); the child reaches the recording socket through the real client.",
  "const schema = new Proxy({}, { get: () => () => schema });",
  "mock.module('zod', () => ({ z: new Proxy({}, { get: () => () => schema }) }));",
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
  "// provider value never reaches the tool body. Reproduce that gate from the",
  "// REAL spec.args (the schema itself is not needed to observe the forwarding).",
  "const declared = Object.keys(spec.args);",
  "const dropped = Object.keys(granted).filter((key) => declared.indexOf(key) === -1);",
  "const input = Object.fromEntries(Object.entries(granted).filter(([key]) => declared.indexOf(key) !== -1));",
  "",
  "const v1 = sandboxToolsPlugin().tool.host_review_start;",
  "const v1Asked = [];",
  "const v1Result = await v1.execute({ ...input }, {",
  "  sessionID: 'ses-q170-v1',",
  "  agent: 'pm-odd',",
  "  directory: '/work/project',",
  "  ask: async (request) => { v1Asked.push(request); },",
  "});",
  "",
  "const permissions = [];",
  "const v2 = adaptToolSpec('host_review_start', spec, {",
  "  toInputSchema: (args) => ({ keys: Object.keys(args) }),",
  "  bindSessionAgent: async () => {},",
  "  assertPermission: async (request) => { permissions.push(request); },",
  "  sessionDirectory: async () => '/work/project',",
  "});",
  "await v2.execute({ ...input }, { sessionID: 'ses-q170-v2', agent: 'pm-odd' });",
  "",
  "console.log(JSON.stringify({",
  "  dropped: dropped,",
  "  v1Asked: v1Asked.length,",
  "  v1Permission: v1Asked.length > 0 ? v1Asked[0].permission : null,",
  "  v1ResultType: typeof v1Result,",
  "  v2Action: permissions.length > 0 ? permissions[0].action : null,",
  "  v2SessionID: permissions.length > 0 ? permissions[0].sessionID : null,",
  "  v2Agent: permissions.length > 0 ? permissions[0].agent : null,",
  "}));",
  "// Close the real client so the event loop drains; importing tool-runtime returns",
  "// the same memoized client this child already used.",
  "const { client } = await import('./opencode/plugins/lib/tool-runtime.ts');",
  "(await client()).close();",
].join("\n");

interface RecordFacts {
  readonly dropped: readonly string[];
  readonly v1Asked: number;
  readonly v1Permission: string | null;
  readonly v1ResultType: string;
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

interface RecordedRun {
  readonly requests: readonly WireRequest[];
  readonly facts: RecordFacts;
}

/** Run both adapters against a unix socket that records each NDJSON request. */
async function recordReviewStart(): Promise<RecordedRun> {
  const socketPath = join(tmpdir(), `q170-review-start-${randomUUID()}.sock`);
  const requests: WireRequest[] = [];
  const buffers = new WeakMap<object, Buffer>();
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
          sock.write(
            `${JSON.stringify({ version: 1, id: request.id, ok: true, result: { accepted: request.operation } })}\n`,
          );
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
    return { requests, facts: JSON.parse(line) as RecordFacts };
  } finally {
    child?.kill();
    server.stop(true);
    await unlink(socketPath).catch(() => {});
  }
}

const facts = await probe();

test("(a) the real host_review_start sends the granted set, targetEvidence included, on the reviewStart request", async () => {
  const run = await recordReviewStart();
  const expected = { projectDir: "/work/project", ...GRANTED_SET };
  if (process.env.Q170_RECORD_DUMP === "1") {
    console.log("recorded reviewStart requests:", JSON.stringify(run.requests));
  }
  // The schema declares every provider-granted key, so the host forwards all of them.
  expect(run.requests).toHaveLength(2);
  const bySession = new Map(run.requests.map((request) => [request.sessionID, request]));
  const v1 = bySession.get("ses-q170-v1");
  const v2 = bySession.get("ses-q170-v2");
  if (!v1 || !v2) throw new Error(`missing wire request for a session: ${JSON.stringify(run.requests)}`);
  for (const request of [v1, v2]) {
    expect(request.operation).toBe("reviewStart");
    expect(request.agent).toBe("pm-odd");
    // Full outgoing payload: no granted key dropped, none added.
    expect(request.payload).toEqual(expected);
    expect(Object.keys(request.payload).sort()).toEqual(Object.keys(expected).sort());
    // The token is byte-identical to the provider-issued value.
    expect(request.payload.targetEvidence).toBe(GRANTED_SET.targetEvidence);
  }
  expect(run.facts.dropped).toEqual([]);
  // The schema still declares the token (test b covers its constraints).
  expect(facts.hasEvidence).toBe(true);
  // Both adapters actually ran the shared body's approval step.
  expect(run.facts.v1Asked).toBe(1);
  expect(run.facts.v1Permission).toBe("host_review_start");
  expect(run.facts.v1ResultType).toBe("string");
  expect(run.facts.v2Action).toBe("host_review_start");
  expect(run.facts.v2SessionID).toBe("ses-q170-v2");
  expect(run.facts.v2Agent).toBe("pm-odd");
  // Wire allowlist still admits exactly this payload shape.
  expect(() => assertPayloadKeys("reviewStart", expected)).not.toThrow();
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

afterAll(() => mock.restore());
