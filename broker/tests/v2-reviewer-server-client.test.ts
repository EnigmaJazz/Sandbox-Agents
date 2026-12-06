import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildReadinessRecord, validateReadinessRecord, type ReadinessContract } from "../../opencode/plugins-v2/lib/reviewer-isolation-policy.ts";
import {
  deriveBasicPassword,
  validateAnchorBytes,
  validateRecordBytes,
  type ReviewerClientCause,
} from "../../opencode/plugins-v2/lib/reviewer-server-client.ts";

/**
 * Q178 S3a-1: the PURE core of the main-side reviewer client. Every negative below calls the real function with real
 * bytes; no row asserts a bare constant. The golden producer is the leaf's `buildReadinessRecord` — never a second
 * producer invented here. The anchor is a hand-written object byte-consistent with that record's measured body.
 */
const CLIENT = join(import.meta.dir, "../../opencode/plugins-v2/lib/reviewer-server-client.ts");
const VECTOR = join(import.meta.dir, "fixtures/q178-reviewer-basic-v1.json");

const START = "a".repeat(32);
const CONFIG = "c".repeat(64);
const PROMPT = "d".repeat(64);
const OPENV = "2.3.2";
const PLUGIN_PATHS = ["reviewer-server-isolation.ts", "lib/reviewer-isolation-policy.ts"];
const AGENT_NAMES = [
  "asi-review-readability", "asi-review-refuter", "asi-review-reliability",
  "asi-review-resilience", "asi-review-risk", "asi-review-validator",
];
const BUILTINS = ["build", "compaction", "explore", "general", "plan", "summary", "title"].sort();
const CONTRACT: ReadinessContract = { plugins: PLUGIN_PATHS, agents: AGENT_NAMES, deniedBuiltins: BUILTINS };

const encoder = new TextEncoder();
const bytesOf = (value: unknown): Uint8Array => encoder.encode(JSON.stringify(value));

const agentEntries = (): Record<string, unknown> =>
  Object.fromEntries(AGENT_NAMES.map((name, index) => [name, {
    providerID: `provider-${index}`,
    id: `model-${index}`,
    variant: index === 0 ? "max" : "high",
    promptSha256: PROMPT,
  }]));

const pluginEntries = (): Record<string, string> => ({
  [PLUGIN_PATHS[0]!]: "1".repeat(64),
  [PLUGIN_PATHS[1]!]: "2".repeat(64),
});

function fixture() {
  const body = { configSha256: CONFIG, plugins: pluginEntries(), agents: agentEntries(), deniedBuiltins: BUILTINS };
  const anchorObject = {
    schemaVersion: 1,
    binary: { version: OPENV },
    configSha256: CONFIG,
    plugins: body.plugins,
    agents: body.agents,
    deniedBuiltins: body.deniedBuiltins,
  };
  const anchorBytes = bytesOf(anchorObject);
  const anchorDigest = createHash("sha256").update(anchorBytes).digest("hex");
  const generation = { startID: START, manifestSha256: anchorDigest, opencodeVersion: OPENV };
  const built = buildReadinessRecord(generation, body, CONTRACT);
  if (typeof built === "string") throw new Error(`golden producer refused: ${built}`);
  const anchored = validateAnchorBytes(anchorBytes, anchorDigest);
  if (!anchored.ok) throw new Error(`anchor refused: ${anchored.detail}`);
  return { body, generation, anchorBytes, anchorDigest, built, anchor: anchored.value };
}

