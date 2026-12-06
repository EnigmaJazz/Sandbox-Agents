import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReadinessRecord, validateReadinessRecord, type ReadinessContract } from "../../opencode/plugins-v2/lib/reviewer-isolation-policy.ts";
import {
  deriveBasicPassword,
  makeSeams,
  readReadinessAtUse,
  recheckRecordBinding,
  validateAnchorBytes,
  validateRecordBytes,
  type AcceptedReadiness,
  type ReviewerClientCause,
  type ReviewerClientSeams,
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

// ── S3a-2: real temporary directories, real files, real at-use reads ──────────────────────────────────────────
const ROOTS: string[] = [];
afterAll(() => {
  for (const root of ROOTS) rmSync(root, { recursive: true, force: true });
});

const BASIC_VECTOR = JSON.parse(readFileSync(VECTOR, "utf8"));
const SEED32 = Buffer.from(BASIC_VECTOR.seedHex, "hex");

interface World {
  root: string;
  anchorRoot: string;
  f: ReturnType<typeof fixture>;
  anchorBytes: Uint8Array;
  recordBytes: Uint8Array;
  seed: Uint8Array;
}

function makeWorld(over: { record?: Uint8Array | null; seed?: Uint8Array | null } = {}): World {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), "q178-s3a2-"));
  const anchorRoot = mkdtempSync(join(tmpdir(), "q178-s3a2-anchor-"));
  ROOTS.push(root, anchorRoot);
  for (const dir of [root, join(root, "secrets"), join(root, "readiness"), anchorRoot]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const recordBytes = over.record === undefined ? bytesOf(f.built) : (over.record ?? new Uint8Array(0));
  const seed = over.seed === undefined ? SEED32 : (over.seed ?? new Uint8Array(0));
  writeFileSync(join(anchorRoot, ".q178-reviewer-manifest-v1.anchor"), f.anchorBytes, { mode: 0o600 });
  writeFileSync(join(root, "readiness", "ready.json"), recordBytes, { mode: 0o600 });
  writeFileSync(join(root, "secrets", "server-password"), seed, { mode: 0o600 });
  return { root, anchorRoot, f, anchorBytes: f.anchorBytes, recordBytes, seed };
}

function counting() {
  const opens: string[] = [];
  const fetches: number[] = [];
  const derived: number[] = [];
  const closed: number[] = [];
  const seams = makeSeams({
    openAtUse: (path, flags) => {
      opens.push(path);
      return openSync(path, flags);
    },
    fetchImpl: () => {
      fetches.push(1);
      return undefined;
    },
    derivePassword: (seed, startID, manifestSha256) => {
      derived.push(1);
      return deriveBasicPassword(seed, startID, manifestSha256);
    },
    closeAtUse: (fd) => {
      closed.push(fd);
      closeSync(fd);
    },
  });
  return { seams, opens, fetches, derived, closed };
}

const readOk = (world: World, seams: ReviewerClientSeams) =>
  readReadinessAtUse(world.anchorRoot, world.root, world.f.anchorDigest, seams);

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