describe("Q178 S3a-1 reviewer-server-client pure core", () => {
  test("V1: basic password binds to the recorded wire header in the fixture vector", () => {
    const vector = JSON.parse(readFileSync(VECTOR, "utf8"));
    const seed = Buffer.from(vector.seedHex, "hex");
    expect(seed.length).toBe(32);
    const derived = deriveBasicPassword(seed, vector.startID, vector.manifestSha256);
    expect(derived).toBe(vector.password);
    expect(derived).toBe("704a17edb44470102d409547b27aa597da2b771ac82aed896e9081d74f4dcb69");
    expect(`Basic ${Buffer.from(`opencode:${derived}`, "ascii").toString("base64")}`).toBe(vector.authorization);
    // Typed input refusals, against the real function.
    expect(() => deriveBasicPassword(seed.subarray(1), vector.startID, vector.manifestSha256)).toThrow(TypeError);
    expect(() => deriveBasicPassword(seed, vector.startID.toUpperCase(), vector.manifestSha256)).toThrow(TypeError);
  });

  test("V2: golden producer accepted; leaf-refused single-key mutations are refused", () => {
    const f = fixture();
    expect(validateRecordBytes(bytesOf(f.built), f.anchor).ok).toBe(true);

    const missing: Record<string, unknown> = { ...f.built };
    delete missing.configSha256;
    expect(validateRecordBytes(bytesOf(missing), f.anchor)).toMatchObject({ ok: false, cause: "record-shape" });

    const extra = { ...f.built, extra: 1 };
    expect(validateRecordBytes(bytesOf(extra), f.anchor)).toMatchObject({ ok: false, cause: "record-shape" });

    const wrongWidth = { ...f.built, configSha256: "c".repeat(63) };
    expect(validateRecordBytes(bytesOf(wrongWidth), f.anchor)).toMatchObject({ ok: false, cause: "record-shape" });

    const mutatedAgents: Record<string, unknown> = { ...f.built.agents };
    delete mutatedAgents[AGENT_NAMES[0]!];
    expect(validateRecordBytes(bytesOf({ ...f.built, agents: mutatedAgents }), f.anchor))
      .toMatchObject({ ok: false, cause: "record-measured-mismatch" });
  });

  test("B3: a single extra field inside one agent entry is refused by both validators", () => {
    const f = fixture();
    const original = JSON.stringify(f.built);
    expect(validateRecordBytes(bytesOf(f.built), f.anchor).ok).toBe(true);
    expect(typeof validateReadinessRecord(original, CONTRACT)).toBe("object");

    const first = AGENT_NAMES[0]!;
    const widened = {
      ...f.built,
      agents: { ...f.built.agents, [first]: { ...f.built.agents[first], note: "x" } },
    };
    expect(Object.keys(widened.agents[first]).sort()).toEqual(["id", "note", "promptSha256", "providerID", "variant"]);
    expect(validateRecordBytes(bytesOf(widened), f.anchor)).toMatchObject({ ok: false, cause: "record-shape" });
    expect(typeof validateReadinessRecord(JSON.stringify(widened), CONTRACT)).toBe("string");
  });

  test("S1: a duplicate top-level key refuses record-shape", () => {
    const f = fixture();
    const original = JSON.stringify(f.built);
    const text = original.replace(`"startID":"${START}"`, `"startID":"${START}","startID":"${START}"`);
    expect(text).toContain(`"startID":"${START}","startID":"${START}"`);
    expect(text.length).toBeGreaterThan(original.length);
    expect(validateRecordBytes(encoder.encode(text), f.anchor)).toMatchObject({ ok: false, cause: "record-shape" });
  });

  test("S2: a duplicate key nested in one agent entry refuses record-shape", () => {
    const f = fixture();
    const original = JSON.stringify(f.built);
    expect(original).toContain('"variant":"max"');
    const text = original.replace('"variant":"max"', '"variant":"max","variant":"max"');
    expect(text).toContain('"variant":"max","variant":"max"');
    expect(text.length).toBeGreaterThan(original.length);
    expect(validateRecordBytes(encoder.encode(text), f.anchor)).toMatchObject({ ok: false, cause: "record-shape" });
  });

  test("S3: a nested escaped agent field refuses record-shape while the parsed key set stays intact", () => {
    const f = fixture();
    const original = JSON.stringify(f.built);
    expect(validateRecordBytes(bytesOf(f.built), f.anchor).ok).toBe(true);

    const first = AGENT_NAMES[0]!;
    const text = original.replace(`"providerID":"provider-0"`, `"\\u0070roviderID":"provider-0"`);
    expect(text).not.toBe(original);
    expect(text).toContain(`"\\u0070roviderID":"provider-0"`);
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed.agents[first]).sort()).toEqual(["id", "promptSha256", "providerID", "variant"]);
    expect(parsed.agents[first].providerID).toBe("provider-0");
    expect(validateRecordBytes(encoder.encode(text), f.anchor)).toMatchObject({ ok: false, cause: "record-shape" });
  });

  test("M1: measured value mismatches refuse record-measured-mismatch", () => {
    const f = fixture();
    const firstAgent = AGENT_NAMES[0]!;
    const rows: Array<[string, Record<string, unknown>]> = [
      ["configSha256", { ...f.built, configSha256: "f".repeat(64) }],
      ["plugin digest", { ...f.built, plugins: { ...f.built.plugins, [PLUGIN_PATHS[0]!]: "9".repeat(64) } }],
      ["agent providerID", { ...f.built, agents: { ...f.built.agents, [firstAgent]: { ...f.built.agents[firstAgent], providerID: "another" } } }],
      ["agent variant", { ...f.built, agents: { ...f.built.agents, [firstAgent]: { ...f.built.agents[firstAgent], variant: "low" } } }],
    ];
    for (const [name, record] of rows) {
      expect(`${name}:${JSON.stringify(validateRecordBytes(bytesOf(record), f.anchor))}`).toContain("record-measured-mismatch");
      expect(validateRecordBytes(bytesOf(record), f.anchor)).toMatchObject({ ok: false, cause: "record-measured-mismatch" });
    }
  });

  test("M2: a pre-wire version mismatch refuses record-measured-mismatch", () => {
    const f = fixture();
    const record = { ...f.built, opencodeVersion: "9.9.9-caller" };
    expect(validateRecordBytes(bytesOf(record), f.anchor)).toMatchObject({ ok: false, cause: "record-measured-mismatch" });
  });

  test("A1: a one-byte anchor change with the same shape refuses anchor-hash", () => {
    const f = fixture();
    const original = new TextDecoder().decode(f.anchorBytes);
    const changed = original.replace('"version":"2.3.2"', '"version":"2.3.3"');
    expect(changed).not.toBe(original);
    const changedBytes = encoder.encode(changed);
    expect(changedBytes.length).toBe(f.anchorBytes.length);
    expect(validateAnchorBytes(f.anchorBytes, f.anchorDigest).ok).toBe(true);
    expect(validateAnchorBytes(changedBytes, f.anchorDigest)).toMatchObject({ ok: false, cause: "anchor-hash" });
  });

  test("A2: a record digest differing from sha256(anchorBytes) refuses record-digest", () => {
    const f = fixture();
    const otherDigest = "e".repeat(64);
    const other = buildReadinessRecord(
      { ...f.generation, manifestSha256: otherDigest }, f.body, CONTRACT,
    );
    if (typeof other === "string") throw new Error(`golden producer refused altered digest: ${other}`);
    expect((other as { manifestSha256: string }).manifestSha256).toBe(otherDigest);
    expect(otherDigest).not.toBe(f.anchorDigest);
    expect(validateRecordBytes(bytesOf(other), f.anchor)).toMatchObject({ ok: false, cause: "record-digest" });
  });

  test("D1: the cause union carries readiness and auth causes as distinct members", () => {
    const source = readFileSync(CLIENT, "utf8");
    const match = /export type ReviewerClientCause\s*=\s*([\s\S]*?);/.exec(source);
    expect(match).not.toBeNull();
    const members = Array.from(match![1].matchAll(/"([a-z0-9-]+)"/g)).map((m) => m[1]!);
    const required: ReviewerClientCause[] = [
      "anchor-hash", "anchor-shape", "record-unsafe", "record-bytes", "record-shape", "record-digest",
      "record-measured-mismatch", "seed-unsafe", "record-changed", "record-absent", "anonymous-accepted",
      "anonymous-other", "transport", "authenticated-401", "authenticated-403", "version-mismatch",
      "redirect-refused", "deadline", "stream-overflow",
    ];
    for (const cause of required) expect(`${cause}:${members.includes(cause)}`).toBe(`${cause}:true`);
    const five = ["record-digest", "authenticated-401", "authenticated-403", "transport", "deadline"];
    expect(new Set(five).size).toBe(5);
    for (const cause of five) expect(`${cause}:${members.filter((m) => m === cause).length}`).toBe(`${cause}:1`);

    // Real-byte checks that the readiness causes the union names are actually returned by the real functions.
    const f = fixture();
    expect(validateRecordBytes(bytesOf(f.built), f.anchor).ok).toBe(true);
    expect(validateAnchorBytes(f.anchorBytes.slice(1), f.anchorDigest)).toMatchObject({ ok: false, cause: "anchor-hash" });
    expect(validateRecordBytes(new Uint8Array([0xc3, 0x28]), f.anchor)).toMatchObject({ ok: false, cause: "record-bytes" });
    expect(validateRecordBytes(bytesOf({ ...f.built, extra: 1 }), f.anchor)).toMatchObject({ ok: false, cause: "record-shape" });
  });
});