describe("Q178 S3a-2 at-use readers and invocation binding", () => {
  const recordPath = (root: string) => join(root, "readiness", "ready.json");
  const seedPath = (root: string) => join(root, "secrets", "server-password");
  const rewriteRecord = (w: World, bytes: Uint8Array) => writeFileSync(recordPath(w.root), bytes, { mode: 0o600 });
  const seedOpens = (opens: readonly string[]) => opens.filter((path) => path.endsWith("server-password")).length;
  const causeOf = (out: { ok: boolean; cause?: ReviewerClientCause }) => (out.ok ? "ok" : out.cause);

  test("P1: accepted anchor and record with a valid seed yield the credential derived once and the record bytes", () => {
    const w = makeWorld();
    const c = counting();
    const out = readOk(w, c.seams);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.password).toBe(deriveBasicPassword(SEED32, out.value.startID, w.f.anchorDigest));
    expect(out.value.startID).toBe(START);
    expect(Buffer.from(out.value.recordBytes)).toEqual(Buffer.from(w.recordBytes));
    expect(`${c.derived.length}:${c.fetches.length}:${c.opens.length}:${c.closed.length}`).toBe("1:0:3:3");
  });

  test("R1: unsafe seed files refuse seed-unsafe before any derivation", () => {
    const control = counting();
    expect(readOk(makeWorld(), control.seams).ok).toBe(true);
    expect(control.derived.length).toBe(1);

    const expectSeedRefusal = (
      label: string,
      mutate: (w: World) => void,
      override: (w: World) => Partial<ReviewerClientSeams> = () => ({}),
    ) => {
      const w = makeWorld();
      mutate(w);
      const c = counting();
      const out = readOk(w, { ...c.seams, ...override(w) });
      expect(`${label}:${out.ok}:${causeOf(out)}:${c.derived.length}`).toBe(`${label}:false:seed-unsafe:0`);
    };

    expectSeedRefusal("31-byte", (w) => writeFileSync(seedPath(w.root), new Uint8Array(31), { mode: 0o600 }));
    expectSeedRefusal("33-byte", (w) => writeFileSync(seedPath(w.root), new Uint8Array(33), { mode: 0o600 }));
    expectSeedRefusal("0644", (w) => chmodSync(seedPath(w.root), 0o644));
    expectSeedRefusal("symlink", (w) => {
      const real = join(w.root, "secrets", "real-seed");
      writeFileSync(real, SEED32, { mode: 0o600 });
      unlinkSync(seedPath(w.root));
      symlinkSync(real, seedPath(w.root));
    });
    expectSeedRefusal("nlink-2", (w) => linkSync(seedPath(w.root), join(w.root, "secrets", "seed-hard")));
    expectSeedRefusal("foreign-uid", () => {}, (w) => {
      const tagged = new Map<number, string>();
      return {
        openAtUse: (path, flags) => {
          const fd = openSync(path, flags);
          tagged.set(fd, path);
          return fd;
        },
        fstatAtUse: (fd) => {
          const base = fstatSync(fd);
          if (tagged.get(fd) === seedPath(w.root)) {
            return { isFile: () => true, uid: base.uid + 1, mode: base.mode, nlink: base.nlink, size: base.size };
          }
          return base;
        },
      };
    });
  });

  test("R2: unsafe record files refuse record-unsafe", () => {
    expect(readOk(makeWorld(), counting().seams).ok).toBe(true);
    const expectRecordRefusal = (
      label: string,
      mutate: (w: World) => void,
      override: (w: World) => Partial<ReviewerClientSeams> = () => ({}),
    ) => {
      const w = makeWorld();
      mutate(w);
      const c = counting();
      const out = readOk(w, { ...c.seams, ...override(w) });
      expect(`${label}:${out.ok}:${causeOf(out)}`).toBe(`${label}:false:record-unsafe`);
    };

    expectRecordRefusal("symlink", (w) => {
      const real = join(w.root, "readiness", "real.json");
      writeFileSync(real, w.recordBytes, { mode: 0o600 });
      unlinkSync(recordPath(w.root));
      symlinkSync(real, recordPath(w.root));
    });
    expectRecordRefusal("0644", (w) => chmodSync(recordPath(w.root), 0o644));
    expectRecordRefusal("nlink-2", (w) => linkSync(recordPath(w.root), join(w.root, "readiness", "record-hard")));
    expectRecordRefusal("fifo", (w) => {
      unlinkSync(recordPath(w.root));
      execFileSync("mkfifo", [recordPath(w.root)]);
      chmodSync(recordPath(w.root), 0o600);
    });
    expectRecordRefusal("short", (w) => writeFileSync(recordPath(w.root), new Uint8Array(0), { mode: 0o600 }));
    expectRecordRefusal("grown-after-fstat", () => {}, (w) => {
      const tagged = new Map<number, string>();
      let atRecord = false;
      return {
        openAtUse: (path, flags) => {
          const fd = openSync(path, flags);
          tagged.set(fd, path);
          return fd;
        },
        fstatAtUse: (fd) => {
          atRecord = tagged.get(fd) === recordPath(w.root);
          return fstatSync(fd);
        },
        onAfterFstat: () => {
          if (atRecord) writeFileSync(recordPath(w.root), Buffer.concat([Buffer.from(w.recordBytes), Buffer.from("\n")]), { mode: 0o600 });
        },
      };
    });
  });

  test("R6: exact-size EOF refuses a record grown after fstat", () => {
    expect(readOk(makeWorld(), counting().seams).ok).toBe(true);
    const w = makeWorld();
    const tagged = new Map<number, string>();
    let atRecord = false;
    const out = readOk(w, makeSeams({
      openAtUse: (path, flags) => {
        const fd = openSync(path, flags);
        tagged.set(fd, path);
        return fd;
      },
      fstatAtUse: (fd) => {
        atRecord = tagged.get(fd) === recordPath(w.root);
        return fstatSync(fd);
      },
      onAfterFstat: () => {
        if (atRecord) writeFileSync(recordPath(w.root), Buffer.concat([Buffer.from(w.recordBytes), Buffer.from("\n")]), { mode: 0o600 });
      },
    }));
    expect(`${out.ok}:${causeOf(out)}`).toBe("false:record-unsafe");
  });

  test("R3: a change between chain inspection and read refuses with zero bytes returned", () => {
    expect(readOk(makeWorld(), counting().seams).ok).toBe(true);
    const w = makeWorld();
    const tagged = new Map<number, string>();
    let atRecord = false;
    const out = readOk(w, makeSeams({
      openAtUse: (path, flags) => {
        const fd = openSync(path, flags);
        tagged.set(fd, path);
        return fd;
      },
      fstatAtUse: (fd) => {
        atRecord = tagged.get(fd) === recordPath(w.root);
        return fstatSync(fd);
      },
      onAfterFstat: () => {
        if (atRecord) chmodSync(join(w.root, "readiness"), 0o755);
      },
    }));
    expect(`${out.ok}:${causeOf(out)}:${"value" in out}`).toBe("false:record-unsafe:false");
  });

  test("R4: a directory swap after fstat is refused by the identity re-check", () => {
    expect(readOk(makeWorld(), counting().seams).ok).toBe(true);
    const w = makeWorld();
    const tagged = new Map<number, string>();
    let atRecord = false;
    const out = readOk(w, makeSeams({
      openAtUse: (path, flags) => {
        const fd = openSync(path, flags);
        tagged.set(fd, path);
        return fd;
      },
      fstatAtUse: (fd) => {
        atRecord = tagged.get(fd) === recordPath(w.root);
        return fstatSync(fd);
      },
      onAfterFstat: () => {
        if (!atRecord) return;
        const dir = join(w.root, "readiness");
        renameSync(dir, `${dir}-old`);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        writeFileSync(recordPath(w.root), w.recordBytes, { mode: 0o600 });
      },
    }));
    expect(`${out.ok}:${causeOf(out)}`).toBe("false:record-unsafe");
  });

  test("R5: a mode drift between two calls refuses the second call", () => {
    const w = makeWorld();
    const c = counting();
    expect(readOk(w, c.seams).ok).toBe(true);
    chmodSync(join(w.root, "readiness"), 0o755);
    const second = readOk(w, c.seams);
    expect(`${second.ok}:${causeOf(second)}`).toBe("false:record-unsafe");
  });

  test("B1: byte binding passes identical bytes across an inode swap and refuses changed or absent bytes", () => {
    const w = makeWorld();
    const c = counting();
    const first = readOk(w, c.seams);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const control = recheckRecordBinding(first.value, w.root, c.seams);
    expect(`control:${control.ok}`).toBe("control:true");

    unlinkSync(recordPath(w.root));
    writeFileSync(recordPath(w.root), w.recordBytes, { mode: 0o600 });
    const replaced = recheckRecordBinding(first.value, w.root, c.seams);
    expect(`replaced:${replaced.ok}`).toBe("replaced:true");

    rewriteRecord(w, bytesOf({ ...w.f.built, configSha256: "f".repeat(64) }));
    const changed = recheckRecordBinding(first.value, w.root, c.seams);
    expect(`changed:${changed.ok}:${causeOf(changed)}`).toBe("changed:false:record-changed");

    unlinkSync(recordPath(w.root));
    const absent = recheckRecordBinding(first.value, w.root, c.seams);
    expect(`absent:${absent.ok}:${causeOf(absent)}`).toBe("absent:false:record-absent");
  });

  test("B2: the binding recheck never derives a second password", () => {
    const w = makeWorld();
    const c = counting();
    const first = readOk(w, c.seams);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(c.derived.length).toBe(1);
    unlinkSync(recordPath(w.root));
    writeFileSync(recordPath(w.root), w.recordBytes, { mode: 0o600 });
    const re = recheckRecordBinding(first.value, w.root, c.seams);
    expect(re.ok).toBe(true);
    expect(c.derived.length).toBe(1);
  });

  test("M1z: validation failures open no seed and issue no fetch; control opens exactly one seed", () => {
    const control = makeWorld();
    const cc = counting();
    expect(readOk(control, cc.seams).ok).toBe(true);
    expect(`${seedOpens(cc.opens)}:${cc.fetches.length}:${cc.derived.length}`).toBe("1:0:1");

    const cases: Array<[string, (f: ReturnType<typeof fixture>) => Uint8Array, ReviewerClientCause]> = [
      ["measured", (f) => bytesOf({ ...f.built, configSha256: "f".repeat(64) }), "record-measured-mismatch"],
      ["digest", (f) => {
        const other = buildReadinessRecord({ ...f.generation, manifestSha256: "e".repeat(64) }, f.body, CONTRACT);
        if (typeof other === "string") throw new Error(other);
        return bytesOf(other);
      }, "record-digest"],
    ];
    for (const [label, build, cause] of cases) {
      const w = makeWorld();
      rewriteRecord(w, build(w.f));
      const c = counting();
      const out = readOk(w, c.seams);
      expect(`${label}:${out.ok}:${causeOf(out)}:${seedOpens(c.opens)}:${c.fetches.length}:${c.derived.length}`)
        .toBe(`${label}:false:${cause}:0:0:0`);
    }
  });

  test("T1: transport and the auth causes stay distinct union members with no silent auth mapping", () => {
    const source = readFileSync(CLIENT, "utf8");
    const match = /export type ReviewerClientCause\s*=\s*([\s\S]*?);/.exec(source);
    expect(match).not.toBeNull();
    const members = Array.from(match![1].matchAll(/"([a-z0-9-]+)"/g)).map((m) => m[1]!);
    const five = ["record-digest", "authenticated-401", "authenticated-403", "transport", "deadline"];
    for (const cause of five) expect(`${cause}:${members.filter((m) => m === cause).length}`).toBe(`${cause}:1`);
    expect(() => makeSeams().fetchImpl!()).toThrow();
    const w = makeWorld();
    chmodSync(seedPath(w.root), 0o644);
    const out = readOk(w, counting().seams);
    expect(`${out.ok}:${causeOf(out)}`).toBe("false:seed-unsafe");
  });

  test("B1 TwoRoots: the anchor comes only from anchorRoot, never from a reviewer-root decoy", () => {
    const w = makeWorld();
    writeFileSync(join(w.root, ".q178-reviewer-manifest-v1.anchor"), "not an anchor", { mode: 0o600 });
    expect(existsSync(join(w.root, ".q178-reviewer-manifest-v1.anchor"))).toBe(true);
    const control = readOk(w, counting().seams);
    expect(control.ok).toBe(true);
    if (!control.ok) return;
    expect(control.value.manifestSha256).toBe(w.f.anchorDigest);

    const emptyAnchorRoot = mkdtempSync(join(tmpdir(), "q178-s3a2-empty-"));
    ROOTS.push(emptyAnchorRoot);
    chmodSync(emptyAnchorRoot, 0o700);
    const refused = readReadinessAtUse(emptyAnchorRoot, w.root, w.f.anchorDigest, counting().seams);
    expect(`${refused.ok}:${causeOf(refused)}`).toBe("false:anchor-shape");
  });

  test("B2 ExactModes: setgid directories and setuid files refuse while exact modes pass", () => {
    expect(readOk(makeWorld(), counting().seams).ok).toBe(true);

    const dirWorld = makeWorld();
    execFileSync("chmod", ["2700", join(dirWorld.root, "readiness")]);
    expect((lstatSync(join(dirWorld.root, "readiness")).mode & 0o7777).toString(8)).toBe("2700");
    const dirOut = readOk(dirWorld, counting().seams);
    expect(`${dirOut.ok}:${causeOf(dirOut)}`).toBe("false:record-unsafe");

    const fileWorld = makeWorld();
    execFileSync("chmod", ["4600", seedPath(fileWorld.root)]);
    expect((lstatSync(seedPath(fileWorld.root)).mode & 0o7777).toString(8)).toBe("4600");
    const fileOut = readOk(fileWorld, counting().seams);
    expect(`${fileOut.ok}:${causeOf(fileOut)}`).toBe("false:seed-unsafe");
  });

  test("B4 InstalledAnchor: installer modes pass for the anchor only; unsafe anchor modes and loose record or seed refuse", () => {
    const anchorPath = (w: World) => join(w.anchorRoot, ".q178-reviewer-manifest-v1.anchor");
    const installed = makeWorld();
    chmodSync(installed.anchorRoot, 0o755);
    chmodSync(anchorPath(installed), 0o644);
    expect(readOk(installed, counting().seams).ok).toBe(true);

    const refuse = (label: string, mutate: (w: World) => void, cause: string) => {
      const w = makeWorld();
      chmodSync(w.anchorRoot, 0o755);
      chmodSync(anchorPath(w), 0o644);
      mutate(w);
      const out = readOk(w, counting().seams);
      expect(`${label}:${out.ok}:${causeOf(out)}`).toBe(`${label}:false:${cause}`);
    };
    refuse("anchor 0664", (w) => chmodSync(anchorPath(w), 0o664), "anchor-shape");
    refuse("anchor dir 0775", (w) => chmodSync(w.anchorRoot, 0o775), "anchor-shape");
    refuse("anchor 04644", (w) => execFileSync("chmod", ["4644", anchorPath(w)]), "anchor-shape");
    refuse("anchor dir 02755", (w) => execFileSync("chmod", ["2755", w.anchorRoot]), "anchor-shape");
    refuse("record 0644", (w) => chmodSync(recordPath(w.root), 0o644), "record-unsafe");
    refuse("reviewer dir 0755", (w) => chmodSync(join(w.root, "readiness"), 0o755), "record-unsafe");
  });

  test("B3 OneInstant: nowMs is sampled once and before the first open", () => {
    const w = makeWorld();
    const log: string[] = [];
    let clock = 1700000000000;
    const seams = makeSeams({
      nowMs: () => {
        log.push("now");
        clock += 1;
        return clock - 1;
      },
      openAtUse: (path, flags) => {
        log.push("open");
        return openSync(path, flags);
      },
    });
    const out = readOk(w, seams);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(log[0]).toBe("now");
    expect(log.filter((entry) => entry === "now").length).toBe(1);
    expect(out.value.readAtMs).toBe(1700000000000);
  });
});
