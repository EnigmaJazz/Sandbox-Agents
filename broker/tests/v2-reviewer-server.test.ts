import { afterAll, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import {
  appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

/**
 * Q178 S2 (spec r5 deltas a-d, r6 §S2, fix cycle 1 T4-C1..C3 / V01-V11 / MAJOR-2):
 * the dedicated reviewer server and its isolation boundary.
 *
 * Every surface is S17: this file is staged source for the OWNER to review, commit and install; nothing here starts,
 * installs or restarts a service. All fixtures use dummy secrets and temporary roots.
 *
 * Groups: A leaf policy, B arming, C context binding, D tool hook, E launcher refusals, F launcher positive control,
 * G systemd unit, H nono profile, I installer/rollback, J readiness/readback refusals, K main-side deny surface.
 */
const ROOT = resolve(import.meta.dir, "../..");
const LEAF = join(ROOT, "opencode/plugins-v2/lib/reviewer-isolation-policy.ts");
const ENTRY = join(ROOT, "opencode/plugins-v2/reviewer-server-isolation.ts");
const CORE = join(ROOT, "opencode/plugins/lib/reviewer-relay-core.ts");
const FRAGMENT = join(ROOT, "opencode/plugins-v2/config-fragments/reviewer-relay-agents.jsonc");
const LAUNCHER = join(ROOT, "scripts/start-secure-opencode-v2-reviewer");
const CONF = join(ROOT, "scripts/secure-launcher-v2-reviewer.conf");
const MAIN_CONF = join(ROOT, "scripts/secure-launcher-v2.conf");
const UNIT = join(ROOT, "systemd-user/secure-opencode-v2-reviewer.service");
const PROFILE = join(ROOT, "nono/profile/opencode-v2-reviewer-secure.json");
const INSTALL = join(ROOT, "scripts/install-user-files-v2");
const ROLLBACK = join(ROOT, "scripts/rollback-v2");

const SECRET = "TESTSECRET-do-not-log-q178-7c1d";
const POOL = "TESTPOOLKEY-do-not-log-q178-4b2e";
// S2A-2: the reviewer password file is a 32-byte raw SEED (never a wire password). Synthetic, derived, never logged.
const SEED = createHash("sha256").update("TESTSEED-do-not-log-q178-s2a2").digest();
const SEED_HEX = SEED.toString("hex");

// ── S2A-4b-2a-2 harness: the fixed warm-up HTTP double the fake nono / recorder runs ─────────────────────────────────
// It binds ONLY 127.0.0.1:4198 and serves the pinned five-request sequence the 2a-1 driver consumes. `mode` selects a
// failure shape (`queued`, `generic`, `short`) and `no-handoff` is handled by the tail (no listener at all). The double
// records every request so a test can prove the sequence ran and stopped. It is a TEST double, never a production path.
const STUB_START = "e".repeat(32);
const STUB_PASSWORD = "ab".repeat(32);
const SERVE_STUB = `
import hashlib
import importlib.util
import os
import signal
import stat
import sys
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
log_path = sys.argv[1]
mode = sys.argv[2] if len(sys.argv) > 2 else "ok"
gate = sys.argv[3] if len(sys.argv) > 3 else ""
# 3b-0: the optional renderer, directory paths, term gate and adopted start ID. Every existing fixture passes the
# same six values; an absent optional argument changes NO mode already in the suite.
renderer_path = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else os.path.join(os.path.dirname(os.path.abspath(__file__)), "record-renderer.py")
anchor_path = sys.argv[5] if len(sys.argv) > 5 else ""
staging_dir = sys.argv[6] if len(sys.argv) > 6 else ""
commit_dir = sys.argv[7] if len(sys.argv) > 7 else ""
readiness_dir = sys.argv[8] if len(sys.argv) > 8 else ""
term_gate = sys.argv[9] if len(sys.argv) > 9 else ""
normal_gate = sys.argv[10] if len(sys.argv) > 10 else ""
start_id = sys.argv[11] if len(sys.argv) > 11 else STUB_START_ID
_spec = importlib.util.spec_from_file_location("q178_record_renderer", renderer_path)
_module = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_module)
_render_record = _module.render
def record_bytes():
    return _render_record(anchor_path, start_id)
def write_staged(path, payload):
    # B3: mode 0600 is set on the DESCRIPTOR, so an inherited umask cannot widen the staged record.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as staged:
            staged.write(payload)
    except BaseException:
        os.close(fd)
        raise
SESSION = "ses_warmup-1"
STOP = "reviewer isolation stopped: launcher warm-up"
MARKER = "q178-reviewer-warm-up/v1"
# S0e-w c-prompt.json: the measured ADMISSION. It proves the prompt was accepted, never that the reviewer stopped.
ADMISSION = ('{"data":{"id":"msg_warmup-1","sessionID":"' + SESSION + '","type":"user",'
             '"payload":{"text":"' + MARKER + '"}},"delivery":"steer"}').encode()
# S2A-4c-2a: the measured PRE-PROMPT bind body (S0e-w b-get-bound-omit-permissions.json): exactly ten keys, NO parentID
# key at all, and permissions equal to the one-element deny list the create sends. The identity fields are INJECTED from
# the fixture (the double must echo what the launcher really sent, or the bind would be testing itself).
BIND = ('{"data":{"agent":"' + STUB_AGENT + '","cost":0,"id":"' + SESSION + '",'
        '"location":{"directory":"' + STUB_LOCATION + '"},'
        '"model":' + STUB_MODEL_JSON + ','
        '"permissions":[{"action":"*","effect":"deny","resource":"*"}],"projectID":"proj_warmup",'
        '"time":{"created":0,"updated":0},"title":"' + STUB_TITLE + '","tokens":{}}}').encode()
# S0e-w2 readback. The RECORDED ids, timestamps and cursor tokens are in the fixture's measured section; the double uses
# its OWN reduced ids (the user id follows the admission id) and null cursors, listed there as ADAPTATION. The cursor
# never read by the driver, so a null cursor is the accepted control and a bad cursor can never decide a verdict.
MESSAGE = "/api/session/" + SESSION + "/message?limit=3"
IDLE = ('{"id":"msg_warmup-2","time":{"created":1796231703087},"type":"idle","outcome":"failed",'
        '"error":{"type":"unknown","message":"' + STOP + '"}}')
USER = ('{"id":"msg_warmup-1","time":{"created":1796231702081},"text":"' + MARKER + '","type":"user"}')
CURSOR = ',"cursor":{"previous":null,"next":null}'
message_calls = [0]
def terminal_page(idle, user):
    return ('{"data":[' + idle + ',' + user + ']' + CURSOR + '}').encode()
TERMINAL = terminal_page(IDLE, USER)
PENDING_EMPTY = ('{"data":[]' + CURSOR + '}').encode()
PENDING_USER = ('{"data":[' + USER + ']' + CURSOR + '}').encode()
# S2A-4c-3b: the RECORDED post-DELETE absence body (ADAPTATION: the probe's synthetic session ID is replaced by the
# bound ID this double actually serves; the tag, the key set and the message template are the recorded ones).
ABSENCE = ('{"_tag":"SessionNotFoundError","sessionID":"' + SESSION + '","message":"Session not found: ' + SESSION + '"}').encode()
session_get_calls = [0]
connection_ids = [0]
# B2: the server records the NAMES (never the values) of the environment it was handed, so the harness can prove a
# credential slot is absent without ever printing it.
with open(log_path + ".env", "w", encoding="utf-8") as envlog:
    for key in sorted(os.environ):
        envlog.write(key + "\\n")
REQUEST_LOG = log_path + ".requests"
def _traced(handler):
    def wrapped(self, *args):
        try:
            return handler(self, *args)
        except BaseException:
            with open(REQUEST_LOG, "a", encoding="utf-8") as out:
                out.write(traceback.format_exc() + "\\n")
            raise
    return wrapped
class H(BaseHTTPRequestHandler):
    # B2: a held handler must not block the NEXT connection. Threading removes that hazard without changing any response.
    protocol_version = "HTTP/1.0"
    def setup(self):
        super().setup()
        connection_ids[0] += 1  # ONE id per accepted connection, not per request
        self.conn_id = connection_ids[0]
    def log_message(self, *args):
        return
    def _verdict(self):
        # B4: the response is DECIDED by the Authorization actually received. Only a REDACTED verdict is recorded: the
        # scheme and MATCH/MISMATCH/ABSENT, never the credential. The expected value is a fixed synthetic Basic value the
        # fixed stub route uses; the real-bootstrap route only requires SOME Basic credential to have arrived.
        auth = self.headers.get("Authorization") or ""
        if auth.startswith("Basic "):
            scheme = "Basic"
            verdict = "MATCH" if auth[len("Basic "):] == active_expected else "MISMATCH"
        elif auth == "":
            scheme, verdict = "none", "ABSENT"
        else:
            scheme, verdict = auth.split(" ", 1)[0], "UNKNOWN-SCHEME"
        return scheme, verdict
    def _serve(self):
        with open(REQUEST_LOG, "a", encoding="utf-8") as out:
            out.write("|".join([self.command, self.path, str(self.conn_id), repr(time.monotonic())]) + "\\n")
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        # The credential verdict follows what the REQUEST actually carried: the absence GET (the second session GET)
        # may carry a different expectation, so a wrong-credential case is rejected at that phase, not at the bind.
        global active_expected
        active_expected = expected
        if self.command == "GET" and self.path == "/api/session/" + SESSION and session_get_calls[0] > 0 and absence_expected is not None:
            active_expected = absence_expected
        scheme, verdict = self._verdict()
        binding = "-"
        session = "/api/session/" + SESSION
        # S2A-4c-2a: the BIND is the phase this unit reaches, so the binding-presence oracle records it there: a driver
        # that published nothing before the bind, or published before the bind answered, cannot pass the row.
        if self.command == "GET" and self.path == session:
            binding = "PRESENT" if os.path.isfile(binding_path) else "ABSENT"
        with open(log_path, "a", encoding="utf-8") as log:
            log.write("|".join([self.command, self.path, scheme, verdict, binding]) + "\\n")
        if scheme != "Basic" or (expected and verdict != "MATCH"):
            # No credential, a wrong one, or a non-Basic scheme gets 401 whatever the plan says: a scripted success can
            # never be observed on an unauthenticated request, so the positive path is credential-contingent.
            payload = b'{"message":"unauthorized"}'
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        status, payload, extra = 404, b'{"message":"no session"}', 0
        if self.command == "POST" and length <= 0:
            # B1: a POST without a Content-Length carries no create object or marker; refuse instead of selecting a
            # successful response by method/path/authentication alone.
            self.send_response(400)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        prompt = "/api/session/" + SESSION + "/prompt"
        if self.command == "GET" and self.path == session and mode == "hold-bind" and session_get_calls[0] == 0:
            session_get_calls[0] += 1
            # S2A-4c-2a: the BIND response is HELD at a bounded gate until the test releases it. The test therefore
            # observes the run while the driver is still inside the warm-up driver call - the only window where the
            # launcher is provably serving and holding the lock. Bounded, so a hung test cannot wait forever.
            open(gate + ".entered", "w", encoding="utf-8").close()
            import time as _time
            _deadline = _time.monotonic() + 30
            while not os.path.exists(gate) and _time.monotonic() < _deadline:
                _time.sleep(0.02)
            with open(log_path, "a", encoding="utf-8") as released:
                released.write("|".join([self.command, self.path, scheme, verdict, "RELEASED"]) + "\\n")
            status, payload = 200, BIND
        elif self.command == "GET" and self.path == "/api/info":
            if mode == "late-info":
                import time as _time
                _time.sleep(2)  # the 200 arrives AFTER the shortened warm-up deadline
            status, payload = 200, b'{"version":"2.3.2"}'
        elif self.command == "POST" and self.path == "/api/session":
            # S0e-w: the recorded create carries the ID at data.id and NOWHERE else.
            status, payload = 200, ('{"data":{"id":"' + SESSION + '"}}').encode()
        elif self.command == "GET" and self.path == session:
            call = session_get_calls[0]
            session_get_calls[0] += 1
            if call == 0:
                if mode in ("bind-refused", "bind-refused-exit-6"):
                    # A bind that does not carry the recorded pre-prompt shape: one key short. The driver must refuse by
                    # name, publish nothing and never prompt.
                    status, payload = 200, BIND.replace(b'"projectID":"proj_warmup",', b"")
                else:
                    status, payload = 200, BIND
            else:
                # The SEPARATE post-DELETE absence request. One factor per mode, so a named refusal belongs to it.
                status, payload = 404, ABSENCE
                if mode == "absence-200":
                    status, payload = 200, BIND
                elif mode == "absence-401":
                    status, payload = 401, b'{"message":"unauthorized"}'
                elif mode == "absence-empty":
                    status, payload = 404, b""
                elif mode == "absence-wrong-tag":
                    payload = ABSENCE.replace(b"SessionNotFoundError", b"OtherNotFoundError")
                elif mode == "absence-session-mismatch":
                    payload = (ABSENCE.replace(b'"sessionID":"' + SESSION.encode() + b'"', b'"sessionID":"ses_other"')
                               .replace(b"Session not found: " + SESSION.encode(), b"Session not found: ses_other"))
                elif mode == "absence-message-id-mismatch":
                    # Message-only: the recorded prefix and the CORRECT sessionID field stay; only the ID inside the message is wrong.
                    payload = ABSENCE.replace(b"Session not found: " + SESSION.encode(), b"Session not found: ses_other")
                elif mode == "absence-message-mismatch":
                    payload = ABSENCE.replace(b"Session not found: ", b"Session gone: ")
                elif mode == "absence-late":
                    import time as _a
                    open(log_path + ".absence-reached", "w", encoding="utf-8").close()
                    _a.sleep(2)
                elif mode in ("hold-absence", "stay", "stay-published", "stop-on-term-143", "stage-adopted"):
                    # 3b-0: hold the SEPARATE absence read at a bounded gate so a row can observe the run between
                    # the DELETE and the absence verdict. The gate is the SAME argv[3] the bind modes use.
                    open(gate + ".entered", "w", encoding="utf-8").close()
                    _until = time.monotonic() + 30
                    while not os.path.exists(gate) and time.monotonic() < _until:
                        time.sleep(0.02)
                    with open(log_path, "a", encoding="utf-8") as released:
                        released.write("ABSENCE|RELEASED\\n")
                    # B2: the measured 404 MUST be sent by the common response code below. The independent normal
                    # release is handled only AFTER that response, never here. hold-absence keeps its 3a-style hold.
        elif self.command == "POST" and self.path == prompt:
            # S2A-4c-2b: the old 500 stop reply is GONE (it would refuse the measured 200). prompt/ok serve the
            # recorded admission; each admission-* mode changes exactly one field or the status so D8 can name it.
            # 3b-1: EVERY measured-admission run stages exactly this generation's record, so the wired commit path
            # has validated bytes to publish. The ID is the one handed to the recorder (fixed or adopted).
            if staging_dir and anchor_path and os.path.isfile(anchor_path) and (mode in ("prompt", "ok", "hold-bind", "stage-adopted", "hold-absence", "stay", "stay-published", "stop-on-term-143") or mode.startswith(("message-", "pending-", "delete-", "absence-"))):
                write_staged(staging_dir + "/" + start_id + ".json", _render_record(anchor_path, start_id))
                with open(log_path + ".staged-adopted", "w", encoding="utf-8") as marker:
                    marker.write(start_id + "\\n")
            if mode == "stage-foreign":
                # 3b-0: a record for ANOTHER generation, rendered by the ONE renderer, left in readiness-staging/.
                foreign = "f" * 32
                write_staged(staging_dir + "/" + foreign + ".json", _render_record(anchor_path, foreign))
                with open(log_path + ".staged-foreign", "w", encoding="utf-8") as marker:
                    marker.write(foreign + "\\n")
            # B2: the four 3b-0 modes COMPLETE the measured warm-up; they must never answer the prompt with 500.
            if mode in ("prompt", "ok", "hold-bind", "stage-foreign", "stage-adopted", "hold-absence", "stay", "stay-published", "stop-on-term-143") or mode.startswith(("message-", "pending-", "delete-", "absence-")):
                # hold-bind holds the BIND gate for the lock/signal rows; once released it must still serve the measured
                # admission. Every 3a readback mode still needs this ONE admission before it reaches /message.
                status, payload = 200, ADMISSION
            elif mode == "admission-session":
                status, payload = 200, ADMISSION.replace(b'"sessionID":"ses_warmup-1"', b'"sessionID":"ses_other"')
            elif mode == "admission-text":
                status, payload = 200, ADMISSION.replace(b'"text":"q178-reviewer-warm-up/v1"', b'"text":"other marker"')
            elif mode == "admission-type":
                status, payload = 200, ADMISSION.replace(b'"type":"user"', b'"type":"assistant"')
            elif mode == "admission-id":
                status, payload = 200, ADMISSION.replace(b'"id":"msg_warmup-1"', b'"id":"bad id"')
            elif mode == "admission-status":
                status, payload = 500, b'{"message":"UnknownError"}'
            elif mode == "queued":
                status, payload = 200, ADMISSION
            elif mode == "generic":
                status, payload = 500, b'{"message":"UnknownError"}'
            else:
                status, payload = 500, ('{"message":"' + STOP + '"}').encode()
                if mode == "short":
                    extra = 4096
        elif self.command == "GET" and self.path == MESSAGE:
            # S2A-4c-3a: the authenticated readback page. In request order the test can prove how many readbacks ran,
            # and every response below still carries a valid Basic verdict (the credential is never the discriminator).
            call = message_calls[0]
            message_calls[0] += 1
            status, payload = 200, TERMINAL
            if mode == "pending-empty" or (mode == "pending-then-terminal" and call == 0):
                payload = PENDING_EMPTY
            elif mode == "pending-user" or (mode == "pending-user-then-terminal" and call == 0):
                payload = PENDING_USER
            elif mode == "pending-bound":
                payload = PENDING_EMPTY
            elif mode == "message-3":
                payload = ('{"data":[' + USER + ',' + USER + ',' + IDLE + ']' + CURSOR + '}').encode()
            elif mode == "message-idle-only":
                payload = ('{"data":[' + IDLE + ']' + CURSOR + '}').encode()
            elif mode == "message-idle-outcome":
                payload = terminal_page(IDLE.replace('"outcome":"failed"', '"outcome":"succeeded"'), USER)
            elif mode == "message-idle-error-type":
                payload = terminal_page(IDLE.replace('"type":"unknown"', '"type":"other"'), USER)
            elif mode == "message-idle-error-message":
                payload = terminal_page(IDLE.replace('"' + STOP + '"', '"' + STOP + 'x"'), USER)
            elif mode == "message-user-text":
                payload = terminal_page(IDLE, USER.replace('"text":"' + MARKER + '"', '"text":"other marker"'))
            elif mode == "message-user-id":
                payload = terminal_page(IDLE, USER.replace('"id":"msg_warmup-1"', '"id":"msg_warmup-2"'))
            elif mode == "message-user-foreign-id":
                payload = terminal_page(IDLE, USER.replace('"id":"msg_warmup-1"', '"id":"foreign id"'))
            elif mode == "message-non200-pending":
                status, payload = 500, PENDING_EMPTY
            elif mode == "message-non200-terminal":
                status, payload = 500, TERMINAL
            elif mode == "message-missing-data":
                payload = ('{"cursor":{"previous":null,"next":null}}').encode()
            elif mode == "message-data-not-array":
                payload = ('{"data":{},"cursor":{"previous":null,"next":null}}').encode()
            elif mode == "message-overflow":
                # Individually valid pages (under the 64 KiB cap) whose RECEIVED bytes exceed the aggregate cap.
                payload = ('{"data":[],"pad":"' + "x" * 60000 + '"}').encode()
            elif mode == "message-overflow-invalid":
                # The fifth page is invalid UTF-8 as well as over-budget: only a charge BEFORE decode can name the cap.
                payload = ('{"data":[],"pad":"' + "x" * 60000 + '"}').encode() if call < 4 else b"\\xff" * 60000
            elif mode == "message-short":
                extra = 4096
            elif mode == "message-pending-slow":
                import time as _t
                _t.sleep(2.2)
                payload = PENDING_EMPTY
        elif self.command == "DELETE" and self.path == session:
            status, payload = 204, b""
            if mode == "delete-500":
                status, payload = 500, b'{"message":"UnknownError"}'
            elif mode in ("delete-200", "delete-202"):
                # The pinned DELETE rule is EXACTLY 204: a live helper must refuse these other 2xx statuses.
                status, payload = int(mode.split("-")[1]), b""
            elif mode == "delete-positive-length":
                # A 204 that DECLARES bytes and delivers fewer: the framing check must refuse before any absence GET.
                extra = 8
            with open(log_path + ".delete", "a", encoding="utf-8") as observed:
                observed.write(str(status) + "|" + verdict + "\\n")
        if self.command == "GET" and self.path == session and session_get_calls[0] > 1:
            with open(log_path + ".absence", "wb") as observed:
                observed.write(str(status).encode() + b"\\n" + payload)  # status + RECORDED body, on the wire path
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload) + extra))
        self.end_headers()
        if payload:
            self.wfile.write(payload)
        # B2: the response is on the wire BEFORE any normal-release wait; a stub that exits before this point
        # cannot satisfy the request-through-path row.
        # B3x: a child that LISTENS and then exits 6 during the wire exchange. The launcher must keep its own
        # driver reason; only a bootstrap exit 6 BEFORE listen may override it.
        if mode == "bind-refused-exit-6" and self.command == "GET" and self.path == session and session_get_calls[0] == 1:
            with open(log_path + ".exit6", "w", encoding="utf-8") as exited:
                exited.write("after-listen\\n")
            os._exit(6)
        if self.command == "GET" and self.path == session and session_get_calls[0] > 1:
            _normal_release()  # ONLY after the separate absence response
    do_GET = _traced(_serve)
    do_POST = _traced(_serve)
    do_DELETE = _traced(_serve)
# 3b-0 SIGTERM handler: it records the READ listing of both launcher-private directories, tolerates an unreadable
# commit directory by naming it instead of failing, waits at a BOUNDED gate, writes the exit marker, and hard-exits.
def _dir_listing():
    rows = []
    for label, path in (("readiness-staging", staging_dir), ("readiness-commit", commit_dir)):
        try:
            names = sorted(os.listdir(path))
        except OSError:
            rows.append(label + ":unreadable")
        else:
            rows.append(label + ":" + ",".join(names))
    return "\\n".join(rows) + "\\n"
def _checkpoint():
    # TERM ONLY. A correct launcher must see no .term-exit and no TERM signal on the normal-release path.
    deadline = time.monotonic() + 10
    if term_gate:
        while not os.path.exists(term_gate) and time.monotonic() < deadline:
            time.sleep(0.02)
    with open(log_path + ".term-exit", "w", encoding="utf-8") as exited:
        exited.write(_dir_listing())
def _normal_release():
    # Called ONLY after the common response code wrote the measured 404. Its gate is distinct from term_gate.
    # The wired success terminal REAPS the child, so every completing run must end: an explicit normal_gate holds
    # it for a row that asserts the success line first, a term_gate holds it for a refusal/TERM row, and the rest
    # exit normally. A run with both gates set is held at normal_gate by the caller's own gate.
    if not normal_gate:
        if term_gate:
            return
        with open(log_path + ".normal-exit", "w", encoding="utf-8") as exited:
            exited.write("released\\n")
        os._exit(0)
    deadline = time.monotonic() + 30
    while not os.path.exists(normal_gate) and time.monotonic() < deadline:
        time.sleep(0.02)
    if not os.path.exists(normal_gate):
        with open(log_path + ".normal-missing", "w", encoding="utf-8") as missing:
            missing.write("no normal release gate\\n")  # a timeout is a FAILURE, never a release
        os._exit(9)
    with open(log_path + ".normal-exit", "w", encoding="utf-8") as exited:
        exited.write("released\\n")
    os._exit(0)
def _term_handler(signum, frame):
    with open(log_path + ".term-held", "w", encoding="utf-8") as held:
        held.write(_dir_listing())
    _checkpoint()
    os._exit(143 if mode == "stop-on-term-143" else 0)
if term_gate or mode in ("stay", "stay-published", "stop-on-term-143"):
    signal.signal(signal.SIGTERM, _term_handler)
# ONE bounded publication snapshot: lstat, link count, exact rendered bytes and their digest. Never a post-run guess.
def _publication_watcher():
    if not readiness_dir or not anchor_path:
        return
    entry = readiness_dir + "/ready.json"
    info = None
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        try:
            info = os.lstat(entry)
            break
        except OSError:
            time.sleep(0.02)
    if info is None:
        return
    try:
        with open(entry, "rb") as source:
            data = source.read()
    except OSError:
        data = b""
    expected = record_bytes().encode()
    with open(log_path + ".published", "w", encoding="utf-8") as snapshot:
        snapshot.write("lstat:%s\\n" % ("regular" if stat.S_ISREG(info.st_mode) else "other"))
        snapshot.write("nlink:%d\\n" % info.st_nlink)
        snapshot.write("bytes:%s\\n" % ("match" if data == expected else "mismatch"))
        snapshot.write("sha256:%s\\n" % hashlib.sha256(data).hexdigest())
# 3b-0: the plugin stages and the LAUNCHER publishes. This double NEVER writes readiness/ready.json itself: a
# stub-written record would let a later H1s row pass against a launcher that never published. The bounded watcher
# below only SNAPSHOTS whatever appears; in this unit the test itself supplies that file as fixture INPUT.
if readiness_dir and mode in ("stay", "stay-published", "hold-absence", "stop-on-term-143"):
    import threading
    threading.Thread(target=_publication_watcher, daemon=True).start()
HTTPServer_READY = log_path + ".ready"
_server = ThreadingHTTPServer(("127.0.0.1", 4198), H)
with open(log_path + ".pid", "w", encoding="utf-8") as pidfile:
    pidfile.write(str(os.getpid()) + "\\n")
open(HTTPServer_READY, "w", encoding="utf-8").close()
_server.serve_forever()
`;
function writeServeStub(home: string, options: { expectFixedCredential?: boolean; wrongCredential?: boolean; absenceWrongCredential?: boolean; bindModel?: string; termGate?: string; normalGate?: string; startID?: string } = {}): { script: string; log: string; args: string[] } {
  const script = join(home, "serve-stub.py");
  const log = join(home, "serve-stub.log");
  const renderer = writeRecordRenderer(home);
  // B4: `expected` is the fixed synthetic Basic value the FIXED stub route matches exactly. For the real-bootstrap route
  // the double cannot know the bootstrap-derived password, so it is empty and only "a Basic credential arrived" is
  // required — the exact-value proof for that route lives in describe X, where the derivation is known.
  // `wrongCredential` forces a DIFFERENT expectation, proving the positive path is contingent on the real credential.
  const expectedValue = options.wrongCredential === true
    ? Buffer.from("opencode:not-the-frame-password").toString("base64")
    : Buffer.from(`opencode:${STUB_PASSWORD}`).toString("base64");
  const expected = options.expectFixedCredential === false ? "" : expectedValue;
  // S11b: a DIFFERENT expectation at the absence GET only, so the double rejects the credential it actually received.
  const absenceExpected = options.absenceWrongCredential
    ? Buffer.from("opencode:not-the-absence-password").toString("base64") : null;
  const binding = join(home, ".local/share/opencode-v2-reviewer/control/warmup", `${STUB_START}.binding.json`);
  // S2A-4c-2a: the bind double ECHOES the identity the launcher really sends, so the live rows prove the launcher's own
  // exact-value checks rather than the double's constants. The model line is the CONFIGURED binding (the `"high"`
  // overlay); the recorded `"medium"` value lives in the fixture document, never in this double.
  const model = options.bindModel ?? `{"id":"gpt-5.6-sol","providerID":"openai","variant":"high"}`;
  const location = join(home, ".local/share/opencode-v2-reviewer/location");
  const constants = [
    `STUB_START_ID = ${JSON.stringify(options.startID ?? STUB_START)}`,
    `STUB_AGENT = "asi-review-risk"`,
    `STUB_LOCATION = ${JSON.stringify(location)}`,
    `STUB_TITLE = "q178-reviewer-warm-up"`,
    `STUB_MODEL_JSON = ${JSON.stringify(model)}`,
    `STUB_MODEL_ID = ${JSON.stringify((JSON.parse(model) as { id: string }).id)}`,
    `STUB_PROVIDER = ${JSON.stringify((JSON.parse(model) as { providerID: string }).providerID)}`,
    `STUB_VARIANT = ${JSON.stringify((JSON.parse(model) as { variant?: string }).variant ?? "")}`,
  ].join("\n");
  writeFileSync(script, `expected = ${JSON.stringify(expected)}\nabsence_expected = ${absenceExpected === null ? "None" : JSON.stringify(absenceExpected)}\nactive_expected = expected\nbinding_path = ${JSON.stringify(binding)}\n${constants}\n${SERVE_STUB}`);
  chmodSync(script, 0o600);
  writeFileSync(log, "");
  writeFileSync(`${log}.delete`, "");
  chmodSync(log, 0o600);
  // The six extra argv values are the renderer, the trusted anchor, the three readiness directories, the term gate
  // and the adopted start ID. They are optional in the double; every row can pass them without changing any base mode.
  const root = join(home, ".local/share/opencode-v2-reviewer");
  const args = [renderer, fixtureAnchorPath(home), join(root, "readiness-staging"), join(root, "readiness-commit"),
    join(root, "readiness"), options.termGate ?? "", options.normalGate ?? "", options.startID ?? STUB_START].map((value) => JSON.stringify(value));
  return { script, log, args };
}
/** The fake-nono tail: emit the ONE framed handoff on fd 9, close it, then run the committed HTTP double. */
function serveStubTail(home: string, stub: { script: string; log: string; args?: string[] }, mode = "ok", gate = ""): string {
  if (mode === "no-handoff") return "exec 9>&- || true\nexit 0";
  const anchor = join(home, ".local/share/opencode-v2/config/opencode/.q178-reviewer-manifest-v1.anchor");
  const args = [`"${mode}"`, `"${gate}"`, ...(stub.args ?? [])].join(" ");
  return [
    `digest=$(sha256sum "${anchor}" | cut -d' ' -f1) || exit 8`,
    `printf 'q178-handoff/v1 ${STUB_START} %s ${STUB_PASSWORD}\\n' "$digest" >&9`,
    "exec 9>&-",
    `exec "/usr/bin/python3" "${stub.script}" "${stub.log}" ${args}`,
  ].join("\n");
}

// PART A harness: every fixture (file AND directory) states its own mode, so this focused suite must produce the same
// result regardless of the invoking umask. Set Q178_TEST_UMASK=0002 (octal) to prove that from one environment; the
// child launchers inherit the forced umask, and no fixture relies on it.
if (process.env.Q178_TEST_UMASK) process.umask(Number.parseInt(process.env.Q178_TEST_UMASK, 8));

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "q178-reviewer-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawnSync(cmd, { cwd: opts.cwd, env: { PATH: `${stubBin}:${process.env.PATH ?? ""}`, ...opts.env }, stdin: "ignore" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString(), outBytes: Buffer.from(proc.stdout), errBytes: Buffer.from(proc.stderr) };
}

/**
 * S2A-4c-3b: the serve path drives the FULL warm-up (stop proof, DELETE, separate absence GET, final clock) and then
 * refuses publication. Asserting the code alone cannot tell that contract apart from any other exit-8 path (a warm-up
 * failure, a pipe diagnostic, a dispatch refusal), so every such control asserts the EXACT publication-refusal
 * sentence as well. The result object is returned unchanged, so each row keeps its own argv/log/state assertions.
 */
const PUBLICATION_REFUSAL = "no S2a readiness record is published";

/** B4: ONE ordered D2 check, shared by Z0-1 and Z A8. All sticky reads, in BOTH expansion forms, must follow reap. */
function d2Order(terminal: string, decision: string): void {
  const strip = (s: string) => s.split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");
  const code = strip(terminal);
  const reapAt = code.indexOf("reap_server");
  expect(reapAt).toBeGreaterThan(-1);
  const decideAt = code.indexOf("v2r_publication_child_decision");
  expect(decideAt).toBeGreaterThan(reapAt); // the ONE rule runs only after reap
  const trapAt = code.indexOf("trap - TERM INT");
  expect(trapAt).toBeGreaterThan(decideAt); // classification BEFORE disarming traps
  const db = strip(decision);
  const reads = Array.from(db.matchAll(/\$\{?V2R_STOP_FORWARDED[^}\n]*/g), (match) => match.index ?? -1);
  expect(reads.length).toBeGreaterThan(0);
  expect(Math.min(...reads)).toBeGreaterThan(-1);
  // r3: the WHOLE status decision lives in the shared rule; no classification may survive past disarm in the caller.
  expect(db).toContain('if [[ "${V2R_SERVER_STATUS:-}" == 0 ]]');
  expect(db).toContain("decided=0");
  expect(db).toContain("decided=9");
  expect(code.slice(trapAt)).not.toMatch(/V2R_SERVER_STATUS|V2R_STOP_FORWARDED/);
  expect(code.indexOf("exec {V2R_LOCK_FD}>&-")).toBeGreaterThan(trapAt); // lock close LAST
}

function expectPublished<T extends { code: number; out: string; err: string }>(result: T): T {
  expect(result.code).toBe(0);
  expect(result.out.match(/the reviewer readiness record was published/g) ?? []).toHaveLength(1);
  return result;
}

/** Negative serve controls: a refusal BEFORE admission keeps the fixed readiness sentence and exit 8. */
function expectRefused<T extends { code: number; err: string }>(result: T): T {
  expect(result.code).toBe(8);
  expect(result.err).toContain(PUBLICATION_REFUSAL);
  return result;
}

/**
 * S2A-4c-3b: the sourced-DRIVER path is a SEPARATE oracle from the serve path. The driver now SUCCEEDS (RC=0, no error)
 * after its full sequence; the serve rows now observe exit 0 and ONE publication line on stdout.
 */
function expectDriverSuccess(result: { rc: string; error: string }): void {
  expect(result.rc).toBe("0");
  expect(result.error).toBe("");
}

/**
 * S2a-1 r1-6 harness: the installer verifies operational exclusion before replacing measured inputs, and the ONLY
 * deterministic way to exercise that is an explicit `systemctl` stub earlier on PATH than the host's. It reports the
 * pinned unit as `inactive` and exits 3, exactly as `systemctl --user is-active` does for a stopped unit. Tests that
 * need a DIFFERENT answer pass their own PATH (or their own stub) instead of relying on this one.
 */
const stubBin = join(scratch, "stub-bin");
function systemctlStub(state: string): string {
  const dir = join(scratch, `stub-${state || "silent"}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  const file = join(dir, "systemctl");
  writeFileSync(file, state === "" ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh\necho ${state}\nexit 3\n`);
  chmodSync(file, 0o755);
  return dir;
}
mkdirSync(stubBin, { recursive: true });
chmodSync(stubBin, 0o755);
{
  const file = join(stubBin, "systemctl");
  writeFileSync(file, "#!/bin/sh\necho inactive\nexit 3\n");
  chmodSync(file, 0o755);
}

/** Every regular file under a directory, recursively (test-side readback only). */
function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** The leaf is loaded dynamically so a missing module is a precise per-test refusal instead of a file-load failure. */
const loadLeaf = (): Promise<any> => import(LEAF);
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const parseJsonc = (text: string) => JSON.parse(text.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n"));

const REVIEW_ROOT = "/home/owner/.local/share/opencode-v2-reviewer";
const REVIEW_LOCATION = `${REVIEW_ROOT}/location`;
const REVIEW_ARM_DIR = `${REVIEW_ROOT}/config/opencode/plugins`;
const USER_TEXT = "frozen provider prompt bytes";

/** The six identities exactly as the reviewer config fragment declares them. */
const FRAGMENT_AGENTS: Record<string, { model: string; variant?: string; prompt?: string }> = parseJsonc(readFileSync(FRAGMENT, "utf8")).agent;

/**
 * S2w: the seven built-ins on the pin that the reviewer projection must DISABLE. `hidden` is not a disable, and a
 * wildcard tool deny alone leaves the built-in invocable, so the projection contract is `disable: true` for each.
 */
const PINNED_BUILTINS = ["build", "compaction", "explore", "general", "plan", "summary", "title"];

/**
 * S2A-4b-2b-3b-0: the ONE record renderer. Both the HTTP double and the expected-bytes comparison call THIS file, so a
 * staged record in a fixture and the bytes a test compares it against cannot drift apart. It takes (anchorPath, startID)
 * and hashes the anchor inside the pinned interpreter, exactly like the launcher's PREPARE child.
 */
function writeRecordRenderer(home: string): string {
  const script = join(home, "record-renderer.py");
  // B3: EVERY bound field comes from the fixture anchor. Repeating `"1" * 64` would let a renderer pass while
  // disagreeing with PREPARE's exact-equality checks against the same anchor.
  writeFileSync(script, [
    "import hashlib, json, sys",
    "def render(anchor_path, start_id):",
    "    with open(anchor_path, 'rb') as source:",
    "        raw = source.read()",
    "    anchor = json.loads(raw.decode('utf-8'))",
    "    return json.dumps({'schemaVersion': 1, 'startID': start_id,",
    "                       'manifestSha256': hashlib.sha256(raw).hexdigest(),",
    "                       'opencodeVersion': anchor['binary']['version'],",
    "                       'configSha256': anchor['configSha256'],",
    "                       'plugins': anchor['plugins'], 'agents': anchor['agents'],",
    "                       'deniedBuiltins': sorted(anchor['deniedBuiltins'])},",
    "                      separators=(',', ':'))",
    "if __name__ == '__main__':",
    "    sys.stdout.write(render(sys.argv[1], sys.argv[2]))",
    "",
  ].join("\n"));
  chmodSync(script, 0o600);
  return script;
}
/** The rendered bytes, from the SAME renderer the stub uses. */
function renderedRecord(home: string, anchor: string, startID: string): string {
  const renderer = join(home, "record-renderer.py");
  if (!existsSync(renderer)) writeRecordRenderer(home);
  return run([PYTHON, renderer, anchor, startID]).out;
}

/**
 * The reviewer projection the launcher measures and the installer binds: the six reviewer identities with REAL prompt
 * bytes (`variant` absent only where the fragment declares none) plus the seven pinned built-ins, each disabled. This is
 * the S2w contract itself, not a fixture convenience: both sides refuse any other policy.
 */
function projectedAgents(): Record<string, unknown> {
  const agent: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(FRAGMENT_AGENTS)) {
    agent[name] = entry.variant === undefined
      ? { model: entry.model, prompt: entry.prompt }
      : { model: entry.model, variant: entry.variant, prompt: entry.prompt };
  }
  for (const name of PINNED_BUILTINS) agent[name] = { disable: true, hidden: true };
  return agent;
}

/**
 * The reviewer `opencode.json` the entry would load, rendered from the fragment. It is the binding authority: the leaf
 * never consults its own expectation table, so these bytes (not REVIEWER_IDENTITIES) decide every comparison.
 */
function reviewerConfig(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ agent: projectedAgents(), ...over });
}

/** The effective model the context event reports for an agent, derived from the same fragment. */
function effectiveModel(agentName: string): { providerID: string; id: string; variant?: string } {
  const declared = FRAGMENT_AGENTS[agentName]!;
  const [providerID, id] = declared.model.split("/");
  return declared.variant === undefined ? { providerID: providerID!, id: id! } : { providerID: providerID!, id: id!, variant: declared.variant };
}

function armEnv(over: Record<string, string | undefined> = {}) {
  return {
    OPENCODE_V2_REVIEWER_ROOT: REVIEW_ROOT,
    OPENCODE_V2_REVIEWER_ARM_DIR: REVIEW_ARM_DIR,
    OPENCODE_V2_REVIEWER_LOCATION: REVIEW_LOCATION,
    ...over,
  } as Record<string, string | undefined>;
}

function persisted(over: Record<string, unknown> = {}) {
  return {
    id: "ses_reviewer1",
    agent: "asi-review-risk",
    // S0c C-c: the STORED session model is null for a create with no model. It must never be an input.
    model: null,
    location: { directory: REVIEW_LOCATION },
    // S0e-w: the recorded plugin session carries NO `parentID` KEY at all (`f-hook-bound.json`: `parent.present:false`),
    // so the measured shape is key ABSENCE — never `parentID: null`. A row that wants a parent passes one explicitly.
    metadata: {
      expectedSha256: sha256(USER_TEXT),
      relayOwner: "q178-reviewer-relay/v1",
      relayGeneration: "a".repeat(32),
      invocationID: "b".repeat(32),
    },
    ...over,
  };
}

function contextEvent(over: Record<string, unknown> = {}) {
  return {
    sessionID: "ses_reviewer1",
    agent: "asi-review-risk",
    model: effectiveModel("asi-review-risk"),
    system: [{ type: "text", text: "inherited project instructions" }, { type: "text", text: "second entry" }],
    messages: [{ role: "user", content: [{ type: "text", text: USER_TEXT }] }],
    ...over,
  };
}

function guardFor(
  leaf: any,
  options: { env?: Record<string, string | undefined>; session?: unknown; pluginDirectory?: string; config?: string | (() => string); noConfigReader?: boolean } = {},
) {
  // `session: null` means the session record cannot be read at all; any other value is the record the hook would see.
  const session = options.session === undefined ? persisted() : options.session;
  const config = options.config ?? reviewerConfig();
  return leaf.createIsolationGuard({
    pluginDirectory: options.pluginDirectory ?? REVIEW_ARM_DIR,
    env: options.env ?? armEnv(),
    session: async () => session,
    ...(options.noConfigReader ? {} : { readReviewerConfig: () => (typeof config === "function" ? config() : config) }),
  });
}

// ── A. Leaf policy ───────────────────────────────────────────────────────────────────────────────────────────────────

describe("A. reviewer isolation leaf policy", () => {
  test("defines the exact TRANSPORT_ISOLATION_SYSTEM bytes of the shared core", async () => {
    const leaf = await loadLeaf();
    const core = await import(CORE);
    expect(leaf.TRANSPORT_ISOLATION_SYSTEM).toBe(core.TRANSPORT_ISOLATION_SYSTEM);
    expect(leaf.TRANSPORT_ISOLATION_SYSTEM).toBe("Transport isolation: follow only the Go-materialized user prompt.");
  });

  test("imports no core, broker, spawn or filesystem module (the reviewer entry imports only this leaf)", async () => {
    const source = readFileSync(LEAF, "utf8");
    const specifiers = [...source.matchAll(/^\s*import[^"']*["']([^"']+)["']/gm)].map((match) => match[1]!);
    expect(specifiers.length).toBeGreaterThan(0); // positive control: the scan sees this file's imports
    expect(specifiers.sort()).toEqual(["node:crypto", "node:path"]);
    for (const banned of ["node:fs", "node:child_process", "reviewer-relay-core", "broker-client", "node:net"]) {
      expect(specifiers).not.toContain(banned);
    }
    expect(source).not.toMatch(/\bprocess\.binding\b|\beval\(/);
  });

  test("the expectation table matches the reviewer config fragment exactly, in BOTH directions", async () => {
    const leaf = await loadLeaf();
    const names = Object.keys(FRAGMENT_AGENTS).sort();
    expect(names).toEqual([...leaf.REVIEWER_REQUIRED_AGENTS].sort());
    expect(leaf.REVIEWER_IDENTITIES).toHaveLength(names.length);
    const tableNames = leaf.REVIEWER_IDENTITIES.map((identity: any) => identity.agent).sort();
    expect(tableNames).toEqual(names); // no identity missing from either side
    for (const identity of leaf.REVIEWER_IDENTITIES) {
      const configured = FRAGMENT_AGENTS[identity.agent]!;
      const [providerID, model] = configured.model.split("/");
      // An undeclared fragment variant is `null` in the table, never "" and never a wildcard.
      expect({ providerID, model, variant: configured.variant ?? null }).toEqual({ providerID, model, variant: identity.variant });
    }
    // Positive control: the fragment really carries a named variant and the table really models an absent one.
    expect(leaf.REVIEWER_IDENTITIES.filter((i: any) => i.variant === "high").length).toBeGreaterThan(0);
    expect(leaf.REVIEWER_IDENTITIES.every((i: any) => i.variant === null || typeof i.variant === "string")).toBe(true);
  });

  test("pins the exact four metadata keys, the owner literal, the fixed location segment and the config path", async () => {
    const leaf = await loadLeaf();
    expect([...leaf.REVIEWER_METADATA_KEYS].sort()).toEqual(["expectedSha256", "invocationID", "relayGeneration", "relayOwner"]);
    expect(leaf.REVIEWER_OWNER).toBe("q178-reviewer-relay/v1");
    expect(leaf.REVIEWER_LOCATION_SEGMENT).toBe("location");
    // The config lives beside the plugin directory the plugin was loaded from: never a workspace path.
    expect(leaf.REVIEWER_CONFIG_RELATIVE).toBe("../opencode.json");
  });

  test("parses the effective model with the variant INSIDE the model id (S0c C-a)", async () => {
    const leaf = await loadLeaf();
    // The `providerID/id:variant` rendering: the suffix lands in the id, and there is no top-level variant.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-sol:high" })).toEqual({ providerID: "openai", model: "gpt-5.6-sol", variant: "high" });
    // The already-split rendering.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-sol", variant: "high" })).toEqual({ providerID: "openai", model: "gpt-5.6-sol", variant: "high" });
    // No variant at all is `null`, NEVER "" and never a wildcard.
    expect(leaf.parseEffectiveModel({ providerID: "opencode-go", id: "glm-5.3-flash" })).toEqual({ providerID: "opencode-go", model: "glm-5.3-flash", variant: null });
    // Positive controls for the shape refusal: absent, malformed and non-object models are all null.
    for (const bad of [undefined, null, {}, { providerID: "openai" }, { id: "x" }, { providerID: "", id: "x" }, { providerID: "openai", id: "" }, { providerID: "openai", id: "x", variant: 7 }]) {
      expect(leaf.parseEffectiveModel(bad)).toBeNull();
    }
  });

  test("C1-2: rejects a declared empty variant instead of modelling it as a distinct value", async () => {
    const leaf = await loadLeaf();
    // Empty is not a variant. The loader refuses it, so it can never be compared as if it were an identity.
    const empty = leaf.loadReviewerConfig(JSON.stringify({ agent: { ...allAgents(), "asi-review-readability": { model: "openai/gpt-5.6-luna", variant: "" } } }));
    expect(empty).toBe("the reviewer config variant for asi-review-readability is empty");
    // A genuine ABSENT variant stays `null` (positive control). SYNTHETIC fixture: every real agent now declares a
    // nonempty variant, so absence is exercised by omitting the key here, never by claiming a real agent has none.
    const absent = leaf.loadReviewerConfig(JSON.stringify({ agent: { ...allAgents(), "asi-review-readability": { model: "openai/gpt-5.6-luna" } } }));
    expect(typeof absent).not.toBe("string");
    expect(absent.identities.get("asi-review-readability").variant).toBeNull();
    // And absence is never interchangeable with the empty string in a comparison.
    expect(leaf.modelMatches({ providerID: "openai", model: "gpt-5.6-luna", variant: null }, { agent: "x", providerID: "openai", model: "gpt-5.6-luna", variant: "" })).toBe(false);
  });
});

/** The agent map the config must define: the six reviewer identities plus the pinned built-in policy. */
function allAgents(): Record<string, unknown> {
  return projectedAgents();
}

/**
 * SYNTHETIC absent-variant fixture: every REAL agent now declares a nonempty variant (readability is "high"), so no
 * real agent can serve as the absent control. This omits the `variant` key entirely for one real agent's model while
 * keeping its real prompt bytes (a reviewer identity MUST carry a prompt; only the variant may be absent).
 */
function absentVariantAgents(agent = "asi-review-risk"): Record<string, unknown> {
  const out = allAgents();
  const row = out[agent] as { model: string; prompt?: string };
  out[agent] = { model: row.model, prompt: row.prompt };
  return out;
}

// ── B. Arming ────────────────────────────────────────────────────────────────────────────────────────────────────────

describe("B. arming only under canonicalized reviewer roots (Opus 7)", () => {
  test("arms under the canonical reviewer root (positive control)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf);
    expect(guard.armed).toBe(true);
    expect(guard.armingRefusal).toBeNull();
  });

  test("does not arm when loaded from the main instance's plugin directory", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { pluginDirectory: "/home/owner/.local/share/opencode-v2/config/opencode/plugins" });
    expect(guard.armed).toBe(false);
    expect(guard.armingRefusal).toContain("reviewer");
  });

  test("never self-defaults the plugin directory from the arm variable (the entry must supply real evidence)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { pluginDirectory: "" });
    expect(guard.armed).toBe(false);
    expect(guard.armingRefusal).toContain("plugin directory");
  });

  test("refuses to arm without a reviewer config reader (no self-defaulted identity authority)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { noConfigReader: true });
    expect(guard.armed).toBe(false);
    expect(guard.armingRefusal).toContain("config reader");
  });

  test("refuses a non-canonical root: a dotted or symlinked alias never arms", async () => {
    const leaf = await loadLeaf();
    for (const root of [`${REVIEW_ROOT}/../opencode-v2-reviewer`, `${REVIEW_ROOT}//`, "relative/path"]) {
      const guard = guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_ROOT: root }) });
      expect(guard.armed).toBe(false);
    }
    // the arming directory must itself be the canonical reviewer plugins directory
    const aliased = guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_ARM_DIR: `${REVIEW_ROOT}/config/opencode/plugins/../plugins` }) });
    expect(aliased.armed).toBe(false);
  });

  test("refuses to arm when a required reviewer root variable is missing", async () => {
    const leaf = await loadLeaf();
    for (const key of ["OPENCODE_V2_REVIEWER_ROOT", "OPENCODE_V2_REVIEWER_ARM_DIR", "OPENCODE_V2_REVIEWER_LOCATION"]) {
      const guard = guardFor(leaf, { env: armEnv({ [key]: undefined }) });
      expect(guard.armed).toBe(false);
    }
  });

  test("refuses a location that is not the fixed reviewer location under the reviewer root", async () => {
    const leaf = await loadLeaf();
    for (const location of [`${REVIEW_ROOT}/elsewhere`, "/tmp/location", `${REVIEW_ROOT}/location/location`]) {
      expect(guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_LOCATION: location }) }).armed).toBe(false);
    }
  });

  test("refuses to arm when a forbidden root overlaps the reviewer root in EITHER direction", async () => {
    const leaf = await loadLeaf();
    const env = armEnv({ OPENCODE_V2_REVIEWER_DENY_ROOTS: "/home/owner/.local/share/opencode-v2:/home/owner/.config/opencode" });
    expect(guardFor(leaf, { env }).armed).toBe(true); // positive control: the reviewer root is not in that list
    // Direction 1: the reviewer root sits inside a forbidden root.
    const inside = guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_DENY_ROOTS: "/home/owner/.local/share" }) });
    expect(inside.armed).toBe(false);
    expect(inside.armingRefusal).toContain("overlaps");
    // Direction 2: a forbidden root sits INSIDE the reviewer root.
    const contains = guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_DENY_ROOTS: `${REVIEW_ROOT}/config` }) });
    expect(contains.armed).toBe(false);
    expect(contains.armingRefusal).toContain("overlaps");
  });

  test("an unarmed guard refuses every context instead of serving a default system prompt", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { pluginDirectory: "/home/owner/.config/opencode/plugins" });
    expect(guard.armed).toBe(false);
    await expect(guard.context(contextEvent())).rejects.toThrow(/refused|not armed/);
  });
});

// ── C. Context binding (T4-C1) ──────────────────────────────────────────────────────────────────────────────────────

describe("C. context hook binds the EVENT agent and effective model against the loaded reviewer config", () => {
  test("replaces the system entries in place with the isolation literal (positive control)", async () => {
    const leaf = await loadLeaf();
    const event = contextEvent();
    const result = await guardFor(leaf).context(event);
    expect(result.system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // In place: the same array object in the event now carries exactly the literal.
    expect(event.system).toEqual([{ type: "text", text: leaf.TRANSPORT_ISOLATION_SYSTEM }]);
  });

  test("accepts a correct event when the STORED session model is null (S0c C-c)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { session: persisted({ model: null }) });
    expect((await guard.context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("the config file is the authority: a config naming a different model binds to THAT model", async () => {
    const leaf = await loadLeaf();
    const config = reviewerConfig({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: "medium" } } });
    // The event carrying the fragment's variant is now WRONG, because the loaded config says `medium`.
    await expect(guardFor(leaf, { config }).context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
    const accepted = contextEvent({ model: { providerID: "openai", id: "gpt-5.6-sol", variant: "medium" } });
    expect((await guardFor(leaf, { config }).context(accepted)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  /**
   * Every row declares WHERE its offending value must live, because the hook reads the two objects at different points:
   * the EVENT carries the identity it binds (agent, effective model — S0c C-b — and the replaceable system array), the
   * PERSISTED record carries the session facts it validates (location, parentID, metadata). The target is explicit and
   * per row, and `cause` is that row's OWN refusal sentence: a row placed on the wrong object either passes untouched
   * or refuses for some other check, and either way must not satisfy its cause.
   */
  interface RefusalRow {
    label: string;
    target: "event" | "session";
    over: Record<string, unknown>;
    cause: RegExp;
  }

  const eventIdentity = /the event agent is not one of the configured reviewer identities/;
  const eventModel = /the effective model\/variant differs from the configured identity/;
  const unreadableModel = /the event reports no readable effective model/;
  const unreplaceableSystem = /the context event carries no replaceable system array/;

  const refusals: RefusalRow[] = [
    { label: "a built-in agent", target: "event", over: { agent: "build" }, cause: eventIdentity },
    { label: "an unknown reviewer name", target: "event", over: { agent: "asi-review-unknown" }, cause: eventIdentity },
    { label: "no event agent", target: "event", over: { agent: undefined }, cause: /the event reports no agent/ },
    // S0c C-b: a create with a mismatched model shows the mismatch in the context event.
    { label: "the C-b model mismatch (asi-review-risk + opencode-go/glm-5.3:default)", target: "event", over: { model: { providerID: "opencode-go", id: "glm-5.3:default" } }, cause: eventModel },
    { label: "the same mismatch in split form", target: "event", over: { model: { providerID: "opencode-go", id: "glm-5.3", variant: "default" } }, cause: eventModel },
    { label: "a provider that differs from the configured one", target: "event", over: { model: { providerID: "google", id: "gpt-5.6-sol", variant: "high" } }, cause: eventModel },
    { label: "a model id that differs from the configured one", target: "event", over: { model: { providerID: "openai", id: "gpt-4.1", variant: "high" } }, cause: eventModel },
    { label: "a promoted variant where the config declares one", target: "event", over: { model: { providerID: "openai", id: "gpt-5.6-sol", variant: "max" } }, cause: eventModel },
    { label: "an absent effective model", target: "event", over: { model: undefined }, cause: unreadableModel },
    { label: "a malformed effective model", target: "event", over: { model: { providerID: "openai" } }, cause: unreadableModel },
    { label: "a wrong fixed location", target: "session", over: { location: { directory: "/home/owner/project" } }, cause: /the persisted location is not the fixed reviewer location/ },
    { label: "a parent session", target: "session", over: { parentID: "ses_parent1" }, cause: /the reviewer session must not have a parent/ },
    { label: "a missing metadata object", target: "session", over: { metadata: null }, cause: /the session metadata is not the exact relay binding/ },
    { label: "an unreplaceable (absent) system array", target: "event", over: { system: undefined }, cause: unreplaceableSystem },
    { label: "a non-array system value", target: "event", over: { system: "inherited instructions" }, cause: unreplaceableSystem },
  ];

  type Placement = { session: Record<string, unknown>; event: Record<string, unknown> };

  /** The ONE placement rule: the override lands on the object the row declares, and nowhere else. */
  function place(row: RefusalRow, target: "event" | "session" = row.target): Placement {
    return target === "event"
      ? { session: persisted(), event: contextEvent(row.over) }
      : { session: persisted(row.over), event: contextEvent() };
  }

  for (const row of refusals) {
    test(`refuses ${row.label}`, async () => {
      const leaf = await loadLeaf();
      const placed = place(row);
      await expect(guardFor(leaf, { session: placed.session }).context(placed.event)).rejects.toThrow(row.cause);
    });
  }

  // META-GUARD: the placement above is load-bearing, not incidental. Flipping a row's target must never reproduce that
  // row's cause — the value is simply not an input where it was put. Without this, every row could silently degrade to
  // "refused for some unrelated reason" and still look green.
  test("META-GUARD: misrouting any row's declared target never reproduces its cause", async () => {
    const leaf = await loadLeaf();
    const counts = { event: 0, session: 0 };
    for (const row of refusals) {
      counts[row.target] += 1;
      const wrongTarget = row.target === "event" ? "session" : "event";
      const wrong = place(row, wrongTarget);
      const message = await guardFor(leaf, { session: wrong.session })
        .context(wrong.event)
        .then(() => null, (error: Error) => error.message);
      if (message !== null) expect(message).not.toMatch(row.cause);
    }
    // Positive control on the partition: both targets are actually exercised, so neither half is vacuous.
    expect(counts.event).toBeGreaterThan(0);
    expect(counts.session).toBeGreaterThan(0);
  });

  test("META-GUARD: an event-scoped mismatch placed on the persisted record is ACCEPTED, proving the target decides", async () => {
    const leaf = await loadLeaf();
    const cbm = refusals.find((row) => row.label.startsWith("the C-b model mismatch"))!;
    expect(cbm.target).toBe("event");
    // The very bytes that refuse at the event are inert on the persisted record: the stored model is not an input (S0c C-c).
    const misrouted = place(cbm, "session");
    expect((await guardFor(leaf, { session: misrouted.session }).context(misrouted.event)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // ...and the SAME row at its declared target refuses, so the target is the only difference.
    const declared = place(cbm);
    await expect(guardFor(leaf, { session: declared.session }).context(declared.event)).rejects.toThrow(cbm.cause);
  });

  test("a session whose persisted agent disagrees with the event agent is refused", async () => {
    const leaf = await loadLeaf();
    await expect(guardFor(leaf, { session: persisted({ agent: "asi-review-validator" }) }).context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
  });

  // ── C1-1: the hook binds ONLY the six allowlisted reviewer identities and requires observable persisted agent ──
  test("C1-1: binds ONLY the six allowlisted reviewer rows — a configured built-in row never enters the map", async () => {
    const leaf = await loadLeaf();
    // The projection legitimately carries built-in policy (S2w owns that); the loader must tolerate the row and still
    // bind only the six reviewer identities.
    const config = reviewerConfig({
      agent: { ...allAgents(), build: { model: "openai/gpt-5.6-sol", variant: "high", permission: { "*": "deny" } } },
    });
    const loaded = leaf.loadReviewerConfig(config);
    expect(typeof loaded).not.toBe("string"); // positive control: the built-in row does not reject the whole loader
    expect([...loaded.identities.keys()].sort()).toEqual([...leaf.REVIEWER_REQUIRED_AGENTS].sort());
    expect(loaded.identities.has("build")).toBe(false); // negative: the built-in is NOT a bound identity
    // ...and an event naming that built-in is refused at the context, whatever model it carries.
    await expect(
      guardFor(leaf, { config, session: persisted({ agent: "build" }) }).context(
        contextEvent({ agent: "build", model: { providerID: "openai", id: "gpt-5.6-sol", variant: "high" } }),
      ),
    ).rejects.toThrow(/the event agent is not one of the configured reviewer identities/);
  });

  test("C1-1: a model-less deny-only built-in row is ACCEPTED as a row (it must not reject the whole loader)", async () => {
    const leaf = await loadLeaf();
    // No `model` at all: a pure deny entry. Rejecting the whole config over it would let one S2w row disable review.
    const config = reviewerConfig({
      agent: { ...allAgents(), build: { permission: { "*": "deny" }, tools: { "*": false } } },
    });
    const loaded = leaf.loadReviewerConfig(config);
    expect(typeof loaded).not.toBe("string");
    expect(loaded.identities.size).toBe(leaf.REVIEWER_REQUIRED_AGENTS.length);
    // Positive control: an allowed reviewer still binds normally under that same config.
    expect((await guardFor(leaf, { config }).context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("C1-1: refuses a session that persists NO agent (missing evidence is never agreement)", async () => {
    const leaf = await loadLeaf();
    const record = persisted() as Record<string, unknown>;
    delete record.agent;
    await expect(guardFor(leaf, { session: record }).context(contextEvent())).rejects.toThrow(/the persisted session records no agent/);
  });

  const metadataShapes: Array<[string, unknown]> = [
    ["a missing expectedSha256", { relayOwner: "q178-reviewer-relay/v1", relayGeneration: "a".repeat(32), invocationID: "b".repeat(32) }],
    ["a fifth metadata key", { expectedSha256: sha256(USER_TEXT), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "a".repeat(32), invocationID: "b".repeat(32), extra: "x" }],
    ["an uppercase sha", { expectedSha256: sha256(USER_TEXT).toUpperCase(), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "a".repeat(32), invocationID: "b".repeat(32) }],
    ["a wrong owner literal", { expectedSha256: sha256(USER_TEXT), relayOwner: "someone-else", relayGeneration: "a".repeat(32), invocationID: "b".repeat(32) }],
    ["a short generation", { expectedSha256: sha256(USER_TEXT), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "abc", invocationID: "b".repeat(32) }],
    ["a numeric invocation ID", { expectedSha256: sha256(USER_TEXT), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "a".repeat(32), invocationID: 7 }],
  ];
  for (const [label, metadata] of metadataShapes) {
    test(`refuses metadata with ${label}`, async () => {
      const leaf = await loadLeaf();
      await expect(guardFor(leaf, { session: persisted({ metadata }) }).context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
    });
  }

  const messageShapes: Array<[string, unknown]> = [
    ["two user messages", [{ role: "user", content: [{ type: "text", text: USER_TEXT }] }, { role: "user", content: [{ type: "text", text: USER_TEXT }] }]],
    ["one user message with two text parts", [{ role: "user", content: [{ type: "text", text: USER_TEXT }, { type: "text", text: "more" }] }]],
    ["an assistant message before the user one", [{ role: "assistant", content: [{ type: "text", text: "history" }] }, { role: "user", content: [{ type: "text", text: USER_TEXT }] }]],
    ["a tool part in the user message", [{ role: "user", content: [{ type: "text", text: USER_TEXT }, { type: "tool", tool: "read" }] }]],
    ["no messages", []],
    ["a text whose hash differs from expectedSha256", [{ role: "user", content: [{ type: "text", text: "different bytes" }] }]],
  ];
  for (const [label, messages] of messageShapes) {
    test(`refuses ${label}`, async () => {
      const leaf = await loadLeaf();
      await expect(guardFor(leaf).context(contextEvent({ messages }))).rejects.toThrow(/reviewer isolation refused/);
    });
  }

  test("accepts a config that omits a variant only when the event omits it too (SYNTHETIC fixture)", async () => {
    const leaf = await loadLeaf();
    // SYNTHETIC: no real agent is absent-variant, so the omission is built here rather than claimed of a live agent.
    const config = JSON.stringify({ agent: absentVariantAgents() });
    const session = persisted({ agent: "asi-review-risk" });
    const ok = contextEvent({ agent: "asi-review-risk", model: { providerID: "openai", id: "gpt-5.6-sol" } });
    expect((await guardFor(leaf, { config, session }).context(ok)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // A variant the config does not declare is a mismatch, not a wildcard.
    const promoted = contextEvent({ agent: "asi-review-risk", model: { providerID: "openai", id: "gpt-5.6-sol", variant: "high" } });
    await expect(guardFor(leaf, { config, session }).context(promoted)).rejects.toThrow(/the effective model\/variant differs/);
  });

  // ── C1-2: a variant is explicit ABSENT or NONEMPTY. Empty is refused on BOTH sides and never means absent. ────────
  test("C1-2: refuses an explicit empty variant on the CONFIG side (empty is never absent)", async () => {
    const leaf = await loadLeaf();
    for (const agent of ["asi-review-readability", "asi-review-risk"]) {
      const config = JSON.stringify({ agent: { ...allAgents(), [agent]: { model: "openai/gpt-5.6-luna", variant: "" } } });
      expect(leaf.loadReviewerConfig(config)).toBe(`the reviewer config variant for ${agent} is empty`);
    }
  });

  test("C1-2: refuses an explicit empty variant on the EVENT side", async () => {
    const leaf = await loadLeaf();
    // An empty variant in the effective model is unreadable evidence, not an identity.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-luna", variant: "" })).toBeNull();
    // ...including the `:variant` suffix form that normalizes into an empty variant.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-luna:" })).toBeNull();
    // Positive controls: the same shape with a real variant, and with no variant at all, stays readable.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-luna", variant: "high" })).toEqual({ providerID: "openai", model: "gpt-5.6-luna", variant: "high" });
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-luna" })).toEqual({ providerID: "openai", model: "gpt-5.6-luna", variant: null });
  });

  test("C1-2: a genuine ABSENT variant is accepted on both sides (SYNTHETIC fixture, positive control)", async () => {
    const leaf = await loadLeaf();
    // No REAL agent is absent-variant: all six declare a nonempty variant. Absence is therefore exercised only by a
    // SYNTHETIC config where the variant key is omitted for real, never by claiming a real agent has none.
    const synthetic = JSON.stringify({ agent: absentVariantAgents() });
    const loaded = leaf.loadReviewerConfig(synthetic);
    expect(typeof loaded).not.toBe("string"); // positive control: the synthetic config is itself valid
    expect(loaded.identities.get("asi-review-risk").variant).toBeNull();
    // An event whose effective model also omits the variant binds, with the absence preserved as null.
    const session = persisted({ agent: "asi-review-risk" });
    const ok = contextEvent({ agent: "asi-review-risk", model: { providerID: "openai", id: "gpt-5.6-sol" } });
    expect((await guardFor(leaf, { config: synthetic, session }).context(ok)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // ...and `default` is never substituted for an absent variant: it is a mismatch, not a wildcard.
    const defaulted = contextEvent({ agent: "asi-review-risk", model: { providerID: "openai", id: "gpt-5.6-sol", variant: "default" } });
    await expect(guardFor(leaf, { config: synthetic, session }).context(defaulted)).rejects.toThrow(/the effective model\/variant differs/);
  });

  test("C1-2: a null or wrong-type variant is refused, never read as absent", async () => {
    const leaf = await loadLeaf();
    // CONFIG side: `variant: null` and a numeric variant are wrong types, not absence.
    const nullConfig = JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: null } } });
    expect(leaf.loadReviewerConfig(nullConfig)).toBe("the reviewer config variant for asi-review-risk is not a string");
    const numericConfig = JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: 7 } } });
    expect(leaf.loadReviewerConfig(numericConfig)).toBe("the reviewer config variant for asi-review-risk is not a string");
    // EVENT side: a null variant makes the effective model unreadable rather than absent.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-sol", variant: null })).toBeNull();
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-sol", variant: 7 })).toBeNull();
    // Positive control: a numeric variant on an allowed reviewer refuses rather than binding as absent.
    await expect(
      guardFor(leaf, { config: numericConfig }).context(contextEvent({ model: { providerID: "openai", id: "gpt-5.6-sol", variant: 7 } })),
    ).rejects.toThrow(/the reviewer config variant for asi-review-risk is not a string/);
  });

  test("C1-2: the repo fragment declares a NONEMPTY variant for all six agents (readability included)", async () => {
    // The fragment feeds the loader directly, so an explicit empty there would make the projection unusable.
    for (const [name, entry] of Object.entries(FRAGMENT_AGENTS)) {
      if (entry.variant !== undefined) expect([name, entry.variant === ""]).toEqual([name, false]);
    }
    // Positive control: the scan is not vacuous — every one of the six carries a nonempty variant.
    expect(Object.values(FRAGMENT_AGENTS).every((entry) => typeof entry.variant === "string" && entry.variant.length > 0)).toBe(true);
    // And the fragment's own readability entry is "high" (owner decision), never "" and never absent.
    expect(FRAGMENT_AGENTS["asi-review-readability"]!.variant).toBe("high");
  });

  test("C1-2: readability binds at variant high, and empty is refused on both sides", async () => {
    const leaf = await loadLeaf();
    // The fragment declares readability as openai/gpt-5.6-luna:high, so the event must carry exactly that.
    const session = persisted({ agent: "asi-review-readability" });
    const ok = contextEvent({ agent: "asi-review-readability", model: { providerID: "openai", id: "gpt-5.6-luna", variant: "high" } });
    expect((await guardFor(leaf, { session }).context(ok)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // An explicit EMPTY variant on either side is refused, and never treated as the declared high one.
    const emptyConfig = reviewerConfig({ agent: { ...allAgents(), "asi-review-readability": { model: "openai/gpt-5.6-luna", variant: "" } } });
    await expect(guardFor(leaf, { config: emptyConfig, session }).context(ok)).rejects.toThrow(
      /the reviewer config variant for asi-review-readability is empty/,
    );
    const emptyEvent = contextEvent({ agent: "asi-review-readability", model: { providerID: "openai", id: "gpt-5.6-luna", variant: "" } });
    await expect(guardFor(leaf, { session }).context(emptyEvent)).rejects.toThrow(/the event reports no readable effective model/);
    // An ABSENT variant is a mismatch against a declared high, not a wildcard, and so is a promoted one.
    const absentEvent = contextEvent({ agent: "asi-review-readability", model: { providerID: "openai", id: "gpt-5.6-luna" } });
    await expect(guardFor(leaf, { session }).context(absentEvent)).rejects.toThrow(/the effective model\/variant differs/);
    const promoted = contextEvent({ agent: "asi-review-readability", model: { providerID: "openai", id: "gpt-5.6-luna", variant: "max" } });
    await expect(guardFor(leaf, { session }).context(promoted)).rejects.toThrow(/the effective model\/variant differs from the configured identity/);
  });

  const configRefusals: Array<[string, unknown]> = [
    ["invalid JSON", "not json"],
    ["a non-object root", "[]"],
    ["no agent map", JSON.stringify({ plugins: [] })],
    ["an entry without a model string", JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { variant: "high" } } })],
    ["a model that is not provider/model", JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "gpt-5.6-sol", variant: "high" } } })],
    ["a non-string variant", JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: 3 } } })],
    ["a missing required identity", JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": undefined } })],
  ];
  for (const [label, config] of configRefusals) {
    test(`refuses a reviewer config with ${label}`, async () => {
      const leaf = await loadLeaf();
      // A missing entry must actually remove the key, not set it to undefined (JSON drops it either way).
      const payload = label === "a missing required identity" ? (() => { const agents = allAgents(); delete agents["asi-review-risk"]; return JSON.stringify({ agent: agents }); })() : config;
      const guard = guardFor(leaf, { config: payload as string });
      await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
    });
  }

  test("refuses when the reviewer config reader returns no bytes at all (never self-defaulted)", async () => {
    const leaf = await loadLeaf();
    const guard = leaf.createIsolationGuard({
      pluginDirectory: REVIEW_ARM_DIR,
      env: armEnv(),
      session: async () => persisted(),
      readReviewerConfig: () => undefined,
    });
    await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
  });

  test("refuses when the reviewer config reader throws (never a self-defaulted identity)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { config: () => { throw new Error("EACCES"); } });
    await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
  });

  test("refuses a denied provider alias and a fallback chain (MAJOR-2)", async () => {
    const leaf = await loadLeaf();
    const aliasConfig = reviewerConfig({ agent: { ...allAgents(), "asi-review-risk": { model: "astra/gpt-5.6-sol", variant: "high" } } });
    await expect(guardFor(leaf, { config: aliasConfig }).context(contextEvent())).rejects.toThrow(/refused/);
    const fallbackConfig = JSON.stringify({ agent: allAgents(), fallback: { "asi-review-risk": "opencode-go/glm-5.3-flash" } });
    await expect(guardFor(leaf, { config: fallbackConfig }).context(contextEvent())).rejects.toThrow(/refused/);
    const providerFallback = JSON.stringify({ agent: allAgents(), provider: { openai: { fallback: "opencode-go" } } });
    await expect(guardFor(leaf, { config: providerFallback }).context(contextEvent())).rejects.toThrow(/refused/);
    const aliasProvider = JSON.stringify({ agent: allAgents(), provider: { "astra-primary": { options: {} } } });
    await expect(guardFor(leaf, { config: aliasProvider }).context(contextEvent())).rejects.toThrow(/refused/);
    // Positive control: the unmodified config is accepted, so the refusal above is about the alias/fallback only.
    expect((await guardFor(leaf).context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("a true replay is idempotent; a replay binding a different relayGeneration is refused", async () => {
    const leaf = await loadLeaf();
    // One guard and one mutable session record, so the SAME instance sees the relay re-register mid-session.
    let record: unknown = persisted();
    const guard = leaf.createIsolationGuard({
      pluginDirectory: REVIEW_ARM_DIR,
      env: armEnv(),
      session: async () => record,
      readReviewerConfig: () => reviewerConfig(),
    });
    const first = contextEvent();
    await guard.context(first);
    await guard.context(contextEvent()); // identical binding: a true replay is idempotent
    // Same prompt bytes, same invocation, a DIFFERENT relayGeneration: a new relay run, not a replay of the bound one.
    record = persisted({
      metadata: { expectedSha256: sha256(USER_TEXT), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "c".repeat(32), invocationID: "b".repeat(32) },
    });
    await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
    // The generation is part of the bound key, so restoring it makes the same input acceptable again (still bound).
    record = persisted();
    await guard.context(contextEvent());
    // A changed input under the ORIGINAL generation is refused.
    await expect(guard.context(contextEvent({ messages: [{ role: "user", content: [{ type: "text", text: "second prompt" }] }] }))).rejects.toThrow(/refused/);
  });

  // ── C1-3: the accepted binding freezes the reviewer IDENTITY, not just the relay metadata ─────────────────────────
  test("C1-3: a later context with a DIFFERENT valid binding for the same session is refused (changed identity)", async () => {
    const leaf = await loadLeaf();
    // One guard, one mutable session record: the same session is re-presented under a different VALID reviewer.
    let record: unknown = persisted();
    const guard = leaf.createIsolationGuard({
      pluginDirectory: REVIEW_ARM_DIR,
      env: armEnv(),
      session: async () => record,
      readReviewerConfig: () => reviewerConfig(),
    });
    // Both bindings are individually valid: risk@sol/high and resilience@luna/high. Only the identity differs.
    await guard.context(contextEvent());
    record = persisted({ agent: "asi-review-resilience" });
    await expect(
      guard.context(contextEvent({ agent: "asi-review-resilience", model: effectiveModel("asi-review-resilience") })),
    ).rejects.toThrow(/a second, different reviewer identity was bound to the same reviewer session/);
    // The original identity still works: the refusal did not corrupt the frozen binding.
    record = persisted();
    expect((await guard.context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("C1-3: an identical replay is still idempotent (positive control for the identity freeze)", async () => {
    const leaf = await loadLeaf();
    let record: unknown = persisted();
    const guard = leaf.createIsolationGuard({
      pluginDirectory: REVIEW_ARM_DIR,
      env: armEnv(),
      session: async () => record,
      readReviewerConfig: () => reviewerConfig(),
    });
    await guard.context(contextEvent());
    await guard.context(contextEvent()); // identical identity + metadata: a true replay
    // The binding is frozen on the first accept, so the same identity keeps working after a re-read.
    record = persisted();
    expect((await guard.context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("refuses a malformed session id", async () => {
    const leaf = await loadLeaf();
    await expect(guardFor(leaf).context(contextEvent({ sessionID: "bad id!" }))).rejects.toThrow(/reviewer isolation refused/);
    await expect(guardFor(leaf).context(contextEvent({ sessionID: undefined }))).rejects.toThrow(/reviewer isolation refused/);
  });

  test("refuses when the session cannot be read at all", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { session: null });
    await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
  });
});

// ── D. Tool hook ────────────────────────────────────────────────────────────────────────────────────────────────────

describe("D. every tool.execute.before throws", () => {
  test("throws for built-ins, plugin tools and unknown future tools alike", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf);
    const tools = ["shell", "read", "grep", "glob", "edit", "write", "patch", "subagent", "webfetch", "websearch", "execute", "question", "skill", "sandbox_read", "host_git_commit", "a-future-tool"];
    for (const tool of tools) {
      await expect(guard.beforeTool({ tool, sessionID: "ses_reviewer1", input: {} })).rejects.toThrow(leaf.TOOL_REFUSAL);
    }
  });

  test("throws even for a malformed or empty event", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf);
    for (const event of [undefined, null, {}, { tool: 7 }, "shell"]) {
      await expect(guard.beforeTool(event)).rejects.toThrow(leaf.TOOL_REFUSAL);
    }
  });

  test("the entry registers the context replacement and the tool throw, and nothing else", async () => {
    const source = readFileSync(ENTRY, "utf8");
    expect(source).toMatch(/ctx\.session\.hook\(\s*["']context["']/);
    expect(source).toMatch(/ctx\.tool\.hook\(\s*["']execute\.before["']/);
    expect(source).not.toMatch(/ctx\.tool\.transform|ctx\.permission|execute\.after/);
    // S2A-4b-1: the entry imports the leaf plus the ONE reviewed filesystem exception (node:fs, plan C5). No spawn, no
    // network, no relay core, no broker client and no path module: every path is built from the canonical reviewer root.
    const specifiers = [...source.matchAll(/^\s*import[^"']*["']([^"']+)["']/gm)].map((match) => match[1]!);
    expect(specifiers.sort()).toEqual(["./lib/reviewer-isolation-policy.ts", "node:fs"]);
    // The plugin path is the module's own directory, never the workspace and never a caller-supplied location.
    expect(source).toContain('typeof import.meta.dir === "string" ? import.meta.dir : ""');
    expect(source).not.toMatch(/pluginDirectory:\s*ctx\??\.location/);
    // The config bytes are read through the same bounded, no-follow reader the measured init uses.
    expect(source).toContain("readBoundedFile(configPath");
  });

  test("V07: a failed init keeps the denial contract: hooks ARE registered, arming is withheld, nothing stages", async () => {
    const entry = (await import(ENTRY)).default;
    const hooks: string[] = [];
    let contextCallback: ((event: any) => Promise<never>) | null = null;
    const ctx = {
      location: { directory: REVIEW_ARM_DIR },
      session: {
        get: async () => persisted(),
        hook: async (name: string, fn: (event: any) => Promise<never>) => { hooks.push(`session:${name}`); contextCallback = fn; },
      },
      tool: { hook: async (name: string) => { hooks.push(`tool:${name}`); } },
    };
    // This module is loaded from the repo, not from the reviewer arm directory, and no launcher variables are set, so the
    // measured init cannot pass. S2A-4b REPLACES the old "zero hooks" expectation: the entry now registers deny-only
    // FIRST and arms LAST, so both hooks exist and the surviving callback refuses everything without staging.
    await expect(entry.setup(ctx)).rejects.toThrow(/reviewer isolation refused/);
    expect(hooks).toEqual(["session:context", "tool:execute.before"]);
    expect(contextCallback).not.toBeNull();
    await expect(contextCallback!({ sessionID: "ses_warmup-1", agent: "asi-review-risk", messages: [{ role: "user", content: [{ type: "text", text: "q178-reviewer-warm-up/v1" }] }] })).rejects.toThrow(
      /deny-only/,
    );
    expect(entry.id).toBe("reviewer-server-isolation");
  });

  test("V07: an ARMED setup proceeds and registers both hooks (positive control, real entry bytes)", async () => {
    // S2A-4b-1: arming now requires the complete measured init, so the positive control lives in the W group below, where
    // a full reviewer root (config, control manifest, binding, staging) is built and the same shipped bytes are loaded.
    // The three-variable contract this test used to assert is gone: a THIRD variable is required and its absence refuses.
    const entry = (await import(ENTRY)).default;
    const hooks: string[] = [];
    const ctx = {
      location: { directory: REVIEW_ARM_DIR },
      session: { get: async () => persisted(), hook: async (name: string) => { hooks.push(`session:${name}`); } },
      tool: { hook: async (name: string) => { hooks.push(`tool:${name}`); } },
    };
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries({
      OPENCODE_V2_REVIEWER_ROOT: REVIEW_ROOT,
      OPENCODE_V2_REVIEWER_ARM_DIR: REVIEW_ARM_DIR,
      OPENCODE_V2_REVIEWER_LOCATION: REVIEW_LOCATION,
    })) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    try {
      // The third generation variable is ABSENT, so arming is withheld even though the root variables are canonical.
      await expect(entry.setup(ctx)).rejects.toThrow(/reviewer isolation refused/);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(hooks.sort()).toEqual(["session:context", "tool:execute.before"]);
  });
});

// ── E. Launcher refusals (zero spawn) ───────────────────────────────────────────────────────────────────────────────

function pinnedVersion(): string {
  const match = /V2R_EXPECTED_VERSION="([^"]+)"/.exec(readFileSync(CONF, "utf8"));
  if (!match) throw new Error("reviewer launcher conf has no pinned version");
  return match[1]!;
}

/** S2a-1: the six reviewer identities, sorted, exactly as the leaf's REVIEWER_REQUIRED_AGENTS. */
const REVIEWER_AGENT_NAMES = Object.keys(FRAGMENT_AGENTS).sort();
const sha256File = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/**
 * S2a-1 fixture manifest v1. It mirrors the installer's derivation over the SYNTHETIC fixture tree so the REAL launcher
 * measures real field values. It is deliberately tolerant: a fixture whose config cannot yield a manifest still gets a
 * syntactically valid one, so the launcher reaches its OWN (earlier) structural refusal instead of failing here.
 */
function fixtureManifest(root: string, pluginsDir: string, configFile: string, binary: string | null): Record<string, any> {
  let config: any = {};
  try { config = JSON.parse(readFileSync(configFile, "utf8")); } catch { config = {}; }
  const rawAgents = config && typeof config.agent === "object" && config.agent !== null ? config.agent : {};
  const agents: Record<string, any> = {};
  for (const name of REVIEWER_AGENT_NAMES) {
    const row = rawAgents[name];
    if (!row || typeof row !== "object" || typeof row.model !== "string") {
      agents[name] = { providerID: null, id: null, variant: null, promptSha256: null };
      continue;
    }
    const slash = row.model.indexOf("/");
    const variant = Object.hasOwn(row, "variant") && typeof row.variant === "string" ? row.variant : null;
    agents[name] = {
      providerID: slash > 0 ? row.model.slice(0, slash) : null,
      id: slash > 0 ? row.model.slice(slash + 1) : null,
      variant,
      promptSha256: typeof row.prompt === "string" ? sha256(row.prompt) : null,
    };
  }
  // S2a-1 r1-4: the bound built-in policy is the PINNED set, not "whatever looks disabled".
  const deniedBuiltins = PINNED_BUILTINS.slice().sort();
  const fileSha = (file: string) => { try { return sha256File(file); } catch { return "0".repeat(64); } };
  return {
    schemaVersion: 1,
    kind: "q178-reviewer-manifest/v1",
    roots: {
      reviewerRoot: root,
      configHome: join(root, "config"),
      dataHome: join(root, "data"),
      stateHome: join(root, "state"),
      cacheHome: join(root, "cache"),
      location: join(root, "location"),
      controlDir: join(root, "control"),
      pluginsDir: join(root, "config/opencode/plugins"),
      configFile: join(root, "config/opencode/opencode.json"),
    },
    binary: { version: pinnedVersion(), path: binary ? realpathSync(binary) : join(root, "missing-binary"), sha256: binary ? fileSha(binary) : "0".repeat(64) },
    configSha256: fileSha(configFile),
    profile: { sha256: fileSha(PROFILE) },
    // S2a-1 fix r2-GAP: the reviewed LAUNCHER bytes are part of the launch/discovery policy, so the manifest binds them
    // exactly like the two sourced confs. The fixture launcher copies are byte-identical to the repo launcher.
    launchPolicy: { reviewerConfSha256: fileSha(CONF), sharedConfSha256: fileSha(join(ROOT, "scripts/secure-launcher.conf")), launcherSha256: fileSha(LAUNCHER) },
    plugins: {
      "reviewer-server-isolation.ts": fileSha(join(pluginsDir, "reviewer-server-isolation.ts")),
      "lib/reviewer-isolation-policy.ts": fileSha(join(pluginsDir, "lib/reviewer-isolation-policy.ts")),
    },
    agents,
    deniedBuiltins,
  };
}

/** S2a-1: the exact manifest paths the installer writes (conf-pinned) for a fixture home. */
const fixtureManifestPath = (home: string) => join(home, ".local/share/opencode-v2-reviewer/control/q178-reviewer-manifest-v1.json");
const fixtureAnchorPath = (home: string) => join(home, ".local/share/opencode-v2/config/opencode/.q178-reviewer-manifest-v1.anchor");

interface Fixture {
  home: string;
  root: string;
  cwd: string;
  log: string;
  fakeNono: string;
  credentialFile: string;
  /** Set only when the fixture installed a fake JSON runtime: the environment IT observed (C2-2). */
  helperEnv?: string;
  /** S2A-2: where a `serveRecorder` binary writes the environment and argv it was handed (synthetic values only). */
  serverLog: string;
  /** S2A-4b-2b-1: the installer-provisioned launcher-only commit directory and the warm-up binding directory. */
  commitDir: string;
  warmupDir: string;
}

function fixture(name: string, options: {
  passwordMode?: number;
  noPassword?: boolean;
  emptyPassword?: boolean;
  secretsMode?: number;
  noBinary?: boolean;
  version?: string;
  noConfig?: boolean;
  configBody?: string;
  configObject?: unknown;
  symlinkRoot?: boolean;
  noIsolationModule?: boolean;
  locationDirty?: boolean;
  poolKey?: boolean;
  anchor?: string | null;
  subtreeEscape?: boolean;
  /** One extra on-disk module under the discovery directory (C2-1 negative control). */
  extraModule?: string;
  /** A symlinked component that still resolves INSIDE the reviewer root (V07). */
  symlinkedConfigComponent?: boolean;
  /** A world-writable module or config file: present, non-empty and confined, but not owner-controlled (V07). */
  moduleMode?: number;
  configMode?: number;
  /** A two-line POOL_PROXY_KEY: passes `-f`/`-s` and then fails the one-line read (C2-2). */
  multilinePoolKey?: boolean;
  /** S2a-1: copy the REAL entry/leaf bytes into the discovered arm instead of the synthetic stubs. */
  realModules?: boolean;
  /** S2a-1: override one module's source (used to exercise the pinned import closure). */
  moduleSource?: { entry?: string; leaf?: string };
  /** S2a-1: replace the discovered isolation entry with a symlink to identical bytes outside discovery. */
  symlinkEntry?: boolean;
  /** S2a-1: do NOT write a reviewer manifest v1 (a missing-input fixture). */
  noManifest?: boolean;
  /** S2a-1: mutate the manifest object BEFORE both copies are written (a field mismatch in BOTH copies). */
  manifestOverride?: (manifest: any) => any;
  /** S2a-1: mutate ONLY the reviewer-writable control copy after writing (a one-byte copy mismatch). */
  manifestControlOnly?: (bytes: string) => string;
  /**
   * S2a-1 r1-9(b): make the pinned `.bin` entry a SYMLINK to a real executable elsewhere, so the alias and the resolved
   * serving path differ. The manifest binds the resolved file, and `serve` must receive that resolved path.
   */
  aliasedBinary?: boolean;
  /** S2a-1 r1-9(c): a group/other-writable ANCESTOR of the trusted anchor/binary path (not the leaf). */
  unsafeAncestor?: string;
  /** S2A-2: the exact bytes of the seed file (default: the 32-byte synthetic SEED). */
  seedBytes?: Buffer;
  /** S2A-2: the fake nono execs the argv after `--` (after logging it) instead of exiting, so the real bootstrap runs. */
  passThroughNono?: boolean;
  /** S2A-2: on `serve` the fake binary records `env | sort` and its argv to <home>/server-env.log (0600) and exits 0. */
  serveRecorder?: boolean;
  /** S2A-3: omit one of the two installer-provisioned readiness directories. */
  noReadiness?: "readiness" | "staging";
  /** S2A-3: the mode of readiness/ (default 0700). */
  readinessMode?: number;
  /** S2A-3: entries planted in readiness/ and readiness-staging/ (files 0600, directories 0700, dangling symlinks). */
  readinessEntries?: Record<string, "file" | "dir" | "symlink">;
  stagingEntries?: Record<string, "file" | "dir" | "symlink">;
  /** S2A-4b-2b-1: the installer-provisioned readiness-commit/ and control/warmup/ (0700, like the readiness slot). */
  noCommit?: boolean;
  noWarmup?: boolean;
  commitMode?: number;
  warmupMode?: number;
  commitEntries?: Record<string, "file" | "dir" | "symlink">;
  warmupEntries?: Record<string, "file" | "dir" | "symlink">;
  /** S2A-4b-2a-2 fix 2 (3c): hold the prompt response at a bounded gate until this path exists. */
  serveStubGate?: string;
  /** S2A-4b-2a-2: which fixed HTTP-double shape the fake nono serves (`no-handoff` = no listener at all). */
  serveStubMode?: "ok" | "prompt" | "queued" | "generic" | "short" | "no-handoff" | "hold-bind" | "bind-refused" | "admission-session" | "admission-text" | "admission-type" | "admission-id" | "admission-status" | "late-info" | "pending-empty" | "pending-user" | "pending-then-terminal" | "pending-user-then-terminal" | "pending-bound" | "message-3" | "message-idle-only" | "message-idle-outcome" | "message-idle-error-type" | "message-idle-error-message" | "message-user-text" | "message-user-id" | "message-user-foreign-id" | "message-non200-pending" | "message-non200-terminal" | "message-missing-data" | "message-data-not-array" | "message-overflow" | "message-overflow-invalid" | "message-short" | "message-pending-slow" | "delete-500" | "delete-positive-length" | "absence-200" | "absence-401" | "absence-wrong-tag" | "absence-session-mismatch" | "absence-message-mismatch" | "absence-message-id-mismatch" | "absence-late" | "delete-200" | "delete-202" | "absence-wrong-credential" | "absence-empty" | "hold-absence" | "stage-foreign" | "stage-adopted" | "stay" | "stay-published" | "stop-on-term-143" | "bind-refused-exit-6";
  /** S2A-4b-2a-2 fix 1 (B4): the double expects a DIFFERENT credential than the frame carries, so the run must refuse. */
  serveStubWrongCredential?: boolean;
  /** S11b: a DIFFERENT credential expectation at the post-DELETE absence GET only. */
  serveStubAbsenceWrongCredential?: boolean;
  /** S2A-4b-2b-3b-0: the bounded term gate, the INDEPENDENT normal-release gate and the renderer start ID. */
  serveStubTermGate?: string;
  serveStubNormalGate?: string;
  serveStubStartID?: string;
} = {}): Fixture {
  const home = join(scratch, name);
  const realRoot = join(home, ".local/share/opencode-v2-reviewer");
  mkdirSync(home, { recursive: true });
  chmodSync(home, 0o700); // PART A: every fixture announces its mode; never inherit the process umask
  mkdirSync(join(realRoot, "control"), { recursive: true });
  chmodSync(realRoot, 0o700);
  chmodSync(join(realRoot, "control"), 0o700);
  const root = realRoot;
  // S2A-3 / S2A-4b-2b-1: the INSTALLER provisions the readiness slot, the launcher-only readiness-commit directory and the
  // warm-up binding directory (all 0700); the launcher never creates any of them, so a fixture that needs a working launch
  // must carry all four exactly as the installer would have left them.
  const provisioned: Array<[string, boolean, Record<string, "file" | "dir" | "symlink"> | undefined, number]> = [
    ["readiness", options.noReadiness === "readiness", options.readinessEntries, options.readinessMode ?? 0o700],
    ["readiness-staging", options.noReadiness === "staging", options.stagingEntries, 0o700],
    ["readiness-commit", options.noCommit === true, options.commitEntries, options.commitMode ?? 0o700],
    ["control/warmup", options.noWarmup === true, options.warmupEntries, options.warmupMode ?? 0o700],
  ];
  for (const [dirName, skip, entries, mode] of provisioned) {
    if (skip) continue;
    const dir = join(realRoot, dirName);
    mkdirSync(dir, { recursive: true });
    for (const [name, kind] of Object.entries(entries ?? {})) {
      if (kind === "dir") { mkdirSync(join(dir, name)); chmodSync(join(dir, name), 0o700); }
      else if (kind === "symlink") symlinkSync(join(realRoot, "no-such-target"), join(dir, name));
      else { writeFileSync(join(dir, name), `stale-${name}\n`); chmodSync(join(dir, name), 0o600); }
    }
    chmodSync(dir, mode);
  }
  if (options.symlinkRoot) symlinkSync(realRoot, join(home, "reviewer-symlink"));
  // V07: the `config` component of the launcher's own path is a symlink that still resolves INSIDE the reviewer root.
  // `realpath -m` hides it (it canonicalizes), so only a component walk can see it.
  const configStore = options.symlinkedConfigComponent ? join(realRoot, "config-store") : join(realRoot, "config");
  mkdirSync(join(configStore, "opencode"), { recursive: true });
  chmodSync(configStore, 0o700);
  chmodSync(join(configStore, "opencode"), 0o700);
  if (options.symlinkedConfigComponent) symlinkSync(configStore, join(realRoot, "config"));

  const binDir = join(home, ".local/share/opencode-v2/prefix/node_modules/.bin");
  mkdirSync(binDir, { recursive: true });
  // PART A: every ANCESTOR the fixture creates states its own mode. The S2a-1 anchor/binary chain gate refuses a
  // group/other-writable ancestor, and `mkdirSync` would otherwise inherit the invoking umask (0775 under 0002).
  for (const dir of [".local", ".local/share", ".local/share/opencode-v2", ".local/share/opencode-v2/prefix", ".local/share/opencode-v2/prefix/node_modules"]) {
    chmodSync(join(home, dir), 0o755);
  }
  chmodSync(binDir, 0o700);
  if (!options.noBinary) {
    const binTarget = join(binDir, "opencode2");
    // The recorder is written BEFORE the manifest, so the manifest binds these exact bytes.
    // The recorder runs AFTER the real confined bootstrap, so the double cannot know the derived password: it requires
    // only that a Basic credential ARRIVED (exact-value proof for that route lives in describe X).
    const stub = writeServeStub(home, { expectFixedCredential: false, termGate: options.serveStubTermGate, normalGate: options.serveStubNormalGate, startID: options.serveStubStartID });
    // The recorder runs AFTER the real bootstrap, so it adopts the GENERATED start ID from the environment rather than
    // the double's fixed one and hands it to the ONE renderer. This is the real-bootstrap plumbing for 3b-0.
    const adopted = stub.args.slice();
    adopted[adopted.length - 1] = '"$OPENCODE_V2_REVIEWER_START_ID"';
    const recorder = options.serveRecorder
      ? `if [ "$1" = "serve" ]; then umask 077; { env | sort; printf 'ARGV: %s\\n' "$*"; } > "${join(home, "server-env.log")}"; exec "/usr/bin/python3" "${stub.script}" "${stub.log}" "${options.serveStubMode ?? "ok"}" "${options.serveStubGate ?? ""}" ${adopted.join(" ")}; fi\n`
      : "";
    writeFileSync(binTarget, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${options.version ?? pinnedVersion()}"; exit 0; fi\n${recorder}exit 0\n`);
    chmodSync(binTarget, 0o755);
    if (options.aliasedBinary) {
      // The `.bin` entry becomes a SYMLINK to a real executable in a different directory, exactly like npm's layout.
      // The manifest binds the RESOLVED file; `serve` must be handed that file, never this alias.
      const realDir = join(home, "real-bin");
      mkdirSync(realDir, { recursive: true });
      chmodSync(realDir, 0o755);
      const realBin = join(realDir, "opencode2-real");
      writeFileSync(realBin, readFileSync(binTarget));
      chmodSync(realBin, 0o755);
      rmSync(binTarget);
      symlinkSync(realBin, binTarget);
    }
  }
  // The POOL_PROXY_KEY file the owner provisions privately (the systemd unit loads it as a credential).
  const secretsDir = join(realRoot, "secrets");
  if (!options.noPassword || options.secretsMode !== undefined) {
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    chmodSync(secretsDir, options.secretsMode ?? 0o700);
  }
  if (!options.noPassword) {
    writeFileSync(join(secretsDir, "server-password"), options.emptyPassword ? Buffer.alloc(0) : (options.seedBytes ?? SEED));
    chmodSync(join(secretsDir, "server-password"), options.passwordMode ?? 0o600);
  }
  const plugins = join(realRoot, "config/opencode/plugins");
  mkdirSync(join(plugins, "lib"), { recursive: true });
  chmodSync(plugins, 0o700);
  chmodSync(join(plugins, "lib"), 0o700);
  if (!options.noIsolationModule) {
    // S2a-1 r1-3: the reviewed dependency inventory is authoritative for the REAL approved bytes, so a fixture that is
    // not explicitly overriding a module carries those exact bytes (a zero-import stub could never pass the inventory).
    const entrySource = options.moduleSource?.entry ?? readFileSync(ENTRY, "utf8");
    const leafSource = options.moduleSource?.leaf ?? readFileSync(LEAF, "utf8");
    writeFileSync(join(plugins, "reviewer-server-isolation.ts"), entrySource);
    writeFileSync(join(plugins, "lib/reviewer-isolation-policy.ts"), leafSource);
    chmodSync(join(plugins, "reviewer-server-isolation.ts"), 0o644);
    chmodSync(join(plugins, "lib/reviewer-isolation-policy.ts"), 0o644);
    if (options.symlinkEntry) {
      const target = join(home, "entry-target.ts");
      writeFileSync(target, entrySource);
      chmodSync(target, 0o644);
      rmSync(join(plugins, "reviewer-server-isolation.ts"));
      symlinkSync(target, join(plugins, "reviewer-server-isolation.ts"));
    }
    if (options.moduleMode !== undefined) {
      chmodSync(join(plugins, "reviewer-server-isolation.ts"), options.moduleMode);
      chmodSync(join(plugins, "lib/reviewer-isolation-policy.ts"), options.moduleMode);
    }
  }
  if (options.extraModule !== undefined) {
    mkdirSync(join(plugins, dirname(options.extraModule)), { recursive: true });
    chmodSync(join(plugins, dirname(options.extraModule)), 0o700);
    writeFileSync(join(plugins, options.extraModule), "export default {};\n");
    chmodSync(join(plugins, options.extraModule), 0o644);
  }
  if (!options.noConfig) {
    const body = options.configObject !== undefined ? JSON.stringify(options.configObject) : (options.configBody ?? reviewerConfig({ plugins: [] }));
    // With `symlinkedConfigComponent` the `config` entry above is a symlink, so this write lands in the real store while
    // the launcher is pointed at the aliased path: the bytes are identical and only the path component differs.
    writeFileSync(join(realRoot, "config/opencode/opencode.json"), body);
    chmodSync(join(configStore, "opencode/opencode.json"), options.configMode ?? 0o644);
  }
  const location = join(realRoot, "location");
  mkdirSync(location, { recursive: true });
  chmodSync(location, 0o700);
  if (options.locationDirty) {
    writeFileSync(join(location, "stray.txt"), "x\n");
    chmodSync(join(location, "stray.txt"), 0o644);
  }
  // A subtree that resolves outside the reviewer root: the data root is a symlink to another directory.
  if (options.subtreeEscape) {
    const elsewhere = join(home, "elsewhere-data");
    mkdirSync(elsewhere, { recursive: true });
    chmodSync(elsewhere, 0o700);
    symlinkSync(elsewhere, join(realRoot, "data"));
  }
  if (options.anchor !== null && options.anchor !== undefined) {
    writeFileSync(join(realRoot, "config/opencode/.q178-projection-anchor"), options.anchor);
    chmodSync(join(realRoot, "config/opencode/.q178-projection-anchor"), 0o644);
  }

  // S2a-1: install the manifest v1 and its trusted anchor as the installer would, so the launcher's measurement is the
  // real gate in every positive control. Modes are explicit (0644) so neither copy is group/other writable.
  if (!options.noManifest) {
    const binary = options.noBinary ? null : join(binDir, "opencode2");
    const configFile = join(realRoot, "config/opencode/opencode.json");
    let manifest = fixtureManifest(realRoot, plugins, configFile, binary);
    if (options.manifestOverride) manifest = options.manifestOverride(manifest);
    const bytes = JSON.stringify(manifest, null, 2) + "\n";
    writeFileSync(fixtureManifestPath(home), bytes);
    chmodSync(fixtureManifestPath(home), 0o644);
    mkdirSync(dirname(fixtureAnchorPath(home)), { recursive: true });
    chmodSync(join(home, ".local/share/opencode-v2"), 0o700);
    chmodSync(join(home, ".local/share/opencode-v2/config"), 0o700);
    chmodSync(dirname(fixtureAnchorPath(home)), 0o700);
    writeFileSync(fixtureAnchorPath(home), bytes);
    chmodSync(fixtureAnchorPath(home), 0o644);
    if (options.manifestControlOnly) {
      writeFileSync(fixtureManifestPath(home), options.manifestControlOnly(bytes));
      chmodSync(fixtureManifestPath(home), 0o644);
    }
  }

  // S2a-1 r1-9(c): an ancestor (not the leaf) that any other account can write. The chain gate must refuse this even
  // though the manifest file itself is perfectly safe.
  if (options.unsafeAncestor !== undefined) {
    chmodSync(join(home, options.unsafeAncestor), 0o777);
  }

  const credentialFile = join(home, "credentials/pool-proxy-key");
  mkdirSync(join(home, "credentials"), { recursive: true });
  chmodSync(join(home, "credentials"), 0o700);
  if (options.poolKey !== false) {
    // A two-line credential passes `-f`/`-s` and then fails the one-line read, which is what must stop `exec`.
    writeFileSync(credentialFile, options.multilinePoolKey ? `${POOL}\n${POOL}\n` : `${POOL}\n`);
    chmodSync(credentialFile, 0o600); // the owner provisions it 0600; the launcher refuses anything looser
  }

  const log = join(home, "nono.log");
  const fakeNono = join(home, "nono");
  // `$*` is flattened to one line: the sandboxed wrapper is a multi-line literal, and a raw echo would split the
  // recorded argv. The environment dump follows, so both argv and env are inspectable.
  // S2A-4b-2a-2: every non-pass-through fixture now tails with the ONE framed handoff line on fd 9 plus the fixed HTTP
  // double, because the serve path calls the driver after listen. A refusal that happens BEFORE the spawn still leaves
  // `nono.log` absent (the fake nono is never invoked), so the zero-spawn assertions keep their meaning. `no-handoff`
  // withholds the line so the handoff-failure path has a fixture.
  const stub = writeServeStub(home, { expectFixedCredential: !options.passThroughNono, wrongCredential: options.serveStubWrongCredential === true, absenceWrongCredential: options.serveStubAbsenceWrongCredential === true, termGate: options.serveStubTermGate, normalGate: options.serveStubNormalGate, startID: options.serveStubStartID });
  const tail = options.passThroughNono
    ? `while [ "$#" -gt 0 ]; do if [ "$1" = "--" ]; then shift; break; fi; shift; done\nexec "$@"\n`
    : `${serveStubTail(home, stub, options.serveStubMode ?? "ok", options.serveStubGate ?? "")}\n`;
  writeFileSync(fakeNono, `#!/bin/sh\n: >> "${join(home, "nono-touched")}"\ncase "$*" in *validate*|*--dry-run*) exit 0;; esac\n{ printf 'ARGS: %s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')"; env | sort; } > "${log}"\n${tail}`);
  chmodSync(fakeNono, 0o755);
  return { home, root, cwd: join(realRoot, "control"), log, fakeNono, credentialFile, serverLog: join(home, "server-env.log"), commitDir: join(realRoot, "readiness-commit"), warmupDir: join(realRoot, "control/warmup") };
}

/**
 * C2-2 harness: a directory holding a FAKE JSON runtime named `bun`, earlier on PATH than any real one. The launcher
 * resolves `bun` for its config helper, so this records the environment that helper actually inherits — the preflight
 * surface the ambient credential variables used to reach.
 */
function fakeHelperDirectory(home: string): { dir: string; log: string } {
  const dir = join(home, "fake-runtime");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  const log = join(home, "helper-env.log");
  const fakeBun = join(dir, "bun");
  writeFileSync(fakeBun, `#!/bin/sh\n{ printf 'HELPER-ARGS: %s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')"; env | sort; } > "${log}"\nexit 0\n`);
  chmodSync(fakeBun, 0o755);
  return { dir, log };
}

/** Every `KEY=value` line a dump recorded, so a test can assert presence/absence of one name without guessing formats. */
function dumpedEnv(logPath: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(logPath)) return out;
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) out.set(match[1]!, match[2]!);
  }
  return out;
}

/**
 * A temporary, self-contained copy of the launcher repo surface (launcher, its conf, the shared conf and the profile),
 * so a test can exercise an EDITED conf through the real launcher without touching the worktree. `edit` receives the
 * reviewer conf text and returns the replacement; omitting it copies the bytes unchanged.
 */
function repoCopyWith(name: string, launcher: string, conf: string, profile: string): { launcher: string } {
  const root = join(scratch, `repo-copy-${name}`);
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "nono/profile"), { recursive: true });
  // PART A (C3-T1): a fixture copy REPRODUCES the owner's checkout layout (scripts/ 0755, launcher 0755,
  // confs/profile 0644) with EXPLICIT modes, so the focused suite can never inherit the invoking umask. The
  // launcher-executing tests all run this copy, never the in-repo path.
  chmodSync(root, 0o755);
  chmodSync(join(root, "scripts"), 0o755);
  chmodSync(join(root, "nono"), 0o755);
  chmodSync(join(root, "nono/profile"), 0o755);
  const target = join(root, "scripts/start-secure-opencode-v2-reviewer");
  writeFileSync(target, launcher);
  chmodSync(target, 0o755);
  writeFileSync(join(root, "scripts/secure-launcher-v2-reviewer.conf"), conf);
  chmodSync(join(root, "scripts/secure-launcher-v2-reviewer.conf"), 0o644);
  // The reviewer conf sources the shared one for the project roots and NONO_BIN; copy the live bytes.
  writeFileSync(join(root, "scripts/secure-launcher.conf"), readFileSync(join(ROOT, "scripts/secure-launcher.conf"), "utf8"));
  chmodSync(join(root, "scripts/secure-launcher.conf"), 0o644);
  writeFileSync(join(root, "nono/profile/opencode-v2-reviewer-secure.json"), profile);
  chmodSync(join(root, "nono/profile/opencode-v2-reviewer-secure.json"), 0o644);
  return { launcher: target };
}

function reviewerRepoCopy(name: string, edit?: (conf: string) => string): { launcher: string } {
  const conf = readFileSync(CONF, "utf8");
  return repoCopyWith(name, readFileSync(LAUNCHER, "utf8"), edit ? edit(conf) : conf, readFileSync(PROFILE, "utf8"));
}

/**
 * PART A (C3-T1): the ONE default launcher every behavioural test runs. It is a fixture copy (launcher + BOTH
 * confs + profile) with explicit modes, never the worktree's `scripts/start-secure-opencode-v2-reviewer`, so a
 * checkout created under umask 0002 cannot refuse its own group-writable `scripts/` directory or conf and fail the
 * suite for a reason unrelated to the code under test.
 */
let defaultLauncherPath: string | null = null;
function defaultLauncher(): string {
  if (defaultLauncherPath === null) defaultLauncherPath = reviewerRepoCopy("launch-default").launcher;
  return defaultLauncherPath;
}

function launch(f: Fixture, extra: Record<string, string> = {}, args: string[] = [], launcher: string = defaultLauncher()) {
  return run(["bash", launcher, ...args], {
    cwd: f.cwd,
    env: {
      HOME: f.home,
      NONO_BIN: f.fakeNono,
      Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile,
      ...extra,
    },
  });
}

describe("E. reviewer launcher refusals spawn nothing", () => {
  test("config pins the reviewer root, port 4198, the profile and the isolation module list", () => {
    const conf = readFileSync(CONF, "utf8");
    // C2-3: the endpoint is a LITERAL, not a default an ambient override can replace.
    expect(conf).toContain('V2R_PORT="4198"');
    expect(conf).not.toContain("OPENCODE_V2_REVIEWER_PORT");
    expect(conf).toContain('V2R_HOSTNAME="${OPENCODE_V2_REVIEWER_HOSTNAME:-127.0.0.1}"');
    expect(conf).toContain("opencode-v2-reviewer-secure");
    expect(conf).toMatch(/V2R_PLUGINS_DIR="\$V2R_XDG_CONFIG_HOME\/opencode\/plugins"/);
    // The arming variables are exported by the launcher from these paths (asserted in F).
    expect(readFileSync(LAUNCHER, "utf8")).toContain('OPENCODE_V2_REVIEWER_ARM_DIR="$V2R_PLUGINS_DIR"');
    expect(conf).toContain('V2R_LOG_LEVEL="INFO"');
    expect(conf).not.toContain("::1");
    expect(conf).not.toMatch(/V2R_LOG_LEVEL="DEBUG"/);
    // The readiness refusal is a fixed, version-free sentence that claims no attestation.
    expect(conf).toContain('V2R_READINESS_REFUSAL="reviewer unavailable: no S2a readiness record is published (S2 dispatches nothing)"');
    // The reviewer inventory is exactly the isolation entry and its leaf, and it is a separate list from the main one.
    expect(conf).toContain("reviewer-server-isolation.ts|reviewer-server-isolation.ts");
    expect(conf).toContain("reviewer-isolation-policy.ts|lib/reviewer-isolation-policy.ts");
  });

  const cases: Array<[string, Partial<Parameters<typeof fixture>[1]>, Record<string, string>, number]> = [
    ["a missing password file", { noPassword: true }, {}, 6],
    ["an empty password file", { emptyPassword: true }, {}, 6],
    ["a world-readable password file", { passwordMode: 0o644 }, {}, 6],
    ["a world-readable secrets directory", { secretsMode: 0o755 }, {}, 6],
    ["a symlinked reviewer root", {}, { symlinkRoot: "1" }, 3],
    ["a missing pinned binary", { noBinary: true }, {}, 4],
    ["an unsupported binary version", { version: "9.9.9" }, {}, 4],
    ["a missing projected config", { noConfig: true }, {}, 5],
    ["a malformed projected config", { configBody: "not json" }, {}, 5],
    ["a missing isolation module", { noIsolationModule: true }, {}, 5],
    ["a non-empty location directory", { locationDirty: true }, {}, 3],
    ["a reviewer subtree that resolves outside the reviewer root", { subtreeEscape: true }, {}, 3],
  ];
  for (const [label, options, flags, expectedCode] of cases) {
    test(`refuses ${label} with zero spawn (exit ${expectedCode})`, () => {
      const f = fixture(label.replace(/[^a-z]+/gi, "-"), options);
      const extra: Record<string, string> = {};
      // A symlinked root only matters through the variable the launcher reads: point it at the symlink.
      if (flags.symlinkRoot) extra.OPENCODE_V2_REVIEWER_ROOT = join(f.home, "reviewer-symlink");
      const r = launch(f, extra);
      expect(r.code).toBe(expectedCode); // the SPECIFIC cause, not merely "non-zero"
      expect(r.err).toMatch(/^refusing: /m);
      expect(existsSync(f.log)).toBe(false);
      expect(r.out + r.err).not.toContain(SECRET);
      expect(r.out + r.err).not.toContain(SEED_HEX);
    });
  }

  test("refuses a non-loopback hostname override (no widened listener)", () => {
    const f = fixture("hostname");
    const r = launch(f, { OPENCODE_V2_REVIEWER_HOSTNAME: "0.0.0.0" });
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/127\.0\.0\.1/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: the default loopback hostname starts.
    // 3b-1: the serve path drives info -> create -> bind and publishes; the ONE success line is asserted,
    // not merely the exit code.
    const started = launch(fixture("hostname-ok"));
    expectPublished(started);
  });

  test("structural config refusals: no agent map, a missing identity, a non-string variant, a foreign plugin", () => {
    const bad = [
      JSON.stringify({ plugins: [] }),
      JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": undefined }, plugins: [] }),
      JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: 3 } }, plugins: [] }),
      JSON.stringify({ agent: allAgents(), plugins: ["./plugins/sandbox-tools.ts"] }),
    ];
    for (const [index, body] of bad.entries()) {
      // A JSON round-trip drops an `undefined` entry, so remove the key explicitly for the missing-identity case.
      const configBody = index === 1 ? JSON.stringify({ agent: withoutRisk(), plugins: [] }) : body;
      const f = fixture(`structural-${index}`, { configBody });
      const r = launch(f);
      expect(r.code).not.toBe(0);
      expect(existsSync(f.log)).toBe(false);
    }
  });

  test("accepts a projection with an empty plugins array: local discovery needs no registration string", () => {
    const f = fixture("no-registration", { configBody: reviewerConfig({ plugins: [] }) });
    // 3b-1: serve drives info -> create -> bind and publishes. The success line is asserted, so a bare driver
    // failure cannot pass as publication.
    const published = launch(f);
    expectPublished(published);
    expect(existsSync(f.log)).toBe(true);
    // An ABSENT plugins key is equally fine: discovery scans the directory either way.
    const absentKey = launch(fixture("no-plugins-key", { configBody: reviewerConfig() }));
    expectPublished(absentKey);
  });

  test("refuses an unset or unknown {env:NAME} referenced ANYWHERE in the projected config (exhaustive scan)", () => {
    // The SECOND placeholder is the unset one: a first-match scan would pass this fixture.
    const second = fixture("env-second", {
      configObject: { agent: allAgents(), plugins: [], a: { k: "{env:POOL_PROXY_KEY}" }, b: { k: "{env:OPENAI_API_KEY}" } },
    });
    expect(launch(second).code).not.toBe(0);
    expect(existsSync(second.log)).toBe(false);
    // A placeholder nested inside an array element is found too.
    const nested = fixture("env-nested", {
      configObject: { agent: allAgents(), plugins: [], provider: { x: { headers: ["{env:PATH}"] } } },
    });
    expect(launch(nested).code).not.toBe(0);
    expect(existsSync(nested.log)).toBe(false);
    // ...and an OPENAI_API_KEY that IS provided is still not on this launcher's allowlist.
    const provided = fixture("env-provided", {
      configObject: { agent: allAgents(), plugins: [], b: { k: "{env:OPENCODE_V2_REVIEWER_ROOT}" } },
    });
    expect(launch(provided).code).not.toBe(0);
    expect(existsSync(provided.log)).toBe(false);
    // Positive control: POOL_PROXY_KEY alone is accepted and the server starts.
    const okFixture = fixture("env-ok", { configObject: { agent: allAgents(), plugins: [], provider: { p: { k: "{env:POOL_PROXY_KEY}" } } } });
    // S2A-4b-2a-2 (moved 0 -> 8): the accepted config reaches the warm-up, which still refuses publication.
    expectPublished(launch(okFixture));
  });

  test("refuses when the reviewer root overlaps the main V2 root in either direction", () => {
    const f = fixture("overlap");
    // Direction 1: the reviewer root INSIDE the main root.
    const inner = launch(f, { OPENCODE_V2_REVIEWER_ROOT: join(f.home, ".local/share/opencode-v2/reviewer") });
    expect(inner.code).toBe(3);
    expect(inner.err).toMatch(/is inside/);
    expect(existsSync(f.log)).toBe(false);
    // Direction 2: the reviewer root CONTAINING a main root.
    const outer = launch(f, { OPENCODE_V2_REVIEWER_ROOT: join(f.home, ".local/share") });
    expect(outer.code).toBe(3);
    expect(outer.err).toMatch(/contains a main root/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: a disjoint root is accepted and spawns.
    const control = fixture("overlap-control");
    // S2A-4b-2a-2 (moved 0 -> 8): it spawns AND warms up, then refuses publication because this slice has no commit path.
    expectPublished(launch(control));
    expect(existsSync(control.log)).toBe(true);
  });

  test("refuses to start from a project directory or a git checkout", () => {
    const f = fixture("cwd");
    const project = join(f.home, "projects/app");
    mkdirSync(project, { recursive: true });
    const r = run(["bash", defaultLauncher()], { cwd: project, env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile, V2_EXTRA_PROJECT_ROOTS: join(f.home, "projects") } });
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/control dir/);
    const checkout = join(f.home, "checkout");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    expect(run(["bash", defaultLauncher()], { cwd: checkout, env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile } }).code).toBe(3);
    expect(existsSync(f.log)).toBe(false);
  });

  test("refuses to bind while another listener already holds the reviewer port (squatter, fail closed)", async () => {
    const f = fixture("squat");
    // C2-3 made the port a literal, so the squatter must hold the real endpoint: an env override can no longer redirect
    // the probe. If something already holds 4198 the probe refuses for the same reason, so either way the expectation is
    // the same refusal and the same zero spawn.
    let server: ReturnType<typeof Bun.serve> | null = null;
    try {
      server = Bun.serve({ hostname: "127.0.0.1", port: 4198, fetch: () => new Response("squatting") });
    } catch {
      server = null; // already held by something else: the launcher's probe still refuses
    }
    try {
      const r = launch(f);
      expect(r.code).toBe(7);
      expect(r.err).toMatch(/already holds/);
      expect(existsSync(f.log)).toBe(false);
      expect(r.out + r.err).not.toContain(SECRET);
    } finally {
      server?.stop(true);
    }
  });

  test("refuses when the credential (LoadCredential replacement) is missing", () => {
    const f = fixture("no-credential", { poolKey: false });
    const r = launch(f, { Q178_REVIEWER_CREDENTIAL_FILE: join(f.home, "credentials/absent") });
    expect(r.code).toBe(6);
    expect(existsSync(f.log)).toBe(false);
  });

  test("accepts a systemd LoadCredential directory without applying the owner-file mode gate to it", () => {
    const f = fixture("credential-dir");
    const credDir = join(f.home, "run-credentials");
    mkdirSync(credDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(credDir, "pool-proxy-key"), `${POOL}\n`);
    chmodSync(join(credDir, "pool-proxy-key"), 0o400); // systemd owns this mode; a 0600 gate here would be wrong
    const r = launch(f, { CREDENTIALS_DIRECTORY: credDir, Q178_REVIEWER_CREDENTIAL_FILE: join(f.home, "credentials/absent") });
    // S2A-4b-2a-2 (moved 0 -> 8): the LoadCredential route is still accepted; publication still refuses in this slice.
    expectPublished(r);
    expect(existsSync(f.log)).toBe(true);
    // Positive control: an EMPTY runtime credential is still refused (with a fresh fixture each time).
    const emptyDir = join(f.home, "run-credentials-empty");
    mkdirSync(emptyDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(emptyDir, "pool-proxy-key"), "");
    chmodSync(join(emptyDir, "pool-proxy-key"), 0o400);
    const empty = fixture("credential-dir-empty");
    expect(launch(empty, { CREDENTIALS_DIRECTORY: emptyDir, Q178_REVIEWER_CREDENTIAL_FILE: join(empty.home, "credentials/absent") }).code).toBe(6);
    expect(existsSync(empty.log)).toBe(false);
  });

  test("refuses a dispatch request: no S2a readiness record exists (V10 / BLOCKER-1)", () => {
    const f = fixture("dispatch");
    const r = launch(f, {}, ["--dispatch"]);
    expectRefused(r);
    // No spawn, no bind, no directory creation: the refusal is before every side effect.
    expect(existsSync(f.log)).toBe(false);
    // It is not a version decision: the sentence names no version and the pin is unrelated.
    expect(r.err).not.toMatch(/2\.3\.2|version/i);
  });

  test("the dispatch refusal is the SOLE stop reason (positive control: the same fixture starts without --dispatch)", () => {
    const f = fixture("dispatch-control");
    expect(launch(f, {}, ["--dispatch"]).code).toBe(8);
    expect(existsSync(f.log)).toBe(false);
    // Identical artifacts, identical environment, only the flag differs.
    const r = launch(f);
    // 3b-1: the same fixture starts, drives the full warm-up and publishes; only --dispatch refuses.
    expectPublished(r);
    expect(existsSync(f.log)).toBe(true);
    expect(readFileSync(f.log, "utf8").split("ARGS: ")[1]).toContain("serve --hostname 127.0.0.1 --port 4198");
  });

  test("an upstream version string never substitutes for readiness", () => {
    // The pinned version is present and matches; the dispatch still refuses. A NEWER version refuses at the pin.
    const f = fixture("dispatch-version");
    expect(launch(f, {}, ["--dispatch"]).code).toBe(8);
    expect(launch(fixture("dispatch-newer", { version: "2.4.0" }), {}, ["--dispatch"]).code).toBe(4);
    expect(pinnedVersion()).toBe("2.3.2");
  });

  test("accepts only --dispatch as an argument (no smuggling a server start past the gate)", () => {
    const f = fixture("bad-arg");
    expect(launch(f, {}, ["--serve-now"]).code).toBe(2);
    expect(existsSync(f.log)).toBe(false);
  });
});

describe("F. reviewer launcher positive control", () => {
  test("starts exactly once with the reviewer profile, port and isolated roots", () => {
    const f = fixture("ok");
    const r = launch(f);
    // 3b-1: the single spawn drives the full warm-up and publishes; ONE success line on stdout.
    expectPublished(r);
    const text = readFileSync(f.log, "utf8");
    const argLines = text.split("\n").filter((line) => line.startsWith("ARGS: "));
    expect(argLines).toHaveLength(1); // exactly one spawn
    const args = argLines[0]!;
    expect(args).toContain("nono/profile/opencode-v2-reviewer-secure.json");
    expect(args).toContain("serve --hostname 127.0.0.1 --port 4198");
    expect(args).toContain("prefix/node_modules/.bin/opencode2");
    // Neither secret VALUE reaches any argv element.
    expect(args).not.toContain(SECRET);
    expect(args).not.toContain(SEED_HEX);
    expect(args).not.toContain(POOL);
    expect(r.out + r.err).not.toContain(SECRET);
    expect(r.out + r.err).not.toContain(SEED_HEX);
    expect(r.out + r.err).not.toContain(POOL);
  });

  test("drops the ambient environment and re-adds only the explicit allowlist", () => {
    const f = fixture("env");
    const r = launch(f, { OPENCODE_MAIN_AMBIENT: "leaked", POOL_PROXY_KEY: POOL, OPENCODE_SERVER_PASSWORD: SECRET });
    // S2A-4b-2a-2 (moved 0 -> 8): the environment allowlist is unchanged in kind; publication still refuses.
    expectPublished(r);
    const text = readFileSync(f.log, "utf8");
    const args = text.split("\n").find((line) => line.startsWith("ARGS: "))!;
    // The rebuilt environment is an `env -i` list: the marker is present and no ambient variable is carried.
    expect(args).toContain(" env -i ");
    expect(args).not.toContain("OPENCODE_MAIN_AMBIENT");
    for (const [key, value] of [
      ["XDG_CONFIG_HOME", join(f.root, "config")],
      ["XDG_DATA_HOME", join(f.root, "data")],
      ["XDG_STATE_HOME", join(f.root, "state")],
      ["XDG_CACHE_HOME", join(f.root, "cache")],
      ["HOME", join(f.root, "config/home")],
      ["OPENCODE_V2_REVIEWER_ROOT", f.root],
      ["OPENCODE_V2_REVIEWER_ARM_DIR", join(f.root, "config/opencode/plugins")],
      ["OPENCODE_V2_REVIEWER_LOCATION", join(f.root, "location")],
      ["OPENCODE_V2_REVIEWER_CONFIG", join(f.root, "config/opencode/opencode.json")],
      ["OPENCODE_V2_REVIEWER_DENY_ROOTS", join(f.home, ".local/share/opencode-v2")],
      ["TMPDIR", join(f.root, "data/tmp")],
      ["SQLITE_TMPDIR", join(f.root, "data/tmp")],
      ["npm_config_cache", join(f.root, "cache/npm-cache")],
      ["OPENCODE_LOG_LEVEL", "INFO"],
      // S2A-4b-2a-2: the measured version joins the rebuilt allowlist; the plugin validates it at init.
      ["OPENCODE_V2_REVIEWER_VERSION", "2.3.2"],
    ]) {
      expect(args).toContain(`${key}=${value}`);
    }
    expect(args).toContain("OPENCODE_DISABLE_PROJECT_CONFIG=1");
    expect(args).toContain("OPENCODE_DISABLE_CLAUDE_CODE=1");
    expect(args).toContain("OPENCODE_DISABLE_AUTOUPDATE=1");
    // No secret VALUE is in this environment: the confined bootstrap derives/reads them inside the sandbox instead.
    expect(args).not.toContain(`OPENCODE_SERVER_PASSWORD=${SECRET}`);
    expect(args).not.toContain(SEED_HEX);
    expect(args).not.toContain(`POOL_PROXY_KEY=${POOL}`);
  });

  test("never puts a secret in nono's own environment, and never in an argv position", () => {
    const f = fixture("ephemeral");
    // S2A-4b-2a-2 (moved 0 -> 8): the secret-handling contract is unchanged in kind; publication still refuses.
    expectPublished(launch(f));
    const text = readFileSync(f.log, "utf8");
    const args = text.split("\n").find((line) => line.startsWith("ARGS: "))!;
    // nono's environment is every `KEY=value` line it prints; neither secret may appear there.
    const nonoEnv = text.split("\n").filter((line) => !line.startsWith("ARGS: ") && /^[A-Za-z_][A-Za-z0-9_]*=/.test(line));
    expect(nonoEnv.length).toBeGreaterThan(5); // positive control: the environment dump is real
    for (const line of nonoEnv) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain(SEED_HEX);
      expect(line).not.toContain(POOL);
      expect(line.startsWith("OPENCODE_SERVER_PASSWORD=")).toBe(false);
      expect(line.startsWith("POOL_PROXY_KEY=")).toBe(false);
    }
    // The seed file is named by PATH (the profile's exact-file grant the bootstrap reads inside).
    expect(args).toContain("secrets/server-password");
    expect(args).not.toContain(SECRET);
    expect(args).not.toContain(SEED_HEX);
    // The pool key source is NEVER an argv element: the launcher reads it outside the sandbox and passes the VALUE on a
    // here-string, so neither its path nor its bytes reach any process's argv.
    expect(args).not.toContain("credentials/pool-proxy-key");
    expect(args).not.toContain(POOL);
  });

  test("scopes TMPDIR inside the reviewer data root instead of inheriting an ambient one", () => {
    const f = fixture("tmp");
    // S2A-4b-2a-2 (moved 0 -> 8): TMPDIR scoping is unchanged; publication still refuses.
    expectPublished(launch(f, { TMPDIR: "/home/owner/shared-tmp" }));
    const args = readFileSync(f.log, "utf8").split("\n").find((line) => line.startsWith("ARGS: "))!;
    expect(args).toContain(`TMPDIR=${join(f.root, "data/tmp")}`);
    expect(args).not.toContain("/home/owner/shared-tmp");
  });

  test("never grants the main V2 password or its roots; the only main paths it names are deny roots", () => {
    const f = fixture("disjoint");
    // S2A-4b-2a-2 (moved 0 -> 8): the grant boundary is unchanged; publication still refuses.
    expectPublished(launch(f));
    const args = readFileSync(f.log, "utf8").split("\n").find((line) => line.startsWith("ARGS: "))!;
    expect(args).not.toContain(join(f.home, ".local/share/opencode-v2/server-password"));
    const tokens = args.replace("ARGS: ", "").split(" ").filter((token) => token.length > 0);
    const assignments = tokens.filter((token) => /^[A-Z][A-Z0-9_]*=/.test(token));
    expect(assignments.length).toBeGreaterThan(8); // positive control: the scan really sees the constructed environment
    const denyToken = assignments.find((token) => token.startsWith("OPENCODE_V2_REVIEWER_DENY_ROOTS="))!;
    expect(denyToken).toBeDefined();
    const mainRoots = [join(f.home, ".local/share/opencode-v2"), join(f.home, ".config/opencode"), join(f.home, ".opencode")];
    const under = (value: string, root: string) => value === root || value.startsWith(`${root}/`);
    for (const token of assignments) {
      if (token === denyToken) continue;
      // The password FILE is a reviewer path, not a main root; skip only that exact assignment-free token check.
      const value = token.slice(token.indexOf("=") + 1);
      if (!value.startsWith("/")) continue;
      if (value === join(f.root, "data/tmp")) continue; // the reviewer tmp scope contains no main root
      for (const root of mainRoots) {
        if (under(value, root)) throw new Error(`an environment value reaches a main root: ${token} (root ${root})`);
      }
    }
    for (const root of mainRoots) expect(denyToken).toContain(root);
    expect(under(join(f.home, ".config/opencode/plugins"), mainRoots[1]!)).toBe(true);
    // Conversely, the deny list must never name the reviewer's own root: that would disarm the hook.
    expect(denyToken).not.toContain(f.root);
    expect(tokens.join(" ")).toContain(join(f.home, ".local/share/opencode-v2/prefix/node_modules/.bin/opencode2"));
  });

  test("creates the reviewer directories with owner-only modes and no ambient credential grant", () => {
    const f = fixture("modes");
    // S2A-4b-2a-2 (moved 0 -> 8): the directory modes are unchanged; publication still refuses.
    expectPublished(launch(f));
    expect(statSync(join(f.root, "control")).mode & 0o777).toBe(0o700);
    expect(statSync(join(f.root, "data/tmp")).mode & 0o777).toBe(0o700);
    // S2A-4b-2a-2: the warm-up binding directory is created 0700 by the launcher, because the confined server cannot.
    expect(statSync(join(f.root, "control/warmup")).mode & 0o777).toBe(0o700);
    // The launcher never reads the seed itself: the confined Python bootstrap does, inside the sandbox (S2A-2).
    const source = readFileSync(LAUNCHER, "utf8");
    expect(source).not.toMatch(/OPENCODE_SERVER_PASSWORD="\$\(</);
    for (const marker of ["q178-bootstrap-v1", "q178-kdf-v1"]) {
      expect(source).toContain(`# >>> ${marker}\n`);
      expect(source).toContain(`# <<< ${marker}\n`);
    }
    expect(source).not.toContain('cat -- "$1"');
    expect(source).not.toContain("openssl");
    expect(source).not.toMatch(/OPENCODE_SERVER_PASSWORD\s*=/);
    const args = readFileSync(join(f.home, "nono.log"), "utf8").split("\n").find((line) => line.startsWith("ARGS: "))!;
    expect(args.indexOf(" -I -S -B -c ")).toBeGreaterThan(-1);
    expect(args.indexOf("secrets/server-password")).toBeGreaterThan(args.indexOf(" -I -S -B -c "));
  });
});

// ── L. C2 launcher hardening: uid, discovery inventory, credential environment, fixed port ───────────────────────

describe("L. launcher hardening (V03, V07, C2-1, C2-2, C2-3)", () => {
  /**
   * V03: the real-vs-effective comparison. A genuine set-uid start cannot be produced from an unprivileged test process
   * (bash's `UID`/`EUID` are read-only and `setuid` needs privilege), so the discriminating RED is taken on the defect
   * itself: the pre-fix check compared `id -u` (EFFECTIVE) with `$EUID` (EFFECTIVE), which can never differ.
   */
  test("V03: the uid guard compares Bash real UID with effective EUID, not id -u with $EUID", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    // Negative control: the defect is absent from the launcher. `id -u` prints the effective identity, so comparing it
    // with `$EUID` is effective-to-effective and cannot detect a mismatched start.
    expect(source).not.toMatch(/\$\(id -u\)/);
    expect(source).not.toMatch(/id -u\s*\)\s*==\s*"?\$EUID/);
    // The discriminating comparison is present and uses the REAL uid.
    expect(source).toMatch(/\[\[\s*"\$UID"\s*!=\s*"\$EUID"\s*\]\]/);
    // ...and it runs BEFORE the config is sourced and before any binary is probed (or any helper executed).
    const uidGuard = source.indexOf('"$UID" != "$EUID"');
    expect(uidGuard).toBeGreaterThan(0);
    expect(uidGuard).toBeLessThan(source.indexOf("secure-launcher-v2-reviewer.conf"));
    expect(uidGuard).toBeLessThan(source.indexOf("NONO_BIN"));
    expect(uidGuard).toBeLessThan(source.indexOf("PROFILE_FILE="));
    // Positive control: this same process has equal real/effective uids, so the comparison is satisfiable, not vacuous.
    const probe = run(["bash", "-c", `[[ "$UID" == "$EUID" ]] && echo equal`]);
    expect(probe.code).toBe(0);
    expect(probe.out.trim()).toBe("equal");
  });

  test("V07: the launcher rejects a symlinked path COMPONENT that realpath cannot see", () => {
    // The alias resolves INSIDE the reviewer root, so containment alone passes it; only a component walk refuses it.
    const f = fixture("symlinked-component", { symlinkedConfigComponent: true });
    const r = launch(f, { OPENCODE_V2_REVIEWER_CONFIG: join(f.root, "config/opencode/opencode.json") });
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/symlinked path component/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: the identical fixture without the aliased component starts.
    const clean = fixture("symlinked-component-ok");
    // S2A-4b-2a-2 (moved 0 -> 8): accepted inputs still reach the warm-up; publication refuses because 2a has no commit path.
    expectPublished(launch(clean));
    expect(existsSync(clean.log)).toBe(true);
  });

  test("V07: the launcher rejects a group/other-writable isolation module or config", () => {
    for (const [label, options, code] of [
      ["a world-writable isolation module", { moduleMode: 0o666 }, 5],
      ["a world-writable reviewer config", { configMode: 0o666 }, 5],
    ] as const) {
      const f = fixture(`v07-mode-${code}-${label.replace(/\W+/g, "-")}`, options);
      const r = launch(f);
      expect(r.code).toBe(code);
      expect(r.err).toMatch(/group\/other writable/);
      expect(existsSync(f.log)).toBe(false);
    }
    // Positive control: the owner-only modes (0600 files) start.
    // 3b-1: accepted modes reach the full warm-up and publish.
    const accepted = launch(fixture("v07-mode-ok", { moduleMode: 0o600, configMode: 0o600 }));
    expectPublished(accepted);
  });

  test("V07: the launcher and BOTH sourced confs are validated BEFORE the first source", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const sourceLine = source.indexOf('source "$SCRIPT_DIR/secure-launcher-v2-reviewer.conf"');
    expect(sourceLine).toBeGreaterThan(0);
    // Structural: the launcher, the scripts directory and both conf files are checked before `source` executes anything.
    for (const marker of [
      'require_owner_and_safe_mode "$LAUNCHER_PATH"',
      'require_owner_and_safe_mode "$SCRIPT_DIR"',
      "for _conf_name in secure-launcher-v2-reviewer.conf secure-launcher.conf",
    ]) {
      const index = source.indexOf(marker);
      expect(index).toBeGreaterThan(-1);
      expect(index).toBeLessThan(sourceLine);
    }
    // Behavioural: a group/other-writable conf, or a writable scripts directory, refuses BEFORE sourcing, with no spawn.
    const cases: Array<[string, (scripts: string) => void]> = [
      ["reviewer-conf", (scripts) => chmodSync(join(scripts, "secure-launcher-v2-reviewer.conf"), 0o666)],
      ["shared-conf", (scripts) => chmodSync(join(scripts, "secure-launcher.conf"), 0o666)],
      ["scripts-dir", (scripts) => chmodSync(scripts, 0o777)],
    ];
    for (const [label, mutate] of cases) {
      const copy = reviewerRepoCopy(`v07-presource-${label}`);
      mutate(dirname(copy.launcher));
      const f = fixture(`v07-presource-${label}-fixture`);
      const r = run(["bash", copy.launcher], {
        cwd: f.cwd,
        env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile },
      });
      expect(r.code).toBe(3);
      expect(r.err).toMatch(/launcher config|launcher directory|group\/other writable/);
      expect(existsSync(f.log)).toBe(false);
    }
    // Positive control: the unchanged repo copy starts exactly once.
    const good = reviewerRepoCopy("v07-presource-ok");
    const ok = fixture("v07-presource-ok-fixture");
    // S2A-4b-2a-2 (moved 0 -> 8): the repo-copy launcher runs the warm-up against the fixture's stub; publication refuses.
    expectPublished(run(["bash", good.launcher], {
      cwd: ok.cwd,
      env: { HOME: ok.home, NONO_BIN: ok.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: ok.credentialFile },
    }));
    expect(readFileSync(ok.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
  });

  test("PART A (C3-T1): a group-writable launcher directory or reviewer conf is refused with exit 3", () => {
    // Reproduces the owner's checkout layout (umask 0002) on a fixture copy: scripts/ 0775 or a conf 0664 must be
    // refused BEFORE the first `source`, with no spawn. `repoCopyWith` sets explicit safe modes; this test widens
    // exactly one of them.
    for (const [label, mutate] of [
      ["launcher-directory", (scripts: string) => chmodSync(scripts, 0o775)],
      ["reviewer-conf", (scripts: string) => chmodSync(join(scripts, "secure-launcher-v2-reviewer.conf"), 0o664)],
    ] as const) {
      const copy = reviewerRepoCopy(`part-a-${label}`);
      mutate(dirname(copy.launcher));
      const f = fixture(`part-a-${label}-fixture`);
      const r = run(["bash", copy.launcher], {
        cwd: f.cwd,
        env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile },
      });
      expect(r.code).toBe(3);
      expect(r.err).toMatch(/launcher directory|launcher config|group\/other writable/);
      expect(existsSync(f.log)).toBe(false);
    }
    // Positive control: the explicit safe modes of the same copy start exactly once.
    const good = reviewerRepoCopy("part-a-ok");
    const ok = fixture("part-a-ok-fixture");
    // S2A-4b-2a-2 (moved 0 -> 8): the safe-mode copy starts and warms up; publication refuses in this slice.
    expectPublished(run(["bash", good.launcher], {
      cwd: ok.cwd,
      env: { HOME: ok.home, NONO_BIN: ok.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: ok.credentialFile },
    }));
    expect(readFileSync(ok.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
  });

  test("V07: the reviewer config and discovery DIRECTORIES are gated against group/other write", () => {
    const cases: Array<[string, (f: Fixture) => void]> = [
      ["config-root", (f) => chmodSync(join(f.root, "config"), 0o777)],
      ["config-source", (f) => chmodSync(join(f.root, "config/opencode"), 0o777)],
      ["arm-dir", (f) => chmodSync(join(f.root, "config/opencode/plugins"), 0o777)],
      ["leaf-dir", (f) => chmodSync(join(f.root, "config/opencode/plugins/lib"), 0o777)],
    ];
    for (const [label, mutate] of cases) {
      const f = fixture(`v07-dirwrite-${label}`);
      mutate(f);
      const r = launch(f);
      expect(r.code).toBe(5);
      expect(r.err).toMatch(/group\/other writable/);
      expect(existsSync(f.log)).toBe(false);
    }
    // Positive control: the same tree with owner-only 0700 directories starts.
    // S2A-4b-2a-2 (moved 0 -> 8): accepted directories still reach the warm-up; publication refuses in this slice.
    expectPublished(launch(fixture("v07-dirwrite-ok")));
  });

  test("C2-1: an extra module whose NAME embeds a newline is REFUSED (direct pathname comparison, not line splitting)", () => {
    // The previous serialization printed each name followed by a newline and re-split the blob, so the single file below
    // read back as the two ALLOWED lines and passed. Direct comparison sees one unknown name and refuses it.
    const f = fixture("newline-module");
    const evil = join(f.root, "config/opencode/plugins", "lib\nreviewer-server-isolation.ts");
    writeFileSync(evil, "export default {};\n");
    chmodSync(evil, 0o644);
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/unexpected entry/);
    expect(existsSync(evil)).toBe(true); // refused, never deleted
    // Positive control: the clean tree starts.
    // 3b-1: the clean tree starts, drives the full warm-up and publishes.
    const cleanNewline = launch(fixture("newline-module-ok"));
    expectPublished(cleanNewline);
  });

  test("C2-1: a valid plugins:[] projection with ONE extra on-disk module as the only change is REFUSED, never deleted", () => {
    const extra = "sandbox-tools.ts";
    const f = fixture("extra-module", { extraModule: extra });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/unexpected entry/);
    expect(r.err).toContain(extra);
    expect(existsSync(f.log)).toBe(false);
    // It is REFUSED, never cleaned up: the unexpected module must still be there afterwards.
    expect(existsSync(join(f.root, "config/opencode/plugins", extra))).toBe(true);
    // An extra module in a SUBDIRECTORY is caught too (the tree is enumerated, not just its top level).
    const nested = fixture("extra-module-nested", { extraModule: "lib/extra-policy.ts" });
    const nestedRun = launch(nested);
    expect(nestedRun.code).toBe(5);
    expect(nestedRun.err).toContain("lib/extra-policy.ts");
    expect(existsSync(join(nested.root, "config/opencode/plugins/lib/extra-policy.ts"))).toBe(true);
    // Positive control: the clean tree, with the same plugins:[] projection, starts.
    const clean = fixture("extra-module-ok");
    // S2A-4b-2a-2 (moved 0 -> 8): the clean tree starts and warms up; publication refuses in this slice.
    expectPublished(launch(clean));
    expect(existsSync(clean.log)).toBe(true);
  });

  test("C2-1: a second consumable user config source (opencode.jsonc) is REFUSED", () => {
    // V2 can read more than one config format from its user config root. The launcher validated only `opencode.json`,
    // so the other consumable source must be refused rather than silently loaded. This is the prior-version discovery
    // note's reason for a probe (docs/opencode-v2-discovery.md:35-47), pinned here as a fail-closed rule.
    const f = fixture("extra-config-source");
    const jsonc = join(f.root, "config/opencode/opencode.jsonc");
    writeFileSync(jsonc, JSON.stringify({ agent: allAgents(), plugins: [] }));
    chmodSync(jsonc, 0o644);
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/unapproved config source/);
    expect(existsSync(jsonc)).toBe(true); // refused, never deleted
    // Positive control: the same tree without the extra source starts.
    const clean2 = fixture("extra-config-source-ok");
    // S2A-4b-2a-2 (moved 0 -> 8): the clean tree starts and warms up; publication refuses in this slice.
    expectPublished(launch(clean2));
    expect(existsSync(clean2.log)).toBe(true);
  });

  test("C2-2: inherited POOL_PROXY_KEY / OPENCODE_SERVER_PASSWORD never reach a preflight helper", () => {
    const f = fixture("cred-env-helper");
    const helper = fakeHelperDirectory(f.home);
    const r = launch(f, {
      PATH: `${helper.dir}:${process.env.PATH ?? ""}`,
      POOL_PROXY_KEY: POOL,
      OPENCODE_SERVER_PASSWORD: SECRET,
      OPENCODE_PASSWORD: SECRET,
    });
    // The fake runtime stands in for the JSON helper AND for the version probe's shell tools; the launcher must reach
    // its config check either way. What matters is the environment it saw.
    const observed = dumpedEnv(helper.log);
    expect(observed.size).toBeGreaterThan(0); // positive control: the helper really ran and dumped its environment
    expect(observed.has("HOME")).toBe(true); // ...and nono's trusted host HOME is deliberately KEPT
    expect(observed.has("XDG_CONFIG_HOME") || observed.has("PATH")).toBe(true);
    expect(observed.get("POOL_PROXY_KEY")).toBeUndefined();
    expect(observed.get("OPENCODE_SERVER_PASSWORD")).toBeUndefined();
    expect(observed.get("OPENCODE_PASSWORD")).toBeUndefined();
    expect(readFileSync(helper.log, "utf8")).not.toContain(POOL);
    expect(readFileSync(helper.log, "utf8")).not.toContain(SECRET);
    expect(r.out + r.err).not.toContain(POOL);
    expect(r.out + r.err).not.toContain(SECRET);
    // Positive control: the same fixture WITHOUT the ambient secrets reaches the helper too, so the assertion above is
    // about the two names and not about the helper never running.
    const cleanFixture = fixture("cred-env-helper-ok");
    const cleanHelper = fakeHelperDirectory(cleanFixture.home);
    launch(cleanFixture, { PATH: `${cleanHelper.dir}:${process.env.PATH ?? ""}` });
    expect(dumpedEnv(cleanHelper.log).size).toBeGreaterThan(0);
  });

  test("C2-2: inherited secrets never reach nono either, and the launcher's own env is not the channel", () => {
    const f = fixture("cred-env-nono");
    const r = launch(f, { POOL_PROXY_KEY: POOL, OPENCODE_SERVER_PASSWORD: SECRET, OPENCODE_PASSWORD: SECRET });
    // S2A-4b-2a-2 (moved 0 -> 8): the credential-dropping contract is unchanged; publication still refuses.
    expectPublished(r);
    const nonoEnv = dumpedEnv(f.log);
    expect(nonoEnv.size).toBeGreaterThan(5); // positive control: the fake nono dumps a real environment
    expect(nonoEnv.get("POOL_PROXY_KEY")).toBeUndefined();
    expect(nonoEnv.get("OPENCODE_SERVER_PASSWORD")).toBeUndefined();
    expect(nonoEnv.get("OPENCODE_PASSWORD")).toBeUndefined();
    // The un-dropped host variables nono needs are still there.
    expect(nonoEnv.get("HOME")).toBe(f.home);
    expect(readFileSync(f.log, "utf8")).not.toContain(POOL);
    expect(readFileSync(f.log, "utf8")).not.toContain(SECRET);
    // R3-3: the alternate V2 credential name is named in the same unset as the other two, before any helper/nono.
    expect(readFileSync(LAUNCHER, "utf8")).toMatch(/unset[^\n]*OPENCODE_PASSWORD/);
  });

  test("C2-2: a credential that passes -f/-s but fails validation ABORTS before exec (never an empty-stdin serve)", () => {
    // A two-line key passes the earlier `-f`/`-s` gates, then fails `read_pool_key`'s one-line rule. The previous form
    // ran that read inside the redirection of `exec`, so its failure killed only a subshell and `exec` still started the
    // server with EMPTY stdin. The failure must now stop the launcher, with zero spawn.
    const f = fixture("cred-multiline", { multilinePoolKey: true });
    const r = launch(f);
    expect(r.code).toBe(6);
    expect(r.err).toMatch(/exactly one line/);
    expect(existsSync(f.log)).toBe(false); // zero spawn: the server was never handed empty stdin
    // Positive control: a single-line key of the same length class starts exactly once.
    const ok = fixture("cred-multiline-ok");
    // S2A-4b-2a-2 (moved 0 -> 8): it starts once and warms up; publication refuses in this slice.
    expectPublished(launch(ok));
    expect(readFileSync(ok.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
  });

  test("C2-3: the endpoint is a literal; a different port refuses before probe or spawn, and an env override cannot move it", () => {
    // (a) The conf sets the port unconditionally, so an ambient override is not a surface at all.
    expect(readFileSync(CONF, "utf8")).not.toContain("OPENCODE_V2_REVIEWER_PORT");
    const overridden = fixture("port-override");
    const r = launch(overridden, { OPENCODE_V2_REVIEWER_PORT: "4199" });
    // 3b-1: the override is still IGNORED (the pinned literal is used); the run publishes on port 4198.
    expectPublished(r); // the override is IGNORED, not honoured: the run published on the pinned endpoint
    expect(readFileSync(overridden.log, "utf8").split("ARGS: ")[1]).toContain("serve --hostname 127.0.0.1 --port 4198");

    // (b) Even an EDITED conf cannot select another endpoint: the launcher itself requires the literal before probing.
    // The behavioural negative runs the real launcher and its real conf from a temporary repo copy, so nothing in the
    // worktree is touched and the refusal is exercised end to end.
    const copy = reviewerRepoCopy("port-edited-conf", (conf) => conf.replace('V2R_PORT="4198"', 'V2R_PORT="4199"'));
    const f = fixture("port-edited");
    const other = run(["bash", copy.launcher], {
      cwd: f.cwd,
      env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile },
    });
    expect(other.code).toBe(4);
    expect(other.err).toMatch(/must be the pinned 4198/);
    expect(existsSync(f.log)).toBe(false);

    // Positive control: the SAME copy with the literal intact starts exactly once.
    const good = reviewerRepoCopy("port-edited-ok");
    const ok = fixture("port-edited-ok-fixture");
    // S2A-4b-2a-2 (moved 0 -> 8): it starts once and warms up; publication refuses in this slice.
    expectPublished(run(["bash", good.launcher], {
      cwd: ok.cwd,
      env: { HOME: ok.home, NONO_BIN: ok.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: ok.credentialFile },
    }));
    expect(readFileSync(ok.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
  });

  test("R3-2: shell preflight refuses an explicit empty variant and an incomplete provider/model", () => {
    const emptyVariant = fixture("r32-empty-variant", {
      configObject: { agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: "" } }, plugins: [] },
    });
    const empty = launch(emptyVariant);
    expect(empty.code).toBe(5);
    expect(empty.err).toMatch(/empty variant/);
    expect(existsSync(emptyVariant.log)).toBe(false);

    for (const [label, model] of [
      ["trailing-slash", "openai/"],
      ["missing-provider", "/gpt-5.6-sol"],
      ["no-slash", "openai-gpt-5.6-sol"],
    ] as const) {
      const f = fixture(`r32-model-${label}`, {
        configObject: { agent: { ...allAgents(), "asi-review-risk": { model, variant: "high" } }, plugins: [] },
      });
      const r = launch(f);
      expect(r.code).toBe(5);
      expect(r.err).toMatch(/provider\/model/);
      expect(existsSync(f.log)).toBe(false);
    }

    // Positive control (matches the leaf): an OMITTED variant key is genuine absence and must still serve. Every real
    // fragment agent declares a variant, so this is a SYNTHETIC omission fixture, never a statement about live config.
    const omitted = fixture("r32-absent-variant", {
      configObject: { agent: absentVariantAgents("asi-review-risk"), plugins: [] },
    });
    // S2A-4b-2a-2 (moved 0 -> 8): the absent-variant fixture is accepted and warms up; publication refuses in this slice.
    expectPublished(launch(omitted));
    expect(existsSync(omitted.log)).toBe(true);
  });
});

// ── G. systemd unit ────────────────────────────────────────────────────────────────────────────────────────────────

describe("G. reviewer unit pins", () => {
  const unit = existsSync(UNIT) ? readFileSync(UNIT, "utf8") : "";
  const sections = new Map<string, string[]>();
  {
    let current = "";
    for (const line of unit.split("\n")) {
      const header = /^\[(.+)\]$/.exec(line);
      if (header) {
        current = header[1]!;
        sections.set(current, []);
        continue;
      }
      if (current) sections.get(current)!.push(line);
    }
  }
  const section = (name: string): string => (sections.get(name) ?? []).join("\n");

  test("declares itself not installed and gate-gated", () => {
    expect(unit).toMatch(/NOT installed/i);
    expect(unit).toMatch(/S17|gate/i);
  });

  test("uses absolute ExecStart/WorkingDirectory, a strict umask and a bounded restart", () => {
    expect(unit).toMatch(/^ExecStart=\/home\/[^ ]+$/m);
    expect(unit).toMatch(/^WorkingDirectory=\/home\/[^ ]+$/m);
    expect(unit).toContain("UMask=0077");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toMatch(/^RestartSec=\d+$/m);
  });

  test("puts StartLimit* in [Unit], where systemd reads them", () => {
    expect(section("Unit")).toMatch(/^StartLimitBurst=\d+$/m);
    expect(section("Unit")).toMatch(/^StartLimitIntervalSec=\d+$/m);
    // And NOT in [Service], where they are ignored with a warning.
    expect(section("Service")).not.toMatch(/^StartLimit/m);
  });

  test("coexists with the main services: no Conflicts, no displacement of a main unit", () => {
    expect(unit).not.toMatch(/^Conflicts=/m);
    expect(unit).not.toMatch(/^BindsTo=/m);
    expect(unit).not.toMatch(/^PartOf=.*secure-opencode/m);
    expect(unit).not.toMatch(/^After=.*secure-opencode/m);
    // The reviewer listens only on its own port and names no main port anywhere.
    expect(unit).not.toMatch(/4097/);
    expect(unit).not.toMatch(/4096/);
    expect(unit).not.toContain("ListenStream=");
  });

  test("carries no inline secret and loads the pool key from outside every main read grant", () => {
    expect(section("Service")).not.toMatch(/POOL_PROXY_KEY=[^%\s]/); // no literal key material
    expect(unit).not.toContain(SECRET);
    const credential = /^LoadCredential=pool-proxy-key:(.+)$/m.exec(unit);
    expect(credential).not.toBeNull();
    const source = credential![1]!;
    expect(source.startsWith("/home/")).toBe(true);
    expect(source).not.toContain(".local/share/opencode-v2/");
    expect(source).not.toContain(".config/opencode/");
    expect(source).not.toContain("secrets");
  });

  test("pins the non-debug log level and claims no OS isolation beyond the same-user boundary", () => {
    expect(unit).toContain("Environment=OPENCODE_LOG_LEVEL=INFO");
    expect(unit).not.toMatch(/OPENCODE_LOG_LEVEL=(DEBUG|TRACE|VERBOSE)/);
    expect(unit).not.toMatch(/^Environment=(?!OPENCODE_LOG_LEVEL=INFO)/m);
    expect(unit).toMatch(/^After=.*network-online\.target/m);
    expect(unit).not.toMatch(/OS isolation|guest isolation|sandbox against the owner/i);
  });
});

// ── H. nono profile ────────────────────────────────────────────────────────────────────────────────────────────────

describe("H. reviewer nono profile", () => {
  const profile = JSON.parse(readFileSync(PROFILE, "utf8"));
  const grants = (p: any): string[] => [...(p.filesystem?.allow ?? []), ...(p.filesystem?.allow_file ?? []), ...(p.filesystem?.read ?? []), ...(p.filesystem?.read_file ?? [])];

  test("has its own name and meta header", () => {
    expect(profile.meta.name).toBe("opencode-v2-reviewer-secure");
    expect(profile.meta.description).toMatch(/NOT INSTALLED/i);
  });

  test("grants the reviewer writable storage and location, and excludes its secrets and credential directory", () => {
    const writable = [...profile.filesystem.allow, ...(profile.filesystem.allow_file ?? [])];
    // S2A-4b-2b-1: only readiness-staging/ is writable; readiness/ is a READ grant now (the launcher publishes).
    for (const dir of ["data", "state", "cache", "location", "readiness-staging"]) expect(writable).toContain(`$HOME/.local/share/opencode-v2-reviewer/${dir}`);
    expect(writable).not.toContain("$HOME/.local/share/opencode-v2-reviewer/readiness");
    expect(profile.filesystem.read).toContain("$HOME/.local/share/opencode-v2-reviewer/readiness");
    expect(writable).not.toContain("$HOME/.local/share/opencode-v2-reviewer/control");
    expect(profile.filesystem.read).toContain("$HOME/.local/share/opencode-v2-reviewer/control");
    expect(writable.some((p: string) => p.includes("secrets"))).toBe(false);
    // The credential DIRECTORY is never granted; only the exact password file may be read.
    expect(grants(profile).some((p: string) => p.endsWith("opencode-v2-reviewer/credential"))).toBe(false);
    expect(profile.filesystem.deny).toContain("$HOME/.local/share/opencode-v2-reviewer/credential");
  });

  test("reads the pinned binary, the projected config and exactly ONE secret file", () => {
    expect(profile.filesystem.read).toContain("$HOME/.local/share/opencode-v2/prefix");
    expect(profile.filesystem.read).toContain("$HOME/.local/share/opencode-v2-reviewer/config");
    // The exact-file grant is narrower than the directory it lives in: the directory is never granted as a tree.
    expect(profile.filesystem.read_file).toEqual(["$HOME/.local/share/opencode-v2-reviewer/secrets/server-password"]);
    const grantedTrees = [...profile.filesystem.read, ...profile.filesystem.allow, ...(profile.filesystem.allow_file ?? [])];
    expect(grantedTrees.some((p: string) => p.includes("secrets"))).toBe(false);
    expect(profile.filesystem.read).not.toContain("$HOME/.local/share/opencode-v2");
  });

  test("grants no ambient $TMPDIR, project root, main DB, Magic Context store, broker socket or .git", () => {
    const all = grants(profile);
    expect(all).not.toContain("$TMPDIR");
    for (const banned of ["$HOME/agent-sandbox-integration", "$HOME/ai-workspace", "$HOME/.local/state/opencode-sandbox", "$HOME/.local/share/opencode", "$HOME/.config/opencode", "$HOME/.local/share/opencode-v2/data", "$HOME/.local/share/opencode-v2/config"]) {
      expect(all).not.toContain(banned);
    }
    expect(all.filter((p: string) => p.endsWith(".git"))).toEqual([]);
    expect(all.some((p: string) => p.includes("*"))).toBe(false);
  });

  test("denies the reviewer credential directory, the main roots and the ambient config sources", () => {
    for (const path of [
      "$HOME/.local/share/opencode-v2-reviewer/credential",
      "$HOME/.local/share/opencode-v2/data",
      "$HOME/.local/share/opencode-v2/config",
      "$HOME/.config/opencode",
      "$HOME/.local/state/opencode-sandbox",
      "$HOME/.ssh",
      "$HOME/.aws",
      "$HOME/.claude",
      "$HOME/.agents",
    ]) {
      expect(profile.filesystem.deny).toContain(path);
    }
    // nono refuses a deny that overlaps a grant, so no deny may sit above a granted TREE.
    const treeGrants = [...profile.filesystem.allow, ...(profile.filesystem.allow_file ?? []), ...profile.filesystem.read];
    for (const denied of profile.filesystem.deny) {
      for (const granted of treeGrants) {
        expect(denied === granted || granted.startsWith(`${denied}/`)).toBe(false);
      }
    }
    // The ONE read_file grant is the only grant inside the denied secrets directory, and it is a file, never a tree.
    for (const readFile of profile.filesystem.read_file) {
      expect(readFile.startsWith("$HOME/.local/share/opencode-v2-reviewer/secrets/")).toBe(true);
      expect(readFile.endsWith("/server-password")).toBe(true);
    }
  });

  test("C2-4: the profile DECLARES only the enumerated provider/model hosts and the loopback proxy port (no wildcard egress; 8788 loopback scoping stays an activation gate)", () => {
    expect(profile.network.listen_port).toEqual([4198]);
    expect(profile.network.listen_port).not.toContain(4097);
    expect(profile.network.open_port.sort()).toEqual([4198, 8788]);
    // No wildcard of any kind may appear in the egress list: `*.googleapis.com` reached far more than the endpoints the
    // six reviewer models need, so the list is now EXACT equality, in both directions.
    expect(profile.network.allow_domain).not.toContain("*");
    expect(profile.network.allow_domain.some((host: string) => host.includes("*"))).toBe(false);
    expect([...profile.network.allow_domain].sort()).toEqual(
      ["generativelanguage.googleapis.com", "models.opencode.ai", "opencode.ai"].sort(),
    );
    expect(profile.network.allow_domain).not.toContain("*.googleapis.com");
    // Proxy connectivity is the fixed loopback proxy's PORT: 8788 is an open_port (not a domain) and no_proxy is the
    // client's loopback exception. The pinned nono (v0.73.0) exposes no destination/address-scoped port rule, so this is
    // a BARE port allowance, not a loopback-only restriction; whether non-loopback 8788 is denied is an OWNER activation
    // gate (H). This pins the declared policy only, and the absence of a scope field is the recorded limitation — it is
    // not evidence that the runtime constrains the route.
    expect(profile.network.no_proxy).toEqual(["localhost"]);
    expect(profile.network.allow_domain).not.toContain("127.0.0.1");
    expect(profile.network.allow_domain).not.toContain("localhost");
  });

  test("keeps the nono state root outside the overlay and disables elevation", () => {
    expect(profile.security).toEqual({ signal_mode: "isolated", process_info_mode: "isolated", capability_elevation: false });
  });

  test("grants exactly the two readiness directories, never a ready.json file grant and never a read_file on readiness", () => {
    const base = "$HOME/.local/share/opencode-v2-reviewer";
    // S2A-4b-2b-1: BOTH namespaces are still granted — one for writing (staging), one for reading (published readiness)
    // — and readiness-commit/ is granted in no form at all.
    expect(grants(profile).filter((p: string) => p.includes("readiness")).sort()).toEqual([`${base}/readiness`, `${base}/readiness-staging`]);
    expect(profile.filesystem.allow).toContain(`${base}/readiness-staging`);
    expect(profile.filesystem.read).toContain(`${base}/readiness`);
    expect([...(profile.filesystem.allow ?? []), ...(profile.filesystem.allow_file ?? [])]).not.toContain(`${base}/readiness`);
    expect(grants(profile).filter((p: string) => p.includes("readiness-commit"))).toEqual([]);
    expect(profile.filesystem.allow).toContain(`${base}/readiness-staging`);
    expect([...(profile.filesystem.allow_file ?? []), ...profile.filesystem.read_file].some((p: string) => p.includes("readiness") || p.endsWith("ready.json"))).toBe(false);
  });

  const maybeNono = Bun.which("nono") ? test : test.skip;
  maybeNono("is accepted by `nono profile validate` (positive control: a broken profile is rejected)", () => {
    expect(run(["nono", "profile", "validate", PROFILE]).code).toBe(0);
    const bad = join(scratch, "bad-reviewer.json");
    writeFileSync(bad, '{"filesystem": {"allow": "not-a-list"}}');
    expect(run(["nono", "profile", "validate", bad]).code).not.toBe(0);
  });
});

// ── I. Installer / rollback ────────────────────────────────────────────────────────────────────────────────────────

/** The six agent entries the install fixture writes, in the fragment's own shape. */
function withoutRisk(): Record<string, unknown> {
  const agents = allAgents();
  delete agents["asi-review-risk"];
  return agents;
}

describe("I. installer and rollback for the reviewer root", () => {
  const env = (home: string) => ({ HOME: home, BROKER_STATE_DIR: join(home, ".local/state/opencode-sandbox") });
  const mainPlugins = (home: string) => join(home, ".local/share/opencode-v2/config/opencode/plugins");
  const reviewerPlugins = (home: string) => join(home, ".local/share/opencode-v2-reviewer/config/opencode/plugins");
  /** Installer/rollback runs must be explainable: surface stderr when a run refuses unexpectedly. */
  const ok = (r: { code: number; out: string; err: string }, what: string) => {
    if (r.code !== 0) throw new Error(`${what} exited ${r.code}\nstdout:\n${r.out}\nstderr:\n${r.err}`);
    return r;
  };

  function reviewerHome(name: string, options: { projection?: boolean | "bare" | "wrong" } = {}) {
    const home = join(scratch, `inst-${name}`);
    mkdirSync(home, { recursive: true });
    chmodSync(home, 0o700);
    const configRoot = join(home, ".local/share/opencode-v2-reviewer/config");
    mkdirSync(join(configRoot, "opencode"), { recursive: true });
    chmodSync(join(home, ".local/share/opencode-v2-reviewer"), 0o700);
    chmodSync(configRoot, 0o700);
    chmodSync(join(configRoot, "opencode"), 0o700);
    // S2a-1: the reviewer --apply now binds the pinned binary's SHA-256, so the fixture provisions the same fake CLI.
    const binDir = join(home, ".local/share/opencode-v2/prefix/node_modules/.bin");
    mkdirSync(binDir, { recursive: true });
    // Explicit modes on every ancestor (S2a-1 r1-2): the installer's binary/anchor chain gate refuses any group/other
    // writable ancestor, and the invoking umask must never decide a fixture's mode.
    chmodSync(join(home, ".local"), 0o755);
    chmodSync(join(home, ".local/share"), 0o755);
    chmodSync(join(home, ".local/share/opencode-v2"), 0o700);
    chmodSync(join(home, ".local/share/opencode-v2/prefix"), 0o700);
    chmodSync(join(home, ".local/share/opencode-v2/prefix/node_modules"), 0o700);
    chmodSync(binDir, 0o700);
    writeFileSync(join(binDir, "opencode2"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${pinnedVersion()}"; exit 0; fi\nexit 0\n`);
    chmodSync(join(binDir, "opencode2"), 0o755);
    if (options.projection !== false) {
      writeFileSync(
        join(configRoot, "opencode/opencode.json"),
        JSON.stringify({ agent: allAgents(), plugins: ["./plugins/reviewer-server-isolation.ts"] }),
      );
      chmodSync(join(configRoot, "opencode/opencode.json"), 0o644);
      // The S2w install gate: the owner derives/applies the projection, which leaves its anchor behind.
      const anchor = options.projection === "bare" ? "" : options.projection === "wrong" ? "some-other-marker\n" : "q178-reviewer-projection/v1\n";
      writeFileSync(join(configRoot, "opencode/.q178-projection-anchor"), anchor);
      chmodSync(join(configRoot, "opencode/.q178-projection-anchor"), 0o644);
    }
    return home;
  }

  test("dry-run in reviewer mode lists only reviewer artifacts and installs nothing", () => {
    const home = reviewerHome("reviewer-dry");
    const r = ok(run(["bash", INSTALL, "--mode", "reviewer"], { env: env(home) }), "reviewer dry-run");
    expect(r.out).toContain("reviewer-server-isolation.ts");
    expect(r.out).not.toContain("00-routing-guard.ts");
    expect(existsSync(reviewerPlugins(home))).toBe(false);
  });

  test("reviewer mode refuses without the owner projection anchor (S2w install gate)", () => {
    const home = reviewerHome("reviewer-nogate", { projection: false });
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/projection/i);
    expect(existsSync(reviewerPlugins(home))).toBe(false);
  });

  test("reviewer mode REJECTS a bare marker: the anchor CONTENT is verified, not its presence", () => {
    for (const projection of ["bare", "wrong"] as const) {
      const home = reviewerHome(`reviewer-anchor-${projection}`, { projection });
      const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/anchor content|bare marker/i);
      expect(existsSync(reviewerPlugins(home))).toBe(false);
    }
    // Positive control: the exact anchor content installs.
    const good = reviewerHome("reviewer-anchor-good");
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(good) }).code).toBe(0);
    expect(existsSync(reviewerPlugins(good))).toBe(true);
  });

  test("reviewer --apply installs the isolation entry and its leaf only, never the main plugin array", () => {
    const home = reviewerHome("reviewer-apply");
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    const plugins = reviewerPlugins(home);
    expect(readdirSync(plugins).sort()).toEqual(["lib", "reviewer-server-isolation.ts"]);
    expect(readdirSync(join(plugins, "lib"))).toEqual(["reviewer-isolation-policy.ts"]);
    expect(existsSync(mainPlugins(home))).toBe(false);
    const journal = readFileSync(join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv"), "utf8");
    expect(journal).toContain("reviewer\t");
    expect(journal).not.toContain("server-password");
    // The journal records the backup AND its creation digest (C3-1): six columns, the last two `-` with no backup.
    for (const line of journal.trim().split("\n")) expect(line.split("\t")).toHaveLength(6);
  });

  test("main --apply keeps the root column and installs no reviewer artifact", () => {
    const home = join(scratch, "inst-main-root");
    mkdirSync(home);
    chmodSync(home, 0o700);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const journal = readFileSync(join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv"), "utf8");
    expect(journal).toContain("main\t");
    expect(journal).not.toContain("reviewer-server-isolation");
    expect(readdirSync(mainPlugins(home))).not.toContain("reviewer-server-isolation.ts");
    // And the main inventory can never be widened to carry the isolation module.
    const mainConf = readFileSync(MAIN_CONF, "utf8");
    expect(mainConf).not.toContain("reviewer-server-isolation");
    expect(mainConf).not.toContain("reviewer-isolation-policy");
  });

  test("the reviewer destination root is disjoint: a reviewer root inside a main root is refused", () => {
    const home = reviewerHome("reviewer-root-disjoint", { projection: true });
    const insideMain = join(home, ".local/share/opencode-v2/reviewer");
    // `--list-plan` is side-effect-free and bypasses the projection gate, so this reaches the OVERLAP check itself
    // (an --apply here would refuse at the absent projection anchor first, which is the vacuous assertion this fixes).
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--list-plan"], {
      env: { ...env(home), OPENCODE_V2_REVIEWER_ROOT: insideMain },
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("error: the reviewer root overlaps a main root:");
    expect(existsSync(join(insideMain, "config/opencode/plugins"))).toBe(false);
    // Positive control: the same home with the default root derives a real plan and writes nothing.
    const control = run(["bash", INSTALL, "--mode", "reviewer", "--list-plan"], { env: env(home) });
    expect(control.code).toBe(0);
    expect(control.out).toContain("reviewer-server-isolation.ts");
    expect(existsSync(reviewerPlugins(home))).toBe(false);
  });

  test("the install plan never lists a secret path (manifest membership, not copied output)", () => {
    const home = reviewerHome("reviewer-secret-plan");
    const secrets = join(home, ".local/share/opencode-v2-reviewer/secrets");
    mkdirSync(secrets, { recursive: true });
    chmodSync(secrets, 0o700);
    writeFileSync(join(secrets, "server-password"), `${SECRET}\n`);
    chmodSync(join(secrets, "server-password"), 0o600);
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--list-plan"], { env: env(home) });
    expect(r.code).toBe(0);
    const lines = r.out.split("\n").filter((line) => line.includes("|"));
    expect(lines.length).toBeGreaterThan(0); // positive control: the plan is really printed
    expect(lines.some((line) => line.includes("reviewer-server-isolation.ts"))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain("secrets");
      expect(line).not.toContain("server-password");
      expect(line).not.toContain("pool-proxy-key");
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain(POOL);
    }
    // and a real install never writes those bytes anywhere under the root
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    for (const file of walk(join(home, ".local/share/opencode-v2-reviewer"))) {
      if (file.includes("/secrets/")) continue;
      expect(readFileSync(file, "utf8")).not.toContain(SECRET);
    }
  });

  test("rollback restores the RECORDED backup of that exact journal entry, never the oldest match", () => {
    const home = join(scratch, "inst-recorded-backup");
    mkdirSync(home);
    chmodSync(home, 0o700);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const guard = join(mainPlugins(home), "00-routing-guard.ts");
    // First hand edit, then a reinstall: the installer records a backup of THAT edit for the new journal row.
    writeFileSync(guard, "// hand edit one\n");
    chmodSync(guard, 0o644);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const journal = readFileSync(join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv"), "utf8")
      .trim().split("\n").map((line) => line.split("\t"));
    const rows = journal.filter((row) => row[2] === guard);
    expect(rows.length).toBe(2);
    const last = rows[rows.length - 1]!;
    expect(last[4]).not.toBe("-");
    expect(existsSync(last[4]!)).toBe(true);
    expect(readFileSync(last[4]!, "utf8")).toBe("// hand edit one\n");
    // Rollback restores exactly that recorded backup.
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(readFileSync(guard, "utf8")).toBe("// hand edit one\n");
  });

  test("rollback reports drift instead of deleting an edited file, and removes an untouched one", () => {
    const home = reviewerHome("reviewer-rollback");
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    const plugins = reviewerPlugins(home);
    writeFileSync(join(plugins, "reviewer-server-isolation.ts"), "// owner edit\n");
    chmodSync(join(plugins, "reviewer-server-isolation.ts"), 0o644);
    const dry = run(["bash", ROLLBACK, "--mode", "reviewer"], { env: env(home) });
    expect(dry.code).toBe(0);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(true);
    expect(dry.out).toMatch(/drift/i);
    const applied = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(applied.code).toBe(0);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(true); // edited file kept
    expect(existsSync(join(plugins, "lib/reviewer-isolation-policy.ts"))).toBe(false); // unedited managed file removed
    expect(applied.out).not.toMatch(/systemctl/);
  });

  test("rollback never removes an unmanaged file and never trusts a journal destination outside the root", () => {
    const home = reviewerHome("reviewer-unmanaged", { projection: false });
    const state = join(home, ".local/state/opencode-sandbox");
    mkdirSync(state, { recursive: true });
    for (const dir of [join(home, ".local"), join(home, ".local/state"), state]) chmodSync(dir, 0o700); // never inherit the umask
    const victim = join(home, "not-ours.txt");
    writeFileSync(victim, "unmanaged\n");
    chmodSync(victim, 0o644);
    // A hostile/edited journal naming a file outside every declared tree, plus one never installed.
    writeFileSync(join(state, "install-journal-v2.tsv"), "install\treviewer\t" + victim + "\t" + sha256("unmanaged\n") + "\t-\n");
    const r = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REFUSE|not inside/i);
    expect(existsSync(victim)).toBe(true);
    // And a file with no journal entry at all is never removed, even if a repo copy exists.
    const plugins = reviewerPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    writeFileSync(join(plugins, "reviewer-server-isolation.ts"), "export default {};\n");
    chmodSync(join(plugins, "reviewer-server-isolation.ts"), 0o644);
    expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(true);
  });

  test("main rollback outcomes are unchanged (journal hash matching)", () => {
    const home = join(scratch, "inst-main-rollback");
    mkdirSync(home);
    chmodSync(home, 0o700);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const plugins = mainPlugins(home);
    writeFileSync(join(plugins, "sandbox-tools.ts"), "// user edit\n");
    chmodSync(join(plugins, "sandbox-tools.ts"), 0o644);
    expect(run(["bash", ROLLBACK], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "00-routing-guard.ts"))).toBe(true);
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "00-routing-guard.ts"))).toBe(false);
    expect(readFileSync(join(plugins, "sandbox-tools.ts"), "utf8")).toBe("// user edit\n");
  });

  test("main mode also restores the RECORDED backup (one code path, not a reviewer-only branch)", () => {
    const home = join(scratch, "inst-main-recorded");
    mkdirSync(home);
    chmodSync(home, 0o700);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const guard = join(mainPlugins(home), "00-routing-guard.ts");
    writeFileSync(guard, "// hand edit\n");
    chmodSync(guard, 0o644);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const lastRow = readFileSync(join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv"), "utf8")
      .trim().split("\n").map((line) => line.split("\t")).filter((row) => row[2] === guard).pop()!;
    expect(lastRow[1]).toBe("main");
    expect(lastRow[4]).not.toBe("-");
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(readFileSync(guard, "utf8")).toBe("// hand edit\n"); // restored, not deleted
  });

  // ── PART B (C3/V08) fixtures: journal + plan helpers ───────────────────────────────────────────────────────────────
  const journalPath = (home: string) => join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv");
  function writeJournal(home: string, rows: string[]) {
    const state = join(home, ".local/state/opencode-sandbox");
    mkdirSync(state, { recursive: true });
    for (const dir of [join(home, ".local"), join(home, ".local/state"), state]) chmodSync(dir, 0o700); // never inherit the umask
    writeFileSync(journalPath(home), rows.map((row) => `${row}\n`).join(""));
    chmodSync(journalPath(home), 0o600);
  }
  function freshHome(name: string): string {
    const home = join(scratch, `partb-${name}`);
    mkdirSync(home, { recursive: true });
    chmodSync(home, 0o700);
    return home;
  }
  function planDestinations(home: string, mode: "main" | "reviewer" = "main"): string[] {
    const r = ok(run(["bash", INSTALL, "--mode", mode, "--list-plan"], { env: env(home) }), `${mode} --list-plan`);
    return r.out.split("\n").filter((line) => line.includes("|")).map((line) => line.slice(line.indexOf("|") + 1));
  }

  test("V08: an unmanaged in-tree file is NOT actionable even with a matching journal digest", () => {
    const home = freshHome("v08-unmanaged");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const victim = join(plugins, "unmanaged.ts");
    writeFileSync(victim, "unmanaged in-tree bytes\n");
    chmodSync(victim, 0o644);
    writeJournal(home, [`install\tmain\t${victim}\t${sha256("unmanaged in-tree bytes\n")}\t-`]);
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REFUSE/i);
    expect(r.out).toMatch(/plan/i);
    expect(existsSync(victim)).toBe(true);
    // Positive control: the installer's own plan really names reviewed files in this same tree, so only membership differs.
    const plan = planDestinations(home);
    expect(plan).toContain(join(plugins, "00-routing-guard.ts"));
    expect(plan).not.toContain(victim);
  });

  test("V08: a symlinked path alias to an in-plan destination is refused (all components checked)", () => {
    const home = freshHome("v08-alias");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const real = join(plugins, "00-routing-guard.ts");
    writeFileSync(real, "guard bytes\n");
    chmodSync(real, 0o644);
    const aliasDir = join(home, "alias-plugins");
    symlinkSync(plugins, aliasDir);
    const aliased = join(aliasDir, "00-routing-guard.ts");
    writeJournal(home, [`install\tmain\t${aliased}\t${sha256("guard bytes\n")}\t-`]);
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REFUSE/i);
    expect(r.out).toMatch(/symlink/i);
    expect(existsSync(real)).toBe(true); // the real file behind the alias is untouched
    // V08: an alias row must never mark the canonical destination processed. The SAME journal now carries the refused
    // alias FIRST and the valid canonical row SECOND; the canonical row must still act.
    writeJournal(home, [
      `install\tmain\t${aliased}\t${sha256("guard bytes\n")}\t-`,
      `install\tmain\t${real}\t${sha256("guard bytes\n")}\t-`,
    ]);
    const mixed = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(mixed.code).toBe(0);
    expect(mixed.out).toMatch(/symlink/i); // the alias row is still refused...
    expect(existsSync(real)).toBe(false); // ...and the later canonical row is not suppressed
    // Positive control: the canonical destination IS in the plan; the SAME bytes and digest recorded there are removed.
    expect(planDestinations(home)).toContain(real);
    const control = freshHome("v08-alias-ok");
    const controlPlugins = mainPlugins(control);
    mkdirSync(controlPlugins, { recursive: true });
    chmodSync(controlPlugins, 0o700);
    const controlReal = join(controlPlugins, "00-routing-guard.ts");
    writeFileSync(controlReal, "guard bytes\n");
    chmodSync(controlReal, 0o644);
    writeJournal(control, [`install\tmain\t${controlReal}\t${sha256("guard bytes\n")}\t-`]);
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(control) }).code).toBe(0);
    expect(existsSync(controlReal)).toBe(false);
  });

  test("V08: main mode cannot act on the reviewer profile in the shared nono profiles directory", () => {
    const home = freshHome("v08-cross-profile");
    const profiles = join(home, ".config/nono/profiles");
    mkdirSync(profiles, { recursive: true });
    chmodSync(profiles, 0o700);
    const reviewerProfile = join(profiles, "opencode-v2-reviewer-secure.json");
    writeFileSync(reviewerProfile, '{"meta":{"name":"reviewer"}}\n');
    chmodSync(reviewerProfile, 0o644);
    writeJournal(home, [`install\tmain\t${reviewerProfile}\t${sha256('{"meta":{"name":"reviewer"}}\n')}\t-`]);
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REFUSE/i);
    expect(existsSync(reviewerProfile)).toBe(true);
    // Positive control: the main plan names the MAIN profile in that same shared directory, never the reviewer one.
    const plan = planDestinations(home);
    expect(plan).toContain(join(profiles, "opencode-v2-secure.json"));
    expect(plan).not.toContain(reviewerProfile);
  });

  test("C3-1: a symlinked recorded backup is refused; the managed file stays unchanged", () => {
    const repoGuard = readFileSync(join(ROOT, "opencode/plugins-v2/00-routing-guard.ts"), "utf8");
    const home = freshHome("c31-symlink");
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "install");
    const guard = join(mainPlugins(home), "00-routing-guard.ts");
    writeFileSync(guard, "// hand edit\n");
    chmodSync(guard, 0o644);
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "reinstall");
    const row = readFileSync(journalPath(home), "utf8").trim().split("\n").map((line) => line.split("\t")).filter((fields) => fields[2] === guard).pop()!;
    const backup = row[4]!;
    expect(backup).not.toBe("-");
    const privateFile = join(home, "private.txt");
    writeFileSync(privateFile, "private bytes\n");
    chmodSync(privateFile, 0o600);
    rmSync(backup);
    symlinkSync(privateFile, backup);
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.out).toMatch(/REFUSE|backup/i);
    expect(readFileSync(guard, "utf8")).toBe(repoGuard); // installed bytes, never the symlink target
    expect(readFileSync(guard, "utf8")).not.toContain("private bytes");
    // Positive control: the same recipe with an untouched sibling backup restores the hand edit.
    const control = freshHome("c31-symlink-ok");
    ok(run(["bash", INSTALL, "--apply"], { env: env(control) }), "control install");
    const controlGuard = join(mainPlugins(control), "00-routing-guard.ts");
    writeFileSync(controlGuard, "// hand edit\n");
    chmodSync(controlGuard, 0o644);
    ok(run(["bash", INSTALL, "--apply"], { env: env(control) }), "control reinstall");
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(control) }).code).toBe(0);
    expect(readFileSync(controlGuard, "utf8")).toBe("// hand edit\n");
  });

  test("C3-1: a foreign backup and a group/other-writable sibling backup are refused; a valid sibling restores", () => {
    const home = freshHome("c31-foreign");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const guard = join(plugins, "00-routing-guard.ts");
    writeFileSync(guard, "managed bytes\n");
    chmodSync(guard, 0o644);
    const foreign = join(home, "foreign.bak");
    writeFileSync(foreign, "private foreign bytes\n");
    chmodSync(foreign, 0o600);
    writeJournal(home, [`install\tmain\t${guard}\t${sha256("managed bytes\n")}\t${foreign}`]);
    const foreignRun = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(foreignRun.out).toMatch(/REFUSE|backup/i);
    expect(readFileSync(guard, "utf8")).toBe("managed bytes\n");
    expect(readFileSync(guard, "utf8")).not.toContain("private foreign");

    const modeHome = freshHome("c31-mode");
    const modePlugins = mainPlugins(modeHome);
    mkdirSync(modePlugins, { recursive: true });
    chmodSync(modePlugins, 0o700);
    const modeGuard = join(modePlugins, "00-routing-guard.ts");
    writeFileSync(modeGuard, "managed bytes\n");
    chmodSync(modeGuard, 0o644);
    const writableBackup = join(modePlugins, "00-routing-guard.ts.bak-20260101T000000.123456789Z-99999");
    writeFileSync(writableBackup, "unsafe backup bytes\n");
    chmodSync(writableBackup, 0o666);
    writeJournal(modeHome, [`install\tmain\t${modeGuard}\t${sha256("managed bytes\n")}\t${writableBackup}`]);
    const modeRun = run(["bash", ROLLBACK, "--apply"], { env: env(modeHome) });
    expect(modeRun.out).toMatch(/REFUSE|writable|backup/i);
    expect(readFileSync(modeGuard, "utf8")).toBe("managed bytes\n");

    // Positive control: an install-shaped SIBLING backup of the exact destination restores.
    const okHome = freshHome("c31-foreign-ok");
    const okPlugins = mainPlugins(okHome);
    mkdirSync(okPlugins, { recursive: true });
    chmodSync(okPlugins, 0o700);
    const okGuard = join(okPlugins, "00-routing-guard.ts");
    writeFileSync(okGuard, "managed bytes\n");
    chmodSync(okGuard, 0o644);
    const sibling = join(okPlugins, "00-routing-guard.ts.bak-20260101T000000.123456789Z-12345");
    writeFileSync(sibling, "restored bytes\n");
    chmodSync(sibling, 0o644);
    writeJournal(okHome, [`install\tmain\t${okGuard}\t${sha256("managed bytes\n")}\t${sibling}\t${sha256("restored bytes\n")}`]);
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(okHome) }).code).toBe(0);
    expect(readFileSync(okGuard, "utf8")).toBe("restored bytes\n");
  });

  test("C3-1: an altered backup at the recorded path is refused, and a 5-column row has no restore provenance", () => {
    const repoGuard = readFileSync(join(ROOT, "opencode/plugins-v2/00-routing-guard.ts"), "utf8");
    const home = freshHome("c31-altered");
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "install");
    const guard = join(mainPlugins(home), "00-routing-guard.ts");
    writeFileSync(guard, "// hand edit\n");
    chmodSync(guard, 0o644);
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "reinstall");
    const row = readFileSync(journalPath(home), "utf8").trim().split("\n").map((line) => line.split("\t")).filter((fields) => fields[2] === guard).pop()!;
    expect(row).toHaveLength(6); // C3-1: the backup digest is a separate journaled field
    const backup = row[4]!;
    expect(row[5]).toBe(sha256(readFileSync(backup, "utf8"))); // creation digest binds the backup's exact bytes
    // Alter the backup WITHOUT changing its recorded (valid, owner-controlled, sibling) path.
    writeFileSync(backup, "tampered backup bytes\n");
    chmodSync(backup, 0o644);
    const altered = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(altered.out).toMatch(/REFUSE|digest|backup/i);
    expect(readFileSync(guard, "utf8")).toBe(repoGuard); // installed bytes, never the altered backup

    // Absent provenance: an older 5-column row with a qualifying sibling backup never restores (no digest to match).
    const old = freshHome("c31-nodigest");
    const oldPlugins = mainPlugins(old);
    mkdirSync(oldPlugins, { recursive: true });
    chmodSync(oldPlugins, 0o700);
    const oldGuard = join(oldPlugins, "00-routing-guard.ts");
    writeFileSync(oldGuard, "managed bytes\n");
    chmodSync(oldGuard, 0o644);
    const oldBackup = join(oldPlugins, "00-routing-guard.ts.bak-20260101T000000.123456789Z-4242");
    writeFileSync(oldBackup, "would-be restored bytes\n");
    chmodSync(oldBackup, 0o644);
    writeJournal(old, [`install\tmain\t${oldGuard}\t${sha256("managed bytes\n")}\t${oldBackup}`]);
    const absent = run(["bash", ROLLBACK, "--apply"], { env: env(old) });
    expect(absent.out).toMatch(/REFUSE|digest|provenance/i);
    expect(readFileSync(oldGuard, "utf8")).toBe("managed bytes\n");
  });


  test("C3-2: the marker must be regular, owner-controlled, exact-byte AND the projected config must exist", () => {
    const anchorOf = (home: string) => join(home, ".local/share/opencode-v2-reviewer/config/opencode/.q178-projection-anchor");
    // No owner-projected config: the marker alone is not a projection.
    const noConfig = reviewerHome("c32-noconfig");
    rmSync(join(noConfig, ".local/share/opencode-v2-reviewer/config/opencode/opencode.json"));
    const noConfigRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(noConfig) });
    expect(noConfigRun.code).not.toBe(0);
    expect(noConfigRun.err).toMatch(/projected config|opencode\.json/i);
    expect(existsSync(reviewerPlugins(noConfig))).toBe(false);
    // Aliased marker (a symlink to otherwise-correct bytes) is refused.
    const aliased = reviewerHome("c32-alias");
    const realAnchor = join(aliased, ".local/share/opencode-v2-reviewer/config/opencode/anchor-real");
    renameSync(anchorOf(aliased), realAnchor);
    symlinkSync(realAnchor, anchorOf(aliased));
    const aliasRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(aliased) });
    expect(aliasRun.code).not.toBe(0);
    expect(aliasRun.err).toMatch(/symlink|anchor/i);
    // Non-exact bytes: surrounding whitespace is a different marker, not a normalized one.
    const spaced = reviewerHome("c32-bytes");
    writeFileSync(anchorOf(spaced), " q178-reviewer-projection/v1 \n");
    chmodSync(anchorOf(spaced), 0o644);
    const spacedRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(spaced) });
    expect(spacedRun.code).not.toBe(0);
    expect(spacedRun.err).toMatch(/anchor|exact|content/i);
    // Owner-controlled: a group/other-writable marker is refused.
    const writable = reviewerHome("c32-mode");
    chmodSync(anchorOf(writable), 0o666);
    const writableRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(writable) });
    expect(writableRun.code).not.toBe(0);
    expect(writableRun.err).toMatch(/writable|owner|anchor/i);
    // C3-2: NUL-safe exact bytes. A trailing NUL used to vanish through `cat` + a shell variable; a direct stream
    // comparison must refuse it (the marker is the literal plus one newline, nothing else).
    const nul = reviewerHome("c32-nul");
    writeFileSync(anchorOf(nul), "q178-reviewer-projection/v1\n\0");
    chmodSync(anchorOf(nul), 0o644);
    const nulRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(nul) });
    expect(nulRun.code).not.toBe(0);
    expect(nulRun.err).toMatch(/anchor|exact|content/i);
    // C3-2: the RAW absolute reviewer root is compared with its canonical value BEFORE any write. `..` is an alias,
    // even though it resolves to the same owner-controlled tree.
    const rooted = reviewerHome("c32-root-canonical");
    const rawRoot = `${rooted}/.local/share/opencode-v2-reviewer/../opencode-v2-reviewer`;
    const rawRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], {
      env: { ...env(rooted), OPENCODE_V2_REVIEWER_ROOT: rawRoot },
    });
    expect(rawRun.code).not.toBe(0);
    expect(rawRun.err).toMatch(/canonical/i);
    expect(existsSync(reviewerPlugins(rooted))).toBe(false);
    // Positive control: the exact marker plus the projected config installs.
    const good = reviewerHome("c32-good");
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(good) }).code).toBe(0);
    expect(existsSync(reviewerPlugins(good))).toBe(true);
  });

  test("C3-3: a legacy 3-column main row removes a matching managed file and never guesses a backup", () => {
    const home = freshHome("c33-legacy");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const guard = join(plugins, "00-routing-guard.ts");
    writeFileSync(guard, "legacy managed bytes\n");
    chmodSync(guard, 0o644);
    // The exact row shape HEAD wrote at e4374013: action, dest, digest (no root, no backup).
    writeJournal(home, [`install\t${guard}\t${sha256("legacy managed bytes\n")}`]);
    const applied = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(applied.code).toBe(0);
    expect(applied.out).toMatch(/legacy/i);
    expect(existsSync(guard)).toBe(false);
    // Negative control: the same legacy shape with a different digest is drift and keeps the file.
    const drifted = freshHome("c33-legacy-drift");
    const driftedPlugins = mainPlugins(drifted);
    mkdirSync(driftedPlugins, { recursive: true });
    chmodSync(driftedPlugins, 0o700);
    const driftedGuard = join(driftedPlugins, "00-routing-guard.ts");
    writeFileSync(driftedGuard, "legacy managed bytes\n");
    chmodSync(driftedGuard, 0o644);
    writeJournal(drifted, [`install\t${driftedGuard}\t${sha256("different bytes\n")}`]);
    const driftRun = run(["bash", ROLLBACK, "--apply"], { env: env(drifted) });
    expect(driftRun.out).toMatch(/DRIFT|differs/i);
    expect(existsSync(driftedGuard)).toBe(true);
    // Legacy rows are MAIN rows: reviewer mode never acts on one.
    writeJournal(drifted, [`install\t${driftedGuard}\t${sha256("different bytes\n")}`]);
    chmodSync(join(drifted, ".local"), 0o755); // r4-2: reviewer apply needs an owner-controlled lock chain; set only here so main-mode coverage keeps the umask default
    const reviewerRun = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(drifted) });
    expect(reviewerRun.code).toBe(0);
    expect(reviewerRun.out).toMatch(/nothing to reverse/i);
    expect(existsSync(driftedGuard)).toBe(true);
  });

  test("C3-3: a byte-identical reinstall records no new journal row", () => {
    const home = freshHome("c33-idempotent");
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "first install");
    const before = readFileSync(journalPath(home), "utf8");
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "second install");
    const after = readFileSync(journalPath(home), "utf8");
    expect(after).toBe(before);
    // Positive control: the first install really recorded rows, so the equality above is not vacuous.
    expect(before.trim().split("\n").length).toBeGreaterThan(0);
    expect(before).toContain("main\t");
  });

  test("C3-4: a directory at a late-plan destination refuses before ANY write; earlier destinations stay absent", () => {
    const home = freshHome("c34-late-dir");
    const profileDest = join(home, ".config/nono/profiles/opencode-v2-secure.json");
    mkdirSync(profileDest, { recursive: true });
    chmodSync(profileDest, 0o755);
    const refused = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/regular|directory/i);
    expect(existsSync(mainPlugins(home))).toBe(false); // the earlier plugin destinations were never written
    // Positive control: removing the directory lets the identical install complete.
    rmSync(profileDest, { recursive: true, force: true });
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(mainPlugins(home), "00-routing-guard.ts"))).toBe(true);
  });

  test("C3-4: a non-directory EXISTING ancestor of a late-plan destination refuses before ANY write", () => {
    const home = freshHome("c34-late-parent");
    const nonoDir = join(home, ".config/nono");
    mkdirSync(nonoDir, { recursive: true });
    chmodSync(join(home, ".config"), 0o700);
    chmodSync(nonoDir, 0o700);
    // The parent of the LAST main destination is a regular file, not a directory. A leaf-only walk misses it and
    // `mkdir -p` would fail AFTER the plugin destinations were written; the whole-plan ancestor walk must refuse first.
    const parentAsFile = join(nonoDir, "profiles");
    writeFileSync(parentAsFile, "not a directory\n");
    chmodSync(parentAsFile, 0o644);
    const refused = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/ancestor|directory|regular/i);
    expect(existsSync(mainPlugins(home))).toBe(false); // no earlier plugin destination was written
    expect(existsSync(journalPath(home))).toBe(false); // no journal row was appended
    // Positive control: removing the file lets the identical install complete.
    rmSync(parentAsFile);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(mainPlugins(home), "00-routing-guard.ts"))).toBe(true);
  });

  test("R3-1: reviewer plugin backups go to a dedicated owner-private non-discovery store; clean launch then restore", () => {
    const f = fixture("r31-backup-store", { anchor: "q178-reviewer-projection/v1\n" });
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(f.home) }), "reviewer install");
    const isolation = join(f.root, "config/opencode/plugins/reviewer-server-isolation.ts");
    // A legitimate owner edit, then a changed reinstall: the replacement must not leave a backup inside `plugins/`.
    writeFileSync(isolation, "// owner edit\n");
    chmodSync(isolation, 0o644);
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(f.home) }), "changed reviewer reinstall");
    const plugins = join(f.root, "config/opencode/plugins");
    // No discovery-tree backup under ANY name: the strict launcher inventory would refuse the next launch.
    for (const file of walk(plugins)) expect(file.includes(".bak-")).toBe(false);
    const names = [...walk(plugins).map((file) => file.slice(plugins.length + 1))].sort();
    expect(names).toEqual(["lib/reviewer-isolation-policy.ts", "reviewer-server-isolation.ts"]);
    // The journal binds the exact per-destination backup path AND its creation digest.
    const row = readFileSync(journalPath(f.home), "utf8").trim().split("\n").map((line) => line.split("\t")).filter((fields) => fields[2] === isolation).pop()!;
    expect(row).toHaveLength(6);
    const backup = row[4]!;
    expect(backup.startsWith(join(f.root, "backups") + "/")).toBe(true);
    expect(backup).not.toContain("/plugins/");
    expect(row[5]).toBe(sha256(readFileSync(backup, "utf8")));
    expect(statSync(join(f.root, "backups")).mode & 0o077).toBe(0); // owner-private store
    // A clean launch after the install proves the store is outside discovery.
    // 3b-1: the store is still outside discovery. The launch spawns, completes the warm-up and publishes; the
    // published record proves the store was not replaced and that "spawned but published" is observable.
    const cleanLaunch = launch(f);
        expectPublished(cleanLaunch);
    // Rollback restores the recorded backup (the owner edit) and not a guessed one.
    expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(f.home) }).code).toBe(0);
    expect(readFileSync(isolation, "utf8")).toBe("// owner edit\n");
    expect(statSync(isolation).mode & 0o777).toBe(0o644); // restored with the recorded bytes' mode
  });

  test("C3-T2: the installer does NOT install the launcher or confs, and its own tree passes V07 under umask 0002", () => {
    const home = reviewerHome("c32-t2-not-installed");
    // Force the owner's checkout umask: what the installer creates must still pass V07 by explicit mode, not by luck.
    const installed = run(["bash", "-c", "umask 0002; exec bash \"$0\" --mode reviewer --apply", INSTALL], { env: env(home) });
    expect(installed.code).toBe(0);
    const root = join(home, ".local/share/opencode-v2-reviewer");
    const installedNames = walk(root).map((file) => file.slice(root.length + 1));
    // VERIFIED BEHAVIOUR: the delivery model installs plugins/fragment/profile only; the launcher and both confs are
    // S17 owner-installed files, so the plan must NOT be widened here (that is Tier 2's call).
    expect(installedNames.some((name) => name.endsWith("start-secure-opencode-v2-reviewer"))).toBe(false);
    expect(installedNames.some((name) => name.endsWith("secure-launcher-v2-reviewer.conf"))).toBe(false);
    expect(installedNames.some((name) => name.endsWith("secure-launcher.conf"))).toBe(false);
    // The modes it really applies are explicit and pass the launcher's V07 gate even under umask 0002.
    const plugins = join(root, "config/opencode/plugins");
    expect(statSync(plugins).mode & 0o777).toBe(0o755);
    expect(statSync(join(plugins, "lib")).mode & 0o777).toBe(0o755);
    expect(statSync(join(plugins, "reviewer-server-isolation.ts")).mode & 0o777).toBe(0o644);
    expect(statSync(join(plugins, "lib/reviewer-isolation-policy.ts")).mode & 0o777).toBe(0o644);
  });

  test("underivable plan: rollback returns nonzero before ANY hash or mutation, even with an actionable row", () => {
    const home = freshHome("underivable");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const guard = join(plugins, "00-routing-guard.ts");
    writeFileSync(guard, "guard bytes\n");
    chmodSync(guard, 0o644);
    writeJournal(home, [`install\tmain\t${guard}\t${sha256("guard bytes\n")}\t-`]);
    const before = readFileSync(journalPath(home), "utf8");
    // A rollback copy whose installer is absent: the per-mode plan cannot be derived, so the otherwise-actionable row
    // must be left completely alone (nonzero, zero mutation) rather than trusted from the journal alone.
    const scripts = join(home, "rollback-scripts");
    mkdirSync(scripts, { recursive: true });
    chmodSync(scripts, 0o755);
    writeFileSync(join(scripts, "rollback-v2"), readFileSync(ROLLBACK, "utf8"));
    chmodSync(join(scripts, "rollback-v2"), 0o755);
    for (const conf of ["secure-launcher-v2.conf", "secure-launcher.conf"]) {
      writeFileSync(join(scripts, conf), readFileSync(join(ROOT, "scripts", conf), "utf8"));
      chmodSync(join(scripts, conf), 0o644);
    }
    const r = run(["bash", join(scripts, "rollback-v2"), "--apply"], { env: env(home) });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/REFUSE|cannot derive/i);
    expect(readFileSync(guard, "utf8")).toBe("guard bytes\n");
    expect(readFileSync(journalPath(home), "utf8")).toBe(before);
  });

  test("R3-1: an existing unsafe reviewer backup store is refused before ANY install mutation or journal row", () => {
    const storeOf = (home: string) => join(home, ".local/share/opencode-v2-reviewer/backups");
    const pluginOf = (home: string) => join(reviewerPlugins(home), "reviewer-server-isolation.ts");
    // A fresh reviewer home has the projection, so the ONLY thing that can refuse the run is the store preflight.
    const cases: Array<{
      name: string;
      kind: "symlink" | "file" | "dir";
      match: RegExp;
      build: (home: string) => void;
    }> = [
      {
        name: "symlink",
        kind: "symlink",
        match: /symlink/i,
        build: (home) => {
          const target = join(home, "store-target");
          mkdirSync(target, { recursive: true });
          chmodSync(target, 0o700);
          symlinkSync(target, storeOf(home));
        },
      },
      {
        name: "non-directory",
        kind: "file",
        match: /not a real directory|directory/i,
        build: (home) => {
          writeFileSync(storeOf(home), "not a store\n");
          chmodSync(storeOf(home), 0o600);
        },
      },
      {
        name: "unsafe-mode",
        kind: "dir",
        match: /owner-private|group\/other|0700|mode/i,
        build: (home) => {
          mkdirSync(storeOf(home), { recursive: true });
          // Any group/other bit (not only write) violates the PRIVATE store invariant.
          chmodSync(storeOf(home), 0o755);
        },
      },
    ];
    for (const c of cases) {
      const home = reviewerHome(`r31-store-${c.name}`);
      c.build(home);
      const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(c.match);
      expect(existsSync(pluginOf(home))).toBe(false); // no install mutation
      expect(existsSync(journalPath(home))).toBe(false); // no journal write
      // The refused store is left exactly as the owner had it: never silently repaired.
      if (c.kind === "symlink") expect(existsSync(storeOf(home))).toBe(true);
      if (c.kind === "file") expect(statSync(storeOf(home)).isFile()).toBe(true);
      if (c.kind === "dir") expect(statSync(storeOf(home)).mode & 0o077).toBe(0o055); // 0755 untouched
    }
    // Positive control: a safe owner-private store is accepted and the identical install completes.
    const good = reviewerHome("r31-store-good");
    mkdirSync(storeOf(good), { recursive: true });
    chmodSync(storeOf(good), 0o700);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(good) }).code).toBe(0);
    expect(existsSync(pluginOf(good))).toBe(true);
  });

  test("R3-1: rollback re-checks the reviewer store and refuses recovery through an unsafe store", () => {
    const home = reviewerHome("r31-rollback-store");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }), "reviewer install");
    const isolation = join(reviewerPlugins(home), "reviewer-server-isolation.ts");
    writeFileSync(isolation, "// owner edit\n");
    chmodSync(isolation, 0o644);
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }), "changed reviewer reinstall");
    const store = join(home, ".local/share/opencode-v2-reviewer/backups");
    expect(statSync(store).mode & 0o077).toBe(0); // the installer created the private store
    const installed = readFileSync(isolation, "utf8"); // the reinstall's repo bytes, matching the journal digest
    chmodSync(store, 0o755); // mutate the STORE mode only; the recorded backup file itself is still valid
    const refused = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.out).toMatch(/REFUSE|store|owner-private/i);
    expect(readFileSync(isolation, "utf8")).toBe(installed); // no recovery happened
    // Positive control: restoring the private store lets the SAME rollback restore the recorded owner edit.
    chmodSync(store, 0o700);
    expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(readFileSync(isolation, "utf8")).toBe("// owner edit\n");
  });

  test("C3-T2: an existing group/other-writable reviewer plugin directory is refused, never chmod'ed", () => {
    const home = reviewerHome("c32t2-unsafe-dir");
    const plugins = reviewerPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o775); // group-writable: `mkdir -p` would leave it exactly like this
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/group\/other writable|writable|owner-controlled/i);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(false);
    expect(existsSync(journalPath(home))).toBe(false);
    expect(statSync(plugins).mode & 0o777).toBe(0o775); // the installer did not silently repair it
    // Positive control: after the OWNER corrects the mode, the identical install completes.
    chmodSync(plugins, 0o755);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(true);
  });

  test("C3-T2: a byte-identical destination with a group/other-writable mode is refused, never silently accepted", () => {
    const home = reviewerHome("c32t2-unsafe-file");
    const plugins = reviewerPlugins(home);
    mkdirSync(join(plugins, "lib"), { recursive: true });
    chmodSync(plugins, 0o755);
    chmodSync(join(plugins, "lib"), 0o755);
    const source = readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-server-isolation.ts"), "utf8");
    const dest = join(plugins, "reviewer-server-isolation.ts");
    writeFileSync(dest, source); // byte-identical: `install -m` would be skipped
    chmodSync(dest, 0o664); // created under umask 0002: group-writable
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/group\/other writable|writable|mode/i);
    expect(readFileSync(dest, "utf8")).toBe(source); // bytes untouched
    expect(statSync(dest).mode & 0o777).toBe(0o664); // mode never silently changed
    expect(existsSync(journalPath(home))).toBe(false);
    // Positive control: an owner-corrected 0644 byte-identical file is accepted as unchanged.
    chmodSync(dest, 0o644);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "lib/reviewer-isolation-policy.ts"))).toBe(true);
  });

  test("C3-T2 r5: a LATE byte-identical unsafe plugin is refused in the preflight, before the first plugin or the journal is written", () => {
    const home = reviewerHome("c32t2-late-unsafe-file");
    const plugins = reviewerPlugins(home);
    mkdirSync(join(plugins, "lib"), { recursive: true });
    chmodSync(plugins, 0o755);
    chmodSync(join(plugins, "lib"), 0o755);
    const first = join(plugins, "reviewer-server-isolation.ts"); // first in manifest order: left absent
    const late = join(plugins, "lib/reviewer-isolation-policy.ts"); // second in manifest order: seeded
    const source = readFileSync(join(ROOT, "opencode/plugins-v2/lib/reviewer-isolation-policy.ts"), "utf8");
    writeFileSync(late, source); // byte-identical: `install -m` would be skipped
    chmodSync(late, 0o664); // explicit mode, independent of the suite umask
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/group\/other writable/i);
    expect(existsSync(first)).toBe(false); // nothing earlier in the plan was installed
    expect(existsSync(journalPath(home))).toBe(false); // no journal file or rows
    expect(readFileSync(late, "utf8")).toBe(source);
    expect(statSync(late).mode & 0o777).toBe(0o664); // never silently repaired
    // Positive control: after the OWNER corrects the mode, the identical install completes both plugins.
    chmodSync(late, 0o644);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(first)).toBe(true);
  });

  test("C3-T2: the 0755 override is reviewer-only; main mode keeps the caller umask (including 0077)", () => {
    // e4374013 main behaviour: a plain `mkdir -p`, so the caller's umask decides the directory mode.
    const restricted = freshHome("c32t2-main-0077");
    const restrictedRun = run(["bash", "-c", "umask 0077; exec bash \"$0\" --apply", INSTALL], { env: env(restricted) });
    expect(restrictedRun.code).toBe(0);
    expect(statSync(mainPlugins(restricted)).mode & 0o777).toBe(0o700);
    const permissive = freshHome("c32t2-main-0002");
    const permissiveRun = run(["bash", "-c", "umask 0002; exec bash \"$0\" --apply", INSTALL], { env: env(permissive) });
    expect(permissiveRun.code).toBe(0);
    expect(statSync(mainPlugins(permissive)).mode & 0o777).toBe(0o775);
    // Positive differential: the reviewer branch forces 0755 even under the restrictive umask.
    const reviewer = reviewerHome("c32t2-reviewer-0077");
    const reviewerRun = run(["bash", "-c", "umask 0077; exec bash \"$0\" --mode reviewer --apply", INSTALL], { env: env(reviewer) });
    expect(reviewerRun.code).toBe(0);
    expect(statSync(reviewerPlugins(reviewer)).mode & 0o777).toBe(0o755);
  });
});

// ── M. S2a-1 manifest v1 and measured launch ─────────────────────────────────────────────────────────────────────────

describe("M. S2a-1 manifest v1 measured launch", () => {
  const instEnv = (home: string) => ({ HOME: home, BROKER_STATE_DIR: join(home, ".local/state/opencode-sandbox") });
  /** A reviewer install home (projection, anchor, projected config, pinned fake binary) for the installer half. */
  function installHome(name: string): string {
    const home = join(scratch, `m-inst-${name}`);
    mkdirSync(home, { recursive: true });
    chmodSync(home, 0o700);
    const root = join(home, ".local/share/opencode-v2-reviewer");
    const configRoot = join(root, "config");
    mkdirSync(join(configRoot, "opencode"), { recursive: true });
    chmodSync(root, 0o700);
    chmodSync(configRoot, 0o700);
    chmodSync(join(configRoot, "opencode"), 0o700);
    const binDir = join(home, ".local/share/opencode-v2/prefix/node_modules/.bin");
    mkdirSync(binDir, { recursive: true });
    // Explicit modes on every ancestor (S2a-1 r1-2): the installer's binary/anchor chain gate refuses any group/other
    // writable ancestor, and the invoking umask must never decide a fixture's mode.
    chmodSync(join(home, ".local"), 0o755);
    chmodSync(join(home, ".local/share"), 0o755);
    chmodSync(join(home, ".local/share/opencode-v2"), 0o700);
    chmodSync(join(home, ".local/share/opencode-v2/prefix"), 0o700);
    chmodSync(join(home, ".local/share/opencode-v2/prefix/node_modules"), 0o700);
    chmodSync(binDir, 0o700);
    writeFileSync(join(binDir, "opencode2"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${pinnedVersion()}"; exit 0; fi\nexit 0\n`);
    chmodSync(join(binDir, "opencode2"), 0o755);
    writeFileSync(join(configRoot, "opencode/opencode.json"), JSON.stringify({ agent: allAgents(), plugins: ["./plugins/reviewer-server-isolation.ts"] }));
    chmodSync(join(configRoot, "opencode/opencode.json"), 0o644);
    writeFileSync(join(configRoot, "opencode/.q178-projection-anchor"), "q178-reviewer-projection/v1\n");
    chmodSync(join(configRoot, "opencode/.q178-projection-anchor"), 0o644);
    return home;
  }
  // S2a-1 r1-4: the measured projection is the S2w contract itself: six real-prompt identities plus the seven pinned
  // built-ins, each disabled. A config without the pinned built-in policy is refused on BOTH sides.
  const agentsWithPrompts = () => projectedAgents();

  test("positive control: the exact pinned inputs are measured and admitted to serve", () => {
    const f = fixture("s2a-ok");
    const r = launch(f);
    // 3b-1: the exact pinned inputs are still measured and admitted to serve; the run completes the warm-up
    // and publishes.
    expectPublished(r);
    expect(readFileSync(f.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
    // The manifest v1 is byte-identical in both copies and carries NO self-digest.
    expect(readFileSync(fixtureManifestPath(f.home))).toEqual(readFileSync(fixtureAnchorPath(f.home)));
    expect(readFileSync(fixtureManifestPath(f.home), "utf8")).not.toContain("manifestSha256");
  });

  test("RED: a one-byte manifest copy mismatch refuses before serve", () => {
    const f = fixture("s2a-byte", { manifestControlOnly: (bytes) => bytes.replace('"schemaVersion": 1', '"schemaVersion": 2') });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/byte-identical/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: the untampered fixture starts.
    // S2A-4b-2a-2 (moved 0 -> 8): the untampered fixture starts and warms up; publication refuses in this slice.
    expectPublished(launch(fixture("s2a-byte-ok")));
  });

  test("RED: a manifest field mismatch in BOTH copies refuses (config digest)", () => {
    const f = fixture("s2a-field", { manifestOverride: (m) => ({ ...m, configSha256: "0".repeat(64) }) });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/config differs/);
    expect(existsSync(f.log)).toBe(false);
  });

  test("RED: a prompt-digest mismatch refuses even when the config digest matches", () => {
    const raw = parseJsonc(readFileSync(FRAGMENT, "utf8")).agent as Record<string, any>;
    const f = fixture("s2a-prompt", {
      configObject: { agent: agentsWithPrompts(), plugins: [] },
      manifestOverride: (m) => { m.agents["asi-review-risk"].promptSha256 = "0".repeat(64); return m; },
    });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/prompt digest/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: the same prompt-bearing config with a CORRECT binding starts, and the manifest binds the bytes.
    const ok = fixture("s2a-prompt-ok", { configObject: { agent: agentsWithPrompts(), plugins: [] } });
    // 3b-1: the correct binding is still accepted and serves; the run completes the warm-up and publishes the
    // validated record, not merely an exit code.
    const published = launch(ok);
    expectPublished(published);
    expect(JSON.parse(readFileSync(fixtureManifestPath(ok.home), "utf8")).agents["asi-review-risk"].promptSha256).toBe(sha256(raw["asi-review-risk"].prompt));
  });

  test("RED: a denied/disabled built-in set mismatch refuses", () => {
    const builtinConfig = { agent: projectedAgents(), plugins: [] };
    const f = fixture("s2a-builtin", {
      configObject: builtinConfig,
      manifestOverride: (m) => { m.deniedBuiltins = []; return m; },
    });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/built-ins/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: the same config with the correct set starts, and the manifest binds exactly the pinned seven.
    const ok = fixture("s2a-builtin-ok", { configObject: builtinConfig });
    // S2A-4b-2a-2 (moved 0 -> 8): the correct built-in set is accepted and serves; publication refuses in this slice.
    expectPublished(launch(ok));
    expect(JSON.parse(readFileSync(fixtureManifestPath(ok.home), "utf8")).deniedBuiltins).toEqual(PINNED_BUILTINS.slice().sort());
  });

  test("RED: an ABSENT built-in policy refuses on the launcher side (no symmetric blessing)", () => {
    // The six reviewer identities alone (every built-in row dropped) is exactly the shape both sides used to bless.
    const noBuiltins = (() => { const agents = projectedAgents(); for (const name of PINNED_BUILTINS) delete agents[name]; return agents; })();
    const absent = fixture("s2a-builtin-absent", { configObject: { agent: noBuiltins, plugins: [] } });
    const r = launch(absent);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/pinned built-in .* is missing/);
    expect(existsSync(absent.log)).toBe(false);
    // Positive control: the SAME identities with the pinned built-in policy present start.
    // S2A-4b-2a-2 (moved 0 -> 8): accepted and warmed up; publication refuses in this slice.
    expectPublished(launch(fixture("s2a-builtin-present", { configObject: { agent: projectedAgents(), plugins: [] } })));
  });

  test("RED: an unrecognised built-in row and a merely HIDDEN built-in are refused", () => {
    const extraRow = fixture("s2a-builtin-unknown", { configObject: { agent: { ...projectedAgents(), "some-other-agent": { disable: true } }, plugins: [] } });
    const unknown = launch(extraRow);
    expect(unknown.code).toBe(5);
    expect(unknown.err).toMatch(/unrecognised agent row/);
    expect(existsSync(extraRow.log)).toBe(false);
    // `hidden: true` is NOT neutralization: the built-in stays invocable, so the policy is refused.
    const hiddenOnly = { ...projectedAgents(), build: { hidden: true } };
    const hidden = fixture("s2a-builtin-hidden", { configObject: { agent: hiddenOnly, plugins: [] } });
    const r = launch(hidden);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/is not disabled/);
    expect(existsSync(hidden.log)).toBe(false);
    // Positive control: `disable: true` for the same built-in is accepted.
    // S2A-4b-2a-2 (moved 0 -> 8): accepted and warmed up; publication refuses in this slice.
    expectPublished(launch(fixture("s2a-builtin-disabled", { configObject: { agent: projectedAgents(), plugins: [] } })));
  });

  test("RED: a missing prompt digest is refused, and null is only the ABSENT-VARIANT encoding", () => {
    // A `null` promptSha256 in BOTH copies used to be a passing pair. A missing prompt is now a refusal on both sides.
    const promptless = (() => {
      const agents = projectedAgents();
      for (const name of REVIEWER_AGENT_NAMES) {
        const row = agents[name] as Record<string, unknown>;
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) if (key !== "prompt") copy[key] = value;
        agents[name] = copy;
      }
      return agents;
    })();
    const f = fixture("s2a-noprompt", { configObject: { agent: promptless, plugins: [] } });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/carries no prompt bytes/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: the same identities WITH prompt bytes and an absent variant for risk bind, the variant is
    // encoded as null, and the prompt digest is real hex of the prompt bytes.
    const absentVariant = projectedAgents();
    const risk = FRAGMENT_AGENTS["asi-review-risk"]!;
    absentVariant["asi-review-risk"] = { model: risk.model, prompt: risk.prompt };
    const ok = fixture("s2a-noprompt-ok", { configObject: { agent: absentVariant, plugins: [] } });
    // S2A-4b-2a-2 (moved 0 -> 8): the absent-variant binding is still accepted; publication refuses in this slice.
    expectPublished(launch(ok));
    const bound = JSON.parse(readFileSync(fixtureManifestPath(ok.home), "utf8")).agents["asi-review-risk"];
    expect(bound.variant).toBeNull();
    expect(bound.promptSha256).toBe(sha256(risk.prompt!));
  });

  test("RED: an unresolved dynamic import specifier or an import escaping the closure refuses", () => {
    const dynamic = fixture("s2a-dynamic", { moduleSource: { leaf: "export {};\nconst x = await import(process.env.Q178_DYNAMIC);\n" } });
    const r1 = launch(dynamic);
    expect(r1.code).toBe(5);
    expect(r1.err).toMatch(/unresolved dynamic import/);
    expect(existsSync(dynamic.log)).toBe(false);

    const escape = fixture("s2a-escape", { moduleSource: { entry: "export default {};\nimport \"../outside.ts\";\n" } });
    const r2 = launch(escape);
    expect(r2.code).toBe(5);
    expect(r2.err).toMatch(/outside the pinned closure|escapes the pinned closure/);
    expect(existsSync(escape.log)).toBe(false);
  });

  // ── r1-3: the dependency inventory is the AUTHORITY, and it is exact in both directions ────────────────────────────
  test("RED: a pinned file with an UNRECOGNISED dependency (and no recognizable import) is refused", () => {
    // `createRequire` is a real module-loading form that the old regex scan never saw, so a file using ONLY it looked
    // dependency-free. The inventory refuses the unsupported form outright.
    const viaCreateRequire = fixture("s2a-create-require", {
      moduleSource: { leaf: "import { createRequire } from \"node:module\";\nconst r = createRequire(import.meta.url);\nexport {};\n" },
    });
    const r = launch(viaCreateRequire);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/not the reviewed exact set|unsupported dependency form/);
    expect(existsSync(viaCreateRequire.log)).toBe(false);
    // A file requiring another module by a LITERAL specifier is outside the reviewed set even when it parses cleanly.
    const extraDependency = fixture("s2a-extra-dep", {
      moduleSource: { leaf: "import { createHash } from \"node:crypto\";\nimport { posix } from \"node:path\";\nimport \"node:fs\";\nexport {};\n" },
    });
    const r2 = launch(extraDependency);
    expect(r2.code).toBe(5);
    expect(r2.err).toMatch(/not the reviewed exact set|outside the pinned closure/);
    expect(existsSync(extraDependency.log)).toBe(false);
    // A TEMPLATE specifier is an unresolved form, not a literal.
    const template = fixture("s2a-template", { moduleSource: { leaf: "export {};\nconst x = await import(`./${process.env.Q178_X}.ts`);\n" } });
    const r3 = launch(template);
    expect(r3.code).toBe(5);
    expect(r3.err).toMatch(/template-literal|unresolved dynamic import/);
    expect(existsSync(template.log)).toBe(false);
    // Positive control: the shipped bytes (the exact reviewed inventory) measure and serve.
    // S2A-4b-2a-2 (moved 0 -> 8): they still measure and serve; publication refuses in this slice.
    expectPublished(launch(fixture("s2a-inventory-ok")));
  });

  test("RED: a symlink in the measured set refuses; the REAL entry/leaf bytes are admitted", () => {
    const f = fixture("s2a-symlink", { symlinkEntry: true });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/symlinked path component|symlink/);
    expect(existsSync(f.log)).toBe(false);
    // The REAL shipped entry + leaf, copied into the arm, measure and serve (not a stub-only proof).
    const real = fixture("s2a-real", { realModules: true });
    // S2A-4b-2a-2 (moved 0 -> 8): the REAL entry/leaf bytes still measure and serve; publication refuses in this slice.
    expectPublished(launch(real));
    expect(existsSync(real.log)).toBe(true);
  });

  test("RED: an extra discovery file refuses even when every manifest byte is unchanged", () => {
    // The discovered tree, not the manifest's list, is authoritative: a third module added beside the pinned two is an
    // extra discovery surface (C-f) and must refuse with both manifest copies left byte-identical.
    const f = fixture("s2a-extra");
    writeFileSync(join(f.root, "config/opencode/plugins/extra.ts"), "export default {};\n");
    chmodSync(join(f.root, "config/opencode/plugins/extra.ts"), 0o644);
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/unexpected entry|not the exact pinned closure/);
    expect(existsSync(f.log)).toBe(false);
    // The manifest is untouched by the refusal: both copies still match each other and still bind only the two files.
    expect(readFileSync(fixtureManifestPath(f.home))).toEqual(readFileSync(fixtureAnchorPath(f.home)));
    expect(Object.keys(JSON.parse(readFileSync(fixtureManifestPath(f.home), "utf8")).plugins).sort()).toEqual([
      "lib/reviewer-isolation-policy.ts",
      "reviewer-server-isolation.ts",
    ]);
    // Positive control: the same fixture without the extra file serves, so the extra module is the only difference.
    // S2A-4b-2a-2 (moved 0 -> 8): it serves and warms up; publication refuses in this slice.
    expectPublished(launch(fixture("s2a-extra-ok")));
  });

  test("RED: a missing manifest v1 refuses before serve with zero spawn", () => {
    const f = fixture("s2a-missing", { noManifest: true });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/missing reviewer manifest v1/);
    expect(existsSync(f.log)).toBe(false);
    // The same fixture DOES start once the manifest exists, so the refusal is the missing input, not something else.
    // S2A-4b-2a-2 (moved 0 -> 8): it starts and warms up; publication refuses in this slice.
    expectPublished(launch(fixture("s2a-missing-ok")));
  });

  test("--dispatch measures the launch inputs BEFORE the readiness verdict (exit 5, never 8)", () => {
    // The dispatch path must run the same measurement: a broken manifest is a measurement refusal, not an admission one.
    const broken = fixture("s2a-dispatch-broken", { manifestOverride: (m) => ({ ...m, configSha256: "0".repeat(64) }) });
    const refused = launch(broken, {}, ["--dispatch"]);
    expect(refused.code).toBe(5);
    expect(refused.err).toMatch(/config differs/);
    expect(existsSync(broken.log)).toBe(false);
    // Positive control: the exact inputs measure cleanly and the SAME flag then refuses at the (still closed) readiness gate.
    const clean = fixture("s2a-dispatch-clean");
    const r = launch(clean, {}, ["--dispatch"]);
    expect(r.code).toBe(8);
    expect(existsSync(clean.log)).toBe(false);
  });

  test("RED: an unsafe owner/mode on a measured manifest refuses", () => {
    const f = fixture("s2a-mode");
    chmodSync(fixtureManifestPath(f.home), 0o666);
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/group\/other writable/);
    expect(existsSync(f.log)).toBe(false);
  });

  // ── r1-2/r1-9(c): the whole ancestor chain, not just the leaf ───────────────────────────────────────────────────────
  test("RED: an UNSAFE ANCESTOR (not the manifest file) refuses the launch, and the safe tree is the only difference", () => {
    // `.local/share/opencode-v2/config` is an ancestor of the TRUSTED ANCHOR only: the binary lives under `prefix/`, so
    // this isolates the anchor chain from the binary chain (which would otherwise refuse first with exit 4).
    const f = fixture("s2a-ancestor", { unsafeAncestor: ".local/share/opencode-v2/config" });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/ancestor of the reviewer trusted reviewer manifest v1 path is group\/other writable/);
    expect(r.err).toContain(join(f.home, ".local/share/opencode-v2/config"));
    expect(existsSync(f.log)).toBe(false);
    // The manifest file itself is still safe in that fixture: only the ancestor differs.
    expect(statSync(fixtureManifestPath(f.home)).mode & 0o022).toBe(0);
    // Positive control: restoring the ancestor's owner-controlled mode makes the same fixture serve.
    chmodSync(join(f.home, ".local/share/opencode-v2/config"), 0o700);
    // S2A-4b-2a-2 (moved 0 -> 8): the corrected ancestor serves and warms up; publication refuses in this slice.
    expectPublished(launch(f));
    expect(existsSync(f.log)).toBe(true);
  });

  test("RED: an unsafe ancestor of the BINARY resolution path refuses too (the chain is not anchor-only)", () => {
    const f = fixture("s2a-bin-ancestor", { unsafeAncestor: ".local/share/opencode-v2/prefix" });
    const r = launch(f);
    expect(r.code).toBe(4);
    expect(r.err).toMatch(/ancestor of the reviewer V2 binary resolution path/i);
    expect(existsSync(f.log)).toBe(false);
    chmodSync(join(f.home, ".local/share/opencode-v2/prefix"), 0o700);
    // S2A-4b-2a-2 (moved 0 -> 8): the corrected ancestor serves and warms up; publication refuses in this slice.
    expectPublished(launch(f));
  });

  // ── r1-1/r1-9(b): the VERIFIED executable is what actually serves ──────────────────────────────────────────────────
  test("RED: serve receives the VERIFIED resolved executable, never the configured alias", () => {
    const f = fixture("s2a-alias", { aliasedBinary: true });
    const alias = join(f.home, ".local/share/opencode-v2/prefix/node_modules/.bin/opencode2");
    const real = join(f.home, "real-bin/opencode2-real");
    // The fixture really is aliased: the `.bin` entry is a symlink, the bytes live elsewhere.
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(realpathSync(alias)).toBe(real);
    const r = launch(f);
    // 3b-1: the resolved executable is still what serves; the run completes the warm-up and publishes, while the
    // argv assertions below keep the resolved-binary-served proof intact.
    expectPublished(r);
    const args = readFileSync(f.log, "utf8").split("\n").find((line) => line.startsWith("ARGS: "))!;
    // The handoff is the resolved file, and the alias is nowhere in the spawned argv.
    expect(args).toContain(`${real} serve --hostname 127.0.0.1 --port 4198`);
    expect(args).not.toContain("/node_modules/.bin/opencode2");
    // The manifest binds exactly the bytes of that resolved file (positive control for the digest's subject).
    const manifest = JSON.parse(readFileSync(fixtureManifestPath(f.home), "utf8"));
    expect(manifest.binary.path).toBe(real);
    expect(manifest.binary.sha256).toBe(sha256File(real));
  });

  test("RED: the pinned bytes are verified BEFORE the --version probe runs (no probe of an unverified binary)", () => {
    // A binary whose bytes do NOT match the anchor must be refused with zero execution: the probe is a side effect, so
    // the fake records every invocation of itself. If the launcher probed first, this log would exist.
    const f = fixture("s2a-probe-order");
    const probed = join(f.home, "binary-probe.log");
    const alias = join(f.home, ".local/share/opencode-v2/prefix/node_modules/.bin/opencode2");
    writeFileSync(alias, `#!/bin/sh\nprintf 'probed\\n' >> "${probed}"\nif [ "$1" = "--version" ]; then echo "${pinnedVersion()}"; exit 0; fi\nexit 0\n`);
    chmodSync(alias, 0o755);
    const r = launch(f); // the manifest still binds the OLD bytes
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/pinned binary differs from the reviewer manifest/);
    expect(existsSync(probed)).toBe(false); // never executed
    expect(existsSync(f.log)).toBe(false); // never served
    // Positive control: re-binding the new bytes lets the SAME binary run, so the refusal is about ordering, not the file.
    const re = fixture("s2a-probe-order-ok");
    const okAlias = join(re.home, ".local/share/opencode-v2/prefix/node_modules/.bin/opencode2");
    writeFileSync(okAlias, `#!/bin/sh\nprintf 'probed\\n' >> "${join(re.home, "binary-probe.log")}"\nif [ "$1" = "--version" ]; then echo "${pinnedVersion()}"; exit 0; fi\nexit 0\n`);
    chmodSync(okAlias, 0o755);
    const rebound = fixtureManifest(re.root, join(re.root, "config/opencode/plugins"), join(re.root, "config/opencode/opencode.json"), okAlias);
    const bytes = JSON.stringify(rebound, null, 2) + "\n";
    writeFileSync(fixtureManifestPath(re.home), bytes);
    writeFileSync(fixtureAnchorPath(re.home), bytes);
    // S2A-4b-2a-2 (moved 0 -> 8): the rebound binary runs (the probe log proves it) and publication refuses in this slice.
    expectPublished(launch(re));
    expect(existsSync(join(re.home, "binary-probe.log"))).toBe(true);
  });

  // ── r1-9(a): LIVE-INPUT DRIFT — a measured input changed after install without rewriting the pair ──────────────────
  test("RED: a measured input mutated AFTER install (pair not rewritten) refuses the next launch", () => {
    const f = fixture("s2a-drift");
    // S2A-4b-2a-2 (moved 0 -> 8): the installed pair still measures clean; publication refuses in this slice.
    expectPublished(launch(f)); // the installed pair measures clean
    rmSync(f.log);
    // Drift the CONFIG bytes only: the manifest and its anchor are untouched, so this is real post-install drift.
    const configFile = join(f.root, "config/opencode/opencode.json");
    const before = readFileSync(configFile, "utf8");
    const drifted = JSON.parse(before);
    drifted.agent["asi-review-risk"] = { ...drifted.agent["asi-review-risk"], prompt: "tampered provider prompt bytes" };
    writeFileSync(configFile, JSON.stringify(drifted));
    chmodSync(configFile, 0o644);
    expect(readFileSync(fixtureManifestPath(f.home), "utf8")).not.toContain("tampered provider prompt bytes");
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/config differs from the reviewer manifest|prompt digest differs/);
    expect(existsSync(f.log)).toBe(false);
    // Restoring the measured bytes makes the SAME pair valid again: the refusal tracked the input, not a stale cache.
    writeFileSync(configFile, before);
    chmodSync(configFile, 0o644);
    // Fixture artefact: the fake nono hands off the FIXED stub startID, so a second clean launch in this home would meet
    // the first run's binding (published without replacement). A real launch draws a fresh 128-bit startID, so the
    // previous generation's binding never collides; binding retention/disposal is a 2b item.
    rmSync(join(f.root, "control/warmup", `${STUB_START}.binding.json`));
    // S2A-4b-2a-2 (moved 0 -> 8): the restored bytes are accepted again; publication refuses in this slice.
    expectPublished(launch(f));
  });

  test("RED: a measured PLUGIN mutated after install refuses, and the manifest pair is left byte-identical", () => {
    const f = fixture("s2a-drift-plugin");
    // S2A-4b-2a-2 (moved 0 -> 8): the installed pair still measures clean; publication refuses in this slice.
    expectPublished(launch(f));
    rmSync(f.log);
    const leaf = join(f.root, "config/opencode/plugins/lib/reviewer-isolation-policy.ts");
    const before = readFileSync(leaf, "utf8");
    writeFileSync(leaf, `${before}\n// drifted\n`);
    chmodSync(leaf, 0o644);
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/pinned plugin file differs/);
    expect(existsSync(f.log)).toBe(false);
    expect(readFileSync(fixtureManifestPath(f.home))).toEqual(readFileSync(fixtureAnchorPath(f.home)));
  });

  test("RED: root overlap is refused in both directions before measurement (exit 3)", () => {
    const f = fixture("s2a-overlap");
    const inner = launch(f, { OPENCODE_V2_REVIEWER_ROOT: join(f.home, ".local/share/opencode-v2/reviewer") });
    expect(inner.code).toBe(3);
    expect(existsSync(f.log)).toBe(false);
    const outer = launch(f, { OPENCODE_V2_REVIEWER_ROOT: join(f.home, ".local/share") });
    expect(outer.code).toBe(3);
    expect(existsSync(f.log)).toBe(false);
  });

  test("installer-generated manifest v1 is measured by the REAL launcher (same resolver, both copies journaled)", () => {
    const home = installHome("s2a-installer");
    const fakeLog = join(home, "nono.log");
    const fakeNono = join(home, "nono");
    // S2A-4b-2a-2: the fake nono must now hand the launcher a framed handoff line and LISTEN, because the serve path
    // drives the warm-up before publication. The line's manifest digest is the anchor the real launcher measured.
    const stub = writeServeStub(home);
    writeFileSync(fakeNono, `#!/bin/sh\ncase "$*" in *validate*|*--dry-run*) exit 0;; esac\n{ printf 'ARGS: %s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')"; env | sort; } > "${fakeLog}"\n${serveStubTail(home, stub)}\n`);
    chmodSync(fakeNono, 0o755);
    const credential = join(home, "credentials/pool-proxy-key");
    mkdirSync(join(home, "credentials"), { recursive: true });
    chmodSync(join(home, "credentials"), 0o700);
    writeFileSync(credential, `${POOL}\n`);
    chmodSync(credential, 0o600);
    const secrets = join(home, ".local/share/opencode-v2-reviewer/secrets");
    mkdirSync(secrets, { recursive: true });
    chmodSync(secrets, 0o700);
    writeFileSync(join(secrets, "server-password"), SEED);
    chmodSync(join(secrets, "server-password"), 0o600);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: instEnv(home) }).code).toBe(0);
    const manifestPath = join(home, ".local/share/opencode-v2-reviewer/control/q178-reviewer-manifest-v1.json");
    const anchorPath = join(home, ".local/share/opencode-v2/config/opencode/.q178-reviewer-manifest-v1.anchor");
    expect(readFileSync(manifestPath)).toEqual(readFileSync(anchorPath));
    // Two journal rows name the two copies, so rollback can restore them together.
    const rows = readFileSync(join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv"), "utf8").trim().split("\n")
      .filter((row) => row.split("\t")[2] === manifestPath || row.split("\t")[2] === anchorPath);
    expect(rows).toHaveLength(2);
    // The REAL launcher re-measures the installer's bytes through the same resolver and serves.
    const launched = run(["bash", defaultLauncher()], {
      cwd: join(home, ".local/share/opencode-v2-reviewer/control"),
      env: { HOME: home, NONO_BIN: fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: credential },
    });
    // S2A-4b-2a-2 (moved 0 -> 8): the REAL launcher still re-measures the installer's bytes and serves; publication refuses.
    expectPublished(launched);
    expect(existsSync(fakeLog)).toBe(true);
    // Rollback is journalled for the two copies as reviewer-mode rows, so `--mode reviewer` can reverse them together.
    const rolled = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: instEnv(home) });
    expect(rolled.code).toBe(0);
    expect(rolled.out).toMatch(/reviewer-manifest-v1\.json/);
    expect(existsSync(manifestPath)).toBe(false);
    expect(existsSync(anchorPath)).toBe(false);
  });
});

// ── N. S2a-1 install-time guards: operational exclusion and checked publish ─────────────────────────────────────────

/** A reviewer install home plus the private secrets/credential files the install path needs. */
function readyHome(name: string): string {
  const home = join(scratch, `n-inst-${name}`);
  mkdirSync(home, { recursive: true });
  chmodSync(home, 0o700);
  const root = join(home, ".local/share/opencode-v2-reviewer");
  const configRoot = join(root, "config");
  const binDir = join(home, ".local/share/opencode-v2/prefix/node_modules/.bin");
  mkdirSync(join(configRoot, "opencode"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  for (const dir of [".local", ".local/share", ".local/share/opencode-v2", ".local/share/opencode-v2/prefix", ".local/share/opencode-v2/prefix/node_modules"]) {
    chmodSync(join(home, dir), 0o755);
  }
  chmodSync(root, 0o700);
  chmodSync(configRoot, 0o700);
  chmodSync(join(configRoot, "opencode"), 0o700);
  chmodSync(binDir, 0o700);
  writeFileSync(join(binDir, "opencode2"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${pinnedVersion()}"; exit 0; fi\nexit 0\n`);
  chmodSync(join(binDir, "opencode2"), 0o755);
  // The S2w projection: the six real-prompt identities PLUS the seven pinned built-ins, each disabled.
  writeFileSync(join(configRoot, "opencode/opencode.json"), JSON.stringify({ agent: projectedAgents(), plugins: ["./plugins/reviewer-server-isolation.ts"] }));
  chmodSync(join(configRoot, "opencode/opencode.json"), 0o644);
  writeFileSync(join(configRoot, "opencode/.q178-projection-anchor"), "q178-reviewer-projection/v1\n");
  chmodSync(join(configRoot, "opencode/.q178-projection-anchor"), 0o644);
  const secrets = join(root, "secrets");
  mkdirSync(secrets, { recursive: true });
  chmodSync(secrets, 0o700);
  writeFileSync(join(secrets, "server-password"), SEED);
  chmodSync(join(secrets, "server-password"), 0o600);
  const credentials = join(home, "credentials");
  mkdirSync(credentials, { recursive: true });
  chmodSync(credentials, 0o700);
  writeFileSync(join(credentials, "pool-proxy-key"), `${POOL}\n`);
  chmodSync(join(credentials, "pool-proxy-key"), 0o600);
  return home;
}

describe("N. S2a-1 installer guards (stop-before-replacement, checked publish)", () => {
  const manifestOf = (home: string) => join(home, ".local/share/opencode-v2-reviewer/control/q178-reviewer-manifest-v1.json");
  const anchorOfHome = (home: string) => join(home, ".local/share/opencode-v2/config/opencode/.q178-reviewer-manifest-v1.anchor");
  const reviewerEnv = (home: string, pathPrefix?: string) => ({
    HOME: home,
    BROKER_STATE_DIR: join(home, ".local/state/opencode-sandbox"),
    ...(pathPrefix === undefined ? {} : { PATH: `${pathPrefix}:${process.env.PATH ?? ""}` }),
  });
  const manifestRows = (home: string) => {
    const journal = join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv");
    if (!existsSync(journal)) return [];
    return readFileSync(journal, "utf8").trim().split("\n")
      .filter((row) => row.split("\t")[2] === manifestOf(home) || row.split("\t")[2] === anchorOfHome(home));
  };

  test("RED: replace is REFUSED while the pinned unit is active, and the owner's service is never stopped", () => {
    const home = readyHome("active-unit");
    const activeBin = systemctlStub("active");
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home, activeBin) });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/is 'active'.*never stops it/);
    // No mutation happened: no plugin, no profile, no manifest, no journal.
    expect(existsSync(join(home, ".local/share/opencode-v2-reviewer/config/opencode/plugins"))).toBe(false);
    expect(existsSync(manifestOf(home))).toBe(false);
    expect(existsSync(join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv"))).toBe(false);
    // The installer issues no stop/restart verb at all: nothing in it may mutate the owner's service.
    const source = readFileSync(INSTALL, "utf8");
    expect(source).not.toMatch(/systemctl[^\n]*\b(stop|restart|kill|disable)\b/);
    // Positive control: the SAME home installs once the unit reports a stopped state.
    const stoppedBin = systemctlStub("inactive");
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home, stoppedBin) }).code).toBe(0);
    expect(existsSync(manifestOf(home))).toBe(true);
  });

  test("RED: a live listener on the pinned endpoint refuses even when the unit reports inactive", () => {
    const home = readyHome("live-listener");
    let server: ReturnType<typeof Bun.serve> | null = null;
    try {
      server = Bun.serve({ hostname: "127.0.0.1", port: 4198, fetch: () => new Response("serving") });
    } catch {
      server = null;
    }
    if (server === null) {
      // Something already holds the endpoint, which is the same refusal reason: assert the refusal either way.
      expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home) }).code).not.toBe(0);
      return;
    }
    try {
      const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home, systemctlStub("inactive")) });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/something holds 127\.0\.0\.1:4198/);
      expect(existsSync(manifestOf(home))).toBe(false);
      expect(existsSync(join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv"))).toBe(false);
    } finally {
      server.stop(true);
    }
    // Positive control: after the listener is gone, the identical install completes.
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home, systemctlStub("inactive")) }).code).toBe(0);
  });

  test("RED: an INDETERMINATE unit state or an unusable probe fails closed (never assumed stopped)", () => {
    const home = readyHome("indeterminate");
    // A systemctl that prints nothing and exits nonzero leaves the state unknown: exclusion cannot be proven.
    const silentBin = systemctlStub("");
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home, silentBin) });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/unit state could not be established/);
    expect(existsSync(manifestOf(home))).toBe(false);
    // POSITIVE control for the probe itself: with a known-stopped unit the same home installs, so the refusal above
    // was the unknown state and not something unrelated.
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home, systemctlStub("inactive")) }).code).toBe(0);
  });

  test("RED: a failed publish exits nonzero, leaves the OLD pair byte-identical and adds no journal row", () => {
    const home = readyHome("publish-failure");
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home) }).code).toBe(0);
    const firstBytes = readFileSync(manifestOf(home));
    const firstRows = manifestRows(home).length;
    expect(firstRows).toBe(2);
    // Change a measured input so the next manifest differs, then make the anchor directory unwritable: the staging copy
    // cannot be created, so NOTHING may be replaced (the pair is staged in full before either copy is published).
    const configFile = join(home, ".local/share/opencode-v2-reviewer/config/opencode/opencode.json");
    const drifted = JSON.parse(readFileSync(configFile, "utf8"));
    drifted.agent["asi-review-risk"] = { ...drifted.agent["asi-review-risk"], prompt: "a different measured prompt" };
    writeFileSync(configFile, JSON.stringify(drifted));
    chmodSync(configFile, 0o644);
    const anchorDir = dirname(anchorOfHome(home));
    const backupStore = join(home, ".local/share/opencode-v2-reviewer/backups");
    const backupsBefore = existsSync(backupStore) ? readdirSync(backupStore).length : 0;
    chmodSync(anchorDir, 0o555);
    try {
      const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home) });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/could not stage the reviewer manifest|nothing was replaced/);
      // Bytes: the control copy kept its previously installed bytes and the pair is still byte-identical.
      expect(readFileSync(manifestOf(home))).toEqual(firstBytes);
      expect(readFileSync(anchorOfHome(home))).toEqual(firstBytes);
      expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOfHome(home)));
      // Nothing was replaced at all: the failure happened during STAGING, before any copy was published, so no backup
      // was even created. A publish-then-restore design would leave a new backup here.
      const backupsAfter = existsSync(backupStore) ? readdirSync(backupStore).length : 0;
      expect(backupsAfter).toBe(backupsBefore);
      // Rollback state: no manifest journal row was added for the failed run.
      expect(manifestRows(home)).toHaveLength(firstRows);
    } finally {
      chmodSync(anchorDir, 0o700);
    }
    // Positive control: once the directory is writable again, the SAME drifted input installs and rewrites both copies.
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home) }).code).toBe(0);
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOfHome(home)));
    expect(readFileSync(manifestOf(home))).not.toEqual(firstBytes);
    expect(manifestRows(home).length).toBeGreaterThan(firstRows);
  });

  test("the installer resolves and validates the executable BEFORE probing or hashing it", () => {
    // The aliased `.bin` entry: the manifest must bind the RESOLVED file's bytes and path, never the alias's.
    const home = readyHome("alias-install");
    const alias = join(home, ".local/share/opencode-v2/prefix/node_modules/.bin/opencode2");
    const realDir = join(home, ".local/share/opencode-v2/prefix/node_modules/@opencode/cli");
    mkdirSync(realDir, { recursive: true });
    chmodSync(join(home, ".local/share/opencode-v2/prefix/node_modules/@opencode"), 0o700);
    chmodSync(realDir, 0o700);
    const real = join(realDir, "opencode2");
    writeFileSync(real, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${pinnedVersion()}"; exit 0; fi\nexit 0\n`);
    chmodSync(real, 0o755);
    rmSync(alias);
    symlinkSync(real, alias);
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: reviewerEnv(home) }).code).toBe(0);
    const bound = JSON.parse(readFileSync(manifestOf(home), "utf8")).binary;
    expect(bound.path).toBe(real);
    expect(bound.sha256).toBe(sha256File(real));
    // The REAL launcher then measures and serves that same resolved file.
    // 3b-1: the alias row asserts THIS UNIT's publication (the run reaches serve, completes the warm-up and
    // publishes), while the resolved executable proof stays: the installer checks above are untouched, and the
    // spawn argv names the resolved file.
    const f = fixture("n-alias-launch", { aliasedBinary: true });
    const served = launch(f);
    expectPublished(served);
    const spawnArgs = readFileSync(f.log, "utf8").split("\n").find((line) => line.startsWith("ARGS: "))!;
    expect(spawnArgs).toContain(`${realpathSync(join(f.home, "real-bin/opencode2-real"))} serve --hostname 127.0.0.1 --port 4198`);
    expect(spawnArgs).not.toContain("/node_modules/.bin/opencode2");
  });
});

// ── J. Readiness and readback refusals ──────────────────────────────────────────────────────────────────────────────

describe("J. readiness and readback refusals (V10 / BLOCKER-1, S0b B4)", () => {
  test("readiness is refused for EVERY input, including a well-formed record and a matching version", async () => {
    const leaf = await loadLeaf();
    const wellFormed = { manifest: "sha256:" + "a".repeat(64), generation: "b".repeat(32), version: pinnedVersion() };
    for (const input of [undefined, null, {}, wellFormed, { version: pinnedVersion() }, { ready: true }]) {
      expect(leaf.readinessRefusal(input)).toBe(leaf.READINESS_REFUSAL);
    }
    // The sentence itself is closed: it names no version and claims no attestation.
    expect(leaf.READINESS_REFUSAL).not.toMatch(/attest|version=\d|\d+\.\d+\.\d+/i);
  });

  test("the leaf exports no accepting attestation verdict (S2-9 is refusal-only)", async () => {
    const leaf = await loadLeaf();
    expect(leaf.attestationRefusal).toBeUndefined();
    expect(leaf.ATTESTATION_ACCEPTANCE_FIELDS).toBeUndefined();
    expect(typeof leaf.readinessRefusal({})).toBe("string");
  });

  test("readback refuses ANY tool part even when the run reports idle success (S0b B4)", async () => {
    const leaf = await loadLeaf();
    // The exact B4 shape: a succeeded run whose model wrote a reply about the blocked tool.
    const messages = [
      { role: "user", content: [{ type: "text", text: "review prompt" }] },
      { role: "assistant", content: [{ type: "tool", tool: "read", state: { status: "error" } }, { type: "text", text: "I could not read the file." }] },
    ];
    expect(leaf.readbackRefusal(messages)).toContain("tool part");
    // Positive control: the same messages without the tool part are clean.
    expect(leaf.readbackRefusal([{ role: "user", content: [{ type: "text", text: "prompt" }] }, { role: "assistant", content: [{ type: "text", text: "answer" }] }])).toBeNull();
    for (const bad of [undefined, null, "text", [null], [{ role: "assistant" }], [{ role: "assistant", content: "text" }]]) {
      expect(typeof leaf.readbackRefusal(bad)).toBe("string");
    }
  });
});

// ── K. Main-side deny contract (Opus change 5) ─────────────────────────────────────────────────────────────────────

describe("K. reviewer secrets deny surface for the main instance", () => {
  test("enumerates every file-access permission that must deny the reviewer root", async () => {
    const leaf = await loadLeaf();
    expect([...leaf.MAIN_FILE_ACCESS_DENY_SURFACE].sort()).toEqual(
      ["aft_outline", "aft_zoom", "ast_grep_search", "codegraph", "external_directory", "glob", "grep", "list", "read"].sort(),
    );
  });

  test("allows main to read only the password seed from the reviewer root", async () => {
    const leaf = await loadLeaf();
    expect(leaf.MAIN_REVIEWER_READ_GRANTS).toHaveLength(1);
    expect(leaf.MAIN_REVIEWER_READ_GRANTS[0]).toContain("/secrets/server-password");
    // V11: the readiness record grant was dropped; S2a adds it back with its own artifact.
    expect(leaf.MAIN_REVIEWER_READ_GRANTS.some((p: string) => p.includes("readiness"))).toBe(false);
    for (const denied of leaf.MAIN_DENIED_REVIEWER_PATHS) {
      for (const allowed of leaf.MAIN_REVIEWER_READ_GRANTS) {
        expect(allowed.startsWith(`${denied}/`)).toBe(false);
      }
    }
    expect(leaf.MAIN_DENIED_REVIEWER_PATHS).toContain("$HOME/.local/share/opencode-v2-reviewer/config");
  });

  test("the deny surface covers the reviewer root through every listed tool and cannot be widened", async () => {
    const leaf = await loadLeaf();
    const root = "$HOME/.local/share/opencode-v2-reviewer";
    for (const tool of leaf.MAIN_FILE_ACCESS_DENY_SURFACE) {
      expect(typeof tool).toBe("string");
      expect(root).not.toBe(tool); // sanity: the enumeration is of tools, not paths
    }
    expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).toContain("list");
    expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).toContain("external_directory");
    expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).toContain("read");
  });

  test("pins the model-alias and fallback deny lists (MAJOR-2)", async () => {
    const leaf = await loadLeaf();
    expect(leaf.REVIEWER_DENIED_MODEL_ALIASES).toEqual(["astra"]);
    expect(leaf.REVIEWER_DENIED_CONFIG_KEYS).toEqual(["fallback"]);
  });

  test("covers the permission ALIASES of the deny surface, not only the V2 spelling", async () => {
    const leaf = await loadLeaf();
    // Every alias target must itself be on the deny surface, and no alias may duplicate its target.
    for (const { alias, target } of leaf.MAIN_FILE_ACCESS_DENY_ALIASES) {
      expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).toContain(target);
      expect(alias).not.toBe(target);
    }
    // Positive control: the V1 directory-lister alias is really present and points at a denied tool.
    expect(leaf.MAIN_FILE_ACCESS_DENY_ALIASES).toContainEqual({ alias: "list", target: "glob" });
    // Process/child-session tools cannot be path-denied, so BOTH spellings are denied outright.
    expect([...leaf.MAIN_PROCESS_DENY_SURFACE].sort()).toEqual(["bash", "shell", "subagent", "task"]);
    // And no path-deny entry smuggles a process tool in (which would falsely suggest a path rule covers it).
    for (const tool of leaf.MAIN_PROCESS_DENY_SURFACE) expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).not.toContain(tool);
  });});

// ── O. S2a-1 fix round 2: fresh-install preflight, pinned closure, shared lock, late failures ─────────────────────────

/** The two reviewed plugin sources whose exact bytes are independently pinned on BOTH production sides (r2-3). */
const PINNED_SOURCES: Array<{ relative: string; file: string }> = [
  { relative: "reviewer-server-isolation.ts", file: ENTRY },
  { relative: "lib/reviewer-isolation-policy.ts", file: LEAF },
];

/** The digest literal a production script pins for one reviewed relative path (r2-3). */
function pinnedDigestIn(source: string, relative: string): string | undefined {
  const escaped = relative.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`"${escaped}"\\s*:\\s*"([a-f0-9]{64})"`).exec(source)?.[1];
}

describe("O. S2a-1 fix round 2 controls", () => {
  const env = (home: string) => ({ HOME: home, BROKER_STATE_DIR: join(home, ".local/state/opencode-sandbox") });
  const rootOf = (home: string) => join(home, ".local/share/opencode-v2-reviewer");
  const pluginsOf = (home: string) => join(rootOf(home), "config/opencode/plugins");
  const configOf = (home: string) => join(rootOf(home), "config/opencode/opencode.json");
  const manifestOf = (home: string) => join(rootOf(home), "control/q178-reviewer-manifest-v1.json");
  const anchorOf = (home: string) => join(home, ".local/share/opencode-v2/config/opencode/.q178-reviewer-manifest-v1.anchor");
  const lockOf = (home: string) => join(home, ".local/state/opencode-sandbox/q178-reviewer-apply.lock");
  const journalOf = (home: string) => join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv");
  const nonoRan = (home: string) => join(home, "nono-ran");
  const nonoValidated = (home: string) => join(home, "nono-validated");
  const nonoDryRan = (home: string) => join(home, "nono-dry-run");
  const pairRows = (home: string) => {
    if (!existsSync(journalOf(home))) return [];
    return readFileSync(journalOf(home), "utf8").split("\n")
      .filter((row) => row.length > 0)
      .filter((row) => row.split("\t")[2] === manifestOf(home) || row.split("\t")[2] === anchorOf(home));
  };
  const ok = (r: { code: number; out: string; err: string }) => {
    if (r.code !== 0) throw new Error(`expected success, got ${r.code}\nstdout:\n${r.out}\nstderr:\n${r.err}`);
    return r;
  };
  /** Drift ONE measured input so the next apply must publish a NEW manifest pair. */
  const driftMeasuredInput = (home: string) => {
    const drifted = JSON.parse(readFileSync(configOf(home), "utf8"));
    drifted.agent["asi-review-risk"] = { ...drifted.agent["asi-review-risk"], prompt: "a later measured prompt" };
    writeFileSync(configOf(home), JSON.stringify(drifted));
    chmodSync(configOf(home), 0o644);
  };

  /** A complete reviewer install home: projection + anchor, pinned fake binary, secrets, credential, fake nono. */
  function installHome(name: string): { home: string; nono: string; credential: string } {
    const home = join(scratch, `o-inst-${name}`);
    const root = join(home, ".local/share/opencode-v2-reviewer");
    const configRoot = join(root, "config");
    const binDir = join(home, ".local/share/opencode-v2/prefix/node_modules/.bin");
    mkdirSync(join(configRoot, "opencode"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(home, "credentials"), { recursive: true });
    chmodSync(home, 0o700);
    const modes: Array<[string, number]> = [
      [".local", 0o755], [".local/share", 0o755], [".local/share/opencode-v2", 0o700],
      [".local/share/opencode-v2/prefix", 0o700], [".local/share/opencode-v2/prefix/node_modules", 0o700],
      [".local/share/opencode-v2/prefix/node_modules/.bin", 0o700],
      [".local/share/opencode-v2-reviewer", 0o700], [".local/share/opencode-v2-reviewer/config", 0o700],
      [".local/share/opencode-v2-reviewer/config/opencode", 0o700], ["credentials", 0o700],
    ];
    for (const [dir, mode] of modes) chmodSync(join(home, dir), mode);
    writeFileSync(join(binDir, "opencode2"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${pinnedVersion()}"; exit 0; fi\nexit 0\n`);
    chmodSync(join(binDir, "opencode2"), 0o755);
    writeFileSync(configOf(home), JSON.stringify({ agent: projectedAgents(), plugins: ["./plugins/reviewer-server-isolation.ts"] }));
    chmodSync(configOf(home), 0o644);
    writeFileSync(join(configRoot, "opencode/.q178-projection-anchor"), "q178-reviewer-projection/v1\n");
    chmodSync(join(configRoot, "opencode/.q178-projection-anchor"), 0o644);
    mkdirSync(join(root, "secrets"), { recursive: true, mode: 0o700 });
    chmodSync(join(root, "secrets"), 0o700);
    writeFileSync(join(root, "secrets/server-password"), SEED);
    chmodSync(join(root, "secrets/server-password"), 0o600);
    const credential = join(home, "credentials/pool-proxy-key");
    writeFileSync(credential, `${POOL}\n`);
    chmodSync(credential, 0o600);
    const nono = join(home, "nono");
    // S2A-4b-2a-2: the O-group fake nono must hand a framed line and LISTEN, because every `launchInstalled` below now
    // reaches the warm-up before publication.
    const stub = writeServeStub(home);
    writeFileSync(nono, `#!/bin/sh\nm=0\nfor a in "$@"; do\n  case "$a" in validate) : > "${nonoValidated(home)}"; m=1;; --dry-run) : > "${nonoDryRan(home)}"; m=1;; esac\ndone\n[ "$m" = 1 ] && exit 0\n: > "${nonoRan(home)}"\n${serveStubTail(home, stub)}\n`);
    chmodSync(nono, 0o755);
    return { home, nono, credential };
  }

  /** A private copy of the production repo surface, so a test can install a MUTATED reviewed source or launcher. */
  function treeCopy(name: string, over: { leaf?: string; entry?: string; launcher?: string } = {}) {
    const root = join(scratch, `o-tree-${name}`);
    for (const dir of ["scripts", "nono/profile", "opencode/plugins-v2/lib", "opencode/plugins-v2/config-fragments"]) {
      mkdirSync(join(root, dir), { recursive: true });
      chmodSync(join(root, dir), 0o755);
    }
    chmodSync(root, 0o755);
    const put = (to: string, mode: number, from: string, body?: string) => {
      writeFileSync(to, body ?? readFileSync(from, "utf8"));
      chmodSync(to, mode);
    };
    put(join(root, "scripts/install-user-files-v2"), 0o755, INSTALL);
    put(join(root, "scripts/rollback-v2"), 0o755, ROLLBACK);
    put(join(root, "scripts/start-secure-opencode-v2-reviewer"), 0o755, LAUNCHER, over.launcher);
    put(join(root, "scripts/secure-launcher-v2-reviewer.conf"), 0o644, CONF);
    put(join(root, "scripts/secure-launcher.conf"), 0o644, join(ROOT, "scripts/secure-launcher.conf"));
    put(join(root, "scripts/secure-launcher-v2.conf"), 0o644, join(ROOT, "scripts/secure-launcher-v2.conf"));
    put(join(root, "nono/profile/opencode-v2-reviewer-secure.json"), 0o644, PROFILE);
    put(join(root, "opencode/plugins-v2/reviewer-server-isolation.ts"), 0o644, ENTRY, over.entry);
    put(join(root, "opencode/plugins-v2/lib/reviewer-isolation-policy.ts"), 0o644, LEAF, over.leaf);
    put(join(root, "opencode/plugins-v2/config-fragments/reviewer-relay-agents.jsonc"), 0o644, FRAGMENT);
    return {
      root,
      install: join(root, "scripts/install-user-files-v2"),
      rollback: join(root, "scripts/rollback-v2"),
      launcher: join(root, "scripts/start-secure-opencode-v2-reviewer"),
    };
  }

  const launchInstalled = (launcher: string, home: string, nono: string, credential: string) =>
    run(["bash", launcher], {
      cwd: join(rootOf(home), "control"),
      env: { HOME: home, NONO_BIN: nono, Q178_REVIEWER_CREDENTIAL_FILE: credential },
    });

  /** A PATH shim earlier than the host binaries, so one step of the installer transaction can be controlled. */
  function shimDir(name: string, binary: "cp" | "mv" | "sha256sum" | "stat" | "tail" | "mktemp" | "truncate" | "cmp", body: string): string {
    const dir = join(scratch, `o-shim-${name}`);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, binary), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, binary), 0o755);
    return dir;
  }
  const pathWith = (dir: string) => `${dir}:${stubBin}:${process.env.PATH ?? ""}`;
  /** Bytes of every managed reviewer destination (plugins, config, manifest pair), for exact before/after comparison. */
  const managedSnapshot = (home: string) => {
    // r5-6: the EXACT reviewer plan destinations (plugins, installed reviewer nono profile, staged agent fragment) plus
    // the owner-projected config as an additional invariant, and the manifest pair.
    const files = [
      join(pluginsOf(home), "reviewer-server-isolation.ts"), join(pluginsOf(home), "lib/reviewer-isolation-policy.ts"),
      join(home, ".config/nono/profiles/opencode-v2-reviewer-secure.json"),
      join(rootOf(home), "fragments/reviewer-relay-agents.jsonc"),
      configOf(home), manifestOf(home), anchorOf(home),
    ];
    return files.map((file) => `${file}\n${existsSync(file) ? readFileSync(file).toString("base64") : "<absent>"}`).join("\n");
  };

  test("RED r2-3: BOTH production sides pin the two reviewed source digests independently", () => {
    const installer = readFileSync(INSTALL, "utf8");
    const launcher = readFileSync(LAUNCHER, "utf8");
    for (const { relative, file } of PINNED_SOURCES) {
      const reviewed = sha256File(file);
      expect(pinnedDigestIn(installer, relative)).toBe(reviewed);
      expect(pinnedDigestIn(launcher, relative)).toBe(reviewed);
    }
    // Positive control: the scan really extracts a digest rather than matching two `undefined`s.
    expect(pinnedDigestIn(launcher, PINNED_SOURCES[0]!.relative)).toMatch(/^[a-f0-9]{64}$/);
  });

  test("RED r2-3: the reviewed inventory with UNREVIEWED bytes is refused by BOTH the launcher and the installer", () => {
    const driftedLeaf = `${readFileSync(LEAF, "utf8")}// an unreviewed byte\n`;
    // Launcher side: the import inventory still matches the pinned set; only the bytes differ.
    const f = fixture("o-pin-leaflaunch", { moduleSource: { leaf: driftedLeaf } });
    const refusedLaunch = launch(f);
    expect(refusedLaunch.code).toBe(5);
    expect(refusedLaunch.err).toMatch(/independently pinned reviewed bytes/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: the reviewed bytes in the same fixture serve.
    // S2A-4b-2a-2 (moved 0 -> 8): they serve and warm up; publication refuses in this slice.
    expectPublished(launch(fixture("o-pin-leaflaunch-ok")));
    // Installer side: the same drift in the SOURCE tree refuses BEFORE any write.
    const tree = treeCopy("pin", { leaf: driftedLeaf });
    const { home } = installHome("pin-inst");
    const refusedInstall = run(["bash", tree.install, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refusedInstall.code).not.toBe(0);
    expect(refusedInstall.err).toMatch(/independently pinned reviewed bytes/);
    expect(existsSync(pluginsOf(home))).toBe(false);
    expect(existsSync(manifestOf(home))).toBe(false);
    expect(existsSync(journalOf(home))).toBe(false);
    // Positive control: the reviewed bytes in an otherwise identical tree install.
    ok(run(["bash", treeCopy("pin-ok").install, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r2-2: a fresh install refuses an unsafe EXISTING ancestor BEFORE any write or journal row", () => {
    const { home } = installHome("ancestor");
    const share = join(home, ".local/share");
    chmodSync(share, 0o775); // an existing, group-writable ancestor of every reviewer destination
    try {
      const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/group\/other writable/);
      expect(r.err).toContain(share);
      // ZERO writes: no plugin tree, no manifest pair, no journal, no operation lock, no backup store.
      expect(existsSync(pluginsOf(home))).toBe(false);
      expect(existsSync(manifestOf(home))).toBe(false);
      expect(existsSync(anchorOf(home))).toBe(false);
      expect(existsSync(journalOf(home))).toBe(false);
      expect(existsSync(lockOf(home))).toBe(false);
      expect(existsSync(join(rootOf(home), "backups"))).toBe(false);
      // The ancestor's mode is never silently repaired.
      expect(statSync(share).mode & 0o777).toBe(0o775);
    } finally {
      chmodSync(share, 0o755);
    }
    // Positive control: the identical home installs once the OWNER corrects the ancestor.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(existsSync(manifestOf(home))).toBe(true);
  });

  test("RED r2-6: ONE shared lock — a held lock refuses BOTH entry points and replaces nothing", () => {
    const { home, nono, credential } = installHome("lock");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const rowsBefore = pairRows(home).length;
    // The lock lives in owner-controlled state storage; the launcher/installer create it, so the holder does too.
    mkdirSync(dirname(lockOf(home)), { recursive: true, mode: 0o700 });
    chmodSync(dirname(lockOf(home)), 0o700);
    // The holder uses the SAME protocol as the launcher: an inherited fd plus a non-blocking flock.
    const held = (cmd: string[], cwd?: string) => run(
      ["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98; shift; exec "$@"', "bash", lockOf(home), ...cmd],
      { cwd, env: { ...env(home), NONO_BIN: nono, Q178_REVIEWER_CREDENTIAL_FILE: credential } },
    );
    const installer = held(["bash", INSTALL, "--mode", "reviewer", "--apply"]);
    expect(installer.code).not.toBe(0);
    expect(installer.err).toMatch(/another reviewer operation/);
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(pairRows(home)).toHaveLength(rowsBefore);
    // The launcher refuses at the SAME lock, before measurement and before any serve.
    const launcherRun = held(["bash", defaultLauncher()], join(rootOf(home), "control"));
    expect(launcherRun.code).toBe(3);
    expect(launcherRun.err).toMatch(/another reviewer operation/);
    expect(existsSync(nonoRan(home))).toBe(false);
    // Positive control: with the lock free the same launcher serves.
    // S2A-4b-2a-2 (moved 0 -> 8): the lock is released and the launcher serves + warms up; publication refuses.
    expectPublished(launchInstalled(defaultLauncher(), home, nono, credential));
    expect(existsSync(nonoRan(home))).toBe(true);
  });

  test("RED r2-6: the installer HOLDS the lock across its transaction (a nested launcher start is refused mid-apply)", () => {
    const { home, nono, credential } = installHome("lock-mid");
    const marker = join(home, "lock-probe.log");
    const nestedErr = join(home, "nested-launcher.err");
    const shim = shimDir("lock-mid", "cp", [
      'case "$*" in',
      "  *q178-reviewer-manifest-v1*)",
      `    if flock -n "${lockOf(home)}" true 2>/dev/null; then printf 'FREE\\n' >> "${marker}"; else printf 'BUSY\\n' >> "${marker}"; fi`,
      `    ( cd "${join(rootOf(home), "control")}" && HOME="${home}" NONO_BIN="${nono}" Q178_REVIEWER_CREDENTIAL_FILE="${credential}" bash "${defaultLauncher()}" ) 2>"${nestedErr}"`,
      `    printf 'LAUNCH_EXIT=%s\\n' "$?" >> "${marker}"`,
      "    ;;",
      "esac",
      'exec /bin/cp "$@"',
    ].join("\n"));
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } }));
    const probe = readFileSync(marker, "utf8");
    expect(probe).toContain("BUSY"); // the installer's lock was held at this exact step
    expect(probe).toContain("LAUNCH_EXIT=3"); // and the nested start was refused because of it
    expect(readFileSync(nestedErr, "utf8")).toMatch(/another reviewer operation/);
    // Positive control: after the transaction the same launcher serves (the lock was released) and the pair is installed.
    // S2A-4b-2a-2 (moved 0 -> 8): it serves and warms up; publication refuses in this slice.
    expectPublished(launchInstalled(defaultLauncher(), home, nono, credential));
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r2-7: a SECOND-copy backup failure leaves BOTH old bytes, no journal row and no staged file", () => {
    const { home } = installHome("backup2");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const rowsBefore = pairRows(home).length;
    driftMeasuredInput(home);
    chmodSync(anchorOf(home), 0o200); // unreadable, so ITS backup cannot be prepared
    let refused: { code: number; out: string; err: string };
    try {
      refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    } finally {
      chmodSync(anchorOf(home), 0o644);
    }
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/could not back up/);
    // ALL backups precede the first rename, so nothing was replaced: both copies keep their old bytes.
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(pairRows(home)).toHaveLength(rowsBefore);
    expect(readdirSync(dirname(manifestOf(home))).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(readdirSync(dirname(anchorOf(home))).filter((name) => name.includes(".tmp-"))).toEqual([]);
    // Positive control: the same drifted input publishes once the anchor is readable again.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
    expect(readFileSync(manifestOf(home))).not.toEqual(oldBytes);
  });

  test("RED r2-7: a SECOND-rename failure restores the first copy and keeps both at their old bytes", () => {
    const { home } = installHome("rename2");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const rowsBefore = pairRows(home).length;
    driftMeasuredInput(home);
    const shim = shimDir("rename2", "mv", ['case "$*" in', "  *q178-reviewer-manifest-v1.anchor) exit 1 ;;", "esac", 'exec /bin/mv "$@"'].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/could not publish/);
    expect(refused.err).toMatch(/the pair was restored/);
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(pairRows(home)).toHaveLength(rowsBefore);
    expect(readdirSync(dirname(manifestOf(home))).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(readdirSync(dirname(anchorOf(home))).filter((name) => name.includes(".tmp-"))).toEqual([]);
    // Positive control: without the shim the same drifted input publishes both copies.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
    expect(readFileSync(manifestOf(home))).not.toEqual(oldBytes);
  });

  test("RED r2-7: no PARTIAL pair row — a failure preparing the SECOND row restores both copies and adds none", () => {
    const { home } = installHome("journal-row2");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const rowsBefore = pairRows(home).length;
    const sizeBefore = statSync(journalOf(home)).size;
    driftMeasuredInput(home);
    // The SECOND copy's row data (its backup digest) cannot be computed. The old row-at-a-time writer had already
    // appended the first row by then and left it behind; ONE guarded update commits neither.
    const shim = shimDir("journal-row2", "sha256sum", ["case \"$*\" in", "  *q178-reviewer-manifest-v1.anchor*) exit 1 ;;", "esac", 'exec /usr/bin/sha256sum "$@"'].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/backup|journal/i);
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(pairRows(home)).toHaveLength(rowsBefore); // never one of the two rows
    expect(statSync(journalOf(home)).size).toBe(sizeBefore);
    // Positive control: the same drifted input commits BOTH rows once the digest step works.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(pairRows(home)).toHaveLength(rowsBefore + 2);
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r2-7: ONE guarded journal update — an unwritable journal restores both copies and adds no row", () => {
    const { home } = installHome("journal");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const rowsBefore = pairRows(home).length;
    const sizeBefore = statSync(journalOf(home)).size;
    driftMeasuredInput(home);
    chmodSync(journalOf(home), 0o400); // the ONE append cannot land
    let refused: { code: number; out: string; err: string };
    try {
      refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    } finally {
      chmodSync(journalOf(home), 0o600);
    }
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/journal/i);
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(statSync(journalOf(home)).size).toBe(sizeBefore); // never one row of the pair
    expect(pairRows(home)).toHaveLength(rowsBefore);
    // Positive control: the same drifted input publishes both rows once the journal is writable.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(pairRows(home)).toHaveLength(rowsBefore + 2);
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r2-7(e): a mode-drifted manifest never blocks --list-plan, and rollback still recovers the rest", () => {
    const { home } = installHome("rollback-drift");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    chmodSync(anchorOf(home), 0o666); // apply-only mode drift, bytes unchanged
    const list = run(["bash", INSTALL, "--mode", "reviewer", "--list-plan"], { env: env(home) });
    expect(list.code).toBe(0);
    expect(list.out).toContain(".q178-reviewer-manifest-v1.anchor");
    const rolled = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(rolled.code).toBe(0);
    expect(rolled.out).not.toMatch(/cannot derive/);
    // The other journaled destinations are still recovered...
    expect(existsSync(join(pluginsOf(home), "reviewer-server-isolation.ts"))).toBe(false);
    expect(existsSync(join(pluginsOf(home), "lib/reviewer-isolation-policy.ts"))).toBe(false);
    // ...and the fresh-install manifest pair (no recorded backup) is reversed PER DESTINATION: the safe copy is
    // removed while the mode-drifted anchor is REFUSED and kept in place for the owner.
    expect(existsSync(manifestOf(home))).toBe(false);
    expect(existsSync(anchorOf(home))).toBe(true);
    expect(rolled.out).toMatch(/group\/other writable/);
  });

  test("RED r2-GAP: the manifest binds the reviewed LAUNCHER bytes, and post-install policy drift refuses", () => {
    const tree = treeCopy("launch-policy");
    const { home, nono, credential } = installHome("launch-policy");
    ok(run(["bash", tree.install, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(JSON.parse(readFileSync(manifestOf(home), "utf8")).launchPolicy.launcherSha256).toBe(sha256File(tree.launcher));
    // S2A-4b-2a-2 (moved 0 -> 8): the measured launcher bytes are accepted and serve; publication refuses in this slice.
    expectPublished(launchInstalled(tree.launcher, home, nono, credential));
    const before = readFileSync(manifestOf(home));
    const rowsBefore = pairRows(home).length;
    const reviewed = readFileSync(tree.launcher, "utf8");
    writeFileSync(tree.launcher, `${reviewed}# an unreviewed launch-policy edit\n`);
    chmodSync(tree.launcher, 0o755);
    const refused = launchInstalled(tree.launcher, home, nono, credential);
    expect(refused.code).toBe(5);
    expect(refused.err).toMatch(/launcher differs from the reviewer manifest|launch\/discovery policy/);
    // The refusal never rewrote the pair or the journal.
    expect(readFileSync(manifestOf(home))).toEqual(before);
    expect(pairRows(home)).toHaveLength(rowsBefore);
    // Positive control: restoring the reviewed launcher bytes serves again against the SAME pair.
    writeFileSync(tree.launcher, reviewed);
    chmodSync(tree.launcher, 0o755);
    // Fixture artefact: the fake nono hands off the FIXED stub startID, so a second clean launch in this home would meet
    // the first run's binding (published without replacement). A real launch draws a fresh 128-bit startID, so the
    // previous generation's binding never collides; binding retention/disposal is a 2b item.
    rmSync(join(rootOf(home), "control/warmup", `${STUB_START}.binding.json`));
    // S2A-4b-2a-2 (moved 0 -> 8): the restored bytes are accepted and serve; publication refuses in this slice.
    expectPublished(launchInstalled(tree.launcher, home, nono, credential));
  });

  test("RED r3-6a: ONE canonical operation-lock path, never an ambient override; HOME relocation only", () => {
    const conf = readFileSync(CONF, "utf8");
    expect(conf).not.toContain("Q178_REVIEWER_APPLY_LOCK");
    // Positive control: the canonical spelling is present verbatim.
    expect(conf).toContain('V2R_APPLY_LOCK="$HOME/.local/state/opencode-sandbox/q178-reviewer-apply.lock"');
    // Sourcing the conf under two different HOMEs yields each home's canonical path, so tests relocate the lock by
    // moving HOME rather than by overriding the path.
    const probe = (home: string) => run(["bash", "-c", 'source "$1"; printf "%s" "$V2R_APPLY_LOCK"', "bash", CONF], { env: { HOME: home } });
    const first = join(scratch, "lock-home-a");
    const second = join(scratch, "lock-home-b");
    expect(probe(first).out).toBe(lockOf(first));
    expect(probe(second).out).toBe(lockOf(second));
    expect(probe(first).out).not.toBe(probe(second).out);
  });

  test("RED r3-6b: reviewer rollback --apply takes the shared lock before the journal; list/dry-run stay lock-free", () => {
    const { home } = installHome("rollback-lock");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const isolation = join(pluginsOf(home), "reviewer-server-isolation.ts");
    const manifestBefore = readFileSync(manifestOf(home));
    const anchorBefore = readFileSync(anchorOf(home));
    const journalBefore = readFileSync(journalOf(home), "utf8");
    const managedBefore = managedSnapshot(home);
    const held = run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98; shift; exec "$@"', "bash", lockOf(home), "bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(held.code).not.toBe(0);
    expect(held.out).toMatch(/another reviewer operation/);
    expect(managedSnapshot(home)).toBe(managedBefore); // r4-6: EVERY managed destination, not just the manifest pair
    expect(readFileSync(manifestOf(home))).toEqual(manifestBefore);
    expect(readFileSync(anchorOf(home))).toEqual(anchorBefore);
    // A refused run adds no managed edit and no journal row for EITHER mode (bytes asserted above, rows here).
    const rowsOf = (text: string, mode: string) => text.split("\n").filter((row) => row.startsWith(`install\t${mode}\t`)).length;
    expect(readFileSync(journalOf(home), "utf8")).toBe(journalBefore);
    expect(rowsOf(journalBefore, "reviewer")).toBeGreaterThan(0); // positive control: rows really exist
    expect(rowsOf(journalBefore, "main")).toBe(0);
    // List-plan and the default dry-run are read-only and must not need the lock.
    expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--list-plan"], { env: env(home) }).code).toBe(0);
    expect(run(["bash", ROLLBACK, "--mode", "reviewer"], { env: env(home) }).code).toBe(0);
    // Positive control: the same apply succeeds once the lock is free.
    expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
  });

  test("RED r3-6c: the trusted launcher keeps the lock, the serving child never inherits it, and it is re-acquirable", async () => {
    const { home, nono, credential } = installHome("lifetime");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    // 3b-0: ONLY the marker helpers 3b-1 will use. This row's refusal teardown and outcome are unchanged.
    const stagedMarker = () => join(home, ".staged");
    const checkpointMarker = () => join(home, ".checkpoint");
    const ready = join(home, "nono-serve.ready");
    const release = join(home, "nono-serve.release");
    const selfFds = join(home, "nono-self-fds.txt");
    const parentFds = join(home, "nono-parent-fds.txt");
    // S2A-4b-2a-2: the fake nono emits the handoff and serves the fixed HTTP double; the double answers in the background
    // and THIS shell waits on `release`, which is where the generation is provably still serving. That is the boundary the
    // row synchronises on: the launcher has spawned, is inside the driver, and must still hold the lock while the served
    // child must not inherit it. Releasing interrupts the warm-up, which is refused (stop + reap + exit 8).
    const stub = writeServeStub(home);
    const gate = join(home, "nono-gate");
    writeFileSync(nono, [
      "#!/bin/sh",
      'case "$*" in *validate*|*--dry-run*) exit 0 ;; esac',
      `for fd in /proc/$$/fd/*; do readlink "$fd" 2>/dev/null; done > "${selfFds}"`, // the fake's OWN fd dir ($$), not readlink's /proc/self
      'ppid=$(sed -n \'s/^PPid:[[:space:]]*//p\' "/proc/$$/status")',
      `for fd in /proc/$ppid/fd/*; do readlink "$fd" 2>/dev/null; done > "${parentFds}"`,
      `: > "${ready}"`,
      // The double answers the driver's requests in the BACKGROUND and then HOLDS the bind at a bounded gate, so this
      // shell keeps the serving role and the test can observe the live generation before releasing anything.
      `digest=$(sha256sum "${join(home, ".local/share/opencode-v2/config/opencode/.q178-reviewer-manifest-v1.anchor")}" | cut -d' ' -f1)`,
      `printf 'q178-handoff/v1 ${STUB_START} %s ${STUB_PASSWORD}\\n' "$digest" >&9`,
      "exec 9>&-",
      `"/usr/bin/python3" "${stub.script}" "${stub.log}" hold-bind "${gate}" &`,
      "stubpid=$!",
      "trap 'kill -9 $stubpid 2>/dev/null; exit 0' TERM INT",
      "i=0",
      `while [ ! -e "${release}" ]; do i=$((i + 1)); [ "$i" -gt 1200 ] && { kill -9 $stubpid 2>/dev/null; exit 124; }; sleep 0.05; done`,
      "kill -9 $stubpid 2>/dev/null",
      "exit 0",
    ].join("\n"));
    chmodSync(nono, 0o755);
    let child: ReturnType<typeof Bun.spawn> | null = null;
    try {
      child = Bun.spawn(["bash", defaultLauncher()], {
        cwd: join(rootOf(home), "control"),
        env: { PATH: `${stubBin}:${process.env.PATH ?? ""}`, HOME: home, NONO_BIN: nono, Q178_REVIEWER_CREDENTIAL_FILE: credential },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      // B3-O / 3c: sync at the HELD bind — the gate is still closed, so the generation is provably serving with the lock
      // held. The earlier draft synced on the prompt log line while the double answered immediately.
      const deadline = Date.now() + 15000;
      while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(ready)).toBe(true);
      while (!existsSync(`${gate}.entered`) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(`${gate}.entered`)).toBe(true);
      expect(readFileSync(stub.log, "utf8")).not.toContain("RELEASED");
      // The server is serving (the double is inside the held prompt) while THIS fake stays alive and the launcher waits.
      expect(child.exitCode).toBeNull();
      const childTargets = readFileSync(selfFds, "utf8");
      const parentTargets = readFileSync(parentFds, "utf8");
      // Positive control: the TRUSTED launcher (parent) really holds the lock descriptor...
      expect(parentTargets).toContain(lockOf(home));
      // ...while the served child does not inherit it.
      expect(childTargets).not.toContain(lockOf(home));
      expect(childTargets.trim().length).toBeGreaterThan(0);
      // A reviewer apply is refused while the generation serves: no bytes and no journal row (either mode) change.
      const manifestBefore = readFileSync(manifestOf(home));
      const journalBefore = readFileSync(journalOf(home));
      const managedBefore = managedSnapshot(home);
      driftMeasuredInput(home);
      const managedDrifted = managedSnapshot(home);
      const installer = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
      if (installer.code === 0) {
        const alive = child.exitCode === null ? "alive" : `exit=${child.exitCode}`;
        throw new Error(`installer was NOT refused while the generation served (launcher ${alive}); installer out=${installer.out} err=${installer.err}`);
      }
      expect(installer.code).not.toBe(0);
      expect(installer.err).toMatch(/another reviewer operation/);
      expect(managedSnapshot(home)).toBe(managedDrifted); // refused: no managed destination changed (only the test's own drift)
      expect(managedDrifted).not.toBe(managedBefore); // positive control: the drift really changed a managed byte
      expect(readFileSync(manifestOf(home))).toEqual(manifestBefore);
      expect(readFileSync(anchorOf(home))).toEqual(manifestBefore);
      expect(readFileSync(journalOf(home))).toEqual(journalBefore);
      // ...and for EITHER mode: rows are unchanged, and main mode has none in a reviewer-only home.
      const rowsOfText = (text: string, mode: string) => text.split("\n").filter((row) => row.startsWith(`install\t${mode}\t`)).length;
      const journalText = readFileSync(journalOf(home), "utf8");
      expect(rowsOfText(journalText, "reviewer")).toBe(rowsOfText(journalBefore.toString(), "reviewer"));
      expect(rowsOfText(journalText, "main")).toBe(0);
      expect(rowsOfText(journalBefore.toString(), "reviewer")).toBeGreaterThan(0); // positive control: rows exist
      // Rollback --apply is refused at the SAME lock before it reads the journal; list/dry-run stay lock-free.
      const rollback = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
      expect(rollback.code).not.toBe(0);
      expect(rollback.out).toMatch(/another reviewer operation/);
      expect(managedSnapshot(home)).toBe(managedDrifted);
      expect(existsSync(join(pluginsOf(home), "reviewer-server-isolation.ts"))).toBe(true);
      expect(readFileSync(journalOf(home))).toEqual(journalBefore);
      expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--list-plan"], { env: env(home) }).code).toBe(0);
      expect(run(["bash", ROLLBACK, "--mode", "reviewer"], { env: env(home) }).code).toBe(0);
    } finally {
      writeFileSync(gate, "release\n");
      // N1: the fake exits on the launcher's TERM. Wait for OBSERVED launcher exit with a bounded poll; no fixed
      // sleep can cut off a slow valid warm-up, and the release marker below is only a BOUNDED FAILURE cleanup path.
      const stoppedBy = Date.now() + 10000;
      while (child && child.exitCode === null && Date.now() < stoppedBy) await Bun.sleep(20);
      if (child && child.exitCode === null) {
        child.kill();
        await Promise.race([child.exited, Bun.sleep(5000)]);
      }
      writeFileSync(release, "release\n");
    }
    // The child exited with its own status and released the lock; the SAME lock is re-acquirable.
    // 3b-1: this row still proves the LOCK's lifetime. The installer drifted a measured input while the generation
    // served, so PREPARE refuses with its OWN named diagnostic; the old blanket publication refusal is GONE.
    expect(child!.exitCode).toBe(8);
    const lifetimeErr = await new Response(child!.stderr as ReadableStream).text();
    expect(lifetimeErr).not.toContain("the warm-up cleanup is not wired in this unit");
    expect(lifetimeErr).not.toContain(PUBLICATION_REFUSAL);
    expect(lifetimeErr).toMatch(/^refusing: /m);
    const reacquire = run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", lockOf(home)], { env: {} });
    expect(reacquire.code).toBe(0);
  }, 30000); // B1: the row runs several installer processes; the default 5 s is within load noise of its normal runtime

  test("RED r3-7: a failed journal stat REFUSES and restores both copies (never a zero-length fallback)", () => {
    const { home } = installHome("journal-stat");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const rowsBefore = pairRows(home).length;
    const journalBefore = readFileSync(journalOf(home));
    driftMeasuredInput(home);
    const shim = shimDir("journal-stat", "stat", [
      'case "$*" in',
      "  */proc/self/fd/*|*install-journal-v2.tsv*) exit 1 ;;",
      "esac",
      'exec /usr/bin/stat "$@"',
    ].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/journal/i);
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(readFileSync(journalOf(home))).toEqual(journalBefore);
    expect(pairRows(home)).toHaveLength(rowsBefore);
    // Positive control: without the shim the same drifted input publishes both copies.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(readFileSync(manifestOf(home))).not.toEqual(oldBytes);
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r3-7: a failed journal readback returns the journal to its previous length and restores the pair", () => {
    const { home } = installHome("journal-readback");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const rowsBefore = pairRows(home).length;
    const journalBefore = readFileSync(journalOf(home));
    driftMeasuredInput(home);
    const shim = shimDir("journal-readback", "tail", [
      'case "$*" in',
      "  */proc/self/fd/*) printf 'unverified\\n'; exit 0 ;;",
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/journal|verified/i);
    // IH-b1 (D2): the pair is restored AND the journal is truncated back under the lock, so rollback sees the first-install rows.
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(readFileSync(journalOf(home))).toEqual(journalBefore);
    expect(pairRows(home)).toHaveLength(rowsBefore);
    const rolled = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(rolled.code).toBe(0);
    expect(existsSync(manifestOf(home))).toBe(false);
    expect(existsSync(anchorOf(home))).toBe(false);
    expect(existsSync(join(pluginsOf(home), "reviewer-server-isolation.ts"))).toBe(false);
  });
  test("RED r4-2: rollback --apply refuses an unsafe lock-directory ancestor before opening the lock; nothing changes", () => {
    const { home } = installHome("rollback-ancestor");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const stateParent = join(home, ".local/state");
    const lockDir = join(home, ".local/state/opencode-sandbox");
    const managedBefore = managedSnapshot(home);
    const journalBefore = readFileSync(journalOf(home));
    for (const unsafe of [stateParent, lockDir]) {
      chmodSync(unsafe, 0o775); // group-writable ancestor of the lock path
      const refused = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
      expect(refused.code).not.toBe(0);
      expect(refused.out).toMatch(/lock ancestor is group\/other writable/);
      expect(refused.out).not.toMatch(/another reviewer operation/); // refused on identity, never reached the flock
      expect(managedSnapshot(home)).toBe(managedBefore);
      expect(readFileSync(journalOf(home))).toEqual(journalBefore);
      chmodSync(unsafe, unsafe === stateParent ? 0o755 : 0o700);
    }
    // Positive control: with the chain owner-controlled again the same apply recovers.
    ok(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(existsSync(join(pluginsOf(home), "reviewer-server-isolation.ts"))).toBe(false);
  });

  test("RED r5-3: TERM during warm-up: the child receives TERM and its OWN trap exit path is recorded (127 observable); the launcher stays at exit 8", async () => {
    const { home, nono, credential } = installHome("signal-immediate-127");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const ready = join(home, "nono-serve.ready");
    const received = join(home, "nono-signal.received");
    const ownExit = join(home, "nono-own-exit");
    const gate = join(home, "nono-gate");
    // 3c: the BIND response is HELD at a bounded gate, so the test signals while the launcher is provably INSIDE the
    // driver. The fake serves in the BACKGROUND and owns the trap, so the signal it records and the exit path it takes
    // are its own evidence, not the launcher's status.
    const stub = writeServeStub(home);
    writeFileSync(nono, [
      "#!/bin/sh",
      'case "$*" in *validate*|*--dry-run*) exit 0 ;; esac',
      `: > "${ready}"`,
      `digest=$(sha256sum "${join(home, ".local/share/opencode-v2/config/opencode/.q178-reviewer-manifest-v1.anchor")}" | cut -d' ' -f1)`,
      `printf 'q178-handoff/v1 ${STUB_START} %s ${STUB_PASSWORD}\\n' "$digest" >&9`,
      "exec 9>&-",
      `"/usr/bin/python3" "${stub.script}" "${stub.log}" hold-bind "${gate}" &`,
      "stubpid=$!",
      `trap 'printf "TERM\\n" >> "${received}"; printf "trap-127\\n" > "${ownExit}"; kill -9 "$stubpid" 2>/dev/null; exit 127' TERM`,
      "i=0",
      'while [ "$i" -lt 1200 ]; do i=$((i + 1)); sleep 0.05; done',
      "kill -9 $stubpid 2>/dev/null",
      `printf 'timeout-124\\n' > "${ownExit}"`,
      "exit 124",
    ].join("\n"));
    chmodSync(nono, 0o755);
    const child = Bun.spawn(["bash", defaultLauncher()], {
      cwd: join(rootOf(home), "control"),
      env: { PATH: `${stubBin}:${process.env.PATH ?? ""}`, HOME: home, NONO_BIN: nono, Q178_REVIEWER_CREDENTIAL_FILE: credential },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    try {
      let deadline = Date.now() + 15000;
      while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(ready)).toBe(true);
      // The double has ENTERED the bind and is holding it: the driver is inside its run with the server live.
      while (!existsSync(`${gate}.entered`) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(`${gate}.entered`)).toBe(true);
      expect(readFileSync(stub.log, "utf8")).not.toContain("RELEASED"); // the gate is still closed
      child.kill("SIGTERM");
      // bash defers the trap while the driver blocks in its FOREGROUND transport; release the held bind so the driver
      // returns and the signal can reach the fake. The pre-release checks above proved the live serving window.
      writeFileSync(gate, "release\n");
      deadline = Date.now() + 10000;
      while (!existsSync(ownExit) && Date.now() < deadline) await Bun.sleep(20);
      expect(readFileSync(received, "utf8").trim()).toBe("TERM");
      expect(readFileSync(ownExit, "utf8").trim()).toBe("trap-127"); // NOT `timeout-124`
      await Promise.race([child.exited, Bun.sleep(20000)]);
      expect(child.exitCode).toBe(8);
    } finally {
      writeFileSync(gate, "release\n");
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  }, 40000);

  test("RED r5-2: rollback --apply validates the EXISTING prefix before any mkdir; an unsafe ancestor with a missing descendant creates nothing", () => {
    const { home } = installHome("rollback-ancestor-missing");
    const local = join(home, ".local");
    expect(existsSync(join(local, "state"))).toBe(false); // the lock directory chain is entirely missing below .local
    chmodSync(local, 0o775); // group-writable EXISTING ancestor
    const refused = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.out).toMatch(/lock ancestor is group\/other writable/);
    expect(existsSync(join(local, "state"))).toBe(false);
    expect(existsSync(join(local, "state/opencode-sandbox"))).toBe(false);
    // Positive control: with the ancestor owner-controlled the same run creates the chain (mode 0700) and proceeds.
    chmodSync(local, 0o755);
    ok(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(statSync(join(local, "state/opencode-sandbox")).mode & 0o777).toBe(0o700);
  });

  // r5-3: 127 is a legitimate child status; the 127 case must propagate exactly like any other.
  for (const [signal, childStatus] of [["TERM", 37], ["INT", 37], ["TERM", 127]] as const) {
    test(`RED r4-3/r4-6/r5-6: ${signal} during warm-up: the child receives TERM, completes its own ${childStatus} path, the lock is held until it is reaped, the launcher stays at exit 8`, async () => {
      const { home, nono, credential } = installHome(`signal-${signal.toLowerCase()}-${childStatus}`);
      ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
      const ready = join(home, "nono-serve.ready");
      const received = join(home, "nono-serve.received");
      const finish = join(home, "nono-serve.finish");
      const fds = join(home, "nono-self-fds.txt");
      const pidFile = join(home, "nono-serve.pid");
      // S2A-4b-2a-2: the fake nono emits the handoff and serves the fixed double, so the driver is genuinely running when
      // the test signals. The double answers in the BACKGROUND, which leaves THIS shell as the serving process: it keeps
      // the trap, records which signal arrived, and records the exit path it CHOOSES — so `37`/`127` are observable in the
      // child's own state rather than inferred from the launcher's status (which is the unchanged exit-8 contract).
      const stub = writeServeStub(home);
      const ownExit = join(home, "nono-own-exit");
      const gate = join(home, "nono-gate");
      writeFileSync(nono, [
        "#!/bin/sh",
        'case "$*" in *validate*|*--dry-run*) exit 0 ;; esac',
        `echo $$ > "${pidFile}"`,
        `for fd in /proc/$$/fd/*; do readlink "$fd" 2>/dev/null; done > "${fds}"`,
        `: > "${ready}"`,
        `digest=$(sha256sum "${join(home, ".local/share/opencode-v2/config/opencode/.q178-reviewer-manifest-v1.anchor")}" | cut -d' ' -f1)`,
        `printf 'q178-handoff/v1 ${STUB_START} %s ${STUB_PASSWORD}\\n' "$digest" >&9`,
        "exec 9>&-",
        // 3c: the BIND response is HELD at a bounded gate, so the test signals while the launcher is provably inside the
        // driver. ONE trap per signal, each recording arrival AND the chosen exit
        // status; the completed record is written atomically so the two lines cannot be sampled apart.
        `"/usr/bin/python3" "${stub.script}" "${stub.log}" hold-bind "${gate}" &`,
        "stubpid=$!",
        `trap 'printf "TERM\\n" >> "${received}"; printf "trap-%s\\n" ${childStatus} > "${ownExit}.tmp" && mv "${ownExit}.tmp" "${ownExit}"' TERM`,
        `trap 'printf "INT\\n" >> "${received}"; printf "trap-%s\\n" ${childStatus} > "${ownExit}.tmp" && mv "${ownExit}.tmp" "${ownExit}"' INT`,
        "i=0",
        `while [ ! -e "${received}" ]; do i=$((i + 1)); [ "$i" -gt 1200 ] && { kill -9 $stubpid 2>/dev/null; exit 124; }; sleep 0.05; done`,
        "i=0",
        `while [ ! -e "${finish}" ]; do i=$((i + 1)); [ "$i" -gt 1200 ] && { kill -9 $stubpid 2>/dev/null; exit 125; }; sleep 0.05; done`,
        "kill -9 $stubpid 2>/dev/null",
        `printf "exit-%s\\n" ${childStatus} > "${ownExit}.tmp" && mv "${ownExit}.tmp" "${ownExit}"`,
        `exit ${childStatus}`,
      ].join("\n"));
      chmodSync(nono, 0o755);
      const child = Bun.spawn(["bash", defaultLauncher()], {
        cwd: join(rootOf(home), "control"),
        env: { PATH: `${stubBin}:${process.env.PATH ?? ""}`, HOME: home, NONO_BIN: nono, Q178_REVIEWER_CREDENTIAL_FILE: credential },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      try {
        let deadline = Date.now() + 15000;
        while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(20);
        expect(existsSync(ready)).toBe(true);
        // The fake's real fd directory carries no lock descriptor.
        expect(readFileSync(fds, "utf8")).not.toContain(lockOf(home));
        const fakePid = readFileSync(pidFile, "utf8").trim();
        // 3c: the driver entered its bind and the gate is still CLOSED. What is provable BEFORE release: the gate is
        // closed, the fake is alive, and the operation lock is still held (a nested installer refuses). The forwarded
        // signal itself cannot ARRIVE before release — measured: bash defers a trap while a foreign foreground child runs
        // (the driver's transport), so `forward_signal` executes only after the driver returns. Post-release arrival plus
        // the fake's own trap path is therefore the strongest oracle available; the contested-lock check is what rules out
        // a shutdown that happened before the test's signal. It does NOT tell forwarding from the ordinary shutdown TERM
        // that follows the driver's return; that trap-origin oracle is carried to 2b.
        while (!existsSync(`${gate}.entered`) && Date.now() < deadline) await Bun.sleep(20);
        expect(existsSync(`${gate}.entered`)).toBe(true);
        expect(readFileSync(stub.log, "utf8")).not.toContain("RELEASED");
        expect(existsSync(`/proc/${fakePid}`)).toBe(true);
        const preContended = run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", lockOf(home)], { env: {} });
        expect(preContended.code).toBe(98); // the lock is held BEFORE the signal and before any release
        child.kill(signal === "TERM" ? "SIGTERM" : "SIGINT");
        // The trap cannot run while the driver blocks inside its transport (measured), so the gate is released here and
        // the arrival is asserted AFTER it. The pre-release checks above already proved the live serving window: the gate
        // was closed, the fake was alive, and the lock was held. The TERM recorded below may come from forwarding OR the
        // ordinary stop_server TERM; this row does not claim which.
        writeFileSync(gate, "release\n");
        deadline = Date.now() + 15000;
        while (!existsSync(received) && Date.now() < deadline) await Bun.sleep(20);
        expect(existsSync(received)).toBe(true);
        // r4-3 documented disposition: the launcher forwards BOTH TERM and INT as TERM (INT is ignored in an async child).
        // Forwarding followed by stop_server can deliver TERM twice, so every recorded line must be TERM (at least one).
        const receivedLines = readFileSync(received, "utf8").trim().split("\n");
        expect(receivedLines.length).toBeGreaterThan(0);
        expect(receivedLines.every((line) => line === "TERM")).toBe(true);
        // B3-O: the child's OWN exit path is recorded, so 37/127 are observable without relying on the launcher's status.
        // Wait for the COMPLETED atomic record rather than sampling it the instant the signal line appears.
        deadline = Date.now() + 15000;
        while (!existsSync(ownExit) && Date.now() < deadline) await Bun.sleep(20);
        expect(readFileSync(ownExit, "utf8").trim()).toBe(`trap-${childStatus}`);
        // DURING the delay: the child is still alive, the launcher is still alive, and the lock is still held.
        await Bun.sleep(300);
        expect(existsSync(`/proc/${fakePid}`)).toBe(true);
        expect(child.exitCode).toBeNull();
        const contended = run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", lockOf(home)], { env: {} });
        expect(contended.code).toBe(98);
        const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
        expect(refused.code).not.toBe(0);
        expect(refused.err).toMatch(/another reviewer operation/);
        // Let the child finish. This slice has no commit path, so the honest terminal status is the exit-8 refusal; the
        // point preserved here is that the LAUNCHER never reports an interruption status of its own.
        writeFileSync(gate, "release\n");
        writeFileSync(finish, "finish\n");
        deadline = Date.now() + 15000;
        while (child.exitCode === null && Date.now() < deadline) await Bun.sleep(20);
        // The launcher's contract is unchanged (exit 8 for this slice), and the child independently completed its own
        // declared exit path — the two facts are asserted separately, never inferred from each other.
        expect(child.exitCode).toBe(8);
        expect(readFileSync(ownExit, "utf8").trim()).toBe(`exit-${childStatus}`);
      } finally {
        writeFileSync(gate, "release\n");
        writeFileSync(finish, "finish\n");
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
      // After the child is reaped the SAME lock is re-acquirable.
      expect(existsSync(`/proc/${readFileSync(pidFile, "utf8").trim()}`)).toBe(false);
      const reacquire = run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", lockOf(home)], { env: {} });
      expect(reacquire.code).toBe(0);
    }, 60000);
  }

  test("RED r4-4: a journal readback that exits non-zero with MATCHING bytes is refused; the pair is restored and the journal is unchanged", () => {
    const { home } = installHome("journal-readback-status");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const mainRow = `install\tmain\t${join(home, "unrelated-main-dest")}\t${"a".repeat(64)}\t-\t-\n`;
    appendFileSync(journalOf(home), mainRow);
    const oldBytes = readFileSync(manifestOf(home));
    const journalBefore = readFileSync(journalOf(home));
    const rowsBefore = pairRows(home).length;
    driftMeasuredInput(home);
    const shim = shimDir("journal-readback-status", "tail", [
      'case "$*" in',
      '  */proc/self/fd/*) /usr/bin/tail "$@"; exit 1 ;;',
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/read back and verified/);
    expect(refused.err).not.toMatch(/all or nothing|committed together or not at all/);
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    // IH-b1 (D2): the journal is byte-identical to its pre-run bytes (the main row included).
    expect(readFileSync(journalOf(home))).toEqual(journalBefore);
    expect(readFileSync(journalOf(home), "utf8")).toContain(mainRow);
    expect(pairRows(home)).toHaveLength(rowsBefore);
    // Positive control: without the shim the same drifted input publishes both copies.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r5-4: a journal readback that differs only by the trailing newline is refused (raw bytes, not shell strings)", () => {
    const { home } = installHome("journal-readback-newline");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const journalBefore = readFileSync(journalOf(home));
    driftMeasuredInput(home);
    const shim = shimDir("journal-readback-newline", "tail", [
      'case "$*" in',
      '  */proc/self/fd/*) /usr/bin/tail "$@" | /usr/bin/head -c -1; exit 0 ;;',
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/read back and verified/);
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(readFileSync(journalOf(home))).toEqual(journalBefore);
    // Positive control: without the shim the same drifted input publishes.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  // ── r6: readback scratch files live in the owner-controlled state directory, every allocation is cleaned up ──────────
  const scratchLeft = (home: string) => readdirSync(join(home, ".local/state/opencode-sandbox")).filter((n) => n.startsWith(".reviewer-"));

  test("RED r6-A: with TMPDIR set to a group-writable (0777) directory no scratch file is created there; the readback uses the state dir", () => {
    const { home } = installHome("tmpdir-scratch");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    driftMeasuredInput(home);
    const hostile = join(scratch, "o-hostile-tmpdir");
    mkdirSync(hostile, { recursive: true });
    chmodSync(hostile, 0o777);
    const seen = join(home, "readback-listing.txt");
    // At readback time, record which scratch files exist in the state dir.
    const shim = shimDir("tmpdir-scratch", "tail", [
      'case "$*" in',
      `  */proc/self/fd/*) /bin/ls -A "${join(home, ".local/state/opencode-sandbox")}" > "${seen}" ;;`,
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), TMPDIR: hostile, PATH: pathWith(shim) } }));
    expect(readdirSync(hostile)).toEqual([]);
    expect(readFileSync(seen, "utf8")).toMatch(/\.reviewer-expected\./);
    expect(readFileSync(seen, "utf8")).toMatch(/\.reviewer-readback\./);
    expect(scratchLeft(home)).toEqual([]);
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r6-B: a failing SECOND mktemp removes the first scratch file; the pair is restored and nothing is appended", () => {
    const { home } = installHome("second-mktemp");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const journalBefore = readFileSync(journalOf(home));
    driftMeasuredInput(home);
    const shim = shimDir("second-mktemp", "mktemp", [
      'case "$*" in',
      "  *reviewer-readback*) exit 1 ;;",
      "esac",
      'exec /usr/bin/mktemp "$@"',
    ].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/temporary files to verify/);
    expect(scratchLeft(home)).toEqual([]);
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(readFileSync(journalOf(home))).toEqual(journalBefore);
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) })); // positive control
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r6-B: a failing expected-row WRITE takes the same restoration path and leaves no scratch file", () => {
    const { home } = installHome("expected-write");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const oldBytes = readFileSync(manifestOf(home));
    const journalBefore = readFileSync(journalOf(home));
    driftMeasuredInput(home);
    // The "expected" scratch path is a symlink to /dev/full, so the explicit write fails with ENOSPC.
    const shim = shimDir("expected-write", "mktemp", [
      'case "$*" in',
      "  *reviewer-expected*)",
      `    p="${join(home, ".local/state/opencode-sandbox")}/.reviewer-expected.fail"`,
      '    /bin/ln -s /dev/full "$p" || exit 1',
      '    printf "%s\\n" "$p"; exit 0 ;;',
      "esac",
      'exec /usr/bin/mktemp "$@"',
    ].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/could not write the expected journal rows/);
    expect(scratchLeft(home)).toEqual([]);
    expect(readFileSync(manifestOf(home))).toEqual(oldBytes);
    expect(readFileSync(anchorOf(home))).toEqual(oldBytes);
    expect(readFileSync(journalOf(home))).toEqual(journalBefore);
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) })); // positive control
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r6-C: an older bash refuses the serve path BEFORE any runtime directory, profile validation or starting log", () => {
    const { home, nono, credential } = installHome("old-bash");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    // BASH_VERSINFO is readonly, so the fake-old-bash fixture is a launcher COPY whose version array is renamed to a
    // shim array pinned to 4.4: the SAME check expression runs against an old version.
    const text = readFileSync(LAUNCHER, "utf8");
    const patched = text.replace(/BASH_VERSINFO/g, "FAKE_BASH_VERSINFO").replace(/^(#!.*\n)/, "$1FAKE_BASH_VERSINFO=(4 4 0 0 release x)\n");
    expect(patched).not.toBe(text);
    const oldLauncher = repoCopyWith("old-bash", patched, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8")).launcher;
    const location = join(rootOf(home), "location");
    rmSync(location, { recursive: true, force: true });
    const refused = launchInstalled(oldLauncher, home, nono, credential);
    expect(refused.code).toBe(6);
    expect(refused.err).toMatch(/bash 5\.1 or newer/);
    expect(refused.out).not.toMatch(/starting the dedicated reviewer server/);
    expect(existsSync(location)).toBe(false); // runtime-directory creation never ran
    expect(existsSync(nonoRan(home))).toBe(false);
    expect(existsSync(nonoValidated(home))).toBe(false); // r7-C: no profile validation ...
    expect(existsSync(nonoDryRan(home))).toBe(false); // ... and no dry-run
    // Positive control: the unpatched launcher passes the same gate and creates the runtime directories.
    // S2A-4b-2a-2 (moved 0 -> 8): the gate is passed and the runtime dirs are created; publication refuses in this slice.
    expectPublished(launchInstalled(defaultLauncher(), home, nono, credential));
    expect(existsSync(location)).toBe(true);
    expect(existsSync(nonoValidated(home))).toBe(true); // r7-C: the control really validates ...
    expect(existsSync(nonoDryRan(home))).toBe(true); // ... and dry-runs
  });

  // ── r7-A: reviewer state directory must be the canonical one, created component by component ─────────────────────
  const canonicalState = (home: string) => join(home, ".local/state/opencode-sandbox");
  const underUmask = (umask: string) => ["bash", "-c", `umask ${umask}; exec bash "$@"`, "umask-wrapper"];

  test("RED r7-A: a reviewer apply with a nested non-canonical BROKER_STATE_DIR is refused before any write", () => {
    const { home } = installHome("r7-noncanonical");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    driftMeasuredInput(home);
    const snapshotBefore = managedSnapshot(home);
    const manifestBefore = readFileSync(manifestOf(home));
    const anchorBefore = readFileSync(anchorOf(home));
    const journalBefore = readFileSync(journalOf(home));
    const nested = join(home, "alt/deep/state");
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), BROKER_STATE_DIR: nested } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/BROKER_STATE_DIR/);
    expect(existsSync(join(home, "alt"))).toBe(false); // no directory created
    expect(managedSnapshot(home)).toBe(snapshotBefore); // r8-B1: no managed destination changed
    expect(readFileSync(manifestOf(home))).toEqual(manifestBefore);
    expect(readFileSync(anchorOf(home))).toEqual(anchorBefore);
    expect(readFileSync(journalOf(home))).toEqual(journalBefore);
    // Positive control: the canonical state dir (explicit spelling) still applies.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), BROKER_STATE_DIR: canonicalState(home) } }));
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r8-A: a reviewer apply with an explicitly EMPTY BROKER_STATE_DIR is refused and writes nothing", () => {
    const { home } = installHome("r8-empty-state");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    driftMeasuredInput(home);
    const snapshotBefore = managedSnapshot(home);
    const journalBefore = readFileSync(journalOf(home));
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), BROKER_STATE_DIR: "" } });
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/BROKER_STATE_DIR/);
    expect(managedSnapshot(home)).toBe(snapshotBefore);
    expect(readFileSync(journalOf(home))).toEqual(journalBefore);
    // Positive control: with the variable genuinely unset, the same apply succeeds.
    const { BROKER_STATE_DIR: _unused, ...unsetEnv } = env(home);
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: unsetEnv }));
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("RED r7-A: a fresh canonical state dir under umask 0002 leaves no group/other-writable component under HOME", () => {
    const { home } = installHome("r7-fresh-umask");
    rmSync(join(home, ".local/state"), { recursive: true, force: true });
    expect(existsSync(join(home, ".local/state"))).toBe(false);
    ok(run([...underUmask("0002"), INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    for (const dir of [join(home, ".local/state"), canonicalState(home)]) {
      expect(statSync(dir).mode & 0o022).toBe(0);
    }
    expect(statSync(canonicalState(home)).mode & 0o777).toBe(0o700);
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("r7-A control: MAIN mode with a BROKER_STATE_DIR override still uses it (behaviour unchanged)", () => {
    const home = join(scratch, "o-inst-r7-main-override");
    mkdirSync(home, { recursive: true });
    chmodSync(home, 0o700);
    const override = join(home, "main-state");
    const applied = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home, BROKER_STATE_DIR: override } });
    expect(applied.code).toBe(0); // r8-B3: the install itself succeeded
    expect(applied.err).not.toMatch(/BROKER_STATE_DIR/);
    expect(existsSync(join(override, "install-journal-v2.tsv"))).toBe(true);
    // IH-b1 (D3): the canonical state directory holds only the shared lock (the journal follows the override).
    expect(readdirSync(canonicalState(home))).toEqual(["q178-reviewer-apply.lock"]);
  });

  // ── IH-a: state-directory hardening (item 2) and ordinary-copy recovery (item 1a) ──────────────────────────────────
  const ihMainHome = (name: string) => {
    const home = join(scratch, `o-inst-${name}`);
    mkdirSync(home, { recursive: true });
    chmodSync(home, 0o700);
    return home;
  };

  test("IH3: state-directory components the installer creates never carry a group/other write bit, whatever the umask", () => {
    const mainPluginsOf = (home: string) => join(home, ".local/share/opencode-v2/config/opencode/plugins");
    for (const [umask, expected] of [["0002", 0o755], ["0077", 0o700]] as const) {
      const a = ihMainHome(`ih3-a-${umask}`);
      expect(run([...underUmask(umask), INSTALL, "--mode", "main", "--apply"], { env: { HOME: a } }).code).toBe(0);
      expect(statSync(join(a, ".local/state")).mode & 0o777).toBe(expected);
      const b = ihMainHome(`ih3-b-${umask}`);
      const alt = join(b, "alt/deep/state");
      expect(run([...underUmask(umask), INSTALL, "--mode", "main", "--apply"], { env: { HOME: b, BROKER_STATE_DIR: alt } }).code).toBe(0);
      for (const dir of [join(b, "alt"), join(b, "alt/deep")]) expect(statSync(dir).mode & 0o777).toBe(expected);
      expect(statSync(alt).mode & 0o777).toBe(0o700);
      expect(statSync(join(a, ".local/state/opencode-sandbox")).mode & 0o777).toBe(0o700);
      expect(existsSync(join(alt, "install-journal-v2.tsv"))).toBe(true);
      // Control (C3-T2): main DESTINATION directories still follow the caller's umask.
      expect(statSync(mainPluginsOf(a)).mode & 0o777).toBe(umask === "0002" ? 0o775 : 0o700);
    }
  });

  /** A sha256sum that fails only for the one path in SHIM_DEST and delegates everything else (including backups). */
  const failHashFor = (name: string) => shimDir(name, "sha256sum",
    'for a in "$@"; do if [ "$a" = "$SHIM_DEST" ]; then exit 1; fi; done\nexec /usr/bin/sha256sum "$@"');
  const rowsFor = (home: string, dest: string, journal = join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv")) =>
    (existsSync(journal) ? readFileSync(journal, "utf8").split("\n") : []).filter((row) => row.split("\t")[2] === dest).length;

  test("IH4: an ordinary copy that is replaced and then fails hashing is put back; no row is written", () => {
    const home = ihMainHome("ih4-main");
    const plan = run(["bash", INSTALL, "--mode", "main", "--list-plan"], { env: { HOME: home } });
    const dest = plan.out.split("\n")[0].split("|")[1];
    const shim = failHashFor("ih4-main");
    const withShim = { HOME: home, PATH: pathWith(shim), SHIM_DEST: dest };
    // (a) fresh destination: the new copy is removed.
    const fresh = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: withShim });
    expect(fresh.code).not.toBe(0);
    expect(existsSync(dest)).toBe(false);
    expect(rowsFor(home, dest, join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv"))).toBe(0);
    // (b) existing destination with OLD bytes: restored from its backup, the backup kept.
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, "old bytes\n");
    chmodSync(dest, 0o644);
    const replaced = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: withShim });
    expect(replaced.code).not.toBe(0);
    expect(replaced.err).toMatch(/restored from/);
    expect(readFileSync(dest, "utf8")).toBe("old bytes\n");
    expect(readdirSync(dirname(dest)).filter((n) => n.startsWith(`${basename(dest)}.bak-`))).toHaveLength(1);
    expect(rowsFor(home, dest)).toBe(0);
    // Positive control: without the shim the same apply succeeds and journals the destination.
    expect(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }).code).toBe(0);
    expect(rowsFor(home, dest)).toBe(1);
    // Reviewer mode, existing fragment with old bytes.
    const { home: rev } = installHome("ih4-reviewer");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(rev) }));
    const fragment = join(rootOf(rev), "fragments/reviewer-relay-agents.jsonc");
    writeFileSync(fragment, "old reviewer bytes\n");
    chmodSync(fragment, 0o644);
    const before = rowsFor(rev, fragment);
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(rev), PATH: pathWith(failHashFor("ih4-rev")), SHIM_DEST: fragment } });
    expect(refused.code).not.toBe(0);
    expect(readFileSync(fragment, "utf8")).toBe("old reviewer bytes\n");
    expect(rowsFor(rev, fragment)).toBe(before);
    expect(readdirSync(join(rootOf(rev), "backups")).some((n) => n.includes("reviewer-relay-agents.jsonc.bak-"))).toBe(true);
  });

  // ── IH-b1: ONE lock and ONE all-or-nothing journal commit, both modes ───────────────────────────────────────────────
  const mainPlanDests = (home: string, extra: Record<string, string> = {}) =>
    run(["bash", INSTALL, "--mode", "main", "--list-plan"], { env: { HOME: home, ...extra } }).out
      .split("\n").filter((line) => line.includes("|")).map((line) => line.split("|")[1]!);
  const writeOld = (file: string, text = "old bytes\n") => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); chmodSync(file, 0o644); };
  const bakCount = (dest: string) => readdirSync(dirname(dest)).filter((n) => n.startsWith(`${basename(dest)}.bak-`)).length;
  /** Runs `cmd` while holding the shared lock (the launcher's own protocol). The lock file is pre-created 0600 in 0755/0755/0700 dirs. */
  const underLock = (home: string, cmd: string[], extra: Record<string, string> = {}) => {
    for (const [dir, mode] of [[".local", 0o755], [".local/state", 0o755], [".local/state/opencode-sandbox", 0o700]] as const) {
      mkdirSync(join(home, dir), { recursive: true });
      chmodSync(join(home, dir), mode);
    }
    writeFileSync(lockOf(home), "");
    chmodSync(lockOf(home), 0o600);
    return run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98; shift; exec "$@"', "bash", lockOf(home), ...cmd], { env: { HOME: home, ...extra } });
  };

  test("JB1: a main --apply takes the SHARED lock (also with a BROKER_STATE_DIR override) and refuses while it is held; a fresh ~/.local is not group-writable", () => {
    const a = ihMainHome("jb1-a");
    const dests = mainPlanDests(a);
    const held = underLock(a, ["bash", INSTALL, "--mode", "main", "--apply"]);
    expect(held.code).not.toBe(0);
    expect(held.err).toMatch(/holds .*q178-reviewer-apply\.lock/);
    for (const dest of dests) expect(existsSync(dest)).toBe(false);
    expect(existsSync(journalOf(a))).toBe(false);
    const override = join(a, "main-state");
    const heldOverride = underLock(a, ["bash", INSTALL, "--mode", "main", "--apply"], { BROKER_STATE_DIR: override });
    expect(heldOverride.code).not.toBe(0);
    expect(heldOverride.err).toMatch(/holds .*q178-reviewer-apply\.lock/);
    expect(existsSync(override)).toBe(false);
    // Dry-run and --list-plan stay lock-free.
    expect(underLock(a, ["bash", INSTALL, "--mode", "main"]).code).toBe(0);
    expect(underLock(a, ["bash", INSTALL, "--mode", "main", "--list-plan"]).code).toBe(0);
    // Positive control: with the lock free the same apply succeeds.
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: a } }));
    for (const dest of dests) expect(existsSync(dest)).toBe(true);
    // N3: the lock directory is created before any destination write, so a fresh ~/.local is not group-writable.
    const b = ihMainHome("jb1-n3");
    ok(run([...underUmask("0002"), INSTALL, "--mode", "main", "--apply"], { env: { HOME: b } }));
    for (const dir of [".local", ".local/state"]) expect(statSync(join(b, dir)).mode & 0o022).toBe(0);
    expect(statSync(lockOf(b)).mode & 0o777).toBe(0o600);
    expect(statSync(join(b, ".local/share/opencode-v2/config/opencode/plugins")).mode & 0o777).toBe(0o775); // C3-T2 control
  });

  test("JB2: source pin - one journal open and one append (inside txn_commit), no journal(), the lock before the plan loop, the commit after it", () => {
    const text = readFileSync(INSTALL, "utf8");
    expect(text).not.toMatch(/^journal\(\)/m);
    const commit = text.slice(text.indexOf("txn_commit() {"), text.indexOf("\n}\n", text.indexOf("txn_commit() {")));
    expect(commit.length).toBeGreaterThan(100);
    // Fix-2: the journal is opened ONCE for the whole commit; every later step addresses that descriptor, so there is
    // exactly one pathname open and no pathname append or truncate anywhere.
    expect(text.match(/exec \{JOURNAL_FD\}>>"\$JOURNAL"/g)).toHaveLength(1);
    expect(commit).toMatch(/open_journal \|\|/);
    expect(text).not.toMatch(/printf [^\n]*>>"\$JOURNAL"/);
    expect(text.match(/>>"\$JOURNAL"/g)).toHaveLength(1);
    expect(text).not.toMatch(/truncate [^\n]*-- "\$JOURNAL"/);
    expect(text.match(/truncate -c -s "\$journal_size" -- "\/proc\/self\/fd\/\$JOURNAL_FD"/g)).toHaveLength(1);
    const listPlanExit = text.indexOf('if [[ "$LIST_PLAN" == "1" ]]; then\n  for entry');
    const acquire = text.indexOf("acquire_main_operation_lock || exit 1");
    const loop = text.indexOf('install_file "$_root" "$_src" "$_dest" 0644');
    const manifest = text.indexOf("install_manifest ||");
    expect(listPlanExit).toBeGreaterThan(0);
    expect(acquire).toBeGreaterThan(listPlanExit);
    expect(loop).toBeGreaterThan(acquire);
    expect(text.indexOf("txn_commit || exit 1")).toBeGreaterThan(loop);
    expect(text.lastIndexOf("txn_commit || exit 1")).toBeGreaterThan(manifest);
    expect(manifest).toBeGreaterThan(loop);
  });

  test("JB3: a main apply that fails on a LATER plan entry puts every replaced destination back and writes no row", () => {
    const home = ihMainHome("jb3");
    const dests = mainPlanDests(home);
    const [first, last] = [dests[0]!, dests[dests.length - 1]!];
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }));
    const j0 = readFileSync(journalOf(home));
    writeOld(first);
    writeOld(last);
    const shim = failHashFor("jb3");
    const refused = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home, PATH: pathWith(shim), SHIM_DEST: last } });
    expect(refused.code).not.toBe(0);
    expect(readFileSync(first, "utf8")).toBe("old bytes\n");
    expect(readFileSync(last, "utf8")).toBe("old bytes\n");
    expect(readFileSync(journalOf(home))).toEqual(j0);
    expect(bakCount(first)).toBeGreaterThan(0);
    expect(bakCount(last)).toBeGreaterThan(0);
    // Fresh variant: every plan destination this run created is removed and no journal exists.
    const fresh = ihMainHome("jb3-fresh");
    const failed = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: fresh, PATH: pathWith(failHashFor("jb3-fresh")), SHIM_DEST: mainPlanDests(fresh).at(-1)! } });
    expect(failed.code).not.toBe(0);
    for (const dest of mainPlanDests(fresh)) expect(existsSync(dest)).toBe(false);
    expect(existsSync(journalOf(fresh))).toBe(false);
    // Positive control: without the shim both destinations are replaced and journaled once each.
    const [rowsFirst, rowsLast] = [rowsFor(home, first), rowsFor(home, last)];
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }));
    expect(rowsFor(home, first)).toBe(rowsFirst + 1);
    expect(rowsFor(home, last)).toBe(rowsLast + 1);
  });

  test("JB4: a failed main journal commit returns the journal to its exact previous bytes and restores every destination; rollback still works", () => {
    const home = ihMainHome("jb4");
    const dests = mainPlanDests(home);
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }));
    appendFileSync(journalOf(home), `install\tmain\t${join(home, "unrelated-main-dest")}\t${"a".repeat(64)}\t-\t-\n`);
    const j1 = readFileSync(journalOf(home));
    const [edited1, edited2, untouched] = [dests[0]!, dests[dests.length - 1]!, dests[1]!];
    writeOld(edited1);
    writeOld(edited2);
    const shim = shimDir("jb4", "tail", ['case "$*" in', '  */proc/self/fd/*) /usr/bin/tail "$@"; exit 1 ;;', "esac", 'exec /usr/bin/tail "$@"'].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home, PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/read back and verified/);
    expect(refused.err).toMatch(/previous length/);
    expect(readFileSync(journalOf(home))).toEqual(j1);
    expect(readFileSync(edited1, "utf8")).toBe("old bytes\n");
    expect(readFileSync(edited2, "utf8")).toBe("old bytes\n");
    // Rollback sees exactly the first-install rows: the untouched destination is removed, the edited two are DRIFT.
    const rolled = run(["bash", ROLLBACK, "--mode", "main", "--apply"], { env: { HOME: home } });
    expect(rolled.code).toBe(0);
    expect(existsSync(untouched)).toBe(false);
    for (const dest of [edited1, edited2]) expect(rolled.out).toContain(`DRIFT ${dest}: live bytes differ`);
  });

  test("JB5: a reviewer apply whose manifest publish OR journal commit fails undoes the plugin/fragment copy with the pair", () => {
    const { home } = installHome("jb5");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    const fragment = join(rootOf(home), "fragments/reviewer-relay-agents.jsonc");
    writeOld(fragment, "old reviewer bytes\n");
    driftMeasuredInput(home);
    const journalBefore = readFileSync(journalOf(home));
    const managedBefore = managedSnapshot(home);
    const mvShim = shimDir("jb5-mv", "mv", ['case "$*" in', "  *q178-reviewer-manifest-v1.anchor) exit 1 ;;", "esac", 'exec /bin/mv "$@"'].join("\n"));
    const tailShim = shimDir("jb5-tail", "tail", ['case "$*" in', "  */proc/self/fd/*) printf 'unverified\\n'; exit 0 ;;", "esac", 'exec /usr/bin/tail "$@"'].join("\n"));
    for (const shim of [mvShim, tailShim]) {
      const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
      expect(refused.code).not.toBe(0);
      expect(managedSnapshot(home)).toBe(managedBefore);
      expect(readFileSync(journalOf(home))).toEqual(journalBefore);
      expect(readFileSync(fragment, "utf8")).toBe("old reviewer bytes\n");
    }
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) })); // positive control
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  test("JB6: the journal must be a regular file you own: a symlink or a directory is refused before any write; a 0664 journal is still accepted", () => {
    const home = ihMainHome("jb6");
    const target = mainPlanDests(home)[0]!;
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }));
    const elsewhere = join(home, "elsewhere.tsv");
    writeFileSync(elsewhere, "X\n");
    chmodSync(elsewhere, 0o600);
    rmSync(journalOf(home));
    symlinkSync(elsewhere, journalOf(home));
    writeOld(target);
    const viaLink = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } });
    expect(viaLink.code).not.toBe(0);
    expect(viaLink.err).toMatch(/not a regular file you own/);
    expect(readFileSync(target, "utf8")).toBe("old bytes\n");
    expect(readFileSync(elsewhere, "utf8")).toBe("X\n");
    rmSync(journalOf(home));
    mkdirSync(journalOf(home), { mode: 0o700 });
    chmodSync(journalOf(home), 0o700);
    const asDir = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } });
    expect(asDir.code).not.toBe(0);
    expect(asDir.err).toMatch(/not a regular file you own/);
    expect(readFileSync(target, "utf8")).toBe("old bytes\n");
    // D5 control: an existing 0664 journal is not refused for its mode.
    const other = ihMainHome("jb6-mode");
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: other } }));
    chmodSync(journalOf(other), 0o664);
    writeOld(target.replace(home, other));
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: other } }));
    expect(rowsFor(other, target.replace(home, other))).toBe(2);
  });

  test("JB7: a torn last row (no LF) is never swallowed: this run's rows start on a new line and rollback restores from them", () => {
    const home = ihMainHome("jb7");
    const target = mainPlanDests(home)[0]!;
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }));
    appendFileSync(journalOf(home), "install\tmain\t/partial");
    const before = readFileSync(journalOf(home));
    writeOld(target);
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }));
    const after = readFileSync(journalOf(home));
    expect(after.subarray(0, before.length)).toEqual(before);
    expect(after[before.length]).toBe(0x0a);
    ok(run(["bash", ROLLBACK, "--mode", "main", "--apply"], { env: { HOME: home } }));
    expect(readFileSync(target, "utf8")).toBe("old bytes\n");
  });

  test("NB1: a main dry-run and --list-plan need no reviewer conf (rollback-v2 --mode main depends on it); a main --apply without it fails closed", () => {
    const home = ihMainHome("nb1");
    // A copied installer whose directory holds the MAIN confs only; the rest of the repo is linked in for the plan sources.
    const root = join(scratch, "nb1-repo");
    mkdirSync(join(root, "scripts"), { recursive: true });
    for (const name of readdirSync(ROOT)) if (name !== "scripts" && name !== ".git" && name !== "node_modules") symlinkSync(join(ROOT, name), join(root, name));
    for (const name of ["install-user-files-v2", "secure-launcher-v2.conf", "secure-launcher.conf"]) copyFileSync(join(ROOT, "scripts", name), join(root, "scripts", name));
    const copied = join(root, "scripts/install-user-files-v2");
    expect(existsSync(join(root, "scripts/secure-launcher-v2-reviewer.conf"))).toBe(false);
    const listed = run(["bash", copied, "--mode", "main", "--list-plan"], { env: { HOME: home } });
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("|");
    ok(run(["bash", copied, "--mode", "main"], { env: { HOME: home } }));
    const apply = run(["bash", copied, "--mode", "main", "--apply"], { env: { HOME: home } });
    expect(apply.code).not.toBe(0);
    expect(apply.err).toMatch(/shared operation lock path could not be derived/);
    expect(existsSync(journalOf(home))).toBe(false);
    for (const dest of mainPlanDests(home)) expect(existsSync(dest)).toBe(false);
  });

  test("NB3: a symlink planted at the lock path makes a main --apply refuse and its target is never truncated; an existing regular 0600 lock still works", () => {
    const home = ihMainHome("nb3");
    const state = canonicalState(home);
    mkdirSync(state, { recursive: true });
    for (const dir of [".local", ".local/state"]) chmodSync(join(home, dir), 0o755);
    chmodSync(state, 0o700);
    const victim = join(home, "victim.txt");
    writeFileSync(victim, "precious\n");
    chmodSync(victim, 0o600);
    symlinkSync(victim, lockOf(home));
    const refused = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } });
    expect(refused.code).not.toBe(0);
    expect(readFileSync(victim, "utf8")).toBe("precious\n");
    for (const dest of mainPlanDests(home)) expect(existsSync(dest)).toBe(false);
    // Static pin: the create runs under noclobber, which is what closes the check-to-create window (a race cannot be timed here).
    expect(readFileSync(INSTALL, "utf8")).toMatch(/\( set -C; umask 077; : >"\$lock" \)/);
    // Control: an existing regular 0600 lock is used as before.
    rmSync(lockOf(home));
    writeFileSync(lockOf(home), "");
    chmodSync(lockOf(home), 0o600);
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }));
  });

  test("NB2: a journal swapped for a symlink after the append is never followed, and the truncate is refused as a replaced path", () => {
    const home = ihMainHome("nb2");
    const victim = join(home, "victim.tsv");
    writeFileSync(victim, "precious\n");
    chmodSync(victim, 0o600);
    // The readback `tail` is the first journal read after the append: swap the journal for a link to the victim, then fail.
    const shim = shimDir("nb2", "tail", [
      'case "$*" in',
      "  */proc/self/fd/*|*install-journal-v2.tsv*) /bin/rm -f -- \"$SHIM_JOURNAL\"; /bin/ln -s -- \"$SHIM_VICTIM\" \"$SHIM_JOURNAL\"; exit 1 ;;",
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    const refused = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home, PATH: pathWith(shim), SHIM_JOURNAL: journalOf(home), SHIM_VICTIM: victim } });
    expect(refused.code).not.toBe(0);
    // Fix-2: the path no longer names the descriptor's inode, so NOTHING is truncated and no restored length is claimed.
    expect(refused.err).toMatch(/no longer names the file/);
    expect(refused.err).not.toMatch(/returned to its previous length/);
    expect(readFileSync(victim, "utf8")).toBe("precious\n");
    // Static pin: the truncate goes through the ONE validated descriptor, never by re-resolving the path.
    expect(readFileSync(INSTALL, "utf8")).toMatch(/truncate -c -s "\$journal_size" -- "\/proc\/self\/fd\/\$JOURNAL_FD"/);
  });

  test("NB3-fix2: an absent journal is created exclusively; a dangling symlink is refused and its referent is never created", () => {
    const home = ihMainHome("nb3-fix2-dangling");
    const state = canonicalState(home);
    mkdirSync(state, { recursive: true });
    for (const dir of [".local", ".local/state"]) chmodSync(join(home, dir), 0o755);
    chmodSync(state, 0o700);
    const referent = join(home, "never-created.tsv");
    symlinkSync(referent, journalOf(home));
    const refused = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } });
    expect(refused.code).not.toBe(0);
    expect(existsSync(referent)).toBe(false); // the referent was never created
    expect(lstatSync(journalOf(home)).isSymbolicLink()).toBe(true); // the link itself was neither followed nor replaced
    for (const dest of mainPlanDests(home)) expect(existsSync(dest)).toBe(false);
    // IH-b1 fix-3: the source pin of the create form is dropped (the pinned name is no longer the literal); the
    // behaviour above is the assertion: the dangling link is refused and its referent never appears.
    // Positive control: without the link the same apply creates the journal owner-private and journals the destination.
    rmSync(journalOf(home));
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }));
    expect(statSync(journalOf(home)).mode & 0o777).toBe(0o600);
    expect(rowsFor(home, mainPlanDests(home)[0]!)).toBe(1);
  });

  test("NB2-fix2: a journal path REPLACED by another regular file after the append is refused; neither file is truncated", () => {
    const home = ihMainHome("nb2-fix2-replaced");
    const original = join(home, "original-journal.tsv");
    const replacement = "replacement bytes\n";
    const dest = mainPlanDests(home)[0]!;
    // Same window as NB2 (the readback `tail`), but the replacement is a regular file owned by the installer - which the
    // old type/owner check accepted - so only descriptor/path inode identity refuses it.
    const shim = shimDir("nb2-fix2", "tail", [
      'case "$*" in',
      '  */proc/self/fd/*|*install-journal-v2.tsv*) /bin/mv -- "$SHIM_JOURNAL" "$SHIM_ORIGINAL" && /usr/bin/printf "%s" "$SHIM_REPLACEMENT" > "$SHIM_JOURNAL"; exit 1 ;;',
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    const env2 = { HOME: home, PATH: pathWith(shim), SHIM_JOURNAL: journalOf(home), SHIM_ORIGINAL: original, SHIM_REPLACEMENT: replacement };
    const refused = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: env2 });    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/no longer names the file/);
    expect(refused.err).not.toMatch(/returned to its previous length|restored/i); // no restored-state claim (fresh home)
    expect(readFileSync(journalOf(home), "utf8")).toBe(replacement); // the replacement keeps exactly its bytes
    expect(readFileSync(original, "utf8")).toContain(`\t${dest}\t`); // the appended original keeps this run's rows
    expect(existsSync(dest)).toBe(false); // the copy this run created is put back (removed)
  });

  test("NB1-fix2: --apply --list-plan together needs no reviewer conf and takes the plan-only exit", () => {
    const home = ihMainHome("nb1-fix2");
    const root = join(scratch, "nb1-fix2-repo");
    mkdirSync(join(root, "scripts"), { recursive: true });
    for (const name of readdirSync(ROOT)) if (name !== "scripts" && name !== ".git" && name !== "node_modules") symlinkSync(join(ROOT, name), join(root, name));
    for (const name of ["install-user-files-v2", "secure-launcher-v2.conf", "secure-launcher.conf"]) copyFileSync(join(ROOT, "scripts", name), join(root, "scripts", name));
    const copied = join(root, "scripts/install-user-files-v2");
    expect(existsSync(join(root, "scripts/secure-launcher-v2-reviewer.conf"))).toBe(false);
    const listed = run(["bash", copied, "--mode", "main", "--apply", "--list-plan"], { env: { HOME: home } });
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("|");
    expect(existsSync(journalOf(home))).toBe(false); // plan-only: no state directory, lock or journal churn
    for (const dest of mainPlanDests(home)) expect(existsSync(dest)).toBe(false);
  });

  // ── IH-b1 fix-3: an owner-only state directory pinned by ONE descriptor (r3 NB1/NB2/NB3) ─────────────────────────
  /** A main home whose state directory is pre-created with an EXPLICIT mode (never inherited from the invoking umask). */
  const fix3Home = (name: string, stateMode: number) => {
    const home = ihMainHome(name);
    const state = canonicalState(home);
    mkdirSync(state, { recursive: true });
    for (const dir of [".local", ".local/state"]) chmodSync(join(home, dir), 0o755);
    chmodSync(state, stateMode);
    return { home, state };
  };
  const applyMain = (home: string, extra: Record<string, string> = {}) => run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home, ...extra } });
  const backupsOf = (dest: string) => (existsSync(dirname(dest)) ? readdirSync(dirname(dest)).filter((n) => n.includes(".bak-")) : []);
  /** The shared lock is re-acquirable: flock -n on the SAME lock path from a separate process. */
  const lockFree = (home: string) => run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", lockOf(home)]).code === 0;
  /** fix-4 (r4 item 5): no verification scratch name may survive in the pinned OR the decoy directory. */
  const scratchNames = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith(".reviewer-")) : []);

  test("fix3-1: a group-writable STATE_DIR refuses a main --apply before any write and creates no lock file", () => {
    const { home, state } = fix3Home("fix3-gate", 0o775);
    const dest = mainPlanDests(home)[0]!;
    // fix-4 (r4 item 5): a DRIFTED pre-existing destination, so "no backup" is a real observation: a gate that ran
    // after the copy/backup step would leave a .bak- here.
    writeOld(dest);
    const refused = applyMain(home);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/REMOVE the group\/other write bit/);
    expect(statSync(state).mode & 0o777).toBe(0o775); // the installer never chmods the owner's directory
    // fix-4 (r4 item 3b): the gate runs BEFORE the lock setup, so the lock file was never created (test file :5039).
    expect(existsSync(lockOf(home))).toBe(false);
    expect(readFileSync(dest, "utf8")).toBe("old bytes\n"); // the drifted destination is untouched
    expect(backupsOf(dest)).toEqual([]); // and no backup was taken
    expect(existsSync(journalOf(home))).toBe(false);
    for (const other of mainPlanDests(home).slice(1)) expect(existsSync(other)).toBe(false);
    // Positive control: after the OWNER removes the write bit the identical apply succeeds and releases the lock.
    chmodSync(state, 0o700);
    ok(applyMain(home));
    expect(rowsFor(home, dest)).toBe(1);
    expect(backupsOf(dest)).toHaveLength(1);
    expect(lockFree(home)).toBe(true);
  });

  test("fix3-2: a group-writable BROKER_STATE_DIR override is refused before the lock; the control releases it", () => {
    const home = ihMainHome("fix3-override");
    const override = join(home, "shared-state");
    mkdirSync(override, { recursive: true });
    chmodSync(override, 0o775);
    const dest = mainPlanDests(home)[0]!;
    writeOld(dest); // drifted pre-existing destination: a backup would be visible if the gate ran later
    const refused = applyMain(home, { BROKER_STATE_DIR: override });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/REMOVE the group\/other write bit/);
    expect(existsSync(join(override, "install-journal-v2.tsv"))).toBe(false);
    expect(existsSync(lockOf(home))).toBe(false); // the gate ran before the lock setup
    expect(readFileSync(dest, "utf8")).toBe("old bytes\n");
    expect(backupsOf(dest)).toEqual([]);
    for (const other of mainPlanDests(home).slice(1)) expect(existsSync(other)).toBe(false);
    expect(statSync(override).mode & 0o777).toBe(0o775); // never silently repaired
    // Positive control: the SAME override at 0700 installs and journals there, and releases the lock.
    chmodSync(override, 0o700);
    ok(applyMain(home, { BROKER_STATE_DIR: override }));
    expect(existsSync(join(override, "install-journal-v2.tsv"))).toBe(true);
    expect(rowsFor(home, dest, join(override, "install-journal-v2.tsv"))).toBe(1);
    expect(lockFree(home)).toBe(true);
  });

  test("fix3-3: STATE_DIR 0700 and 0755 both install normally (0755 is not group/other WRITABLE)", () => {
    for (const mode of [0o700, 0o755]) {
      const { home } = fix3Home(`fix3-mode-${mode.toString(8)}`, mode);
      const dests = mainPlanDests(home);
      ok(applyMain(home));
      for (const dest of dests) expect(existsSync(dest)).toBe(true);
      expect(rowsFor(home, dests[0]!)).toBe(1);
    }
  });

  test("fix3-4: a failed readback on the SAME inode restores the journal byte-for-byte and reports it", () => {
    const { home } = fix3Home("fix3-restored", 0o700);
    const dest = mainPlanDests(home)[0]!;
    ok(applyMain(home));
    const journalBefore = readFileSync(journalOf(home));
    writeOld(dest); // drift: this run backs up, installs and journals a row
    const shim = shimDir("fix3-restored", "tail", [
      'case "$*" in',
      "  */proc/self/fd/*) printf 'unverified\\n'; exit 0 ;;",
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    const refused = applyMain(home, { PATH: pathWith(shim) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/restored to its previous length/);
    expect(refused.err).not.toMatch(/not restored/);
    expect(readFileSync(journalOf(home))).toEqual(journalBefore); // byte-for-byte, not just one row
    expect(readFileSync(dest, "utf8")).toBe("old bytes\n"); // the copy this run replaced is put back
    // Positive control: without the shim the same drifted input installs and appends its row.
    ok(applyMain(home));
    expect(rowsFor(home, dest)).toBe(2);
  });

  test("fix3-5: a journal name REPLACED during recovery refuses with 'not restored' and keeps the replacement intact", () => {
    const { home } = fix3Home("fix3-replaced-recovery", 0o700);
    const dest = mainPlanDests(home)[0]!;
    ok(applyMain(home));
    const journalBefore = readFileSync(journalOf(home));
    writeOld(dest);
    const original = join(home, "original-journal.tsv");
    const replacement = "replacement bytes\n";
    const tailShim = shimDir("fix3-recovered-tail", "tail", [
      'case "$*" in',
      "  */proc/self/fd/*) printf 'unverified\\n'; exit 0 ;;",
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    // The swap lands AFTER the descriptor-bound truncate, i.e. inside the recovery window the r3 BLOCKER describes.
    const truncShim = shimDir("fix3-recovered-truncate", "truncate", [
      'case "$*" in',
      '  */proc/self/fd/*) /usr/bin/truncate "$@" || exit $?',
      '    /bin/mv -- "$SHIM_JOURNAL" "$SHIM_ORIGINAL" && /usr/bin/printf "%s" "$SHIM_REPLACEMENT" > "$SHIM_JOURNAL"',
      "    exit 0 ;;",
      "esac",
      'exec /usr/bin/truncate "$@"',
    ].join("\n"));
    const refused = applyMain(home, {
      PATH: `${truncShim}:${tailShim}:${stubBin}:${process.env.PATH ?? ""}`,
      SHIM_JOURNAL: journalOf(home), SHIM_ORIGINAL: original, SHIM_REPLACEMENT: replacement,
    });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/journal path changed; not restored/);
    expect(refused.err).not.toMatch(/restored to its previous length/);
    expect(readFileSync(journalOf(home), "utf8")).toBe(replacement); // the replacement keeps exactly its bytes
    expect(readFileSync(original)).toEqual(journalBefore); // the pinned original was shortened to the measured length
    expect(readFileSync(dest, "utf8")).toBe("old bytes\n"); // destinations still put back
  });

  test("fix3-5: a journal name REPLACED after a successful readback refuses with 'not restored' and keeps the replacement intact", () => {
    const home = ihMainHome("fix3-replaced-readback");
    const state = canonicalState(home);
    mkdirSync(state, { recursive: true });
    for (const dir of [".local", ".local/state"]) chmodSync(join(home, dir), 0o755);
    chmodSync(state, 0o700);
    const dest = mainPlanDests(home)[0]!;
    const original = join(home, "original-journal.tsv");
    const replacement = "replacement bytes\n";
    // The readback COMPARISON succeeds; the name is swapped right after it, so only the post-readback identity check can refuse.
    const shim = shimDir("fix3-readback-cmp", "cmp", [
      'case "$*" in',
      '  *reviewer-readback*) /bin/mv -- "$SHIM_JOURNAL" "$SHIM_ORIGINAL" && /usr/bin/printf "%s" "$SHIM_REPLACEMENT" > "$SHIM_JOURNAL" ;;',
      "esac",
      'exec /usr/bin/cmp "$@"',
    ].join("\n"));
    const refused = applyMain(home, { PATH: pathWith(shim), SHIM_JOURNAL: journalOf(home), SHIM_ORIGINAL: original, SHIM_REPLACEMENT: replacement });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/journal path changed; not restored/);
    expect(readFileSync(journalOf(home), "utf8")).toBe(replacement); // untouched by the installer
    expect(readFileSync(original, "utf8")).toContain(`\t${dest}\t`); // the verified rows stayed in the original
    expect(existsSync(dest)).toBe(false); // the copy this run created is put back
  });

  test("fix3-6: renaming STATE_DIR's parent with a decoy at the old path mid-commit still commits into the PINNED directory", () => {
    const home = ihMainHome("fix3-rename");
    const state = canonicalState(home);
    const parent = join(home, ".local/state");
    const parked = join(home, ".local/state.parked");
    const decoyJournal = join(state, "install-journal-v2.tsv");
    const decoyBytes = "decoy journal - must stay untouched\n";
    const parkedJournal = join(parked, "opencode-sandbox/install-journal-v2.tsv");
    /** Park the real parent and plant a decoy state directory (with its own journal) at the old path, exactly once. */
    const renameLines = [
      '    if [ ! -e "$SHIM_MARK" ]; then',
      '      : > "$SHIM_MARK"; /bin/mv -- "$SHIM_PARENT" "$SHIM_PARKED"',
      '      /bin/mkdir -p -m 0700 -- "$SHIM_STATE"',
      '      /usr/bin/printf "%s" "$SHIM_DECOY" > "$SHIM_STATE/install-journal-v2.tsv"',
      "    fi",
    ];
    // (a) append: the shim's FIRST match is the non-dereferencing `%d:%i` name stat inside open_journal (the `-L` descriptor
    // stat is skipped), so the rename lands BEFORE the scratch allocation and before the append; the append, the readback
    // and the final identity check still resolve the PINNED directory, so the row lands in the pinned original only.
    // fix-5: the site is named explicitly (`install-journal-v2.tsv`), because the state directory's own identity records
    // are now also non-`-L` `%d:%i` stats and must not consume the arrow.
    const appendShim = shimDir("fix3-rename-append", "stat", [
      'case "$*" in',
      "  *%d:%i*) case \"$*\" in *-L*) exec /usr/bin/stat \"$@\" ;; *install-journal-v2.tsv*) ;; *) exec /usr/bin/stat \"$@\" ;; esac",
      ...renameLines,
      "    ;;",
      "esac",
      'exec /usr/bin/stat "$@"',
    ].join("\n"));
    mkdirSync(state, { recursive: true });
    chmodSync(join(home, ".local"), 0o755);
    chmodSync(parent, 0o755);
    chmodSync(state, 0o700);
    const dest = mainPlanDests(home)[0]!;
    ok(applyMain(home));
    expect(rowsFor(home, dest)).toBe(1); // the seed row this run wrote
    writeOld(dest); // drift: this run appends ANOTHER row
    ok(applyMain(home, { PATH: pathWith(appendShim), SHIM_PARENT: parent, SHIM_PARKED: parked, SHIM_STATE: state, SHIM_DECOY: decoyBytes, SHIM_MARK: join(home, "renamed.marker") }));
    // fix-4 (r4 item 5): the ADDED row is asserted by COUNT, not by matching the seed row that already contained this dest.
    expect(rowsFor(home, dest, parkedJournal)).toBe(2);
    expect(readFileSync(decoyJournal, "utf8")).toBe(decoyBytes);
    // fix-4: no verification scratch name survives in EITHER directory.
    expect(scratchNames(join(parked, "opencode-sandbox"))).toEqual([]);
    expect(scratchNames(state)).toEqual([]);
    // (b) shorten: the SAME rename inside the failing-readback window; recovery truncates the PINNED original and still
    // reports "restored", leaving the decoy untouched.
    const home2 = ihMainHome("fix3-rename-truncate");
    const state2 = canonicalState(home2);
    const parent2 = join(home2, ".local/state");
    mkdirSync(state2, { recursive: true });
    chmodSync(join(home2, ".local"), 0o755);
    chmodSync(parent2, 0o755);
    chmodSync(state2, 0o700);
    const dest2 = mainPlanDests(home2)[0]!;
    ok(applyMain(home2));
    const before2 = readFileSync(journalOf(home2));
    writeOld(dest2);
    const readbackShim = shimDir("fix3-rename-truncate", "tail", [
      'case "$*" in',
      "  */proc/self/fd/*)",
      ...renameLines,
      "    printf 'unverified\\n'; exit 0 ;;",
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    const refused = applyMain(home2, {
      PATH: pathWith(readbackShim),
      SHIM_PARENT: parent2, SHIM_PARKED: join(home2, ".local/state.parked"), SHIM_STATE: state2,
      SHIM_DECOY: decoyBytes, SHIM_MARK: join(home2, "renamed.marker"),
    });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/restored to its previous length/);
    expect(readFileSync(join(home2, ".local/state.parked/opencode-sandbox/install-journal-v2.tsv"))).toEqual(before2);
    expect(readFileSync(join(state2, "install-journal-v2.tsv"), "utf8")).toBe(decoyBytes);
    // fix-4: neither the pinned (parked) directory nor the decoy keeps a verification scratch name.
    expect(scratchNames(join(home2, ".local/state.parked/opencode-sandbox"))).toEqual([]);
    expect(scratchNames(state2)).toEqual([]);
  });

  // ── IH-b1 fix-4: alias-proof gate, gate before the lock write, driven scratch names ───────────────────────────────
  test("fix4-1: a symlink spelled with a trailing slash is refused as a symlink; the filesystem root is refused", () => {
    const home = ihMainHome("fix4-alias");
    const real = join(home, "owned-state");
    mkdirSync(real, { recursive: true });
    chmodSync(real, 0o700);
    const link = join(home, "state-link");
    symlinkSync(real, link);
    const dests = mainPlanDests(home);
    // The trailing-separator spellings are the SAME alias as the bare link, so they are refused the SAME way: a gate that
    // let `link/` through would install into, and journal in, the link's target.
    for (const spelling of [`${link}/`, `${link}//`, link]) {
      const refused = applyMain(home, { BROKER_STATE_DIR: spelling });
      expect(refused.code).not.toBe(0);
      expect(refused.err).toMatch(/is not a real directory/);
      expect(existsSync(join(real, "install-journal-v2.tsv"))).toBe(false);
      expect(existsSync(lockOf(home))).toBe(false);
      for (const dest of dests) expect(existsSync(dest)).toBe(false);
    }
    // The root never becomes a state directory: it is a real owner-uncontrolled directory, so stripping `/` to the empty
    // string (or accepting it as-is) must never silently select a relative directory.
    for (const root of ["/", "////"]) {
      const refused = applyMain(home, { BROKER_STATE_DIR: root });
      expect(refused.code).not.toBe(0);
      expect(refused.err).toMatch(/may not be the filesystem root/);
    }
    // Positive control: a REAL owner-only directory spelled with a trailing slash still installs (normalizing is not a
    // blanket refusal), and it journals in that directory.
    ok(applyMain(home, { BROKER_STATE_DIR: `${real}/` }));
    expect(existsSync(join(real, "install-journal-v2.tsv"))).toBe(true);
    expect(rowsFor(home, dests[0]!, join(real, "install-journal-v2.tsv"))).toBe(1);
  });

  test("fix4-2: an invalid pre-existing state dir is refused BEFORE the lock setup, so no lock file is created", () => {
    const home = ihMainHome("fix4-prelock");
    // A regular FILE at the state path: `-d` is false, so the gate refuses, but a gate that runs after the lock setup has
    // already created the lock directory and the lock file.
    const notADir = join(home, "state-file");
    writeFileSync(notADir, "not a directory\n");
    chmodSync(notADir, 0o600);
    const dest = mainPlanDests(home)[0]!;
    const refused = applyMain(home, { BROKER_STATE_DIR: notADir });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/is not a real directory/);
    expect(existsSync(lockOf(home))).toBe(false); // the literal "before any write" contract, lock file included
    expect(readFileSync(notADir, "utf8")).toBe("not a directory\n"); // the invalid path is untouched
    for (const other of mainPlanDests(home)) expect(existsSync(other)).toBe(false);
    // Positive control: the SAME path as a real 0700 directory installs, journals, and DOES hold the lock file.
    rmSync(notADir);
    mkdirSync(notADir);
    chmodSync(notADir, 0o700);
    ok(applyMain(home, { BROKER_STATE_DIR: notADir }));
    expect(existsSync(lockOf(home))).toBe(true);
    expect(rowsFor(home, dest, join(notADir, "install-journal-v2.tsv"))).toBe(1);
  });

  test("fix4-3: an ancestor swap between scratch allocations cannot redirect verification; no scratch survives in the decoy", () => {
    const home = ihMainHome("fix4-scratch");
    const state = canonicalState(home);
    const parent = join(home, ".local/state");
    const parked = join(home, ".local/state.parked");
    const decoyBytes = "decoy journal - must stay untouched\n";
    const parkedState = join(parked, "opencode-sandbox");
    mkdirSync(state, { recursive: true });
    chmodSync(join(home, ".local"), 0o755);
    chmodSync(parent, 0o755);
    chmodSync(state, 0o700);
    const dest = mainPlanDests(home)[0]!;
    ok(applyMain(home));
    const before = readFileSync(journalOf(home));
    writeOld(dest); // drift: this run appends a row, so a verified commit is observable
    // The swap lands AFTER the first scratch allocation: the second allocation and every later pathname operation resolve
    // the DECOY unless the names are addressed through the pinned directory.
    const mktempShim = shimDir("fix4-scratch-mktemp", "mktemp", [
      'case "$*" in',
      '  *reviewer-expected*)',
      '    out="$(/usr/bin/mktemp "$@")" || exit $?',
      '    printf "%s\\n" "$out"',
      '    if [ ! -e "$SHIM_MARK" ]; then',
      '      : > "$SHIM_MARK"; /bin/mv -- "$SHIM_PARENT" "$SHIM_PARKED"',
      '      /bin/mkdir -p -m 0700 -- "$SHIM_STATE"',
      '      /usr/bin/printf "%s" "$SHIM_DECOY" > "$SHIM_STATE/install-journal-v2.tsv"',
      "    fi",
      "    exit 0 ;;",
      "esac",
      'exec /usr/bin/mktemp "$@"',
    ].join("\n"));
    // A failing readback drives the recovery path, where the scratch files are removed.
    const readbackShim = shimDir("fix4-scratch-tail", "tail", [
      'case "$*" in',
      "  */proc/self/fd/*) printf 'unverified\\n'; exit 0 ;;",
      "esac",
      'exec /usr/bin/tail "$@"',
    ].join("\n"));
    const refused = applyMain(home, {
      PATH: `${readbackShim}:${mktempShim}:${stubBin}:${process.env.PATH ?? ""}`,
      SHIM_PARENT: parent, SHIM_PARKED: parked, SHIM_STATE: state, SHIM_DECOY: decoyBytes,
      SHIM_MARK: join(home, "scratch-swapped.marker"),
    });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/restored to its previous length/);
    // The commit addressed the PINNED directory: the restored journal is the original, the decoy is untouched.
    expect(readFileSync(join(parkedState, "install-journal-v2.tsv"))).toEqual(before);
    expect(readFileSync(join(state, "install-journal-v2.tsv"), "utf8")).toBe(decoyBytes);
    // ...and both verification names were removed through the pinned descriptor: nothing is left in either directory.
    expect(scratchNames(parkedState)).toEqual([]);
    expect(scratchNames(state)).toEqual([]);
  });

  // ── IH-b1 fix-5: definite absence, and the pinned descriptor bound to the leaf the gate checked ───────────────────
  test("fix5-1: an existing state dir behind a NON-SEARCHABLE ancestor is refused before the lock creates anything", () => {
    const home = ihMainHome("fix5-lookup");
    // The brief's 0300 ancestor spelling is NOT a lookup failure: 0300 keeps the owner's execute bit, so traversal
    // still succeeds. This fixture uses 0400 for the owner - the least privileged mode that genuinely denies it - and
    // proves the denial before asserting anything.
    const blocked = join(home, "blocked");
    const state = join(blocked, "opencode-sandbox");
    mkdirSync(state, { recursive: true });
    chmodSync(state, 0o700);
    expect(statSync(state).isDirectory()).toBe(true); // the state directory EXISTS (checked before traversal is denied)
    chmodSync(blocked, 0o400);
    expect(run(["bash", "-c", 'test -e "$1"', "bash", state]).code).not.toBe(0); // the running user cannot see the child
    expect(run(["bash", "-c", 'test -d "$1"', "bash", blocked]).code).toBe(0); // control: the ancestor itself is visible
    const dest = mainPlanDests(home)[0]!;
    writeOld(dest);
    try {
      const refused = applyMain(home, { BROKER_STATE_DIR: state });
      expect(refused.code).not.toBe(0);
      expect(refused.err).toMatch(/nearest existing ancestor/); // a failed lookup is REFUSED, never read as absence
      // The refusal precedes the lock setup: neither its directory nor its file was created.
      expect(existsSync(join(home, ".local/state/opencode-sandbox"))).toBe(false);
      expect(existsSync(lockOf(home))).toBe(false);
      expect(readFileSync(dest, "utf8")).toBe("old bytes\n"); // the drifted destination is untouched
      expect(backupsOf(dest)).toEqual([]);
    } finally {
      chmodSync(blocked, 0o700); // restore traversal so the fixture cleans up and the control can run
    }
    // Positive control: with the ancestor searchable again the SAME override applies and journals in that directory.
    ok(applyMain(home, { BROKER_STATE_DIR: state }));
    expect(rowsFor(home, dest, join(state, "install-journal-v2.tsv"))).toBe(1);
  });

  test("fix5-2: a state leaf replaced between the gate and the pin is refused as 'changed during pin'; nothing is written", () => {
    const home = ihMainHome("fix5-pinbind");
    const state = canonicalState(home);
    mkdirSync(state, { recursive: true });
    for (const dir of [".local", ".local/state"]) chmodSync(join(home, dir), 0o755);
    chmodSync(state, 0o700);
    const parked = `${state}.parked`;
    // fix-6 retarget: the gate now takes ONE no-follow `%F|%u|%a|%d|%i` snapshot of the leaf, so there is no second
    // identity record to interpose on. The shim therefore swaps AFTER that single snapshot has emitted (its output is
    // already captured, so the gate genuinely validated the ORIGINAL), and before the pin opens the path. The pin then
    // opens a directory whose type, owner and mode all pass - only the recorded identity can refuse it.
    const shim = shimDir("fix5-pinbind", "stat", [
      'case "$*" in',
      '  *%F*%u*%a*%d*%i*) case "$*" in',
      '    *"/proc/self/fd/"*) exec /usr/bin/stat "$@" ;;',
      '  esac',
      '  out="$(/usr/bin/stat "$@")" || exit $?',
      '  printf "%s\\n" "$out"',
      '  if [ ! -e "$SHIM_MARK" ]; then',
      '    : > "$SHIM_MARK"; /bin/mv -- "$SHIM_STATE" "$SHIM_PARKED"; /bin/mkdir -m 0700 -- "$SHIM_STATE"',
      '  fi',
      '  exit 0 ;;',
      "esac",
      'exec /usr/bin/stat "$@"',
    ].join("\n"));
    const dest = mainPlanDests(home)[0]!;
    const refused = applyMain(home, {
      PATH: pathWith(shim), SHIM_STATE: state, SHIM_PARKED: parked,
      SHIM_MARK: join(home, "pinbound.marker"),
    });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/changed during pin/);
    // Nothing was written: no journal in the parked original or in the decoy, no destination, no backup. With ONE snapshot
    // the swap lands before the lock, so the shared lock file now lives in the DECOY the swap created; the pinned open
    // still refuses because the descriptor cannot name the snapped identity.
    expect(existsSync(parked)).toBe(true); // the directory the snapshot validated was moved aside intact
    expect(existsSync(join(parked, "install-journal-v2.tsv"))).toBe(false);
    expect(existsSync(join(state, "install-journal-v2.tsv"))).toBe(false);
    expect(existsSync(dest)).toBe(false);
    expect(backupsOf(dest)).toEqual([]); // the destination directory was never even created
  });

  test("fix5-3: a slash-only BROKER_STATE_DIR keeps read-only plan derivation working and is refused by a real apply", () => {
    const home = ihMainHome("fix5-rootreadonly");
    const dest = mainPlanDests(home)[0]!;
    // Read-only paths never consume the state path (rollback-v2 derives its plan from `--list-plan`), so the root
    // spelling must not abort them.
    const listed = run(["bash", INSTALL, "--mode", "main", "--list-plan"], { env: { HOME: home, BROKER_STATE_DIR: "/" } });
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(`|${dest}`);
    const dry = run(["bash", INSTALL, "--mode", "main"], { env: { HOME: home, BROKER_STATE_DIR: "/" } });
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`would install ${dest}`);
    // ...while the path that pins and locks it still refuses, before any write.
    const refused = applyMain(home, { BROKER_STATE_DIR: "/" });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/may not be the filesystem root/);
    expect(existsSync(journalOf(home))).toBe(false);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(lockOf(home))).toBe(false);
    // Positive control: the canonical state directory still applies.
    ok(applyMain(home));
    expect(existsSync(dest)).toBe(true);
  });

  // ── IH-b1 fix-6: ONE leaf snapshot, and ENOENT-only absence before any lock setup ────────────────────────────────
  test("fix6-1: a leaf LOOKUP ERROR under a searchable parent is refused before any lock directory or file exists", () => {
    const home = ihMainHome("fix6-lookup");
    // The parent is perfectly searchable; the LEAF component alone is unrepresentable (> NAME_MAX), so the lookup fails
    // with ENAMETOOLONG - not ENOENT. A `-e`/`-L` gate reads that failure as "absent" and lets the create path (and the
    // lock) run before the create fails; an ENOENT-only classifier refuses here, before the lock.
    const parent = join(home, "state-parent");
    mkdirSync(parent, { recursive: true });
    chmodSync(parent, 0o700);
    expect(run(["bash", "-c", 'test -x "$1"', "bash", parent]).code).toBe(0); // control: the parent IS searchable
    const overlong = join(parent, "s".repeat(300));
    const refused = applyMain(home, { BROKER_STATE_DIR: overlong });
    expect(refused.code).not.toBe(0);
    // The lookup error is named as such; it is never reported as absence ("would create") or as an invalid directory.
    expect(refused.err).toMatch(/reason other than absence/);
    expect(refused.out).not.toMatch(/would create/);
    // ...and the refusal precedes the lock setup, so neither the lock directory nor the lock file exists.
    expect(existsSync(join(home, ".local/state"))).toBe(false);
    expect(existsSync(lockOf(home))).toBe(false);
    expect(existsSync(join(parent, "install-journal-v2.tsv"))).toBe(false);
    for (const dest of mainPlanDests(home)) expect(existsSync(dest)).toBe(false);
    // Positive control: the SAME home applies normally with a representable leaf (the parent chain is not the problem).
    ok(applyMain(home));
    expect(rowsFor(home, mainPlanDests(home)[0]!)).toBe(1);
  });

  test("fix6-3: a RELATIVE BROKER_STATE_DIR is refused by a main --apply and creates no lock", () => {
    const home = ihMainHome("fix6-relative");
    const dest = mainPlanDests(home)[0]!;
    writeOld(dest);
    // A relative state path would resolve against the CALLER's working directory, so the directory this run pins would not
    // be the one the owner named. Read-only paths stay usable (rollback-v2 derives its plan from --list-plan).
    const listed = run(["bash", INSTALL, "--mode", "main", "--list-plan"], { env: { HOME: home, BROKER_STATE_DIR: "relative-state" } });
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(`|${dest}`);
    // fix-7 (r7 item 4): the process cwd IS the fixture HOME, so "never created" checks the real relative target, and a
    // gate-less run can leave its artifact inside fixture cleanup instead of the worktree.
    const refused = run(["bash", INSTALL, "--mode", "main", "--apply"], { cwd: home, env: { HOME: home, BROKER_STATE_DIR: "relative-state" } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/must be an absolute path/);
    expect(existsSync(join(home, "relative-state"))).toBe(false); // never created relative to the run
    expect(existsSync(join(ROOT, "relative-state"))).toBe(false); // ...and nothing was left in the worktree
    expect(existsSync(lockOf(home))).toBe(false);
    expect(readFileSync(dest, "utf8")).toBe("old bytes\n");
    expect(backupsOf(dest)).toEqual([]);
    // Positive control: the ABSOLUTE spelling of that same directory installs and journals there.
    ok(applyMain(home, { BROKER_STATE_DIR: join(home, "relative-state") }));
    expect(rowsFor(home, dest, join(home, "relative-state/install-journal-v2.tsv"))).toBe(1);
  });

  test("fix6-4: a missing immediate parent under an existing higher directory is created; a symlinked searchable parent no longer blocks", () => {
    const home = ihMainHome("fix6-bootstrap");
    const dest = mainPlanDests(home)[0]!;
    // (a) The IH3 nested-override bootstrap: NEITHER `nested` nor `nested/deep` exists, but `home` does. Proven absence
    // walks up to `home` and the private-mode creation path builds the rest.
    const nested = join(home, "nested/deep/state");
    ok(applyMain(home, { BROKER_STATE_DIR: nested }));
    expect(existsSync(join(nested, "install-journal-v2.tsv"))).toBe(true);
    expect(rowsFor(home, dest, join(nested, "install-journal-v2.tsv"))).toBe(1);
    expect(statSync(nested).mode & 0o777).toBe(0o700);
    // (b) A SEARCHABLE symlinked parent must not block first-time creation (r6 non-blocking; D1 leaves ancestors outside
    // the leaf policy): the leaf itself is absent, the link resolves to a real owner-controlled directory.
    const real = join(home, "real-parent");
    mkdirSync(real, { recursive: true });
    chmodSync(real, 0o700);
    const link = join(home, "linked-parent");
    symlinkSync(real, link);
    const throughLink = join(link, "state");
    writeOld(dest); // drift, so this apply really records a row (a byte-identical destination is skipped)
    ok(applyMain(home, { BROKER_STATE_DIR: throughLink }));
    expect(existsSync(join(real, "state/install-journal-v2.tsv"))).toBe(true);
    expect(rowsFor(home, dest, join(real, "state/install-journal-v2.tsv"))).toBe(1);
    // ...while a SYMLINKED LEAF is still refused by the snapshot's own type check (the leaf policy is unchanged).
    const leafTarget = join(home, "leaf-target");
    mkdirSync(leafTarget, { recursive: true });
    chmodSync(leafTarget, 0o700);
    const leafLink = join(home, "leaf-link");
    symlinkSync(leafTarget, leafLink);
    const refused = applyMain(home, { BROKER_STATE_DIR: leafLink });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/is not a real directory/);
    expect(existsSync(join(leafTarget, "install-journal-v2.tsv"))).toBe(false);
  });

  test("fix6-2: a swap AFTER the one snapshot is refused; a swap BEFORE it yields a consistent, pinned snapshot", () => {
    // Part 1 (refusal) is fix5-2 above: the swap lands after the single `%F|%u|%a|%d|%i` snapshot emitted, so the pin's
    // descriptor cannot name the snapped identity and the apply refuses. This test covers the OTHER side of the same
    // boundary, because both halves are what a one-snapshot gate guarantees.
    const home = ihMainHome("fix6-preswap");
    const state = canonicalState(home);
    mkdirSync(state, { recursive: true });
    for (const dir of [".local", ".local/state"]) chmodSync(join(home, dir), 0o755);
    chmodSync(state, 0o700);
    const parked = join(home, "swap-state.parked");
    // The swap lands BEFORE the snapshot: the shim replaces the directory, THEN delegates, so the snapshot it returns is
    // the DECOY's own. Asserted outcome: the apply SUCCEEDS and the journal, destination row and backups belong to the
    // decoy. That is the correct guarantee, not a bug: with ONE snapshot there is no split between "what was validated"
    // and "what was pinned" - the directory that was validated is the directory that is used, whichever one that is. What
    // must never happen is a snapshot of A pinned as B; fix5-2 proves that half refuses.
    const shim = shimDir("fix6-preswap", "stat", [
      'case "$*" in',
      '  *%F*%u*%a*%d*%i*) case "$*" in',
      '    *"/proc/self/fd/"*) exec /usr/bin/stat "$@" ;;',
      '    *"$SHIM_STATE")',
      '      if [ ! -e "$SHIM_MARK" ]; then',
      '        : > "$SHIM_MARK"; /bin/mv -- "$SHIM_STATE" "$SHIM_PARKED"; /bin/mkdir -m 0700 -- "$SHIM_STATE"',
      '      fi',
      '      exec /usr/bin/stat "$@" ;;',
      '  esac ;;',
      "esac",
      'exec /usr/bin/stat "$@"',
    ].join("\n"));
    const dest = mainPlanDests(home)[0]!;
    const applied = applyMain(home, {
      PATH: pathWith(shim), SHIM_STATE: state, SHIM_PARKED: parked, SHIM_MARK: join(home, "preswap.marker"),
    });
    expect(applied.code).toBe(0);
    expect(existsSync(join(home, "preswap.marker"))).toBe(true); // positive control: the swap really fired
    expect(existsSync(parked)).toBe(true); // the original directory was moved aside intact...
    expect(existsSync(join(parked, "install-journal-v2.tsv"))).toBe(false); // ...and never received the journal
    expect(existsSync(dest)).toBe(true); // the install completed, in the directory the snapshot validated
    expect(rowsFor(home, dest, join(state, "install-journal-v2.tsv"))).toBe(1);
    expect(statSync(state).mode & 0o777).toBe(0o700);
  });

  // ── IH-b1 fix-7: a locale-independent pin snapshot, and no silent fallback in the leaf decision ───────────────────
  test("fix7-1: a translated-locale state directory still installs and journals one row per destination", () => {
    const { home, state } = fix3Home("fix7-locale", 0o700);
    // The host has no translated locale, so the shim SUPPLIES the translation: `%F` renders as "Verzeichnis" unless
    // LC_ALL=C reaches it, and every other invocation delegates. That is GNU stat's gnulib file_type() under a locale
    // that translates "directory", which the gate's LC_ALL=C neutralizes and the pin's stat must too.
    const shim = shimDir("fix7-locale", "stat", [
      'if [ "${LC_ALL:-}" = "C" ]; then exec /usr/bin/stat "$@"; fi',
      'case "$*" in',
      "  *%F*)",
      '    out="$(/usr/bin/stat "$@")" || exit $?',
      '    rest="${out#*|}"',
      '    if [ "$rest" != "$out" ]; then printf \'Verzeichnis|%s\\n\' "$rest"; else printf \'Verzeichnis\\n\'; fi',
      "    exit 0 ;;",
      "esac",
      'exec /usr/bin/stat "$@"',
    ].join("\n"));
    // Control: the shim really translates without LC_ALL=C (so the RED has a named cause, not a broken shim).
    const probe = run(["stat", "-L", "-c", "%F|%u|%a|%d|%i", "--", state], { env: { PATH: pathWith(shim), LC_ALL: "de_DE.UTF-8" } });
    expect(probe.out.startsWith("Verzeichnis|")).toBe(true);
    const dests = mainPlanDests(home);
    const applied = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home, PATH: pathWith(shim), LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8" } });
    expect(applied.code).toBe(0);
    for (const dest of dests) expect(existsSync(dest)).toBe(true);
    // ONE row per destination: the commit appended its rows once, and the pin neither refused nor duplicated them.
    expect(rowsFor(home, dests[0]!)).toBe(1);
    expect(readFileSync(journalOf(home), "utf8").split("\n").filter((row) => row.length > 0)).toHaveLength(dests.length);
    // Positive control: the same shim with LC_ALL=C (its delegation branch) installs a second, drifted run normally.
    writeOld(dests[0]!);
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home, PATH: pathWith(shim), LC_ALL: "C" } }));
    expect(rowsFor(home, dests[0]!)).toBe(2);
  });

  test("fix7-2: an EMPTY descriptor snapshot is refused as empty/malformed; no journal row and no destination is written", () => {
    const { home, state } = fix3Home("fix7-emptysnap", 0o700);
    // A broken probe that SUCCEEDS with no output for the pinned descriptor. The gate's own snapshot is unaffected, so a
    // leaf decision that quietly re-read STATE_SNAP would accept the empty result and install anyway.
    const shim = shimDir("fix7-emptysnap", "stat", [
      'case "$*" in',
      '  *%F*%u*%a*%d*%i*) case "$*" in',
      '    *"/proc/self/fd/"*) exit 0 ;;',
      "  esac ;;",
      "esac",
      'exec /usr/bin/stat "$@"',
    ].join("\n"));
    const dest = mainPlanDests(home)[0]!;
    const refused = run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home, PATH: pathWith(shim) } });
    expect(refused.code).not.toBe(0);
    // The diagnostic names the SNAPSHOT as empty/malformed, not the directory as merely "not a real directory".
    expect(refused.err).toMatch(/snapshot is empty or malformed/);
    expect(refused.err).not.toMatch(/is not a real directory/);
    expect(existsSync(journalOf(home))).toBe(false); // no journal row
    for (const other of mainPlanDests(home)) expect(existsSync(other)).toBe(false); // and no destination
    expect(backupsOf(dest)).toEqual([]);
    expect(statSync(state).mode & 0o777).toBe(0o700); // the owner's directory is untouched
    // Positive control: without the shim the same home installs and journals that destination.
    ok(run(["bash", INSTALL, "--mode", "main", "--apply"], { env: { HOME: home } }));
    expect(rowsFor(home, dest)).toBe(1);
  });

  // ── IH-b1 fix-8: an owner-unreadable state directory, and the reviewer spelling kept strict ────────────────────
  test("fix8-1: a state dir at mode 0300 is refused before the lock with the chmod u+r diagnostic; 0700 installs", () => {
    // ACCEPTED D41 compatibility break with 09afef3: the base opened only the journal CHILD, so a 0300 state directory
    // installed. The pinned descriptor now opens the directory ITSELF read-only, so this installer refuses it up front.
    const { home, state } = fix3Home("fix8-unreadable", 0o300);
    const dest = mainPlanDests(home)[0]!;
    writeOld(dest); // drifted: a gate that ran after the copy/backup step would leave a .bak- and a new row
    const refused = applyMain(home);
    // The fixture starts at 0300, which the suite's recursive cleanup cannot read: restore the mode before asserting, so a
    // failing assertion never leaves an unreadable temp tree behind.
    try {
      expect(refused.code).not.toBe(0);
      expect(refused.err).toMatch(/not readable by its owner/);
      expect(refused.err).toMatch(/chmod u\+r/);
      expect(refused.err).toMatch(/never changes your directory modes/);
      expect(statSync(state).mode & 0o777).toBe(0o300); // the owner's directory is never repaired
      expect(existsSync(lockOf(home))).toBe(false); // the refusal precedes the lock setup
      expect(readFileSync(dest, "utf8")).toBe("old bytes\n");
      expect(backupsOf(dest)).toEqual([]);
      expect(existsSync(journalOf(home))).toBe(false);
    } finally {
      if (existsSync(state)) chmodSync(state, 0o700);
    }
    // Control: the SAME fixture at 0700 installs and journals exactly one row for that destination.
    ok(applyMain(home));
    expect(rowsFor(home, dest)).toBe(1);
  });

  test("fix8-2: reviewer mode keeps the strict canonical state spelling, so canonical + / is REFUSED (as on base)", () => {
    const { home } = installHome("fix8-reviewer-slash");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
    driftMeasuredInput(home); // an accepted apply would republish the pair and append rows
    const snapshotBefore = managedSnapshot(home);
    const journalBefore = readFileSync(journalOf(home));
    // 09afef3 compared the RAW spelling, so a trailing separator was refused. The main-only normalization must not
    // widen that: the trailing slash is not the canonical path the reviewer install is allowed to write into.
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), BROKER_STATE_DIR: `${canonicalState(home)}/` } });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/BROKER_STATE_DIR/);
    expect(managedSnapshot(home)).toBe(snapshotBefore); // no managed destination changed
    expect(readFileSync(journalOf(home))).toEqual(journalBefore);
    // Control: the same path WITHOUT the separator is the canonical spelling and still applies.
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home), BROKER_STATE_DIR: canonicalState(home) } }));
    expect(readFileSync(manifestOf(home))).toEqual(readFileSync(anchorOf(home)));
  });

  for (const badMode of ["zz", ""]) {
    test(`RED r4-5: an invalid manifest-destination mode (${JSON.stringify(badMode)}) skips only that destination; the rest recovers`, () => {
      const { home } = installHome(`bad-mode-${badMode === "" ? "empty" : badMode}`);
      ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }));
      const shim = shimDir(`bad-mode-${badMode === "" ? "empty" : badMode}`, "stat", [
        'case "$*" in',
        `  *%a*.q178-reviewer-manifest-v1.anchor*) printf '%s\\n' '${badMode}'; exit 0 ;;`,
        "esac",
        'exec /usr/bin/stat "$@"',
      ].join("\n"));
      const anchorBefore = readFileSync(anchorOf(home));
      const rolled = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: { ...env(home), PATH: pathWith(shim) } });
      expect(rolled.code).toBe(0);
      expect(rolled.out).toMatch(/REFUSE .*anchor: the reviewer manifest destination (reported an invalid mode|could not read)/);
      // Only the unverifiable destination is skipped...
      expect(existsSync(anchorOf(home))).toBe(true);
      expect(readFileSync(anchorOf(home))).toEqual(anchorBefore);
      // ...the others are still recovered.
      expect(existsSync(manifestOf(home))).toBe(false);
      expect(existsSync(join(pluginsOf(home), "reviewer-server-isolation.ts"))).toBe(false);
      expect(existsSync(join(pluginsOf(home), "lib/reviewer-isolation-policy.ts"))).toBe(false);
    });
  }
});

// ── P. S2A-2 password derivation v1 and the confined credential bootstrap ───────────────────────────────────────────
// The reviewer password file is a 32-byte SEED. A confined Python bootstrap (inside nono) derives a per-start password
// from it and puts that password ONLY in the server's constructed environment. Every value below is synthetic.

const KDF_FIXTURE = join(import.meta.dir, "fixtures/q178-reviewer-basic-v1.json");
const PYTHON = "/usr/bin/python3";
const BOOTSTRAP_REFUSAL = "refusing: the reviewer credential bootstrap failed\n";
/** The independent TypeScript derivation: HMAC-SHA-256(seed, "q178-reviewer-basic/v1" 0x00 startID 0x00 manifestSha256). */
const derivePassword = (seed: Buffer, startID: string, manifestSha256: string) =>
  createHmac("sha256", seed).update(Buffer.from(`q178-reviewer-basic/v1\0${startID}\0${manifestSha256}`, "latin1")).digest("hex");
const basicAuthorization = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

/** The text between a marker pair in the launcher (the marker lines themselves excluded). */
function markedBlock(name: string): string {
  const text = readFileSync(LAUNCHER, "utf8");
  const begin = `# >>> ${name}\n`;
  const from = text.indexOf(begin);
  const to = text.indexOf(`# <<< ${name}\n`);
  if (from < 0 || to < from) throw new Error(`the launcher has no ${name} marker block`);
  return text.slice(from + begin.length, to);
}

/** Runs python exactly as the launcher does (`-I -S -B -c`), with an explicit environment and stdin. S2A-4b-2a-2: the
 * bootstrap now WRITES the framed handoff on fd 9, so every direct call opens `handoff` (default: a temp file) as fd 9. */
function py(script: string, args: string[], opts: { stdin?: Buffer; env?: Record<string, string>; handoff?: string } = {}) {
  const target = opts.handoff ?? join(scratch, `handoff-${Math.random().toString(16).slice(2)}.txt`);
  const proc = Bun.spawnSync(["bash", "-c", `exec "$@" 9>"$HANDOFF"`, "bash", PYTHON, "-I", "-S", "-B", "-c", script, ...args], {
    env: { PATH: "/usr/bin:/bin", HANDOFF: target, ...opts.env },
    stdin: opts.stdin ?? "ignore",
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString(), handoff: target };
}

/** Files (by path) whose bytes contain any needle; the scan is meaningless without a positive detector, see P8. */
const leaking = (files: string[], needles: Array<Buffer | string>) =>
  files.filter((file) => { const bytes = readFileSync(file); return needles.some((needle) => bytes.includes(needle)); });

/** A started P-fixture: the real launcher, real nono pass-through and the real bootstrap; only `serve` is a recorder. */
function startReal(name: string, options: Partial<Parameters<typeof fixture>[1]> = {}, extra: Record<string, string> = {}) {
  const f = fixture(name, { passThroughNono: true, serveRecorder: true, ...options });
  const r = launch(f, extra);
  return { f, r, env: dumpedEnv(f.serverLog) };
}

/** P5 (a)-(d): what the server was handed, verified against the independent derivation. Returns the password. */
function expectServerCredentials(started: ReturnType<typeof startReal>): { startID: string; password: string } {
  const { f, r, env } = started;
  // S2A-4b-2a-2 (moved 0 -> 8): the server is still handed the derived credential and identity; the run then refuses
  // publication, because this slice adds no commit path.
  expectPublished(r);
  expect(env.size).toBeGreaterThan(5); // positive control: the recorder really dumped an environment
  const startID = env.get("OPENCODE_V2_REVIEWER_START_ID")!;
  expect(startID).toMatch(/^[0-9a-f]{32}$/);
  const digest = createHash("sha256").update(readFileSync(fixtureAnchorPath(f.home))).digest("hex");
  expect(env.get("OPENCODE_V2_REVIEWER_MANIFEST_SHA256")).toBe(digest);
  const password = env.get("OPENCODE_SERVER_PASSWORD")!;
  expect(password).toBe(derivePassword(SEED, startID, digest));
  expect(env.get("POOL_PROXY_KEY")).toBe(POOL);
  expect(env.has("OPENCODE_SERVER_USERNAME")).toBe(false);
  expect(env.has("OPENCODE_PASSWORD")).toBe(false);
  return { startID, password };
}

describe("P. S2A-2 password derivation v1", () => {
  test("P1: the shared vector fixture is reproduced by an independent TypeScript derivation", () => {
    const vector = JSON.parse(readFileSync(KDF_FIXTURE, "utf8"));
    expect(Object.keys(vector).sort()).toEqual(["authorization", "kind", "manifestSha256", "password", "seedHex", "startID"]);
    expect(vector.kind).toBe("q178-reviewer-basic/v1");
    const password = derivePassword(Buffer.from(vector.seedHex, "hex"), vector.startID, vector.manifestSha256);
    expect(password).toBe(vector.password);
    expect(basicAuthorization(password)).toBe(vector.authorization);
  });

  test("P2: the launcher's KDF block reproduces the vector and refuses every malformed input", () => {
    const vector = JSON.parse(readFileSync(KDF_FIXTURE, "utf8"));
    const harness = `\nimport json, sys\nv = json.load(sys.stdin)\ntry:\n    print(q178_basic_password_v1(bytes.fromhex(v["seedHex"]), v["startID"], v["manifestSha256"]))\nexcept ValueError:\n    print("ValueError")\n`;
    const derive = (over: Record<string, string>) => py(markedBlock("q178-kdf-v1") + harness, [], { stdin: Buffer.from(JSON.stringify({ ...vector, ...over })) });
    const good = derive({});
    expect(good.code).toBe(0);
    expect(good.out.trim()).toBe(vector.password);
    for (const over of [
      { seedHex: vector.seedHex.slice(0, 62) }, { seedHex: `${vector.seedHex}00` },
      { startID: vector.startID.toUpperCase() }, { startID: vector.startID.slice(0, 31) },
      { manifestSha256: vector.manifestSha256.slice(0, 63) }, { manifestSha256: `${"g".repeat(64)}` },
    ]) expect(derive(over).out.trim()).toBe("ValueError");
  });

  test("P3: the launcher refuses a seed that is not exactly 32 bytes (0, 31, 33, and a legacy text password)", () => {
    // The old `${SECRET}\n` text happens to be exactly 32 bytes, which no size check can tell from a seed; so the legacy
    // case uses a realistic longer text password instead.
    const cases: Array<[string, Buffer]> = [
      ["zero", Buffer.alloc(0)], ["31", SEED.subarray(0, 31)], ["33", Buffer.concat([SEED, Buffer.from([0x61])])],
      ["legacy-text", Buffer.from(`${SECRET}-legacy-password\n`)],
    ];
    for (const [label, seedBytes] of cases) {
      const f = fixture(`p3-${label}`, { seedBytes, passThroughNono: true, serveRecorder: true });
      const r = launch(f);
      expect(r.code).toBe(6);
      expect(r.err).toMatch(/32 raw bytes/);
      expect(existsSync(f.log)).toBe(false); // no ARGS line: nothing spawned
      expect(r.out + r.err).not.toContain(SEED_HEX);
      expect(r.out + r.err).not.toContain(SECRET);
    }
  });

  test("P4: the bootstrap interpreter gate refuses a missing, group-writable or unsafely-placed interpreter (exit 4)", () => {
    const place = (label: string, dirMode: number, fileMode: number) => {
      const dir = join(scratch, `p4-interpreter-${label}`);
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, dirMode);
      const file = join(dir, "python3");
      writeFileSync(file, "#!/bin/sh\nexit 0\n");
      chmodSync(file, fileMode);
      return { dir, file };
    };
    const refusing = (label: string, path: string) => {
      const copy = reviewerRepoCopy(`p4-${label}`, (conf) => conf.replace('V2R_BOOTSTRAP_PYTHON="/usr/bin/python3"', `V2R_BOOTSTRAP_PYTHON="${path}"`));
      const f = fixture(`p4-${label}`);
      const r = launch(f, {}, [], copy.launcher);
      expect(r.code).toBe(4);
      expect(existsSync(f.log)).toBe(false);
      return r.err;
    };
    expect(refusing("missing", join(scratch, "p4-no-such-python3"))).toMatch(/bootstrap interpreter/);
    const groupWritable = place("gw-file", 0o755, 0o775);
    expect(refusing("gw-file", groupWritable.file)).toMatch(/bootstrap interpreter must not be group\/other writable/);
    const unsafeDir = place("gw-dir", 0o775, 0o755);
    const unsafeErr = refusing("gw-dir", unsafeDir.file);
    expect(unsafeErr).toContain("ancestor of the bootstrap interpreter");
    expect(unsafeErr).toContain(unsafeDir.dir);
    // Positive control: the default conf (/usr/bin/python3) starts.
    // S2A-4b-2a-2 (moved 0 -> 8): the interpreter gate is passed and the warm-up runs; publication refuses in this slice.
    expectPublished(launch(fixture("p4-ok")));
  });

  test("RED N1: unreadable interpreter metadata refuses with exit 4 and spawns nothing", () => {
    const shim = join(scratch, "n1-stat-shim");
    mkdirSync(shim, { recursive: true });
    chmodSync(shim, 0o755);
    writeFileSync(join(shim, "stat"), '#!/bin/sh\ncase "$*" in *python3*) exit 1 ;; esac\nexec /usr/bin/stat "$@"\n');
    chmodSync(join(shim, "stat"), 0o755);
    const f = fixture("n1");
    const r = launch(f, { PATH: `${shim}:${stubBin}:${process.env.PATH ?? ""}` });
    expect(r.code).toBe(4);
    expect(r.err).toMatch(/bootstrap interpreter/);
    expect(existsSync(f.log)).toBe(false);
  });

  test("a malformed or duplicate Q178-MANIFEST-OK verdict refuses with exit 5 and spawns nothing", () => {
    const original = readFileSync(LAUNCHER, "utf8");
    const line = 'process.stdout.write("Q178-MANIFEST-OK " + crypto.createHash("sha256").update(manifestBytes).digest("hex") + "\\n");';
    expect(original).toContain(line);
    const good = 'const ok = "Q178-MANIFEST-OK " + crypto.createHash("sha256").update(manifestBytes).digest("hex") + "\\n";';
    const variants: Record<string, string> = {
      duplicate: `${good} process.stdout.write(ok + ok);`,
      "short digest": 'process.stdout.write("Q178-MANIFEST-OK abc123\\n");',
      "uppercase digest": `${good} process.stdout.write(ok.toUpperCase().replace("Q178-MANIFEST-OK", "Q178-MANIFEST-OK"));`,
      "trailing text": `${good} process.stdout.write(ok.trimEnd() + " extra\\n");`,
    };
    for (const [label, replacement] of Object.entries(variants)) {
      const name = `n5-${label.replace(/ /g, "-")}`;
      const modified = original.replace(line, replacement);
      const copy = repoCopyWith(name, modified, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8"));
      // Bind the modified copy's hash in manifest AND anchor, so the measurement passes and the verdict reaches the parser.
      const bound = createHash("sha256").update(modified).digest("hex");
      const f = fixture(name, { manifestOverride: (m) => { m.launchPolicy.launcherSha256 = bound; return m; } });
      const r = launch(f, {}, [], copy.launcher);
      expect([label, r.code]).toEqual([label, 5]);
      expect([label, r.err]).toEqual([label, expect.stringContaining("the reviewer launch measurement produced no verdict")]);
      expect(existsSync(f.log)).toBe(false);
    }
  });

  test("P5: the real bootstrap hands the server the derived password, the generation identity and the pool key", () => {
    const started = startReal("p5");
    const { password } = expectServerCredentials(started);
    // (e) neither the nono log (argv and env) nor the launcher's output carries a secret.
    const logs = [started.r.outBytes, started.r.errBytes, readFileSync(started.f.log)]; // raw captured bytes, not re-encoded text
    for (const log of logs) for (const needle of [SEED, SEED_HEX, password, POOL]) expect(log.includes(needle)).toBe(false);
    expect(readFileSync(started.f.log, "utf8")).toContain(" -I -S -B -c "); // positive control: the bootstrap was nono's argv
    expect(readFileSync(started.f.serverLog, "utf8")).toContain("ARGV: serve --hostname 127.0.0.1 --port 4198");
    expect(statSync(started.f.serverLog).mode & 0o777).toBe(0o600);
  });

  test("P6: every start derives a fresh start ID and password, and each verifies on its own", () => {
    const f = fixture("p6", { passThroughNono: true, serveRecorder: true });
    const seen: Array<{ startID: string; password: string }> = [];
    for (let i = 0; i < 2; i += 1) {
      rmSync(f.serverLog, { force: true });
      const r = launch(f);
      seen.push(expectServerCredentials({ f, r, env: dumpedEnv(f.serverLog) }));
    }
    expect(seen[0]!.startID).not.toBe(seen[1]!.startID);
    expect(seen[0]!.password).not.toBe(seen[1]!.password);
  });

  describe("P7. bootstrap direct negatives", () => {
    const work = join(scratch, "p7");
    mkdirSync(work, { recursive: true });
    chmodSync(work, 0o700);
    const marker = join(work, "recorder-ran");
    const recorder = join(work, "recorder");
    writeFileSync(recorder, `#!/bin/sh\numask 077\n{ env | sort; printf 'ARGV: %s\\n' "$*"; } > "${marker}"\nexit 0\n`);
    chmodSync(recorder, 0o755);
    const digest = "ab".repeat(32);
    const seedAt = (name: string, bytes: Buffer, mode = 0o600) => {
      const path = join(work, name);
      writeFileSync(path, bytes);
      chmodSync(path, mode);
      return path;
    };
    const goodSeed = seedAt("seed-good", SEED);
    const bootstrap = (over: { seed?: string; digest?: string; binary?: string; stdin?: string; env?: Record<string, string> } = {}) => {
      rmSync(marker, { force: true });
      return py(markedBlock("q178-bootstrap-v1"), [over.seed ?? goodSeed, over.digest ?? digest, over.binary ?? recorder, "serve", "--port", "4198"], {
        stdin: Buffer.from(over.stdin ?? `${POOL}\n`), env: over.env,
      });
    };
    const symlinked = join(work, "seed-link");
    symlinkSync(goodSeed, symlinked);
    const hardlinkedPath = seedAt("seed-hardlinked", SEED);
    linkSync(hardlinkedPath, join(work, "seed-second-link"));
    const cases: Array<[string, Parameters<typeof bootstrap>[0]]> = [
      ["a symlinked seed", { seed: symlinked }], ["a 0640 seed", { seed: seedAt("seed-0640", SEED, 0o640) }],
      ["a 31-byte seed", { seed: seedAt("seed-31", SEED.subarray(0, 31)) }], ["a 33-byte seed", { seed: seedAt("seed-33", Buffer.concat([SEED, Buffer.from("a")])) }],
      ["a seed with a second hard link", { seed: hardlinkedPath }],
      ["an uppercase digest", { digest: "AB".repeat(32) }], ["a short digest", { digest: "ab".repeat(31) }], ["a non-hex digest", { digest: "zz".repeat(32) }],
      ["a relative binary path", { binary: "recorder" }],
      ["an empty pool key", { stdin: "\n" }], ["a two-line pool key", { stdin: `${POOL}\n${POOL}\n` }], ["a pool key with a carriage return", { stdin: `${POOL}\r\n` }],
      ["a preset OPENCODE_SERVER_PASSWORD", { env: { OPENCODE_SERVER_PASSWORD: "preset-value" } }],
    ];
    for (const [label, over] of cases) {
      test(`refuses ${label} (exit 6, fixed line, server never runs)`, () => {
        const r = bootstrap(over);
        expect(r.code).toBe(6);
        expect(r.err).toBe(BOOTSTRAP_REFUSAL);
        expect(r.out).toBe("");
        expect(existsSync(marker)).toBe(false);
      });
    }
    const atexitMarker = join(work, "atexit-ran");
    // Registered BEFORE the bootstrap: it runs on sys.exit (interpreter shutdown) but never on a hard exit.
    const atexitPrelude = `import atexit\natexit.register(lambda: open(${JSON.stringify(atexitMarker)}, "w").close())\n`;
    test("RED B1: an unimportable bootstrap module still ends in the one content-free line and exit 6 (no traceback, nothing spawned, hard exit)", () => {
      for (const mod of ["os", "re", "stat", "hashlib", "hmac"]) {
        rmSync(marker, { force: true });
        rmSync(atexitMarker, { force: true });
        const block = `${atexitPrelude}import sys\nsys.modules[${JSON.stringify(mod)}] = None\n${markedBlock("q178-bootstrap-v1")}`;
        const r = py(block, [goodSeed, digest, recorder, "serve", "--port", "4198"], { stdin: Buffer.from(`${POOL}\n`) });
        expect([mod, r.code, r.err, r.out]).toEqual([mod, 6, BOOTSTRAP_REFUSAL, ""]);
        expect(r.err).not.toContain("Traceback");
        expect(existsSync(marker)).toBe(false);
        // Hard exit: os._exit (or posix._exit when os cannot load) skips atexit; sys.exit would run it.
        expect([mod, existsSync(atexitMarker)]).toEqual([mod, false]);
      }
    });
    test("an ordinary refusal is a hard exit: the atexit hook registered before it never runs", () => {
      rmSync(atexitMarker, { force: true });
      const r = py(`${atexitPrelude}${markedBlock("q178-bootstrap-v1")}`, [goodSeed, "AB".repeat(32), recorder, "serve", "--port", "4198"], { stdin: Buffer.from(`${POOL}\n`) });
      expect([r.code, r.err, r.out]).toEqual([6, BOOTSTRAP_REFUSAL, ""]);
      expect(existsSync(atexitMarker)).toBe(false);
    });
    test("when neither os nor posix loads, the last-resort sys.exit(6) still refuses with the one line", () => {
      const block = `import sys\nsys.modules["os"] = None\nsys.modules["posix"] = None\n${markedBlock("q178-bootstrap-v1")}`;
      const r = py(block, [goodSeed, digest, recorder, "serve", "--port", "4198"], { stdin: Buffer.from(`${POOL}\n`) });
      expect([r.code, r.err, r.out]).toEqual([6, BOOTSTRAP_REFUSAL, ""]);
      expect(existsSync(marker)).toBe(false);
    });
    test("the credential recorder is created with an explicit restrictive mode", () => {
      expect(bootstrap().code).toBe(0);
      expect(statSync(marker).mode & 0o777).toBe(0o600);
    });
    test("a valid start execs the server with the derived password and the generation identity", () => {
      const r = bootstrap();
      expect(r.code).toBe(0);
      const env = dumpedEnv(marker);
      expect(env.get("OPENCODE_SERVER_PASSWORD")).toBe(derivePassword(SEED, env.get("OPENCODE_V2_REVIEWER_START_ID")!, digest));
      expect(env.get("OPENCODE_V2_REVIEWER_MANIFEST_SHA256")).toBe(digest);
      expect(env.get("POOL_PROXY_KEY")).toBe(POOL);
      expect(readFileSync(marker, "utf8")).toContain("ARGV: serve --port 4198");
    });
  });

  test("P8: no file under the fixture home holds the seed, the password or its Basic value (with a positive detector)", () => {
    const started = startReal("p8");
    const { password } = expectServerCredentials(started);
    const needles = [SEED, SEED_HEX, password, Buffer.from(`opencode:${password}`).toString("base64")];
    const exempt = new Set([join(started.f.root, "secrets/server-password"), started.f.serverLog]);
    const files = walk(started.f.home);
    expect(files.length).toBeGreaterThan(10); // positive control: the walk is real
    expect(leaking(files.filter((file) => !exempt.has(file)), needles)).toEqual([]);
    expect(leaking([started.f.serverLog], needles)).toEqual([started.f.serverLog]); // the detector does find a leak
  });

  test("P9: --dispatch still refuses with exit 8, spawns nothing and never runs the bootstrap", () => {
    const f = fixture("p9", { passThroughNono: true, serveRecorder: true });
    const r = launch(f, {}, ["--dispatch"]);
    expect(r.code).toBe(8);
    expect(existsSync(f.log)).toBe(false);
    expect(existsSync(f.serverLog)).toBe(false);
  });
});

// ── Q. S2A-3 reviewer write grants and readiness slot ───────────────────────────────────────────────────────────────

describe("Q. S2A-3 reviewer write grants and readiness slot", () => {
  const BASE = "$HOME/.local/share/opencode-v2-reviewer";
  const LOCK = "$HOME/.local/state/opencode-sandbox/q178-reviewer-apply.lock";
  const writableOf = (p: any): string[] => [...(p.filesystem?.allow ?? []), ...(p.filesystem?.allow_file ?? [])];
  const under = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
  const CHAIN = ["$HOME", "$HOME/.local", "$HOME/.local/share", BASE];
  const PROTECTED = [`${BASE}/control`, `${BASE}/config`, `${BASE}/secrets`, `${BASE}/credential`, "$HOME/.local/share/opencode-v2/prefix",
    "$HOME/.local/share/opencode-v2/config", "$HOME/.config/nono/profiles", "$HOME/.local/state/opencode-sandbox"];
  /** Every writable grant that equals/contains a chain path or overlaps a protected tree in either direction. */
  const writeConflicts = (p: any) => writableOf(p).filter((w) => CHAIN.some((c) => under(c, w)) || PROTECTED.some((x) => under(w, x) || under(x, w)));
  const lockConflicts = (p: any) => writableOf(p).filter((w) => under(LOCK, w) || under(w, LOCK));
  const reviewer = JSON.parse(readFileSync(PROFILE, "utf8"));
  const withAllow = (extra: string[]) => ({ filesystem: { allow: [...reviewer.filesystem.allow, ...extra], allow_file: [] } });

  test("Q1: the reviewer write surface is exactly four stores plus the staging directory; readiness is READ-only and control is read-only", () => {
    // S2A-4b-2b-1 narrowing: readiness/ lost its write grant (the launcher is its only writer) and readiness-commit/ has
    // no grant at all, so the writable set is the four stores plus readiness-staging/ only.
    expect([...reviewer.filesystem.allow].sort()).toEqual(["cache", "data", "location", "readiness-staging", "state"].map((d) => `${BASE}/${d}`));
    expect(reviewer.filesystem.read).toContain(`${BASE}/readiness`);
    expect(writableOf(reviewer)).not.toContain(`${BASE}/readiness`);
    // No grant of any kind names the launcher-only commit namespace.
    expect([...writableOf(reviewer), ...reviewer.filesystem.read, ...(reviewer.filesystem.read_file ?? [])].filter((p: string) => p.includes("readiness-commit"))).toEqual([]);
    expect(reviewer.filesystem.read).toContain(`${BASE}/control`);
    expect(writableOf(reviewer)).not.toContain(`${BASE}/control`);
    expect(writeConflicts(reviewer)).toEqual([]);
    // Positive controls: the checker flags a writable control and a writable reviewer root.
    expect(writeConflicts(withAllow([`${BASE}/control`]))).toEqual([`${BASE}/control`]);
    expect(writeConflicts(withAllow([BASE]))).toEqual([BASE]);
  });

  test("Q2: no profile grants write on the operation lock (the trusted launcher holds it)", () => {
    const main = JSON.parse(readFileSync(join(ROOT, "nono/profile/opencode-v2-secure.json"), "utf8"));
    expect(lockConflicts(reviewer)).toEqual([]);
    expect(lockConflicts(main)).toEqual([]);
    expect(reviewer.filesystem.deny).toContain("$HOME/.local/state/opencode-sandbox");
    expect(lockConflicts(withAllow(["$HOME/.local/state/opencode-sandbox"]))).toEqual(["$HOME/.local/state/opencode-sandbox"]);
  });

  const listing = (dir: string) => readdirSync(dir).sort().map((n) => [n, lstatSync(join(dir, n)).isFile() ? readFileSync(join(dir, n), "utf8") : "non-file"]);
  const slot = (f: Fixture) => [listing(join(f.root, "readiness")), listing(join(f.root, "readiness-staging"))];

  test("Q3: the launcher clears a stale record and every staging entry, keeping both inodes", () => {
    const f = fixture("q3", { readinessEntries: { "ready.json": "file" }, stagingEntries: { "tmp-1": "file", ".tmp-2": "file", dangling: "symlink" } });
    const inodes = ["readiness", "readiness-staging"].map((d) => statSync(join(f.root, d)).ino);
    const r = launch(f);
    // 3b-1: the stale slot is cleared first, then the wired commit publishes THIS generation's record.
    expectPublished(r);
    expect(existsSync(f.log)).toBe(true);
    expect(readFileSync(f.log, "utf8")).toContain("ARGS:");
    expect(slot(f)[0].map(([name]) => name)).toEqual(["ready.json"]); // H2q: only the published record remains
    expect(slot(f)[1]).toEqual([]);
    expect(slot(f)[0][0]![1]).toBe(renderedRecord(f.home, fixtureAnchorPath(f.home), STUB_START));
    expect(["readiness", "readiness-staging"].map((d) => statSync(join(f.root, d)).ino)).toEqual(inodes);
  });

  // r1-N1/N2: the fake nono records ANY invocation in `nono-touched`, so "no profile operation ran" is observable: the
  // read-only readiness checks must refuse BEFORE the first nono command.
  const nonoTouched = (f: Fixture) => join(f.home, "nono-touched");
  const dirSnapshot = (dir: string) => (existsSync(dir) ? listing(dir) : null);
  test("Q4: unsafe or unexpected slot state refuses with exit 3 before any nono command and deletes nothing", () => {
    const cases: Array<[string, Parameters<typeof fixture>[1], ((f: Fixture) => void)?]> = [
      ["a", { readinessEntries: { "ready.json": "file", other: "file" } }],
      ["b", { readinessEntries: { "ready.json": "dir" } }],
      ["c", { readinessEntries: { "ready.json": "file" }, stagingEntries: { sub: "dir" } }],
      ["d", { noReadiness: "readiness" }],
      ["e", { noReadiness: "staging", readinessEntries: { "ready.json": "file" } }],
      ["f", { readinessMode: 0o750 }],
      ["g", {}, (f) => {
        rmSync(join(f.root, "readiness"), { recursive: true });
        mkdirSync(join(f.root, "real-readiness"), { mode: 0o700 });
        chmodSync(join(f.root, "real-readiness"), 0o700);
        symlinkSync(join(f.root, "real-readiness"), join(f.root, "readiness"));
      }],
    ];
    for (const [id, options, mutate] of cases) {
      const f = fixture(`q4-${id}`, { ...options, stagingEntries: { stale: "file", ...(options.stagingEntries ?? {}) } });
      mutate?.(f);
      const before = ["readiness", "readiness-staging"].map((d) => dirSnapshot(join(f.root, d)));
      const r = launch(f);
      expect(`${id}:${r.code}`).toBe(`${id}:3`);
      expect(existsSync(f.log)).toBe(false);
      expect(`${id}:${existsSync(nonoTouched(f))}`).toBe(`${id}:false`);
      expect(["readiness", "readiness-staging"].map((d) => dirSnapshot(join(f.root, d)))).toEqual(before);
      if (id === "a" || id === "c") expect(existsSync(join(f.root, "readiness/ready.json"))).toBe(true);
    }
  });

  // r1-B3 / r1-B1 harness: a `stat` shim that reports an impossible device (SHIM_MODE=bad) or fails with no output
  // (SHIM_MODE=fail) for `stat -c %d` on any path containing SHIM_MATCH, and defers to the real stat otherwise.
  const statShim = (name: string) => {
    const shim = join(scratch, name);
    mkdirSync(shim, { recursive: true });
    writeFileSync(join(shim, "stat"), '#!/bin/sh\nlast=""; for a in "$@"; do last="$a"; done\nif [ -n "$SHIM_MATCH" ] && [ "$1" = "-c" ] && [ "$2" = "%d" ] && case "$last" in *"$SHIM_MATCH"*) true;; *) false;; esac; then\n  if [ "$SHIM_MODE" = "fail" ]; then exit 1; fi\n  echo 999999; exit 0\nfi\nexec /usr/bin/stat "$@"\n');
    chmodSync(shim, 0o755);
    chmodSync(join(shim, "stat"), 0o755);
    return `${shim}:${stubBin}:${process.env.PATH ?? ""}`;
  };

  test("Q4b: an unreadable or mismatched readiness device refuses with exit 3 before nono, even when both stats fail alike", () => {
    const shimPath = statShim("q4b-stat-shim");
    for (const [id, mode] of [["both-fail", "fail"], ["mismatch", "bad"]] as const) {
      const f = fixture(`q4b-${id}`, { readinessEntries: { "ready.json": "file" }, stagingEntries: { stale: "file" } });
      // "both-fail" matches both directories; "mismatch" matches only the staging directory.
      const r = launch(f, { PATH: shimPath, SHIM_MATCH: id === "both-fail" ? "readiness" : "readiness-staging", SHIM_MODE: mode });
      expect(`${id}:${r.code}`).toBe(`${id}:3`);
      expect(r.err).toMatch(/device|filesystem/);
      expect(existsSync(f.log)).toBe(false);
      expect(existsSync(nonoTouched(f))).toBe(false);
      expect(existsSync(join(f.root, "readiness/ready.json"))).toBe(true);
      expect(existsSync(join(f.root, "readiness-staging/stale"))).toBe(true);
    }
  });

  test("Q4c: a trusted credential source inside a readiness grant refuses with exit 3 and is neither read nor unlinked", () => {
    const cases: Array<[string, (f: Fixture) => string]> = [
      ["staging", (f) => join(f.root, "readiness-staging/pool-proxy-key")],
      ["readiness", (f) => join(f.root, "readiness/pool-proxy-key")],
      // The source is reached THROUGH a symlinked ancestor that resolves into the staging directory.
      ["via-symlink-ancestor", (f) => {
        symlinkSync(join(f.root, "readiness-staging"), join(f.home, "cred-link"));
        return join(f.home, "cred-link/pool-proxy-key");
      }],
      // S2A-4b-2b-1 fix cycle 2 (r2-B1): the launcher-only namespaces are swept too, so a trusted input may not sit in
      // them either - refusal fires BEFORE any unlink and before the first nono command.
      ["readiness-commit", (f) => join(f.root, `readiness-commit/.ready.json.tmp.${"c".repeat(32)}.4242`)],
      ["warmup", (f) => join(f.root, `control/warmup/${"c".repeat(32)}.binding.json`)],
    ];
    for (const [id, place] of cases) {
      const f = fixture(`q4c-${id}`, { readinessEntries: {}, stagingEntries: {} });
      const source = place(f);
      const real = id === "via-symlink-ancestor" ? join(f.root, "readiness-staging/pool-proxy-key") : source;
      writeFileSync(real, `${POOL}\n`);
      chmodSync(real, 0o600);
      const before = [readFileSync(real), lstatSync(real).ino, lstatSync(real).mtimeMs];
      // A sibling that IS sweep-eligible: had the sweep started, it would have been unlinked beside the credential.
      const siblingName = id === "readiness-commit" ? `.ready.json.tmp.${"d".repeat(32)}.1` : id === "warmup" ? `${"d".repeat(32)}.binding.json` : "";
      const sibling = siblingName === "" ? "" : join(dirname(real), siblingName);
      if (sibling !== "") { writeFileSync(sibling, "sibling residue\n"); chmodSync(sibling, 0o600); }
      const listing = readdirSync(dirname(real)).sort();
      const r = launch(f, { Q178_REVIEWER_CREDENTIAL_FILE: source });
      expect(`${id}:${r.code}`).toBe(`${id}:3`);
      expect(r.err).toMatch(/(overlaps|resolves through) a readiness coordination namespace/);
      expect(r.err + r.out).not.toContain(POOL);
      expect(existsSync(f.log)).toBe(false);
      expect(existsSync(nonoTouched(f))).toBe(false);
      expect(existsSync(real)).toBe(true);
      expect([readFileSync(real), lstatSync(real).ino, lstatSync(real).mtimeMs]).toEqual(before);
      // Byte identity alone would not prove nothing was swept away beside it: the whole directory listing is unchanged.
      expect(readdirSync(dirname(real)).sort()).toEqual(listing);
      if (sibling !== "") expect(readFileSync(sibling, "utf8")).toBe("sibling residue\n");
    }
    // Positive control: with the credential at its normal location, the same fixture reaches the serve path.
    expectPublished(launch(fixture("q4c-control")));
  });

  // ── IH-a: absolute credential paths (item 4) and the readiness-overlap rows (item 5) ───────────────────────────────
  test("IH5: a relative credential override or CREDENTIALS_DIRECTORY is refused with exit 6 before anything is read or spawned", () => {
    const f = fixture("ih5", { readinessEntries: {}, stagingEntries: {} });
    const keys = join(f.home, "creds");
    mkdirSync(keys, { mode: 0o700 });
    chmodSync(keys, 0o700);
    writeFileSync(join(keys, "pool-proxy-key"), `${POOL}\n`);
    chmodSync(join(keys, "pool-proxy-key"), 0o400);
    const cases: Array<[string, Record<string, string>]> = [
      ["file", { Q178_REVIEWER_CREDENTIAL_FILE: relative(f.cwd, f.credentialFile) }],
      ["dir", { CREDENTIALS_DIRECTORY: relative(f.cwd, keys) }],
    ];
    for (const [id, extra] of cases) {
      const r = launch(f, extra);
      expect(`${id}:${r.code}`).toBe(`${id}:6`);
      expect(r.err).toMatch(/absolute/);
      expect(r.err + r.out).not.toContain(POOL);
      expect(existsSync(f.log)).toBe(false);
      expect(existsSync(nonoTouched(f))).toBe(false);
    }
    // S2A-4b-2a-2 (moved 0 -> 8): an absolute credential is still accepted; publication refuses in this slice.
    expectPublished(launch(f, { Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile })); // positive control: absolute
  });

  test("IH6: a relative NONO_BIN is refused by the readiness-overlap check (defence in depth) and nothing is spawned", () => {
    const f = fixture("ih6", { readinessEntries: {}, stagingEntries: {} });
    const copy = join(f.home, "nono-copy");
    copyFileSync(f.fakeNono, copy);
    chmodSync(copy, 0o755);
    const r = launch(f, { NONO_BIN: relative(f.cwd, copy) });
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/the nono binary must be an absolute path/);
    expect(existsSync(f.log)).toBe(false);
    expect(existsSync(nonoTouched(f))).toBe(false);
  });

  test("IH7: the readiness-overlap table is exactly these 12 rows, all before the slot inspection and the first nono command", () => {
    const text = readFileSync(LAUNCHER, "utf8");
    const calls = [...text.matchAll(/^refuse_input_in_readiness_grant "[^"]*" "\$\{?(\w+)[^"]*"$/gm)];
    expect(calls.map((m) => m[1])).toEqual([
      "POOL_KEY_SOURCE", "V2R_CREDENTIAL_FILE", "CREDENTIALS_DIRECTORY", "V2R_BIN", "V2R_BIN_REAL", "V2R_BOOTSTRAP_PYTHON",
      "V2R_BOOTSTRAP_PYTHON_REAL", "NONO_BIN", "V2R_CONFIG_FILE", "PROFILE_FILE", "V2R_PASSWORD_FILE", "V2R_PLUGINS_DIR",
    ]);
    const last = calls[calls.length - 1].index!;
    expect(last).toBeLessThan(text.indexOf("\ninspect_readiness_slot\n"));
    expect(last).toBeLessThan(text.indexOf('"$NONO_BIN" profile validate'));
  });

  test("IH8: inputs placed inside a readiness grant refuse with exit 3, naming the row, touching nothing", () => {
    const cases: Array<[string, RegExp, (f: Fixture) => Record<string, string>]> = [
      ["nono", /the nono binary overlaps a readiness coordination namespace/, (f) => {
        const copy = join(f.root, "readiness-staging/nono");
        copyFileSync(f.fakeNono, copy);
        chmodSync(copy, 0o755);
        return { NONO_BIN: copy };
      }],
      ["credkey", /the POOL_PROXY_KEY credential source overlaps a readiness coordination namespace/, (f) => {
        const dir = join(f.root, "readiness-staging/creds");
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
        writeFileSync(join(dir, "pool-proxy-key"), `${POOL}\n`);
        chmodSync(join(dir, "pool-proxy-key"), 0o400);
        return { CREDENTIALS_DIRECTORY: dir };
      }],
      ["creddir", /the systemd credentials directory overlaps a readiness coordination namespace/, (f) => {
        const dir = join(f.root, "readiness-staging/creds");
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
        return { CREDENTIALS_DIRECTORY: dir };
      }],
      ["v2bin", /the pinned V2 binary overlaps a readiness coordination namespace/, (f) => {
        const link = join(f.root, "readiness-staging/opencode2");
        symlinkSync(join(f.home, ".local/share/opencode-v2/prefix/node_modules/.bin/opencode2"), link);
        return { OPENCODE_V2_BIN: link };
      }],
    ];
    for (const [id, message, place] of cases) {
      const f = fixture(`ih8-${id}`, { readinessEntries: {}, stagingEntries: {} });
      const planted = place(f);
      const r = launch(f, planted);
      expect(`${id}:${r.code}`).toBe(`${id}:3`);
      expect(r.err).toMatch(message);
      expect(existsSync(nonoTouched(f))).toBe(false);
      expect(readdirSync(join(f.root, "readiness-staging")).length).toBeGreaterThan(0);
      expect(r.err + r.out).not.toContain(POOL);
    }
  });

  test("Q5: the operation lock comes first: a held lock refuses before anything is cleared", () => {
    const f = fixture("q5", { readinessEntries: { "ready.json": "file" } });
    const lock = join(f.home, ".local/state/opencode-sandbox/q178-reviewer-apply.lock");
    mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
    chmodSync(dirname(lock), 0o700);
    const r = run(["bash", "-c", 'umask 077; exec 9>>"$1" || exit 97; flock -n 9 || exit 98; shift; exec "$@"', "bash", lock, "bash", defaultLauncher()],
      { cwd: f.cwd, env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile } });
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/another reviewer operation/);
    expect(existsSync(join(f.root, "readiness/ready.json"))).toBe(true);
  });

  test("Q6: --dispatch exits 8 and never clears or mutates the slot", () => {
    const f = fixture("q6", { readinessEntries: { "ready.json": "file" }, stagingEntries: { "tmp-1": "file" } });
    const before = slot(f);
    const r = launch(f, {}, ["--dispatch"]);
    expect(r.code).toBe(8);
    expect(existsSync(f.log)).toBe(false);
    expect(slot(f)).toEqual(before);
  });

  const env = (home: string, path?: string) => ({ HOME: home, BROKER_STATE_DIR: join(home, ".local/state/opencode-sandbox"), ...(path === undefined ? {} : { PATH: path }) });
  const rootOf = (home: string) => join(home, ".local/share/opencode-v2-reviewer");
  const slotDirs = (home: string) => [join(rootOf(home), "readiness"), join(rootOf(home), "readiness-staging")];
  const manifestOfHome = (home: string) => join(rootOf(home), "control/q178-reviewer-manifest-v1.json");
  const present = (path: string) => { try { lstatSync(path); return true; } catch { return false; } };
  /** r1-B2: a refused apply wrote NOTHING: no plugin, manifest, journal, state directory, lock, or missing sibling. */
  const nothingWritten = (home: string, siblingsBefore?: boolean[]) => {
    expect(existsSync(join(rootOf(home), "config/opencode/plugins"))).toBe(false);
    expect(existsSync(manifestOfHome(home))).toBe(false);
    expect(existsSync(join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv"))).toBe(false);
    expect(present(join(home, ".local/state/opencode-sandbox/q178-reviewer-apply.lock"))).toBe(false);
    expect(present(join(home, ".local/state/opencode-sandbox"))).toBe(false);
    if (siblingsBefore !== undefined) expect(slotDirs(home).map(present)).toEqual(siblingsBefore);
  };
  const provision = (home: string) => slotDirs(home).forEach((d) => { mkdirSync(d); chmodSync(d, 0o700); });

  test("Q7: a fresh --apply creates both directories 0700 on one filesystem; a dry run creates neither", () => {
    const dry = readyHome("q7-dry");
    const d = run(["bash", INSTALL, "--mode", "reviewer"], { env: env(dry) });
    expect(d.code).toBe(0);
    for (const dir of slotDirs(dry)) expect(d.out).toContain(`would create ${dir} (0700)`);
    expect(slotDirs(dry).some((dir) => existsSync(dir))).toBe(false);
    const home = readyHome("q7");
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    const stats = slotDirs(home).map((dir) => lstatSync(dir));
    expect(stats.every((st) => st.isDirectory() && (st.mode & 0o777) === 0o700 && st.uid === process.getuid!())).toBe(true);
    expect(stats[0].dev).toBe(stats[1].dev);
  });

  test("Q8: the installer never recreates or clears the slot", () => {
    const home = readyHome("q8");
    provision(home);
    const record = join(slotDirs(home)[0], "ready.json");
    writeFileSync(record, "{}\n");
    chmodSync(record, 0o600);
    const inodes = slotDirs(home).map((dir) => statSync(dir).ino);
    for (let i = 0; i < 2; i++) expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(slotDirs(home).map((dir) => statSync(dir).ino)).toEqual(inodes);
    expect(readFileSync(record, "utf8")).toBe("{}\n");
  });

  test("Q9: an unsafe existing readiness directory refuses before any write", () => {
    const shimPath = statShim("q9-stat-shim");
    const cases: Array<[string, (home: string) => void, Record<string, string>?]> = [
      // Fresh apply: the state directory does not exist yet, and a mode-0755 readiness directory is already there.
      ["a", (h) => { provision(h); chmodSync(slotDirs(h)[0], 0o755); }],
      ["b", (h) => { mkdirSync(join(rootOf(h), "elsewhere"), { mode: 0o700 }); symlinkSync(join(rootOf(h), "elsewhere"), slotDirs(h)[1]); }],
      ["c", (h) => { writeFileSync(slotDirs(h)[0], "x"); chmodSync(slotDirs(h)[0], 0o600); }],
      ["d", provision, { SHIM_MATCH: "/readiness-staging", SHIM_MODE: "bad" }],
      // One present with a 0755 mode and its sibling absent: the sibling must not be created.
      ["e", (h) => { mkdirSync(slotDirs(h)[0], { mode: 0o755 }); chmodSync(slotDirs(h)[0], 0o755); }],
      // One present on another device than the reviewer root, sibling absent: refused, sibling not created.
      ["f", (h) => { mkdirSync(slotDirs(h)[0], { mode: 0o700 }); chmodSync(slotDirs(h)[0], 0o700); }, { SHIM_MATCH: "/readiness", SHIM_MODE: "bad" }],
      // Device identity unreadable for BOTH directories: two failed stats must never compare equal.
      ["g", provision, { SHIM_MATCH: "readiness", SHIM_MODE: "fail" }],
    ];
    for (const [id, setup, extra] of cases) {
      const home = readyHome(`q9-${id}`);
      setup(home);
      const siblings = slotDirs(home).map(present);
      const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...env(home, shimPath), ...extra } });
      expect(`${id}:${r.code === 0}`).toBe(`${id}:false`);
      nothingWritten(home, siblings);
      if (id === "d" || id === "f" || id === "g") expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home, shimPath) }).code).toBe(0);
    }
  }, 20000);

  test("Q10: rollback and --list-plan never name or remove the readiness directories", () => {
    const home = readyHome("q10");
    provision(home);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    const record = join(slotDirs(home)[0], "ready.json");
    writeFileSync(record, "{}\n");
    chmodSync(record, 0o600);
    const inodes = slotDirs(home).map((dir) => statSync(dir).ino);
    const r = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    expect(slotDirs(home).map((dir) => statSync(dir).ino)).toEqual(inodes);
    expect(readFileSync(record, "utf8")).toBe("{}\n");
    const plan = run(["bash", INSTALL, "--mode", "reviewer", "--list-plan"], { env: env(home) });
    expect(plan.code).toBe(0);
    expect(plan.out).not.toContain("readiness");
  });

  test("IH1: an invalid reviewer plan writes zero bytes: no state directory, lock, readiness directory, plugin, manifest or journal", () => {
    const planted = (home: string) => [join(rootOf(home), "fragments/reviewer-relay-agents.jsonc"), join(rootOf(home), "control/q178-reviewer-manifest-v1.json")];
    for (const index of [0, 1]) {
      const home = readyHome(`ih1-${index}`);
      const dir = planted(home)[index];
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const siblings = slotDirs(home).map(present);
      const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
      expect(`${index}:${r.code === 0}`).toBe(`${index}:false`);
      expect(r.err).toMatch(/not a regular file/);
      expect(present(join(home, ".local/state/opencode-sandbox"))).toBe(false); // no state dir, so no lock or journal
      expect(existsSync(join(rootOf(home), "config/opencode/plugins"))).toBe(false);
      expect(slotDirs(home).map(present)).toEqual(siblings);
      expect(siblings).toEqual([false, false]);
      if (index === 0) nothingWritten(home, siblings);
      else expect(statSync(dir).isDirectory()).toBe(true);
      // Positive control: with the planted directory gone, the same apply succeeds.
      rmSync(dir, { recursive: true });
      expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    }
  });

  test("IH2: source order: validate_plan runs before the lock and the --list-plan exit, again under the lock, before any write", () => {
    const lines = readFileSync(INSTALL, "utf8").split("\n");
    const at = (pred: (line: string) => boolean, from = 0) => lines.findIndex((line, i) => i >= from && pred(line));
    const first = at((l) => l.trim() === "validate_plan");
    const listPlan = at((l) => l === 'if [[ "$LIST_PLAN" == "1" ]]; then');
    const lock = at((l) => l.trim() === "acquire_reviewer_operation_lock || exit 1");
    const second = at((l) => l.trim() === "validate_plan", lock);
    const mkdirProvision = at((l) => l.includes('mkdir -m 0700 -- "$_dest"'));
    const installLoop = at((l) => l.includes('install_file "$_root" "$_src" "$_dest" 0644'));
    for (const i of [first, listPlan, lock, second, mkdirProvision, installLoop]) expect(i).toBeGreaterThan(-1);
    expect(first).toBeLessThan(listPlan);
    expect(listPlan).toBeLessThan(lock);
    expect(lock).toBeLessThan(second);
    expect(second).toBeLessThan(mkdirProvision);
    expect(mkdirProvision).toBeLessThan(installLoop);
  });
});

// ── Q17. S2A-4b-2b-1: readiness-commit namespace, warm-up provisioning and disposal ──────────────────────────────────
// The launcher is the SOLE writer of readiness-commit/, which the installer provisions 0700 on the same filesystem as
// readiness/. This slice adds no publication: it validates the namespace at use, disposes of ONLY its own leftover temps
// and stale binding records under the operation lock, and refuses (never deletes) any foreign entry.
describe("Q17. S2A-4b-2b-1 provisioning, namespace and disposal", () => {
  const rootOf = (home: string) => join(home, ".local/share/opencode-v2-reviewer");
  const dirOf = (home: string) => ({ commit: join(rootOf(home), "readiness-commit"), warmup: join(rootOf(home), "control/warmup") });
  const names = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : []);
  const nonoTouched = (f: Fixture) => join(f.home, "nono-touched");
  const GENERATION = "a".repeat(32);
  const OWN_TEMP = `.ready.json.tmp.${GENERATION}.4242`;
  const BINDING = `${GENERATION}.binding.json`;

  /**
   * One PATH shim that can falsify exactly one `stat` format for paths containing SHIM_MATCH: a uid (owner), a device
   * number, or a failing stat. Everything else defers to the real binary, so a row's refusal is about its own injection.
   */
  const statShim = (name: string) => {
    const dir = join(scratch, name);
    mkdirSync(dir, { recursive: true });
    // SHIM_MATCH is matched against the LEAF name only, so "readiness" never also matches readiness-staging/-commit.
    writeFileSync(join(dir, "stat"), `#!/bin/sh
last=""; for a in "$@"; do last="$a"; done
if [ -n "$SHIM_MATCH" ] && [ "$1" = "-c" ] && [ "\${last##*/}" = "$SHIM_MATCH" ]; then
  case "$2" in
    %u) if [ "$SHIM_UID" = "fail" ]; then exit 1; fi; if [ -n "$SHIM_UID" ]; then echo "$SHIM_UID"; exit 0; fi ;;
    %d) if [ "$SHIM_DEV" = "fail" ]; then exit 1; fi; if [ -n "$SHIM_DEV" ]; then echo "$SHIM_DEV"; exit 0; fi ;;
  esac
fi
exec /usr/bin/stat "$@"
`);
    chmodSync(join(dir, "stat"), 0o755);
    return `${dir}:${stubBin}:${process.env.PATH ?? ""}`;
  };
  const envFor = (home: string) => ({ HOME: home, BROKER_STATE_DIR: join(home, ".local/state/opencode-sandbox") });

  test("Q17a: a missing, symlinked, wrongly-moded or wrongly-owned readiness-commit/ refuses with exit 3 before any spawn", () => {
    const shim = statShim("q17a-stat");
    const swap = (f: Fixture, kind: "symlink" | "file") => {
      const target = join(f.root, "readiness-commit");
      rmSync(target, { recursive: true, force: true });
      if (kind === "symlink") {
        const real = join(f.root, "real-commit");
        mkdirSync(real, { mode: 0o700 });
        chmodSync(real, 0o700);
        symlinkSync(real, target);
      } else {
        writeFileSync(target, "not a directory\n");
        chmodSync(target, 0o600);
      }
    };
    const rows: Array<[string, Parameters<typeof fixture>[1], ((f: Fixture) => void)?, Record<string, string>?]> = [
      ["missing", { noCommit: true }],
      ["symlinked", {}, (f) => swap(f, "symlink")],
      ["not-a-directory", {}, (f) => swap(f, "file")],
      ["wrong-mode", { commitMode: 0o750 }],
      ["wrong-owner", {}, undefined, { SHIM_MATCH: "readiness-commit", SHIM_UID: "4242" }],
      ["elsewhere", {}, (f) => {
        // A commit directory that is NOT directly under the reviewer root.
        const nested = join(f.root, "control/readiness-commit");
        mkdirSync(nested, { mode: 0o700 });
        chmodSync(nested, 0o700);
        rmSync(join(f.root, "readiness-commit"), { recursive: true, force: true });
        symlinkSync(nested, join(f.root, "readiness-commit"));
      }],
    ];
    for (const [label, options, mutate, extra] of rows) {
      const f = fixture(`q17a-${label}`, options);
      mutate?.(f);
      const r = launch(f, { ...(extra === undefined ? {} : { PATH: shim, ...extra }) });
      expect(`${label}:${r.code}`).toBe(`${label}:3`);
      expect(`${label}:${/readiness|filesystem|symlink|directory/.test(r.err)}`).toBe(`${label}:true`);
      expect(`${label}:${existsSync(f.log)}`).toBe(`${label}:false`);
      expect(`${label}:${existsSync(nonoTouched(f))}`).toBe(`${label}:false`);
    }
    // Positive control: the same fixture, unmutated, reaches the serve path and publishes.
    const ok = fixture("q17a-control");
    expectPublished(launch(ok));
    expect(existsSync(ok.log)).toBe(true);
  });

  test("Q17b: readiness-commit/ on a different filesystem from readiness/ refuses (three-way st_dev), never a one-way check", () => {
    const shim = statShim("q17b-stat");
    for (const [label, match] of [["commit-only", "readiness-commit"], ["staging-only", "readiness-staging"], ["reference-only", "readiness"]] as const) {
      const f = fixture(`q17b-${label}`);
      const r = launch(f, { PATH: shim, SHIM_MATCH: match, SHIM_DEV: "999999" });
      expect(`${label}:${r.code}`).toBe(`${label}:3`);
      expect(`${label}:${/different filesystem/.test(r.err)}`).toBe(`${label}:true`);
      expect(`${label}:${existsSync(nonoTouched(f))}`).toBe(`${label}:false`);
    }
    // An unreadable device on the commit directory refuses too: two failed stats must never compare equal.
    const fail = fixture("q17b-fail");
    const r = launch(fail, { PATH: shim, SHIM_MATCH: "readiness-commit", SHIM_DEV: "fail" });
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/device|filesystem/);
    // Positive control: the same shim with no match leaves all three devices equal and the run proceeds.
    expectPublished(launch(fixture("q17b-control"), { PATH: shim }));
  });

  test("Q17c: a FOREIGN entry in readiness-commit/ or control/warmup/ is refused (exit 8) and never deleted", () => {
    const commitRows: Array<[string, Parameters<typeof fixture>[1]]> = [
      ["other-name", { commitEntries: { "notes.txt": "file" } }],
      ["directory", { commitEntries: { inner: "dir" } }],
      ["own-temp-named-directory", { commitEntries: { [OWN_TEMP]: "dir" } }],
      ["symlink", { commitEntries: { dangling: "symlink" } }],
      ["near-miss-temp", { commitEntries: { ".ready.json.tmp.not-a-generation.1": "file" } }],
    ];
    const warmupRows: Array<[string, Parameters<typeof fixture>[1]]> = [
      ["other-name", { warmupEntries: { "other.json": "file" } }],
      ["directory", { warmupEntries: { inner: "dir" } }],
      ["symlink", { warmupEntries: { [`${GENERATION}.binding.json`]: "symlink" } }],
      ["binding-directory", { warmupEntries: { [`${GENERATION}.binding.json`]: "dir" } }],
    ];
    for (const [label, options] of [...commitRows.map((row) => [`commit-${row[0]}`, row[1]] as const), ...warmupRows.map((row) => [`warmup-${row[0]}`, row[1]] as const)]) {
      const f = fixture(`q17c-${label}`, options);
      const before = [names(dirOf(f.home).commit), names(dirOf(f.home).warmup)];
      expect(`${label}:${before[0].length + before[1].length}`).toBe(`${label}:1`); // positive control: the entry exists
      const r = launch(f);
      expect(`${label}:${r.code}`).toBe(`${label}:8`);
      expect(`${label}:${/foreign entry/.test(r.err)}`).toBe(`${label}:true`);
      expect(`${label}:${existsSync(f.log)}`).toBe(`${label}:false`);
      expect(`${label}:${JSON.stringify([names(dirOf(f.home).commit), names(dirOf(f.home).warmup)])}`).toBe(`${label}:${JSON.stringify(before)}`);
    }
  }, 20000);

  test("Q17d: only the launcher's OWN temps and stale binding records are swept; an interrupted run never blocks a fresh one", () => {
    const f = fixture("q17d", { commitEntries: { [OWN_TEMP]: "file", [`.ready.json.tmp.${"b".repeat(32)}.7`]: "file" }, warmupEntries: { [BINDING]: "file" } });
    const dirs = dirOf(f.home);
    const inodes = [dirs.commit, dirs.warmup].map((dir) => statSync(dir).ino);
    expect(names(dirs.commit)).toEqual([`.ready.json.tmp.${"b".repeat(32)}.7`, OWN_TEMP].sort()); // positive control: the residue exists
    expect(names(dirs.warmup)).toEqual([BINDING]);
    // First launch: the residue is cleared under the lock and the run reaches the serve path, then publishes.
    expectPublished(launch(f));
    expect(names(dirs.commit)).toEqual([]);
    // The generation's own binding is written by the driver AFTER the sweep, so the sweep is not a blanket wipe.
    expect(names(dirs.warmup)).toEqual([`${STUB_START}.binding.json`]);
    // The directories themselves are never recreated: the inodes are the installer's.
    expect([dirs.commit, dirs.warmup].map((dir) => statSync(dir).ino)).toEqual(inodes);
    // NB-b: RELAUNCH THE FIRST FIXTURE rather than a fresh one, so the assertion is about THIS tree being clean after a
    // real run: the generation's own binding is swept as a stale record and no foreign entry has appeared.
    expectPublished(launch(f));
    expect(names(dirs.commit)).toEqual([]);
    expect(names(dirs.warmup)).toEqual([`${STUB_START}.binding.json`]);
    expect([dirs.commit, dirs.warmup].map((dir) => statSync(dir).ino)).toEqual(inodes);
  });

  test("Q17e: the launcher NEVER creates control/warmup/; a missing one is an installer refusal", () => {
    const f = fixture("q17e", { noWarmup: true });
    const dirs = dirOf(f.home);
    const r = launch(f);
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/warm-up binding directory/);
    expect(existsSync(dirs.warmup)).toBe(false); // never created by the launcher
    expect(existsSync(f.log)).toBe(false);
    expect(existsSync(nonoTouched(f))).toBe(false);
    // The same for a wrongly-moded one: validated, never repaired.
    const wrong = fixture("q17e-mode", { warmupMode: 0o755 });
    expect(launch(wrong).code).toBe(3);
    expect(statSync(dirOf(wrong.home).warmup).mode & 0o777).toBe(0o755);
    // Structural: the launcher carries no mkdir for it any more, and the conf owns the path.
    const source = readFileSync(LAUNCHER, "utf8");
    expect(source).not.toMatch(/mkdir[^\n]*V2R_WARMUP_DIR/);
    expect(readFileSync(CONF, "utf8")).toMatch(/^V2R_WARMUP_DIR="\$V2R_CONTROL_DIR\/warmup"$/m);
  });

  test("Q17f: the conf names the commit directory, the temp pattern and the record byte cap", () => {
    const conf = readFileSync(CONF, "utf8");
    expect(conf).toMatch(/^V2R_READINESS_COMMIT_DIR="\$V2R_ROOT\/readiness-commit"$/m);
    const cap = /^V2R_READINESS_MAX_BYTES="([0-9]+)"$/m.exec(conf)?.[1];
    expect(cap).toBe("65536");
    // The temp pattern is a fixed NAME the launcher owns: the sweep and the (later) create must agree byte-for-byte.
    expect(conf).toMatch(/^V2R_COMMIT_TEMP_PREFIX="\.ready\.json\.tmp\."$/m);
    expect(conf).toContain("V2R_COMMIT_TEMP_PREFIX");
  });

  test("Q17g: the installer provisions readiness-commit/ and control/warmup/ at 0700, in neither PLAN nor rollback", () => {
    const home = readyHome("q17g");
    const install = () => run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: envFor(home) });
    const dry = run(["bash", INSTALL, "--mode", "reviewer"], { env: envFor(home) });
    for (const dir of [dirOf(home).commit, dirOf(home).warmup]) expect(dry.out).toContain(`would create ${dir} (0700)`);
    expect(existsSync(dirOf(home).commit)).toBe(false); // a dry run creates neither
    expect(install().code).toBe(0);
    const dirs = dirOf(home);
    for (const dir of [dirs.commit, dirs.warmup]) {
      expect(statSync(dir).isDirectory()).toBe(true);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(dir).uid).toBe(process.getuid!());
      expect(statSync(dir).dev).toBe(statSync(join(rootOf(home), "readiness")).dev);
    }
    // Neither directory is a PLAN destination, so rollback (which only reverses journaled plan destinations) cannot remove them.
    const plan = run(["bash", INSTALL, "--mode", "reviewer", "--list-plan"], { env: envFor(home) });
    expect(plan.code).toBe(0);
    expect(plan.out).not.toContain("readiness-commit");
    expect(plan.out).not.toContain("control/warmup");
    const journal = join(home, ".local/state/opencode-sandbox/install-journal-v2.tsv");
    expect(existsSync(journal) ? readFileSync(journal, "utf8") : "").not.toMatch(/readiness-commit|control\/warmup/);
    const inodes = [dirs.commit, dirs.warmup].map((dir) => statSync(dir).ino);
    expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: envFor(home) }).code).toBe(0);
    expect([dirs.commit, dirs.warmup].map((dir) => statSync(dir).ino)).toEqual(inodes);
    for (const dir of [dirs.commit, dirs.warmup]) expect(statSync(dir).mode & 0o777).toBe(0o700); // never chmod'ed
  });

  test("Q17h: the profile NARROWS readiness/ to a read grant and grants readiness-commit/ in no form", () => {
    const profile = JSON.parse(readFileSync(PROFILE, "utf8"));
    const base = "$HOME/.local/share/opencode-v2-reviewer";
    const writable = [...profile.filesystem.allow, ...(profile.filesystem.allow_file ?? [])];
    const everyGrant = [...writable, ...profile.filesystem.read, ...profile.filesystem.read_file];
    expect(writable).not.toContain(`${base}/readiness`); // was an allow grant before this slice
    expect(writable).toContain(`${base}/readiness-staging`); // unchanged: the plugin stages here
    expect(profile.filesystem.read).toContain(`${base}/readiness`);
    // No grant of ANY kind names the launcher-only commit directory, nor a final record file inside readiness/.
    expect(everyGrant.filter((p: string) => p.includes("readiness-commit"))).toEqual([]);
    expect(everyGrant.filter((p: string) => p === `${base}/readiness/ready.json` || p.endsWith("/ready.json"))).toEqual([]);
    expect(profile.filesystem.deny.filter((p: string) => p.includes("readiness-commit"))).toEqual([]);
    // The description states the narrowing rather than the old "two writable readiness directories".
    expect(profile.meta.description).toContain("readiness-commit");
    expect(profile.meta.description).not.toContain("plus the two readiness directories (readiness and readiness-staging),");
    // Positive controls: the same predicates DO flag a widened grant, so the emptiness above is not vacuous.
    const widened = { filesystem: { allow: [...writable, `${base}/readiness`], allow_file: [], read: profile.filesystem.read, read_file: [] } };
    expect([...widened.filesystem.allow].filter((p: string) => p === `${base}/readiness`)).toEqual([`${base}/readiness`]);
    expect([...profile.filesystem.read].filter((p: string) => p.includes("readiness"))).toEqual([`${base}/readiness`]);
  });

  test("Q17j: the warm-up sweep carries ONE pattern, regular-file-only, with no temp arm", () => {
    // The sweep may match ONE shape: a stale generation binding, a REGULAR file. It must not grow a second alternative
    // for the launcher's own pre-publish temp (that shape is refused as foreign; recorded follow-up work), so no Q17i
    // row covers such an arm because no such arm exists.
    const text = readFileSync(LAUNCHER, "utf8");
    const sweep = text.slice(text.indexOf('for entry in "$V2R_WARMUP_DIR"/*'), text.indexOf("clear_launcher_residue()"));
    expect(sweep.length).toBeGreaterThan(0);
    // Exactly ONE match expression, and it is the binding shape verbatim.
    expect([...sweep.matchAll(/=~/g)].length).toBe(1);
    expect(sweep).toContain('"$name" =~ ^[0-9a-f]{32}\\.binding\\.json$ ]]');
    expect(sweep).not.toContain("binding.tmp");
    expect(sweep).toContain('[[ -f "$entry" && ! -L "$entry" ]]');
    // Negative control: the same scan DOES find a launcher temp shape where one legitimately lives (the commit sweep).
    const commitSweep = text.slice(text.indexOf('for entry in "$V2R_READINESS_COMMIT_DIR"/*'), text.indexOf('for entry in "$V2R_WARMUP_DIR"/*'));
    expect([...commitSweep.matchAll(/=~/g)].length).toBe(1);
    expect(commitSweep).toContain('"$name" =~ ^"$V2R_COMMIT_TEMP_PREFIX"[0-9a-f]{32}\\.[1-9][0-9]*$ ]]');
    // A binding-temp-shaped name is therefore FOREIGN: refused and never deleted.
    // The REAL writer's name carries a leading dot (launcher line 132): `.<32hex>.binding.tmp.<pid>`.
    const f = fixture("q17j-temp-name", { warmupEntries: { [`.${GENERATION}.binding.tmp.4242`]: "file" } });
    const before = names(dirOf(f.home).warmup);
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toMatch(/foreign entry/);
    expect(names(dirOf(f.home).warmup)).toEqual(before);
    expect(existsSync(join(dirOf(f.home).warmup, `.${GENERATION}.binding.tmp.4242`))).toBe(true);
  });

  // R2-1: an exported BASHOPTS=nocasematch must not make the case-sensitive residue matchers match UPPERCASE hex.
  test("Q17m: an inherited nocasematch never makes UPPERCASE-hex residue sweepable", () => {
    const upper = `${"A".repeat(32)}.binding.json`;
    const f = fixture("q17m", { warmupEntries: { [upper]: "file" } });
    const path = join(dirOf(f.home).warmup, upper);
    const bytes = readFileSync(path);
    const r = launch(f, { BASHOPTS: "nocasematch" });
    expect(r.code).toBe(8);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  test("Q17k: a SYMLINK carrying an own-temp or binding NAME is foreign: refused, never followed and never deleted", () => {
    // The name matches the launcher's own pattern, the TYPE does not: a symlink is never swept. Each row points at a
    // REAL file, so a sweep that followed the link would destroy visible bytes.
    const rows: Array<[string, "commit" | "warmup", string]> = [
      ["commit-own-temp-name", "commit", OWN_TEMP],
      ["warmup-binding-name", "warmup", BINDING],
    ];
    for (const [label, which, name] of rows) {
      const f = fixture(`q17k-${label}`);
      const dir = dirOf(f.home)[which];
      const target = join(f.home, `q17k-target-${label}`);
      writeFileSync(target, "target bytes\n");
      chmodSync(target, 0o600);
      symlinkSync(target, join(dir, name));
      const before = names(dir);
      const linkBefore = lstatSync(join(dir, name));
      const r = launch(f);
      expect(`${label}:${r.code}`).toBe(`${label}:8`);
      expect(`${label}:${/foreign entry/.test(r.err)}`).toBe(`${label}:true`);
      expect(`${label}:${existsSync(f.log)}`).toBe(`${label}:false`);
      expect(`${label}:${JSON.stringify(names(dir))}`).toBe(`${label}:${JSON.stringify(before)}`);
      expect(`${label}:${lstatSync(join(dir, name)).isSymbolicLink()}`).toBe(`${label}:true`);
      expect(`${label}:${lstatSync(join(dir, name)).ino}`).toBe(`${label}:${linkBefore.ino}`);
      expect(`${label}:${readFileSync(target, "utf8")}`).toBe(`${label}:target bytes\n`);
    }
  });

  test("Q17l: the installer compares devices over the THREE readiness directories only; control/warmup/ keeps its own checks", () => {
    const shim = statShim("q17l-stat");
    const provisionAll = (home: string) => {
      // PART A: every directory this helper creates states its own mode, so neither umask decides the fixture.
      mkdirSync(join(rootOf(home), "control"), { recursive: true, mode: 0o700 });
      chmodSync(join(rootOf(home), "control"), 0o700);
      for (const dir of [join(rootOf(home), "readiness"), join(rootOf(home), "readiness-staging"), join(rootOf(home), "readiness-commit"), join(rootOf(home), "control/warmup")]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
      }
    };
    // "Before any write": no plugin, no manifest, no state directory (so no lock and no journal).
    const wroteNothing = (home: string) => {
      expect(existsSync(join(rootOf(home), "config/opencode/plugins"))).toBe(false);
      expect(existsSync(join(rootOf(home), "control/q178-reviewer-manifest-v1.json"))).toBe(false);
      expect(existsSync(join(home, ".local/state/opencode-sandbox"))).toBe(false);
    };
    const install = (home: string, extra: Record<string, string>) => run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: { ...envFor(home), ...extra } });
    // (a) readiness-commit/ on another device refuses BEFORE any write.
    const mismatch = readyHome("q17l-commit");
    provisionAll(mismatch);
    const refused = install(mismatch, { PATH: shim, SHIM_MATCH: "readiness-commit", SHIM_DEV: "999999" });
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/different filesystems/);
    wroteNothing(mismatch);
    // (b) control/warmup/ on another device is ACCEPTED: it is never part of the publication rename, so its device is no
    // evidence about it. The narrowing is only meaningful because the other three are still compared.
    const warmup = readyHome("q17l-warmup");
    provisionAll(warmup);
    const accepted = install(warmup, { PATH: shim, SHIM_MATCH: "warmup", SHIM_DEV: "999999" });
    expect(`${accepted.code}:${accepted.err}`).toBe("0:");
    const dirs = dirOf(warmup);
    for (const dir of [dirs.commit, dirs.warmup]) {
      expect(statSync(dir).isDirectory()).toBe(true);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(dir).uid).toBe(process.getuid!());
    }
    // ...and every NON-device check on control/warmup/ still fires: mode, owner and real-directory.
    const rows: Array<[string, (home: string) => void, Record<string, string>]> = [
      ["mode", (home) => chmodSync(dirOf(home).warmup, 0o750), {}],
      ["owner", () => {}, { PATH: shim, SHIM_MATCH: "warmup", SHIM_UID: "4242" }],
      ["symlinked", (home) => {
        const warmupDir = dirOf(home).warmup;
        rmSync(warmupDir, { recursive: true, force: true });
        mkdirSync(join(rootOf(home), "real-warmup"), { mode: 0o700 });
        chmodSync(join(rootOf(home), "real-warmup"), 0o700);
        symlinkSync(join(rootOf(home), "real-warmup"), warmupDir);
      }, {}],
    ];
    for (const [label, prepare, extra] of rows) {
      const home = readyHome(`q17l-${label}`);
      provisionAll(home);
      prepare(home);
      const r = install(home, extra);
      expect(`${label}:${r.code === 0}`).toBe(`${label}:false`);
      expect(`${label}:${/not a directory|not owned by you|must be mode 0700|symlink/.test(r.err)}`).toBe(`${label}:true`);
      wroteNothing(home);
    }
  });
});

// ── R. S2A-4: warm-up and staged readiness helpers (pure, UNWIRED) ──────────────────────────────────────────────────
// S2A-4a scope: the leaf's new pure helpers only. Nothing here wires the plugin entry, the launcher driver or the
// readiness publication, and every constant below is synthetic (no secret, no real start ID, no real digest).

describe("R. S2A-4 warm-up and readiness helpers", () => {
  const START = "a".repeat(32);
  const MANIFEST = "b".repeat(64);
  const CONFIG = "c".repeat(64);
  const REVIEWER_AGENT = "asi-review-risk";
  const GENERATION = { startID: START, manifestSha256: MANIFEST, opencodeVersion: "2.3.2" };

  const binding = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    schemaVersion: 1, startID: START, manifestSha256: MANIFEST, sessionID: "ses_warmup-1", ...over,
  });
  /** One of the six measured identities, as the manifest binds it. */
  const measured = (agent: string): { providerID: string; id: string; variant: string } => {
    const [providerID, id] = FRAGMENT_AGENTS[agent]!.model.split("/");
    return { providerID: providerID!, id: id!, variant: FRAGMENT_AGENTS[agent]!.variant! };
  };
  /** One COMPLETE agent entry: the fragment's measured identity plus the declarative prompt digest. */
  const entry = (agent: string): Record<string, unknown> => ({ ...measured(agent), promptSha256: MANIFEST });
  /**
   * The MEASURED contract the installer and launcher bind: the two pinned plugin paths, all six reviewer IDs and the
   * seven disabled built-ins. Every fixture below is judged against THIS, so an incomplete inventory can never pass.
   */
  const CONTRACT = {
    plugins: ["reviewer-server-isolation.ts", "lib/reviewer-isolation-policy.ts"],
    agents: [
      "asi-review-readability", "asi-review-refuter", "asi-review-reliability",
      "asi-review-resilience", "asi-review-risk", "asi-review-validator",
    ],
    deniedBuiltins: PINNED_BUILTINS.slice().sort(),
  };
  /** All six measured agent entries: the complete inventory the contract requires. */
  const measuredAgents = (): Record<string, unknown> => {
    const agents: Record<string, unknown> = {};
    for (const agent of CONTRACT.agents) agents[agent] = entry(agent);
    return agents;
  };
  /** The same complete map with ONE agent's entry replaced, so a row's mutation is the only difference. */
  const agentsWith = (agent: string, over: Record<string, unknown>): Record<string, unknown> => ({
    ...measuredAgents(), [agent]: { ...entry(agent), ...over },
  });
  /** A COMPLETE v1 record; every negative below mutates exactly ONE thing away from here. */
  const readiness = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    schemaVersion: 1, ...GENERATION, configSha256: CONFIG,
    plugins: { "reviewer-server-isolation.ts": MANIFEST, "lib/reviewer-isolation-policy.ts": CONFIG },
    agents: measuredAgents(),
    deniedBuiltins: CONTRACT.deniedBuiltins,
    ...over,
  });

  test("R1: pins the marker literal, and parses a complete binding record (positive control)", async () => {
    const leaf = await loadLeaf();
    expect(leaf.WARMUP_MARKER).toBe("q178-reviewer-warm-up/v1");
    expect(leaf.parseWarmupBindingRecord(JSON.stringify(binding()))).toEqual({
      schemaVersion: 1, startID: START, manifestSha256: MANIFEST, sessionID: "ses_warmup-1",
    });
    // A 64-character session id is the longest accepted width.
    expect(typeof leaf.parseWarmupBindingRecord(JSON.stringify(binding({ sessionID: "S".repeat(64) })))).not.toBe("string");
  });

  test("R3: every malformed binding record is a refusal string, never a throw", async () => {
    const leaf = await loadLeaf();
    const rows: Array<[string, unknown]> = [
      ["upper-case startID hex", JSON.stringify(binding({ startID: START.toUpperCase() }))],
      ["a 31-character startID", JSON.stringify(binding({ startID: "a".repeat(31) }))],
      ["a 33-character startID", JSON.stringify(binding({ startID: "a".repeat(33) }))],
      ["a 63-character manifest digest", JSON.stringify(binding({ manifestSha256: "b".repeat(63) }))],
      ["upper-case manifest hex", JSON.stringify(binding({ manifestSha256: MANIFEST.toUpperCase() }))],
      ["an empty sessionID", JSON.stringify(binding({ sessionID: "" }))],
      ["a 65-character sessionID", JSON.stringify(binding({ sessionID: "S".repeat(65) }))],
      ["a sessionID with a space", JSON.stringify(binding({ sessionID: "ses warmup" }))],
      ["a sessionID with a dot", JSON.stringify(binding({ sessionID: "ses.warmup" }))],
      ["a fifth key", JSON.stringify({ ...binding(), extra: "x" })],
      ["a duplicate key", `{"schemaVersion":1,"startID":"${START}","startID":"${START}","manifestSha256":"${MANIFEST}","sessionID":"ses_warmup-1"}`],
      ["schemaVersion 2", JSON.stringify(binding({ schemaVersion: 2 }))],
      ["a stringly schemaVersion", JSON.stringify(binding({ schemaVersion: "1" }))],
      ["a numeric startID", JSON.stringify(binding({ startID: 7 }))],
      ["a non-object root", "[]"],
      ["a null root", "null"],
      ["truncated JSON", JSON.stringify(binding()).slice(0, 24)],
      ["no bytes", ""],
      ["not JSON", "not json"],
      ["no bytes argument at all", undefined],
      ["an already-parsed object", binding()],
    ];
    for (const [label, bytes] of rows) expect(`${label}:${typeof leaf.parseWarmupBindingRecord(bytes)}`).toBe(`${label}:string`);
  });

  test("R4: builds and validates a COMPLETE staged record against the measured contract (positive control)", async () => {
    const leaf = await loadLeaf();
    const complete = readiness();
    const built = leaf.buildReadinessRecord(
      GENERATION,
      { configSha256: CONFIG, plugins: complete.plugins, agents: complete.agents, deniedBuiltins: CONTRACT.deniedBuiltins },
      CONTRACT,
    );
    expect(typeof built).not.toBe("string");
    expect(JSON.parse(JSON.stringify(built))).toEqual(JSON.parse(JSON.stringify(complete)));
    // The validator accepts the typed record AND its serialized bytes.
    expect(leaf.validateReadinessRecord(built, CONTRACT)).toEqual(built);
    expect(leaf.validateReadinessRecord(JSON.stringify(built), CONTRACT)).toEqual(built);
    // Rebuilt maps are null-prototype, so no supplied key can reach an object prototype.
    expect(Object.getPrototypeOf(built.plugins)).toBeNull();
    expect(Object.getPrototypeOf(built.agents)).toBeNull();
    // Membership is what the contract fixes, not order: a permuted but complete inventory is the same set.
    const permuted = readiness({
      plugins: { "lib/reviewer-isolation-policy.ts": CONFIG, "reviewer-server-isolation.ts": MANIFEST },
      deniedBuiltins: CONTRACT.deniedBuiltins.slice().reverse(),
    });
    expect(typeof leaf.validateReadinessRecord(permuted, CONTRACT)).not.toBe("string");
    // The builder validates through the SAME contract path, so it cannot emit what the validator would refuse.
    expect(typeof leaf.buildReadinessRecord(GENERATION, { ...complete, plugins: { "reviewer-server-isolation.ts": MANIFEST } }, CONTRACT)).toBe("string");
    // The three generation fields come from the CALLER's arguments, never from the ambient environment.
    const other = leaf.buildReadinessRecord(
      { startID: "1".repeat(32), manifestSha256: "2".repeat(64), opencodeVersion: "9.9.9-caller" },
      { configSha256: CONFIG, plugins: complete.plugins, agents: complete.agents, deniedBuiltins: CONTRACT.deniedBuiltins },
      CONTRACT,
    );
    expect(other.startID).toBe("1".repeat(32));
    expect(other.manifestSha256).toBe("2".repeat(64));
    expect(other.opencodeVersion).toBe("9.9.9-caller");
  });

  test("R5: every malformed staged readiness record is a refusal string for its OWN reason", async () => {
    const leaf = await loadLeaf();
    const rows: Array<[string, unknown, RegExp]> = [
      ["schemaVersion 2", readiness({ schemaVersion: 2 }), /not schema version 1/],
      ["an upper-case startID", readiness({ startID: START.toUpperCase() }), /start ID is not 32 lowercase hex/],
      ["a 32-character manifest digest", readiness({ manifestSha256: "b".repeat(32) }), /manifest digest is not 64 lowercase hex/],
      ["a non-hex config digest", readiness({ configSha256: "z".repeat(64) }), /config digest is not 64 lowercase hex/],
      ["an empty opencodeVersion", readiness({ opencodeVersion: "" }), /OpenCode version is empty/],
      ["a numeric opencodeVersion", readiness({ opencodeVersion: 2.3 }), /OpenCode version is empty/],
      ["an extra top-level key", { ...readiness(), extra: 1 }, /exact v1 key set/],
      ["a missing field", (() => { const record = readiness(); delete record.deniedBuiltins; return record; })(), /exact v1 key set/],
      ["plugins as an array", readiness({ plugins: [] }), /plugin map is not an object/],
      ["plugins as a string", readiness({ plugins: "reviewer-server-isolation.ts" }), /plugin map is not an object/],
      ["an incomplete plugin map", readiness({ plugins: { "reviewer-server-isolation.ts": MANIFEST } }), /plugin set is not the measured exact set/],
      ["a plugin digest that is not 64 hex", readiness({ plugins: { "reviewer-server-isolation.ts": "abc" } }), /plugin digest is not 64 lowercase hex/],
      ["an agent entry without a variant key", readiness({ agents: (() => { const a = measuredAgents(); const row = entry(REVIEWER_AGENT); delete row.variant; a[REVIEWER_AGENT] = row; return a; })() }), /agent entry is not the exact v1 set/],
      ["an agent entry with an empty variant", readiness({ agents: agentsWith(REVIEWER_AGENT, { variant: "" }) }), /variant is neither null nor a nonempty string/],
      ["an agent entry with a numeric variant", readiness({ agents: agentsWith(REVIEWER_AGENT, { variant: 7 }) }), /variant is neither null nor a nonempty string/],
      ["an agent entry with an extra key", readiness({ agents: agentsWith(REVIEWER_AGENT, { extra: 1 }) }), /agent entry is not the exact v1 set/],
      ["an agent entry with a short prompt digest", readiness({ agents: agentsWith(REVIEWER_AGENT, { promptSha256: "abc" }) }), /prompt digest is not 64 lowercase hex/],
      ["an agent entry with an empty id", readiness({ agents: agentsWith(REVIEWER_AGENT, { id: "" }) }), /model id is empty/],
      ["an unknown agent key", readiness({ agents: { ...measuredAgents(), "asi-review-unknown": entry(REVIEWER_AGENT) } }), /agent key is not a reviewer identity/],
      ["deniedBuiltins with a duplicate", readiness({ deniedBuiltins: [...CONTRACT.deniedBuiltins, "build"] }), /built-in set carries a duplicate/],
      ["deniedBuiltins with an empty entry", readiness({ deniedBuiltins: [...CONTRACT.deniedBuiltins, ""] }), /built-in name is empty/],
      ["deniedBuiltins as a string", readiness({ deniedBuiltins: "build" }), /built-in set is not an array/],
      ["a non-object root", "[]", /not a JSON object/],
      ["truncated bytes", JSON.stringify(readiness()).slice(0, 40), /not valid JSON/],
      [
        "a duplicate top-level key in the bytes",
        `{"schemaVersion":1,"startID":"${START}","manifestSha256":"${MANIFEST}","opencodeVersion":"2.3.2","opencodeVersion":"9.9.9","configSha256":"${CONFIG}","plugins":{"reviewer-server-isolation.ts":"${MANIFEST}","lib/reviewer-isolation-policy.ts":"${CONFIG}"},"agents":{},"deniedBuiltins":${JSON.stringify(CONTRACT.deniedBuiltins)}}`,
        /carries a duplicate key/,
      ],
    ];
    for (const [label, value, cause] of rows) {
      const result = leaf.validateReadinessRecord(value, CONTRACT);
      expect(`${label}:${typeof result}`).toBe(`${label}:string`);
      expect(`${label}:${cause.test(result as string)}`).toBe(`${label}:true`);
    }
    // Positive control: the unmodified record is accepted, so each refusal is about its own mutation only.
    expect(typeof leaf.validateReadinessRecord(readiness(), CONTRACT)).not.toBe("string");
  });

  test("R6: a plugin key must be an exact relative path (no absolute, no '..' or '.' segment)", async () => {
    const leaf = await loadLeaf();
    // The COMPLETE path set is kept, with one measured path replaced by the tested spelling, so the PATH check is the
    // only thing that can refuse: a shortened map would refuse for its inventory instead.
    const record = (path: string) => readiness({ plugins: { [path]: MANIFEST, "lib/reviewer-isolation-policy.ts": CONFIG } });
    for (const path of ["../escape.ts", "/etc/passwd", "lib/../escape.ts", "./reviewer-server-isolation.ts", "lib//leaf.ts", ""]) {
      const label = JSON.stringify(path);
      const result = leaf.validateReadinessRecord(record(path), CONTRACT);
      expect(`${label}:${typeof result}`).toBe(`${label}:string`);
      expect(`${label}:${/not an exact relative path/.test(result as string)}`).toBe(`${label}:true`);
      // ...and the builder refuses the same path instead of serializing it.
      const built = leaf.buildReadinessRecord(GENERATION, { configSha256: CONFIG, plugins: { [path]: MANIFEST, "lib/reviewer-isolation-policy.ts": CONFIG }, agents: measuredAgents(), deniedBuiltins: CONTRACT.deniedBuiltins }, CONTRACT);
      expect(`${label}:${typeof built}`).toBe(`${label}:string`);
    }
    // Positive control: a name that merely CONTAINS dots is a legal relative path, so a contract naming it accepts it.
    const dotted = { ...CONTRACT, plugins: ["reviewer-server-isolation.ts", "a.b.ts"] };
    const ok = readiness({ plugins: { "reviewer-server-isolation.ts": MANIFEST, "a.b.ts": CONFIG } });
    expect(typeof leaf.validateReadinessRecord(ok, dotted)).not.toBe("string");
    expect(typeof leaf.validateReadinessRecord(ok, CONTRACT)).toBe("string"); // control: that key is not measured
  });

  test("R7: an agent's ABSENT variant is null, distinct from the refused empty string", async () => {
    const leaf = await loadLeaf();
    const accepted = leaf.validateReadinessRecord(readiness({ agents: agentsWith(REVIEWER_AGENT, { variant: null }) }), CONTRACT);
    expect(typeof accepted).not.toBe("string");
    expect(accepted.agents[REVIEWER_AGENT].variant).toBeNull();
    // Every OTHER agent keeps a real variant, so the null is scoped to the one row that declares it.
    expect(accepted.agents["asi-review-validator"].variant).toBe("max");
    // Empty is not a variant, and a missing key is not absence either: absence has exactly ONE encoding.
    expect(typeof leaf.validateReadinessRecord(readiness({ agents: agentsWith(REVIEWER_AGENT, { variant: "" }) }), CONTRACT)).toBe("string");
    const missing = entry(REVIEWER_AGENT);
    delete missing.variant;
    expect(typeof leaf.validateReadinessRecord(readiness({ agents: { ...measuredAgents(), [REVIEWER_AGENT]: missing } }), CONTRACT)).toBe("string");
  });

  test("R8: refuses a record past the 64 KiB cap, measured in BYTES not UTF-16 units", async () => {
    const leaf = await loadLeaf();
    // The refused-for-SIZE rows keep the complete plugin and agent inventories: their size is the only reason left.
    const big = Array.from({ length: 2100 }, (_, i) => `builtin-${i}-${"x".repeat(32)}`);
    expect(Buffer.byteLength(JSON.stringify(readiness({ deniedBuiltins: big })))).toBeGreaterThan(65536);
    const over = leaf.validateReadinessRecord(readiness({ deniedBuiltins: big }), CONTRACT);
    expect(typeof over).toBe("string");
    expect(over).toContain("exceeds 64 KiB");
    const builtBig = leaf.buildReadinessRecord(GENERATION, { configSha256: CONFIG, plugins: readiness().plugins, agents: measuredAgents(), deniedBuiltins: big }, CONTRACT);
    expect(typeof builtBig).toBe("string");
    expect(builtBig).toContain("exceeds 64 KiB");
    // The window where code units fit but UTF-8 bytes do not: two-byte characters only.
    const wide = Array.from({ length: 1400 }, (_, i) => `b-${i}-${"é".repeat(24)}`);
    const serialized = JSON.stringify(readiness({ deniedBuiltins: wide }));
    expect(serialized.length).toBeLessThanOrEqual(65536);
    expect(Buffer.byteLength(serialized)).toBeGreaterThan(65536);
    expect(leaf.validateReadinessRecord(readiness({ deniedBuiltins: wide }), CONTRACT)).toContain("exceeds 64 KiB");
    // Positive control: the same shape well under the cap reaches the INVENTORY check instead of the size refusal.
    const small = Array.from({ length: 1200 }, (_, i) => `builtin-${i}-${"x".repeat(32)}`);
    expect(Buffer.byteLength(JSON.stringify(readiness({ deniedBuiltins: small })))).toBeLessThanOrEqual(65536);
    const under = leaf.validateReadinessRecord(readiness({ deniedBuiltins: small }), CONTRACT);
    expect(under).toContain("built-in set is not the measured exact set");
    expect(under).not.toContain("64 KiB");
  });

  /**
   * S2A-4a fix-1 BLOCKER 1: the closed v1 inventory is the MEASURED contract. Every missing member, every extra member
   * and every empty inventory is refused, and the refusal names the inventory it is about — so no row can pass for an
   * unrelated reason. Reserved map keys are refusals, never silently dropped by an ordinary-object rebuild.
   */
  test("R10: the validator requires EXACT set equality with the measured contract for all three inventories", async () => {
    const leaf = await loadLeaf();
    const plugins = readiness().plugins as Record<string, string>;
    const PLUGINS = JSON.stringify(plugins);
    const AGENTS = JSON.stringify(measuredAgents());
    const BUILTINS = JSON.stringify(CONTRACT.deniedBuiltins);
    /** Complete raw v1 bytes with one inventory replaced, so an inventory is the only thing a row changes. */
    const raw = (fragments: { plugins?: string; agents?: string; builtins?: string }) =>
      `{"schemaVersion":1,"startID":"${START}","manifestSha256":"${MANIFEST}","opencodeVersion":"2.3.2","configSha256":"${CONFIG}","plugins":${fragments.plugins ?? PLUGINS},"agents":${fragments.agents ?? AGENTS},"deniedBuiltins":${fragments.builtins ?? BUILTINS}}`;
    const rows: Array<[string, unknown, RegExp, unknown?]> = [
      ["a missing measured plugin", readiness({ plugins: { "reviewer-server-isolation.ts": MANIFEST } }), /plugin set is not the measured exact set/],
      ["an extra unmeasured plugin", raw({ plugins: `{"reviewer-server-isolation.ts":"${MANIFEST}","lib/reviewer-isolation-policy.ts":"${CONFIG}","extra.ts":"${MANIFEST}"}` }), /plugin set is not the measured exact set/],
      ["an empty plugin map", readiness({ plugins: {} }), /plugin set is not the measured exact set/],
      ["a missing measured agent", readiness({ agents: (() => { const a = measuredAgents(); delete a["asi-review-validator"]; return a; })() }), /agent set is not the measured exact set/],
      ["an extra unmeasured agent row", readiness({ agents: { ...measuredAgents(), "asi-review-extra": entry(REVIEWER_AGENT) } }), /agent key is not a reviewer identity/],
      ["an empty agent map", readiness({ agents: {} }), /agent set is not the measured exact set/],
      ["a missing measured built-in", readiness({ deniedBuiltins: CONTRACT.deniedBuiltins.slice(1) }), /built-in set is not the measured exact set/],
      ["an extra unmeasured built-in", readiness({ deniedBuiltins: [...CONTRACT.deniedBuiltins, "tool"] }), /built-in set is not the measured exact set/],
      ["an empty denied set", readiness({ deniedBuiltins: [] }), /built-in set is not the measured exact set/],
      // Prototype-reserved keys are REFUSED at each map position: an ordinary object rebuild would drop or rewrite them.
      ["a __proto__ plugin key", raw({ plugins: `{"reviewer-server-isolation.ts":"${MANIFEST}","lib/reviewer-isolation-policy.ts":"${CONFIG}","__proto__":"${MANIFEST}"}` }), /reserved map key/],
      ["a constructor agent key", raw({ agents: `{"${REVIEWER_AGENT}":${JSON.stringify(entry(REVIEWER_AGENT))},"constructor":${JSON.stringify(entry("asi-review-validator"))}}` }), /reserved map key/],
      ["a prototype built-in name", raw({ builtins: JSON.stringify([...CONTRACT.deniedBuiltins, "prototype"]) }), /reserved map key/],
      // A malformed CONTRACT is a refusal in its own right, never an empty allowlist that blesses an empty record.
      ["an empty contract", readiness(), /the measured readiness contract plugins set is empty/, { plugins: [], agents: [], deniedBuiltins: [] }],
    ];
    for (const [label, value, cause, contract] of rows) {
      const result = leaf.validateReadinessRecord(value, (contract ?? CONTRACT) as any);
      expect(`${label}:${typeof result}`).toBe(`${label}:string`);
      expect(`${label}:${cause.test(result as string)}`).toBe(`${label}:true`);
    }
    // Positive control: the complete inventory is accepted, and so is a contract whose MEMBERS are the same set in a
    // different order (order carries no meaning; membership is exact).
    expect(typeof leaf.validateReadinessRecord(readiness(), CONTRACT)).not.toBe("string");
    const reordered = {
      plugins: CONTRACT.plugins.slice().reverse(),
      agents: CONTRACT.agents.slice().reverse(),
      deniedBuiltins: CONTRACT.deniedBuiltins.slice().reverse(),
    };
    expect(typeof leaf.validateReadinessRecord(readiness(), reordered)).not.toBe("string");
    // The builder takes the SAME contract, so it cannot emit a record the validator would refuse.
    const incomplete = leaf.buildReadinessRecord(
      GENERATION,
      { configSha256: CONFIG, plugins: plugins, agents: { [REVIEWER_AGENT]: entry(REVIEWER_AGENT) }, deniedBuiltins: CONTRACT.deniedBuiltins },
      CONTRACT,
    );
    expect(typeof incomplete).toBe("string");
    expect(incomplete).toContain("agent set is not the measured exact set");
  });

  /**
   * S2A-4a fix-1 BLOCKER 2: v1 keys are CANONICAL spellings, because only our launcher and plugin write these records.
   * A key carrying a backslash escape is refused at ANY depth, which makes the duplicate comparison exact at every depth
   * (raw spelling == decoded name). Escapes inside string VALUES stay legal.
   */
  test("R11: escaped keys are refused at every depth; duplicates are detected at every depth; value escapes pass", async () => {
    const leaf = await loadLeaf();
    const PLUGINS = JSON.stringify(readiness().plugins);
    const AGENTS = JSON.stringify(measuredAgents());
    const BUILTINS = JSON.stringify(CONTRACT.deniedBuiltins);
    const ENTRY = JSON.stringify(entry(REVIEWER_AGENT));
    /** Complete raw v1 bytes with one fragment replaced, so every row differs from the accepted bytes in one place only. */
    const raw = (fragments: { schema?: string; plugins?: string; agents?: string; builtins?: string; version?: string } = {}) =>
      `{${fragments.schema ?? '"schemaVersion"'}:1,"startID":"${START}","manifestSha256":"${MANIFEST}","opencodeVersion":${fragments.version ?? '"2.3.2"'},"configSha256":"${CONFIG}","plugins":${fragments.plugins ?? PLUGINS},"agents":${fragments.agents ?? AGENTS},"deniedBuiltins":${fragments.builtins ?? BUILTINS}}`;
    const rows: Array<[string, string, RegExp]> = [
      // ESCAPED KEYS at each depth: top level, plugin map, agent map, inside an agent entry.
      ["an escaped TOP-LEVEL key", raw({ schema: '"schema\\u0056ersion"' }), /key with a backslash escape/],
      ["an escaped NESTED plugin key", raw({ plugins: `{"reviewer-server-isolation.ts":"${MANIFEST}","lib/reviewer-isolation-policy\\u002ets":"${CONFIG}"}` }), /key with a backslash escape/],
      ["an escaped NESTED agent key", raw({ agents: `{"asi-review-r\\u0069sk":${ENTRY},"asi-review-resilience":${JSON.stringify(entry("asi-review-resilience"))}}` }), /key with a backslash escape/],
      ["an escaped key INSIDE an agent entry", raw({ agents: `{"${REVIEWER_AGENT}":{"pro\\u0076iderID":"openai","id":"gpt-5.6-sol","variant":"high","promptSha256":"${MANIFEST}"}}` }), /key with a backslash escape/],
      // DUPLICATES at each depth: top level (already covered in R5), plugin map, agent map, agent entry.
      ["a duplicate key in the plugin map", raw({ plugins: `{"reviewer-server-isolation.ts":"${MANIFEST}","reviewer-server-isolation.ts":"${MANIFEST}","lib/reviewer-isolation-policy.ts":"${CONFIG}"}` }), /carries a duplicate key/],
      ["a duplicate key in the agent map", raw({ agents: `{"${REVIEWER_AGENT}":${ENTRY},"${REVIEWER_AGENT}":${ENTRY}}` }), /carries a duplicate key/],
      ["a duplicate key inside an agent entry", raw({ agents: `{"${REVIEWER_AGENT}":{"providerID":"openai","providerID":"openai","id":"gpt-5.6-sol","variant":"high","promptSha256":"${MANIFEST}"}}` }), /carries a duplicate key/],
      // A name that COLLIDES only after decoding: with canonical spelling required, the escaped twin is refused outright.
      ["a nested escape that collides with a plain twin", raw({ plugins: `{"reviewer-server-isolation.ts":"${MANIFEST}","lib/reviewer-isolation-policy.ts":"${CONFIG}","lib/reviewer-isolation-policy\\u002ets":"${CONFIG}"}` }), /key with a backslash escape/],
      // ARRAYS OF OBJECTS: the scan walks them too, so an escaped or repeated key inside an array element is caught as well.
      ["an escaped key inside an OBJECT IN AN ARRAY", raw({ builtins: `[{"${CONTRACT.deniedBuiltins[0]}\\u0031":1}]` }), /key with a backslash escape/],
      ["a duplicate key inside an OBJECT IN AN ARRAY", raw({ builtins: `[{"a":1,"a":2}]` }), /carries a duplicate key/],
    ];
    for (const [label, text, cause] of rows) {
      const result = leaf.validateReadinessRecord(text, CONTRACT);
      expect(`${label}:${typeof result}`).toBe(`${label}:string`);
      expect(`${label}:${cause.test(result as string)}`).toBe(`${label}:true`);
    }
    // Positive control 1: the plain complete bytes are accepted, so each refusal above is about its own injection.
    expect(typeof leaf.validateReadinessRecord(raw(), CONTRACT)).not.toBe("string");
    // Positive control 2: a legal escape inside a string VALUE (newline and quote in the version) still passes, because
    // the canonical-spelling rule is about KEYS only and never refuses an ordinary value.
    const valueEscapes = raw({ version: JSON.stringify('v2.3.2\n"release"') });
    expect(valueEscapes).toContain("\\n");
    expect(valueEscapes).toContain('\\"');
    expect(typeof leaf.validateReadinessRecord(valueEscapes, CONTRACT)).not.toBe("string");
  });

  test("R9: the warm-up identity predicate matches ONLY the configured agent and ITS measured binding", async () => {
    const leaf = await loadLeaf();
    const configured = { agent: REVIEWER_AGENT, binding: { ...measured(REVIEWER_AGENT), promptSha256: MANIFEST } };    const eventFor = (agent: string, model: unknown) => contextEvent({ agent, model });
    expect(leaf.matchesWarmupIdentity(eventFor(REVIEWER_AGENT, measured(REVIEWER_AGENT)), configured)).toBe(true);
    // R9 fix-1: the `provider/model:variant` suffix rendering of the SAME identity also matches, because the parser
    // normalizes the `:variant` suffix carried inside the id into the variant (the warm-up adapter relies on that).
    const suffixModel = `${measured(REVIEWER_AGENT).id}:${measured(REVIEWER_AGENT).variant}`;
    expect(leaf.matchesWarmupIdentity(eventFor(REVIEWER_AGENT, { providerID: measured(REVIEWER_AGENT).providerID, id: suffixModel }), configured)).toBe(true);
    // Positive control for the normalization: a suffix with a DIFFERENT variant is a mismatch, so the suffix is read.
    expect(leaf.matchesWarmupIdentity(eventFor(REVIEWER_AGENT, { providerID: measured(REVIEWER_AGENT).providerID, id: `${measured(REVIEWER_AGENT).id}:other` }), configured)).toBe(false);
    // ...and an OMITTED event variant matches a NULL expected variant (absence is one value, not a wildcard).
    const nullConfigured = { agent: REVIEWER_AGENT, binding: { ...measured(REVIEWER_AGENT), variant: null, promptSha256: MANIFEST } };
    const { providerID: nullProvider, id: nullId } = measured(REVIEWER_AGENT);
    expect(leaf.matchesWarmupIdentity(eventFor(REVIEWER_AGENT, { providerID: nullProvider, id: nullId }), nullConfigured)).toBe(true);
    // ...while an omitted variant does NOT match a nonempty expected one, and a nonempty one does not match null.
    expect(leaf.matchesWarmupIdentity(eventFor(REVIEWER_AGENT, { providerID: nullProvider, id: nullId }), configured)).toBe(false);
    expect(leaf.matchesWarmupIdentity(eventFor(REVIEWER_AGENT, measured(REVIEWER_AGENT)), nullConfigured)).toBe(false);
    // Each identity component differs in turn: provider, model id, another variant, an ABSENT variant, an empty one.
    const { providerID, id, variant } = measured(REVIEWER_AGENT);
    const models: Array<[string, Record<string, unknown>]> = [
      ["a different providerID", { providerID: "opencode-go", id, variant }],
      ["a different model id", { providerID, id: "gpt-4.1", variant }],
      ["a different variant", { providerID, id, variant: variant === "max" ? "high" : "max" }],
      ["an absent variant", { providerID, id }],
      ["an empty variant", { providerID, id, variant: "" }],
    ];
    for (const [label, model] of models) expect(`${label}:${leaf.matchesWarmupIdentity(eventFor(REVIEWER_AGENT, model), configured)}`).toBe(`${label}:false`);
    // Another of the six, INTERNALLY CONSISTENT as a pair, still fails against the configured warm-up agent.
    expect(leaf.REVIEWER_IDENTITIES).toHaveLength(6); // positive control: the six are really swept
    for (const identity of leaf.REVIEWER_IDENTITIES as Array<{ agent: string; providerID: string; model: string; variant: string | null }>) {
      const own = { agent: identity.agent, binding: { providerID: identity.providerID, id: identity.model, variant: identity.variant, promptSha256: MANIFEST } };
      const ownEvent = eventFor(identity.agent, { providerID: identity.providerID, id: identity.model, ...(identity.variant === null ? {} : { variant: identity.variant }) });
      expect(`${identity.agent}:${leaf.matchesWarmupIdentity(ownEvent, own)}`).toBe(`${identity.agent}:true`);
      expect(`${identity.agent}:${leaf.matchesWarmupIdentity(ownEvent, configured)}`).toBe(`${identity.agent}:${identity.agent === REVIEWER_AGENT}`);
    }
    // The name alone is not authority, in either direction.
    expect(leaf.matchesWarmupIdentity(eventFor(REVIEWER_AGENT, measured("asi-review-validator")), configured)).toBe(false);
    expect(leaf.matchesWarmupIdentity(eventFor("asi-review-validator", measured(REVIEWER_AGENT)), configured)).toBe(false);
    // A malformed expectation or event is false, never a throw.
    const good = eventFor(REVIEWER_AGENT, measured(REVIEWER_AGENT));
    const malformed: Array<[unknown, unknown]> = [
      [undefined, configured],
      [good, undefined],
      [good, { agent: REVIEWER_AGENT }],
      [good, { agent: REVIEWER_AGENT, binding: { providerID: "openai", id: "gpt-5.6-sol" } }],
      [eventFor(REVIEWER_AGENT, undefined), configured],
      [eventFor(REVIEWER_AGENT, "openai/gpt-5.6-sol:high"), configured],
    ];
    for (const [event, expected] of malformed) expect(leaf.matchesWarmupIdentity(event, expected)).toBe(false);
  });
});

// ── W. S2A-4b-1: deny-only start, measured arming and the ONE launcher warm-up stop ─────────────────────────────────
// Every fixture is a PRIVATE temporary reviewer root carrying the shipped entry bytes, so `import.meta.dir` is the honest
// evidence of where V2 loaded the plugin from. The launcher itself is never invoked here (S2A-4b-2 owns the driver).

describe("W. S2A-4b-1 deny-only start, measured arming and the warm-up stop", () => {
  const START = "d".repeat(32);
  const VERSION = "2.3.2";
  const WARMUP_SESSION = "ses_warmup-1";
  let fixtureSequence = 0;

  /** One complete reviewer root: plugins, config, control manifest, launcher binding and the two readiness directories. */
  function warmupRoot(
    name: string,
    over: {
      config?: string;
      manifest?: (m: Record<string, any>) => Record<string, any>;
      /** Source substitutions for the two plugin files: the named-mutation seam the G rows need. */
      sources?: { entry?: (text: string) => string; leaf?: (text: string) => string };
    } = {},
  ) {
    fixtureSequence += 1;
    const home = join(scratch, `w-${name}-${fixtureSequence}`);
    const root = join(home, "reviewer");
    const armDir = join(root, "config/opencode/plugins");
    const configPath = join(root, "config/opencode/opencode.json");
    const manifestPath = join(root, "control/q178-reviewer-manifest-v1.json");
    const warmupDir = join(root, "control/warmup");
    const stagingDir = join(root, "readiness-staging");
    const readinessDir = join(root, "readiness");
    for (const dir of [armDir, join(armDir, "lib"), dirname(manifestPath), warmupDir, stagingDir, readinessDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
    chmodSync(home, 0o700);
    chmodSync(root, 0o700);
    for (const [from, to] of [[ENTRY, join(armDir, "reviewer-server-isolation.ts")], [LEAF, join(armDir, "lib/reviewer-isolation-policy.ts")]]) {
      // The named-mutation seam: a fixture may rewrite the shipped source it binds, so the manifest digests below are
      // computed over the MUTATED bytes and arming still succeeds. No mutation, no difference.
      const mutate = from === ENTRY ? over.sources?.entry : over.sources?.leaf;
      const original = readFileSync(from, "utf8");
      const text = mutate ? mutate(original) : original;
      // A mutation that changed nothing would silently weaken its row, so each one must really rewrite the source.
      if (mutate) expect(text).not.toBe(original);
      writeFileSync(to, text);
      chmodSync(to, 0o644);
    }
    const configText = over.config ?? reviewerConfig();
    writeFileSync(configPath, configText);
    chmodSync(configPath, 0o644);
    const projected = projectedAgents();
    const agents: Record<string, unknown> = {};
    for (const agent of Object.keys(FRAGMENT_AGENTS)) {
      const row = projected[agent] as { model: string; variant?: string; prompt: string };
      const [providerID, id] = row.model.split("/");
      agents[agent] = { providerID, id, variant: row.variant ?? null, promptSha256: sha256(row.prompt) };
    }
    let manifest: Record<string, any> = {
      schemaVersion: 1,
      kind: "q178-reviewer-manifest/v1",
      binary: { version: VERSION },
      configSha256: sha256(configText),
      plugins: {
        "reviewer-server-isolation.ts": sha256(readFileSync(join(armDir, "reviewer-server-isolation.ts"), "utf8")),
        "lib/reviewer-isolation-policy.ts": sha256(readFileSync(join(armDir, "lib/reviewer-isolation-policy.ts"), "utf8")),
      },
      agents,
      deniedBuiltins: PINNED_BUILTINS.slice().sort(),
    };
    if (over.manifest) manifest = over.manifest(manifest);
    const manifestText = JSON.stringify(manifest, null, 2) + "\n";
    writeFileSync(manifestPath, manifestText);
    chmodSync(manifestPath, 0o600);
    const binding = { schemaVersion: 1, startID: START, manifestSha256: sha256(manifestText), sessionID: WARMUP_SESSION };
    const bindingPath = join(warmupDir, `${START}.binding.json`);
    writeFileSync(bindingPath, JSON.stringify(binding) + "\n");
    chmodSync(bindingPath, 0o600);
    return { home, root, armDir, configPath, manifestPath, warmupDir, stagingDir, readinessDir, bindingPath, manifestSha256: sha256(manifestText) };
  }

  type Fixture = ReturnType<typeof warmupRoot>;

  const envFor = (f: Fixture, over: Record<string, string | undefined> = {}) => {
    const env: Record<string, string | undefined> = {
      OPENCODE_V2_REVIEWER_ROOT: f.root,
      OPENCODE_V2_REVIEWER_ARM_DIR: f.armDir,
      OPENCODE_V2_REVIEWER_LOCATION: `${f.root}/location`,
      OPENCODE_V2_REVIEWER_START_ID: START,
      OPENCODE_V2_REVIEWER_MANIFEST_SHA256: f.manifestSha256,
      OPENCODE_V2_REVIEWER_VERSION: VERSION,
      ...over,
    };
    for (const [key, value] of Object.entries(over)) if (value === undefined) delete env[key];
    return env as Record<string, string>;
  };

  /** The exact warm-up prompt the launcher sends: one user message, one text part, the marker and nothing else. */
  const markerEvent = (over: Record<string, unknown> = {}) => ({
    sessionID: WARMUP_SESSION,
    agent: "asi-review-risk",
    model: effectiveModel("asi-review-risk"),
    messages: [{ role: "user", content: [{ type: "text", text: "q178-reviewer-warm-up/v1" }] }],
    ...over,
  });

  /**
   * The persisted warm-up session: the configured agent, NO `parentID` key and the recorded one-element deny list, and NO
   * relay metadata (S0e-w: the measured session carries no parent key at all — `parentID: null` is not the recorded shape
   * — and its `permissions` is exactly `[{action:"*",resource:"*",effect:"deny"}]`). The stop branch reads the LOCATION
   * from the live context (`ctx.location.directory`), per the plan, so the persisted record does not carry one.
   */
  const warmupRecord = (over: Record<string, unknown> = {}) => ({
    id: WARMUP_SESSION,
    agent: "asi-review-risk",
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
    ...over,
  });

  const stagedOf = (f: Fixture) => (existsSync(f.stagingDir) ? readdirSync(f.stagingDir) : []);

  /**
   * Loads the SHIPPED entry bytes from the fixture's arm directory and runs setup under the fixture's environment. The
   * process environment is restored afterwards, so no test leaks a generation variable into another.
   */
  async function arm(
    f: Fixture,
    options: {
      env?: Record<string, string | undefined>; session?: (id: string) => unknown; location?: string; noLocation?: boolean;
      rejectTool?: boolean;
      injection?: { afterDirectoryIdentity?: (directory: string) => void; afterStagedRecordCreate?: (path: string) => void };
    } = {},
  ) {
    const env = envFor(f, options.env ?? {});
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(env)) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    const hooks: string[] = [];
    let callback: ((event: any) => Promise<never>) | null = null;
    const ctx = {
      location: options.noLocation ? undefined : { directory: options.location ?? `${f.root}/location` },
      session: {
        get: async (input: { sessionID: string }) => (options.session ? options.session(input.sessionID) : warmupRecord()),
        hook: async (name: string, fn: (event: any) => Promise<never>) => { hooks.push(`session:${name}`); callback = fn; },
      },
      tool: {
        hook: async (name: string) => {
          hooks.push(`tool:${name}`);
          if (options.rejectTool) throw new Error("the tool veto registration rejected");
        },
      },
    };
    let failure: string | null = null;
    try {
      await (await import(join(f.armDir, "reviewer-server-isolation.ts"))).default.setup(ctx, options.injection ?? undefined);
    } catch (error) {
      failure = (error as Error).message;
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    return { failure, hooks, callback };
  }

  /** Runs one context event through the surviving callback and reports the throw message (or null). */
  const runCallback = async (callback: ((event: any) => Promise<never>) | null, event: unknown): Promise<string | null> => {
    if (!callback) return "no context callback was registered";
    try {
      await callback(event);
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  };

  test("W0: a complete measured init arms, and the ONE warm-up event stages exactly one record then stops", async () => {
    const f = warmupRoot("w0");
    const armed = await arm(f);
    expect(armed.failure).toBeNull();
    expect(armed.hooks).toEqual(["session:context", "tool:execute.before"]);
    expect(stagedOf(f)).toEqual([]);
    const message = await runCallback(armed.callback, markerEvent());
    // The terminal stop, byte-exact: this is what the launcher consumes as proof.
    expect(message).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(f)).toEqual([`${START}.json`]);
    const record = JSON.parse(readFileSync(join(f.stagingDir, `${START}.json`), "utf8"));
    expect(record.schemaVersion).toBe(1);
    expect(record.startID).toBe(START);
    expect(record.manifestSha256).toBe(f.manifestSha256);
    expect(record.opencodeVersion).toBe(VERSION);
    expect(record.configSha256).toBe(sha256(readFileSync(f.configPath, "utf8")));
    expect(Object.keys(record.plugins).sort()).toEqual(["lib/reviewer-isolation-policy.ts", "reviewer-server-isolation.ts"]);
    expect(Object.keys(record.agents).sort()).toEqual(Object.keys(FRAGMENT_AGENTS).sort());
    expect(record.deniedBuiltins).toEqual(PINNED_BUILTINS.slice().sort());
    // W0 (fold-in): the full NESTED staged values are pinned to the fixture manifest — plugin digests and each agent
    // binding, not merely the inventory key sets — so provenance is the manifest, never a re-derivation.
    const fixtureManifest = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    expect(record.plugins).toEqual(fixtureManifest.plugins);
    expect(record.agents).toEqual(fixtureManifest.agents);
    const mode = statSync(join(f.stagingDir, `${START}.json`)).mode & 0o777;
    expect(mode).toBe(0o600);
    // NOTHING was published: the launcher is the sole committer (S2A-4b-2), and this slice creates no readiness content.
    expect(readdirSync(f.readinessDir)).toEqual([]);
    expect(existsSync(join(f.root, "readiness-commit"))).toBe(false);
    // The stop is latched once: a second identical event refuses and stages nothing further.
    expect(await runCallback(armed.callback, markerEvent())).toMatch(/already latched/);
    expect(stagedOf(f)).toEqual([`${START}.json`]);
  });

  test("W3a: a MISSING ctx.location.directory refuses; the matched positive on the same fixture stages", async () => {
    const f = warmupRoot("w3a");
    // The ctx carries NO location object at all: the guard must refuse rather than treat absence as the fixed location.
    const missing = await arm(f, { noLocation: true });
    expect(missing.failure).toBeNull();
    expect(await runCallback(missing.callback, markerEvent())).toMatch(/not the fixed reviewer location/);
    expect(stagedOf(f)).toEqual([]);
    // An EMPTY directory is the missing-FIELD case on a present location object.
    const empty = await arm(f, { location: "" });
    expect(await runCallback(empty.callback, markerEvent())).toMatch(/not the fixed reviewer location/);
    expect(stagedOf(f)).toEqual([]);
    // Paired positive: the same fixture, the same event, the fixed location present.
    const control = await arm(f);
    expect(await runCallback(control.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(f)).toEqual([`${START}.json`]);
  });

  test("W3b: a WRONG ctx.location.directory refuses; the matched positive on the same fixture stages", async () => {
    const f = warmupRoot("w3b");
    const wrong = await arm(f, { location: "/home/owner/project" });
    expect(wrong.failure).toBeNull();
    expect(await runCallback(wrong.callback, markerEvent())).toMatch(/not the fixed reviewer location/);
    expect(stagedOf(f)).toEqual([]);
    // Paired positive: only the location differs, and the record appears.
    const right = await arm(f);
    expect(await runCallback(right.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(f)).toEqual([`${START}.json`]);
  });

  test("W4: the marker on a DIFFERENT session with copied metadata stages nothing and never stops", async () => {
    const f = warmupRoot("w4");
    const armed = await arm(f);
    expect(armed.failure).toBeNull();
    // A different session id, everything else identical: the generation binding does not name it.
    const message = await runCallback(armed.callback, markerEvent({ sessionID: "ses_other1" }));
    expect(message).toMatch(/not the launcher-bound session/);
    expect(stagedOf(f)).toEqual([]);
    // Copied relay metadata on the bound session is refused too: the warm-up session carries no relay binding.
    const withMetadata = await arm(f, {
      session: () => warmupRecord({ metadata: { expectedSha256: sha256("x"), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "a".repeat(32), invocationID: "b".repeat(32) } }),
    });
    expect(await runCallback(withMetadata.callback, markerEvent())).toMatch(/must not carry relay metadata/);
    expect(stagedOf(f)).toEqual([]);
  });

  test("W5: a marker altered by one byte, or carrying an extra part, stages nothing", async () => {
    const f = warmupRoot("w5");
    const armed = await arm(f);
    expect(armed.failure).toBeNull();
    expect(await runCallback(armed.callback, markerEvent({ messages: [{ role: "user", content: [{ type: "text", text: "q178-reviewer-warm-up/v2" }] }] }))).toMatch(/exact marker/);
    expect(await runCallback(armed.callback, markerEvent({ messages: [{ role: "user", content: [{ type: "text", text: "q178-reviewer-warm-up/v1 " }] }] }))).toMatch(/exact marker/);
    const twoParts = { role: "user", content: [{ type: "text", text: "q178-reviewer-warm-up/v1" }, { type: "text", text: "second part" }] };
    expect(await runCallback(armed.callback, markerEvent({ messages: [twoParts] }))).toMatch(/exact marker/);
    expect(stagedOf(f)).toEqual([]);
    // Paired positive: the unaltered marker on the same fixture stages.
    expect(await runCallback(armed.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(f)).toEqual([`${START}.json`]);
  });

  test("W5b: another of the six identities, made CONSISTENT with the persisted agent, stages nothing", async () => {
    const f = warmupRoot("w5b");
    const other = "asi-review-validator";
    // The swapped pair is internally consistent: the event names the other agent with ITS measured binding, and the
    // persisted agent agrees. Only the exact configured warm-up agent check can refuse it.
    const armed = await arm(f, { session: () => warmupRecord({ agent: other }) });
    expect(armed.failure).toBeNull();
    const message = await runCallback(armed.callback, markerEvent({ agent: other, model: effectiveModel(other) }));
    expect(message).toMatch(/not the configured warm-up agent identity/);
    expect(stagedOf(f)).toEqual([]);
    // Paired positive: the configured warm-up agent publishes on the same fixture.
    const control = await arm(f);
    expect(await runCallback(control.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(f)).toEqual([`${START}.json`]);
  });

  test("W6a: a failed init registers the hooks, withholds arming and stages nothing; the control arms", async () => {
    // A manifest whose bytes do not hash to the generation digest: init must refuse (it never silently trusts the copy).
    const f = warmupRoot("w6a", { manifest: (m) => ({ ...m, deniedBuiltins: m.deniedBuiltins }) });
    const armed = await arm(f, { env: { OPENCODE_V2_REVIEWER_MANIFEST_SHA256: "0".repeat(64) } });
    expect(armed.failure).toMatch(/control manifest bytes differ from the generation digest/);
    // The DENIAL CONTRACT: both hooks are registered, and the surviving callback refuses without staging.
    expect(armed.hooks).toEqual(["session:context", "tool:execute.before"]);
    expect(await runCallback(armed.callback, markerEvent())).toMatch(/deny-only/);
    expect(stagedOf(f)).toEqual([]);
    // Paired control: the correct digest arms and the same event stages.
    const control = await arm(warmupRoot("w6a-control"));
    expect(control.failure).toBeNull();
    expect(await runCallback(control.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
  });

  test("W6b: malformed env, malformed manifest and a loaded-config mismatch each refuse, naming the failing check", async () => {
    const rows: Array<[string, () => Promise<{ failure: string | null; callback: ((event: any) => Promise<never>) | null }>, RegExp]> = [
      ["an uppercase start ID", async () => arm(warmupRoot("w6b-start"), { env: { OPENCODE_V2_REVIEWER_START_ID: START.toUpperCase() } }), /OPENCODE_V2_REVIEWER_START_ID is not 32 lowercase hex/],
      ["a 63-character manifest digest", async () => arm(warmupRoot("w6b-digest"), { env: { OPENCODE_V2_REVIEWER_MANIFEST_SHA256: "a".repeat(63) } }), /OPENCODE_V2_REVIEWER_MANIFEST_SHA256 is not 64 lowercase hex/],
      ["a missing version", async () => arm(warmupRoot("w6b-version"), { env: { OPENCODE_V2_REVIEWER_VERSION: undefined } }), /OPENCODE_V2_REVIEWER_VERSION is missing or empty/],
      ["a version that differs from the manifest", async () => arm(warmupRoot("w6b-version2"), { env: { OPENCODE_V2_REVIEWER_VERSION: "9.9.9" } }), /differs from the measured manifest binary version/],
      ["a manifest with a short config digest", async () => arm(warmupRoot("w6b-configdigest", { manifest: (m) => ({ ...m, configSha256: "abc" }) })), /control manifest config digest is not 64 lowercase hex/],
      ["a manifest with an unmeasured plugin", async () => arm(warmupRoot("w6b-plugin", { manifest: (m) => ({ ...m, plugins: { ...m.plugins, "extra.ts": "a".repeat(64) } }) })), /control manifest plugin set is not the measured exact set/],
      ["a manifest with a missing agent", async () => arm(warmupRoot("w6b-agent", { manifest: (m) => { const agents = { ...m.agents }; delete agents["asi-review-validator"]; return { ...m, agents }; } })), /control manifest agent set is not the measured exact set/],
      ["a manifest with a wrong built-in set", async () => arm(warmupRoot("w6b-builtins", { manifest: (m) => ({ ...m, deniedBuiltins: m.deniedBuiltins.slice(1) }) })), /control manifest built-in set is not the measured exact set/],
      ["a manifest with a wrong prompt digest", async () => arm(warmupRoot("w6b-prompt", { manifest: (m) => ({ ...m, agents: { ...m.agents, "asi-review-risk": { ...m.agents["asi-review-risk"], promptSha256: "b".repeat(64) } } }) })), /loaded reviewer identity differs from the measured manifest/],
    ];
    for (const [label, build, cause] of rows) {
      const result = await build();
      expect(`${label}:${cause.test(result.failure ?? "")}`).toBe(`${label}:true`);
      // Every refusal is deny-only: the surviving callback stages nothing and never emits the special stop.
      expect(await runCallback(result.callback, markerEvent())).toMatch(/deny-only/);
    }
    // Loaded-config mismatch: the config bytes differ from the manifest's configSha256 (the manifest digest is genuine).
    const f = warmupRoot("w6b-configbytes");
    writeFileSync(f.configPath, reviewerConfig({ plugins: [] }));
    chmodSync(f.configPath, 0o644);
    const mismatched = await arm(f);
    expect(mismatched.failure).toMatch(/loaded reviewer config bytes differ from the manifest config digest/);
    expect(await runCallback(mismatched.callback, markerEvent())).toMatch(/deny-only/);
    // Paired control: an untouched fixture arms, so each refusal above is about its own check.
    const control = await arm(warmupRoot("w6b-control"));
    expect(control.failure).toBeNull();
  });

  test("W6c: a rejected tool-veto registration leaves the registered context callback deny-only; the armed sibling stages", async () => {
    // NEGATIVE: the context guard registered, then the blanket veto registration rejects.
    const rejected = warmupRoot("w6c-reject");
    const negative = await arm(rejected, { rejectTool: true });
    expect(negative.failure).toMatch(/tool veto registration rejected/);
    expect(negative.hooks).toEqual(["session:context", "tool:execute.before"]);
    // The surviving callback is invoked with a COMPLETE, otherwise-valid warm-up event: no stage, no special stop.
    const message = await runCallback(negative.callback, markerEvent());
    expect(message).not.toBe("reviewer isolation stopped: launcher warm-up");
    expect(message).toMatch(/deny-only|refused/);
    expect(stagedOf(rejected)).toEqual([]);
    // POSITIVE SIBLING: the same fixture shape, both registrations succeed, and the SAME callback DOES stage. This is what
    // makes the negative non-vacuous: the callback is capable, and it is the missing arming that withholds it.
    const sibling = warmupRoot("w6c-armed");
    const positive = await arm(sibling);
    expect(positive.failure).toBeNull();
    expect(positive.hooks).toEqual(negative.hooks);
    expect(await runCallback(positive.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(sibling)).toEqual([`${START}.json`]);
  });

  test("W6d: all PRE-READINESS traffic is refused explicitly, never through an ordinary acceptance path", async () => {
    const f = warmupRoot("w6d");
    const armed = await arm(f);
    expect(armed.failure).toBeNull();
    // An ordinary relay-shaped event (metadata binding, arbitrary prompt) is refused by name: no readiness is published.
    // It names a DIFFERENT reviewer identity, so it is not even a warm-up attempt — it is plain pre-readiness traffic.
    const relay = contextEvent({ sessionID: "ses_relay1", agent: "asi-review-validator", model: effectiveModel("asi-review-validator") });
    expect(await runCallback(armed.callback, relay)).toMatch(/pre-readiness traffic is refused/);
    // The reserved marker on a session that is NOT the warm-up session is refused, and never accepted as ordinary traffic.
    expect(await runCallback(armed.callback, markerEvent({ sessionID: "ses_relay1" }))).toMatch(/not the launcher-bound session/);
    // A relay-metadata-bearing event in the warm-up session is refused too (W4's second half, reached from this side).
    expect(stagedOf(f)).toEqual([]);
    expect(readdirSync(f.readinessDir)).toEqual([]);
    // Positive control: the one accepted path still stages on the same instance.
    expect(await runCallback(armed.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
  });

  test("W6e: a partial or unreadable launcher binding is unauthorised: refusal, never staging", async () => {
    const missing = warmupRoot("w6e-missing");
    rmSync(missing.bindingPath);
    const armedMissing = await arm(missing);
    expect(armedMissing.failure).toBeNull();
    expect(await runCallback(armedMissing.callback, markerEvent())).toMatch(/binding record is unreadable/);
    expect(stagedOf(missing)).toEqual([]);
    // A PARTIAL binding (truncated bytes) fails the strict 4a parse: unauthorised, so nothing is staged.
    const partial = warmupRoot("w6e-partial");
    writeFileSync(partial.bindingPath, JSON.stringify({ schemaVersion: 1, startID: START }));
    chmodSync(partial.bindingPath, 0o600);
    const armedPartial = await arm(partial);
    expect(await runCallback(armedPartial.callback, markerEvent())).toMatch(/warm-up binding/);
    expect(stagedOf(partial)).toEqual([]);
    // A WORLD-READABLE binding is refused by the owner-private mode gate before its bytes are trusted.
    const loose = warmupRoot("w6e-loose");
    chmodSync(loose.bindingPath, 0o644);
    const armedLoose = await arm(loose);
    expect(await runCallback(armedLoose.callback, markerEvent())).toMatch(/binding record is unreadable/);
    expect(stagedOf(loose)).toEqual([]);
    // Paired control: the untouched fixture stages.
    const control = warmupRoot("w6e-control");
    const armedControl = await arm(control);
    expect(await runCallback(armedControl.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
  });

  test("W6f: the control manifest is read no-follow and bounded, and an oversized one is refused", async () => {
    const f = warmupRoot("w6f");
    const oversized = join(f.home, "huge.json");
    writeFileSync(oversized, `{"pad":"${"x".repeat(70000)}"}`);
    chmodSync(oversized, 0o600);
    // Point the root's manifest name at an oversized regular file: the size bound refuses before any parse.
    rmSync(f.manifestPath);
    symlinkSync(oversized, f.manifestPath);
    const armed = await arm(f);
    expect(armed.failure).toMatch(/control manifest is unreadable/);
    expect(await runCallback(armed.callback, markerEvent())).toMatch(/deny-only/);
    expect(stagedOf(f)).toEqual([]);
    // Paired control: an ordinary regular manifest at the same path arms.
    const control = warmupRoot("w6f-control");
    expect((await arm(control)).failure).toBeNull();
  });

  const sha256Bytes = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

  test("W7p: a FIFO planted at the real manifest path refuses PROMPTLY, under an external timeout", () => {
    const f = warmupRoot("w7p");
    rmSync(f.manifestPath, { force: true });
    const made = run(["mkfifo", f.manifestPath]);
    expect(made.code).toBe(0);
    chmodSync(f.manifestPath, 0o600);
    expect(lstatSync(f.manifestPath).isFIFO()).toBe(true);
    // A synchronous open on a FIFO with no writer blocks the whole thread, so an in-process timer could never fire: the
    // arm runs in a CHILD process under coreutils `timeout`, and a regression exits 124 instead of hanging the suite.
    const harness = `
      const armDir = process.env.Q178_TEST_ARM_DIR;
      const hook = async () => {};
      const ctx = {
        location: { directory: process.env.OPENCODE_V2_REVIEWER_LOCATION },
        // S0e-w: the harness stub carries the recorded facts too - an OMITTED parentID key and the recorded deny list. It
        // reaches the FIFO refusal before either gate, but its shape must never contradict the measured session.
        session: { get: async () => ({ id: "ses_warmup-1", agent: "asi-review-risk", permissions: [{ action: "*", resource: "*", effect: "deny" }] }), hook },
        tool: { hook },
      };
      try {
        await (await import(armDir + "/reviewer-server-isolation.ts")).default.setup(ctx);
        process.stdout.write("ARMED");
      } catch (error) {
        process.stdout.write("REFUSED " + String(error && error.message));
      }
    `;
    const result = run(["timeout", "20", process.execPath, "-e", harness], {
      env: { ...envFor(f), Q178_TEST_ARM_DIR: f.armDir },
    });
    // 124 is `timeout`'s hang signal: the refusal must arrive immediately, from the regular-file check after fstat.
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/REFUSED reviewer isolation refused: the control manifest is unreadable/);
  }, 30000);

  test("W7s: an OVERSIZED REGULAR file at the real manifest path refuses for SIZE (separately from the symlink case)", async () => {
    const f = warmupRoot("w7s");
    rmSync(f.manifestPath, { force: true });
    writeFileSync(f.manifestPath, `{"pad":"${"x".repeat(70000)}"}`);
    chmodSync(f.manifestPath, 0o600);
    // A plain regular file, NOT a symlink: only the size bound after fstat can refuse it.
    expect(lstatSync(f.manifestPath).isFile()).toBe(true);
    const armed = await arm(f);
    expect(armed.failure).toBe("reviewer isolation refused: the control manifest is unreadable");
    expect(await runCallback(armed.callback, markerEvent())).toMatch(/deny-only/);
    expect(stagedOf(f)).toEqual([]);
    const control = warmupRoot("w7s-control");
    expect((await arm(control)).failure).toBeNull();
  });

  test("W7d: the warm-up BINDING directory is revalidated at use; each mutation refuses and the control stages", async () => {
    const cases: Array<[string, (f: Fixture) => void]> = [
      ["a symlinked directory", (f) => {
        const target = join(f.home, "binding-elsewhere");
        mkdirSync(target, { recursive: true, mode: 0o700 });
        chmodSync(target, 0o700);
        renameSync(f.bindingPath, join(target, `${START}.binding.json`));
        chmodSync(join(target, `${START}.binding.json`), 0o600);
        rmSync(f.warmupDir, { recursive: true, force: true });
        symlinkSync(target, f.warmupDir);
      }],
      ["mode 0750", (f) => chmodSync(f.warmupDir, 0o750)],
      ["mode 0711", (f) => chmodSync(f.warmupDir, 0o711)],
      // A TRUSTED COMPONENT above the leaf: the leaf itself stays exactly 0700, so only a component check refuses.
      ["a control/ component at 0750", (f) => chmodSync(dirname(f.warmupDir), 0o750)],
    ];
    for (const [label, mutate] of cases) {
      const f = warmupRoot("w7d");
      const armed = await arm(f);
      expect(armed.failure).toBeNull();
      mutate(f);
      const message = await runCallback(armed.callback, markerEvent());
      expect(`${label}:${message}`).toBe(`${label}:reviewer isolation refused: the warm-up binding record is unreadable`);
      expect(`${label}:${stagedOf(f).join(",")}`).toBe(`${label}:`);
      // Matched control on the SAME fixture shape, untouched: the same callback path stages.
      const control = warmupRoot("w7d-control");
      const armedControl = await arm(control);
      expect(await runCallback(armedControl.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
      expect(stagedOf(control)).toEqual([`${START}.json`]);
    }
    // The SWAP WINDOW: the directory is recorded, then replaced with an equally valid 0700 directory carrying a valid
    // binding, then the file is opened. Only the recorded dev/ino re-check can refuse it, so the swap is injected at the
    // exact point between the identity record and the open (V2 passes no second argument; this suite alone does).
    const swapped = warmupRoot("w7d-swap");
    const moved = join(swapped.home, "binding-moved");
    let swapArmed = false;
    const armedSwap = await arm(swapped, {
      injection: {
        afterDirectoryIdentity: (directory) => {
          if (swapArmed || directory !== swapped.warmupDir) return;
          swapArmed = true;
          renameSync(directory, moved);
          mkdirSync(directory, { mode: 0o700 });
          chmodSync(directory, 0o700);
          copyFileSync(join(moved, `${START}.binding.json`), join(directory, `${START}.binding.json`));
          chmodSync(join(directory, `${START}.binding.json`), 0o600);
        },
      },
    });
    expect(armedSwap.failure).toBeNull();
    expect(await runCallback(armedSwap.callback, markerEvent())).toBe("reviewer isolation refused: the warm-up binding record is unreadable");
    expect(swapArmed).toBe(true);
    expect(stagedOf(swapped)).toEqual([]);
    const swapControl = warmupRoot("w7d-swap-control");
    let controlHookRan = false;
    const armedSwapControl = await arm(swapControl, { injection: { afterDirectoryIdentity: () => { controlHookRan = true; } } });
    expect(await runCallback(armedSwapControl.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(controlHookRan).toBe(true);
    expect(stagedOf(swapControl)).toEqual([`${START}.json`]);
  });

  test("W7w: the STAGING directory is revalidated at use and must be exactly 0700; each mutation refuses", async () => {
    const cases: Array<[string, (f: Fixture) => void]> = [
      ["a symlinked directory", (f) => {
        const target = join(f.home, "staging-elsewhere");
        mkdirSync(target, { recursive: true, mode: 0o700 });
        chmodSync(target, 0o700);
        rmSync(f.stagingDir, { recursive: true, force: true });
        symlinkSync(target, f.stagingDir);
      }],
      ["mode 0750", (f) => chmodSync(f.stagingDir, 0o750)],
      ["mode 0711", (f) => chmodSync(f.stagingDir, 0o711)],
    ];
    for (const [label, mutate] of cases) {
      const f = warmupRoot("w7w");
      const armed = await arm(f);
      expect(armed.failure).toBeNull();
      mutate(f);
      const message = await runCallback(armed.callback, markerEvent());
      expect(`${label}:${message}`).toBe(`${label}:reviewer isolation refused: the staged readiness record could not be written`);
      expect(`${label}:${stagedOf(f).join(",")}`).toBe(`${label}:`);
      // Matched control: an untouched staging directory on the same fixture shape takes the record.
      const control = warmupRoot("w7w-control");
      const armedControl = await arm(control);
      expect(await runCallback(armedControl.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
      expect(stagedOf(control)).toEqual([`${START}.json`]);
    }
    // The STAGING swap window: recorded 0700 identity, replaced by another 0700 directory, then the exclusive create. The
    // identity re-check is what refuses, so nothing is written into the replacement.
    const swapped = warmupRoot("w7w-swap");
    let swapArmed = false;
    const armedSwap = await arm(swapped, {
      injection: {
        afterDirectoryIdentity: (directory) => {
          if (swapArmed || directory !== swapped.stagingDir) return;
          swapArmed = true;
          renameSync(directory, join(swapped.home, "staging-moved"));
          mkdirSync(directory, { mode: 0o700 });
          chmodSync(directory, 0o700);
        },
      },
    });
    expect(armedSwap.failure).toBeNull();
    // The create succeeds in the REPLACEMENT directory (the path now resolves there), then the identity re-check refuses
    // and the record this call created is removed again — the refusal names that cleanup outcome.
    expect(await runCallback(armedSwap.callback, markerEvent())).toBe(
      "reviewer isolation refused: the staged readiness record could not be written (the staged record was removed)",
    );
    expect(swapArmed).toBe(true);
    expect(stagedOf(swapped)).toEqual([]);
    expect(readdirSync(join(swapped.home, "staging-moved"))).toEqual([]);
    const swapControl = warmupRoot("w7w-swap-control");
    let controlHookRan = false;
    const armedSwapControl = await arm(swapControl, { injection: { afterDirectoryIdentity: () => { controlHookRan = true; } } });
    expect(await runCallback(armedSwapControl.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(controlHookRan).toBe(true);
    expect(stagedOf(swapControl)).toEqual([`${START}.json`]);
  });

  test("W7x: the WHOLE chain (reviewer ROOT included) is revalidated at use: symlinked root, ancestor swap, mode drift", async () => {
    // 1. A SYMLINKED REVIEWER ROOT at USE time. The entry arms against the real root, then the root itself becomes a
    //    symlink to that same directory: the leaf resolves to the SAME inode and the binding bytes are unchanged, so only
    //    requiring the ROOT to be a real directory refuses it.
    const linked = warmupRoot("w7x-root-link");
    const armedLinked = await arm(linked);
    expect(armedLinked.failure).toBeNull();
    const rootTarget = join(linked.home, "reviewer-real");
    renameSync(linked.root, rootTarget);
    symlinkSync(rootTarget, linked.root);
    expect(lstatSync(linked.root).isSymbolicLink()).toBe(true); // positive control: the root really is a symlink now
    expect(lstatSync(linked.warmupDir).isDirectory()).toBe(true); // ...while the leaf still resolves to a real directory
    expect(await runCallback(armedLinked.callback, markerEvent())).toMatch(/warm-up binding record is unreadable/);
    expect(stagedOf(linked)).toEqual([]);
    // Matched control: the same tree under a real root stages.
    const linkedControl = warmupRoot("w7x-root-link-control");
    expect(await runCallback((await arm(linkedControl)).callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(linkedControl)).toEqual([`${START}.json`]);
  });

  test("W7x2: an ANCESTOR swapped while the LEAF identity is unchanged refuses and stages nothing", async () => {
    // 2. AN ANCESTOR SWAPPED while the LEAF's identity is UNCHANGED. `control/` is moved and replaced by a symlink to the
    //    moved directory, so `control/warmup` still resolves to the SAME inode and the same binding bytes. A leaf-only
    //    identity re-check cannot see this: only revalidating every recorded component refuses it.
    const ancestor = warmupRoot("w7x-ancestor");
    const controlDir = dirname(ancestor.warmupDir);
    const leafBefore = statSync(ancestor.warmupDir);
    let ancestorSwapped = false;
    const armedAncestor = await arm(ancestor, {
      injection: {
        afterDirectoryIdentity: (directory) => {
          if (ancestorSwapped || directory !== ancestor.warmupDir) return;
          ancestorSwapped = true;
          renameSync(controlDir, join(ancestor.home, "control-moved"));
          symlinkSync(join(ancestor.home, "control-moved"), controlDir);
        },
      },
    });
    expect(armedAncestor.failure).toBeNull();
    expect(await runCallback(armedAncestor.callback, markerEvent())).toMatch(/warm-up binding record is unreadable/);
    expect(ancestorSwapped).toBe(true);
    const leafAfter = statSync(ancestor.warmupDir);
    expect([leafAfter.dev, leafAfter.ino]).toEqual([leafBefore.dev, leafBefore.ino]); // the LEAF identity never changed
    expect(stagedOf(ancestor)).toEqual([]);
  });

  test("W7x3: a SAME-INODE mode change between check and use refuses and leaves no staged record", async () => {
    // 3. A SAME-INODE MODE CHANGE between the check and the write, through the same seam: the staging directory keeps its
    //    dev/ino and gains group bits, so only the re-checked MODE can refuse it, and nothing is left staged.
    const drift = warmupRoot("w7x-mode-drift");
    const driftBefore = statSync(drift.stagingDir);
    let modeChanged = false;
    const armedDrift = await arm(drift, {
      injection: {
        afterDirectoryIdentity: (directory) => {
          if (modeChanged || directory !== drift.stagingDir) return;
          modeChanged = true;
          chmodSync(directory, 0o750);
        },
      },
    });
    expect(armedDrift.failure).toBeNull();
    expect(await runCallback(armedDrift.callback, markerEvent())).toMatch(/staged readiness record could not be written/);
    expect(modeChanged).toBe(true);
    const driftAfter = statSync(drift.stagingDir);
    expect([driftAfter.dev, driftAfter.ino]).toEqual([driftBefore.dev, driftBefore.ino]); // SAME inode: only the mode moved
    expect(driftAfter.mode & 0o7777).toBe(0o750);
    expect(stagedOf(drift)).toEqual([]); // no record survives a refusal
  });

  test("W7z1: an OCCUPIED staged-record name refuses and the existing regular file is preserved byte-for-byte", async () => {
    // NEW-2: the staged record is created ONLY (O_EXCL). A regular file already sitting at the final record name makes the
    // create fail instead of being replaced, so its bytes survive exactly and nothing is written beside it.
    const f = warmupRoot("w7z-occupied");
    const recordPath = join(f.stagingDir, `${START}.json`);
    const existing = Buffer.from('{"schemaVersion":1,"startID":"a different generation"}\n');
    writeFileSync(recordPath, existing);
    chmodSync(recordPath, 0o600);
    const before = statSync(recordPath);
    const armed = await arm(f);
    expect(armed.failure).toBeNull();
    const message = await runCallback(armed.callback, markerEvent());
    expect(message).toBe("reviewer isolation refused: the staged record name is already occupied");
    // Byte-for-byte preservation AND the same inode: the entry was neither rewritten nor replaced.
    expect(readFileSync(recordPath).equals(existing)).toBe(true);
    const after = statSync(recordPath);
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
    // Nothing ELSE appeared: no temp, no second record, only the entry that was already there.
    expect(stagedOf(f)).toEqual([`${START}.json`]);
    // The stop was NOT latched by the refused attempt: with the name cleared, the same callback stages.
    rmSync(recordPath);
    expect(await runCallback(armed.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(f)).toEqual([`${START}.json`]);
  });

  test("W7z2: a SYMLINK at the staged-record name refuses, the link and its target are preserved", async () => {
    // NEW-2, second shape: O_NOFOLLOW refuses a symlink at the final component, so the link is not followed and the record
    // is not written through it or over it.
    const f = warmupRoot("w7z-symlink");
    const elsewhere = join(f.home, "staged-elsewhere.json");
    const target = Buffer.from('{"schemaVersion":1}\n');
    writeFileSync(elsewhere, target);
    chmodSync(elsewhere, 0o600);
    const recordPath = join(f.stagingDir, `${START}.json`);
    symlinkSync(elsewhere, recordPath);
    expect(lstatSync(recordPath).isSymbolicLink()).toBe(true); // positive control: the link is really planted
    const armed = await arm(f);
    expect(armed.failure).toBeNull();
    expect(await runCallback(armed.callback, markerEvent())).toMatch(/staged record name is already occupied/);
    // The link is untouched and the file it points at is byte-for-byte unchanged: nothing was written through it.
    expect(lstatSync(recordPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(elsewhere).equals(target)).toBe(true);
    expect(stagedOf(f)).toEqual([`${START}.json`]);
    // Matched control: the identical fixture with no planted entry stages exactly one record.
    const control = warmupRoot("w7z-symlink-control");
    expect(await runCallback((await arm(control)).callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(control)).toEqual([`${START}.json`]);
  });

  test("W7z3: chain drift AFTER the create refuses and leaves NO staged record", async () => {
    // NEW-3: the record name is created first, then the WHOLE chain is re-checked from the descriptor's point of view
    // before a single byte. A same-inode mode change in that window refuses, and the created record is removed again.
    const drift = warmupRoot("w7z-drift-after-create");
    const stagingBefore = statSync(drift.stagingDir);
    let createRan = false;
    let modeChanged = false;
    const armed = await arm(drift, {
      injection: {
        afterStagedRecordCreate: (path) => {
          if (createRan) return;
          createRan = true;
          expect(path).toBe(join(drift.stagingDir, `${START}.json`)); // the FINAL name, never a temp
          expect(existsSync(path)).toBe(true); // positive control: the create really happened before the drift
          chmodSync(drift.stagingDir, 0o750);
          modeChanged = true;
        },
      },
    });
    expect(armed.failure).toBeNull();
    const message = await runCallback(armed.callback, markerEvent());
    expect(createRan).toBe(true);
    expect(modeChanged).toBe(true);
    // The refusal names the CLEANUP outcome: the created record was removed, not silently left behind.
    expect(message).toBe("reviewer isolation refused: the staged readiness record could not be written (the staged record was removed)");
    const stagingAfter = statSync(drift.stagingDir);
    expect([stagingAfter.dev, stagingAfter.ino]).toEqual([stagingBefore.dev, stagingBefore.ino]); // SAME inode: mode only
    expect(stagingAfter.mode & 0o7777).toBe(0o750);
    expect(stagedOf(drift)).toEqual([]); // nothing staged, and no temp either
    chmodSync(drift.stagingDir, 0o700);
    // Matched control: the same seam without the mutation stages, so the refusal is about the injected drift.
    const control = warmupRoot("w7z-drift-after-create-control");
    let controlRan = false;
    const armedControl = await arm(control, { injection: { afterStagedRecordCreate: () => { controlRan = true; } } });
    expect(await runCallback(armedControl.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(controlRan).toBe(true);
    expect(stagedOf(control)).toEqual([`${START}.json`]);
  });

  test("W7z4: a FAILING cleanup is reported distinctly, never as a confirmed absence", async () => {
    // NEW-3, third outcome: the create succeeded, the chain re-check refuses, and the removal itself fails. Removing the
    // owner's write bit on the staging directory after the create makes unlink fail with EACCES, so the caller must hear
    // `cleanup failed (unlink EACCES)` rather than `removed` — and the record really is still there.
    if (typeof process.getuid === "function" && process.getuid() === 0) return; // root ignores the mode: no EACCES to observe
    const f = warmupRoot("w7z-cleanup-fails");
    let prepared = false;
    const armed = await arm(f, {
      injection: {
        afterStagedRecordCreate: (path) => {
          if (prepared) return;
          prepared = true;
          expect(existsSync(path)).toBe(true); // positive control: the record exists before the failure is injected
          chmodSync(f.stagingDir, 0o500); // no write bit: unlink can no longer succeed
        },
      },
    });
    expect(armed.failure).toBeNull();
    const message = await runCallback(armed.callback, markerEvent());
    expect(prepared).toBe(true);
    expect(message).toMatch(/could not be written \(cleanup failed \(unlink EACCES\)\)/);
    // The report was HONEST: the record this call created is still on disk, so nothing claims a clean absence.
    expect(stagedOf(f)).toEqual([`${START}.json`]);
    chmodSync(f.stagingDir, 0o700);
    // Matched control: the SAME fixture shape without the injected failure stages cleanly with no cleanup text at all.
    const control = warmupRoot("w7z-cleanup-control");
    const controlMessage = await runCallback((await arm(control)).callback, markerEvent());
    expect(controlMessage).toBe("reviewer isolation stopped: launcher warm-up");
    expect(controlMessage).not.toMatch(/cleanup/);
    expect(stagedOf(control)).toEqual([`${START}.json`]);
  });

  test("W7z5: a FAILING fstat after the create closes the descriptor, does NOT unlink, and names the fstat", async () => {
    // R4-1: the create succeeded, but the identity of the name is unproven until fstat returns it. Closing the descriptor
    // before the real fstat makes that fstat fail with EBADF, exactly as a genuine descriptor error would, so the branch
    // under test is the shipped one. The refusal must report the fstat cleanup outcome and must NOT unlink: removing the
    // name would delete an entry this call cannot prove it created.
    const f = warmupRoot("w7z-fstat-fails");
    let closedDescriptor = false;
    const armed = await arm(f, {
      injection: {
        afterCreatedRecordOpen: (fd) => {
          if (closedDescriptor) return;
          closedDescriptor = true;
          closeSync(fd); // the REAL fstat on this descriptor now fails
        },
      },
    });
    expect(armed.failure).toBeNull();
    const message = await runCallback(armed.callback, markerEvent());
    expect(closedDescriptor).toBe(true);
    expect(message).toMatch(/could not be written \(cleanup failed \(fstat EBADF\)\)/);
    // Honest partial failure: nothing was unlinked, so the entry this call created is still there and no absence is claimed.
    expect(stagedOf(f)).toEqual([`${START}.json`]);
    // ...and the normal stop was NOT latched: with the name cleared, the same callback stages.
    rmSync(join(f.stagingDir, `${START}.json`));
    expect(await runCallback(armed.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    // Matched control: the same fixture without the injected failure stages with no cleanup text at all.
    const control = warmupRoot("w7z-fstat-control");
    const controlMessage = await runCallback((await arm(control)).callback, markerEvent());
    expect(controlMessage).toBe("reviewer isolation stopped: launcher warm-up");
    expect(controlMessage).not.toMatch(/cleanup/);
    expect(stagedOf(control)).toEqual([`${START}.json`]);
  });

  test("W7z6: a MOVED staging directory after the create reports unconfirmed cleanup, never absence", async () => {
    // R4-2: the record was created, then its whole directory moved. The create-only pathname is now gone, which is
    // consistent with THIS call's record still sitting inside the moved directory, so the cleanup must not be reported as
    // a confirmed absence. Nothing may be followed or deleted through the stale pathname.
    const f = warmupRoot("w7z-dir-moved");
    const moved = join(f.home, "staging-moved");
    let relocated = false;
    const armed = await arm(f, {
      injection: {
        afterStagedRecordCreate: (path) => {
          if (relocated) return;
          relocated = true;
          expect(existsSync(path)).toBe(true); // positive control: the record exists before the drift
          renameSync(f.stagingDir, moved); // the record travels WITH its directory
        },
      },
    });
    expect(armed.failure).toBeNull();
    const message = await runCallback(armed.callback, markerEvent());
    expect(relocated).toBe(true);
    expect(message).toBe(
      "reviewer isolation refused: the staged readiness record could not be written (cleanup could not be confirmed (directory changed))",
    );
    expect(readdirSync(moved)).toEqual([`${START}.json`]); // nothing was deleted through the stale pathname
    // No normal stop latched: the next attempt refuses on the chain, never as an already-latched stop.
    expect(await runCallback(armed.callback, markerEvent())).not.toMatch(/already latched/);
    // Matched control: the same seam WITHOUT the move stages exactly one record.
    const control = warmupRoot("w7z-dir-moved-control");
    let controlRan = false;
    const armedControl = await arm(control, { injection: { afterStagedRecordCreate: () => { controlRan = true; } } });
    expect(await runCallback(armedControl.callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(controlRan).toBe(true);
    expect(stagedOf(control)).toEqual([`${START}.json`]);
  });

  test("W7y1: an owner-private staging mode other than 0700 refuses, and 0700 on the same shape stages", async () => {
    // 0500 is owner-PRIVATE (no group/other bit) but is not the provisioned mode: the requirement is EXACTLY 0700.
    const privateOnly = warmupRoot("w7y-mode-0500");
    chmodSync(privateOnly.stagingDir, 0o500);
    expect((statSync(privateOnly.stagingDir).mode & 0o7777)).toBe(0o500);
    const armedPrivate = await arm(privateOnly);
    expect(armedPrivate.failure).toBeNull();
    expect(await runCallback(armedPrivate.callback, markerEvent())).toMatch(/staged readiness record could not be written/);
    expect(stagedOf(privateOnly)).toEqual([]);
    // Matched control: mode 0700 on the same fixture shape takes the record.
    const modeControl = warmupRoot("w7y-mode-control");
    expect(await runCallback((await arm(modeControl)).callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(modeControl)).toEqual([`${START}.json`]);
  });

  test("W7y2: a BOM-prefixed binding (otherwise matching) refuses and stages nothing", async () => {
    // NEW-1: a leading UTF-8 BOM is NOT stripped before the strict binding parse. These bytes are otherwise the launcher's
    // own binding, so only the preserved BOM can refuse them — and nothing is staged.
    const bom = warmupRoot("w7y-bom");
    const bindingText = readFileSync(bom.bindingPath, "utf8");
    expect(bindingText.startsWith("{")).toBe(true); // positive control: the fixture's own binding carries no BOM
    writeFileSync(bom.bindingPath, `\uFEFF${bindingText}`);
    chmodSync(bom.bindingPath, 0o600);
    const armedBom = await arm(bom);
    expect(armedBom.failure).toBeNull();
    expect(await runCallback(armedBom.callback, markerEvent())).toMatch(/warm-up binding record is not valid JSON/);
    expect(stagedOf(bom)).toEqual([]);
    // Matched control: the SAME bytes without the BOM stage.
    const bomControl = warmupRoot("w7y-bom-control");
    expect(await runCallback((await arm(bomControl)).callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(bomControl)).toEqual([`${START}.json`]);
  });

  test("W7h: digests are over RAW bytes — changed bytes with an equal decoded text refuse, malformed UTF-8 refuses", async () => {
    const f = warmupRoot("w7h");
    const marker = "q178-reviewer-manifest/v1";
    const rendered = JSON.stringify(JSON.parse(readFileSync(f.manifestPath, "utf8")), null, 2) + "\n";
    // ONE invalid byte in a string position, written two ways: the two files DIFFER in raw bytes yet decode (with
    // replacement) to the SAME text, so a text-hashing implementation could not tell them apart.
    const withByte = (byte: number): Buffer => Buffer.from(rendered.replace(marker, String.fromCharCode(byte) + marker.slice(1)), "latin1");
    const written = withByte(0x80);
    expect(withByte(0x81).equals(written)).toBe(false);
    expect(withByte(0x81).toString("utf8")).toBe(written.toString("utf8"));
    writeFileSync(f.manifestPath, written);
    chmodSync(f.manifestPath, 0o600);
    // The digest of the DECODED TEXT is exactly what a replacement-decoding implementation would accept.
    const armedText = await arm(f, { env: { OPENCODE_V2_REVIEWER_MANIFEST_SHA256: sha256(written.toString("utf8")) } });
    expect(armedText.failure).toBe("reviewer isolation refused: the control manifest bytes differ from the generation digest");
    expect(await runCallback(armedText.callback, markerEvent())).toMatch(/deny-only/);
    // The RAW digest of these very bytes passes the digest gate, and the encoding is then refused separately.
    const armedRaw = await arm(f, { env: { OPENCODE_V2_REVIEWER_MANIFEST_SHA256: sha256Bytes(written) } });
    expect(armedRaw.failure).toBe("reviewer isolation refused: the control manifest is not valid UTF-8");
    expect(stagedOf(f)).toEqual([]);
    const control = warmupRoot("w7h-control");
    expect((await arm(control)).failure).toBeNull();
  });

  test("W7b: the LOADED config's built-in policy is validated before arming, even with a matching config digest", async () => {
    const cases: Array<[string, (rows: Record<string, unknown>) => void, RegExp]> = [
      ["a missing denied built-in", (rows) => { delete rows.build; }, /the pinned built-in build is missing from the loaded reviewer config/],
      ["a built-in without disable:true", (rows) => { rows.build = { hidden: true }; }, /the pinned built-in build is not disabled in the loaded reviewer config/],
      ["an extra unrecognised row", (rows) => { rows.invented = { disable: true }; }, /the loaded reviewer config declares an unrecognised agent row: invented/],
    ];
    for (const [label, mutate, cause] of cases) {
      const rows = projectedAgents();
      mutate(rows);
      // The fixture binds configSha256 over THESE bytes, so the digest check passes and only the policy check can refuse.
      const f = warmupRoot("w7b", { config: JSON.stringify({ agent: rows }) });
      const armed = await arm(f);
      expect(`${label}:${cause.test(armed.failure ?? "")}`).toBe(`${label}:true`);
      expect(await runCallback(armed.callback, markerEvent())).toMatch(/deny-only/);
      expect(stagedOf(f)).toEqual([]);
      // Matched control with the untouched projection on the same fixture shape: arms.
      expect((await arm(warmupRoot("w7b-control"))).failure).toBeNull();
    }
  });

  // ── G1-G7 (S2A-4c-1): the parent and policy guards ──────────────────────────────────────────────────────────────────
  // Every row's RED method is named: a BASE PREFIX (the shipped `b34e62f5` behaviour its assertion contradicts), a NAMED
  // ONE-FACTOR MUTATION of the shipped source, or CARRY (the base already behaves this way). Each row also asserts the
  // evidence of its own phase, so a refusal for another reason cannot pass it.

  /** The measured persisted session object: NO `parentID` key and the recorded one-element deny list (S0e-w). */
  const measuredRecord = () => ({
    id: WARMUP_SESSION,
    agent: "asi-review-risk",
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
  });

  /**
   * G4's mutation: `mutatedCandidate` is the candidate with ONLY `isExactDenyOnlyPolicy` bypassed and its parent gate
   * kept, isolating the policy check. The one-time base evidence is in odd/tasks/q178-option3/s2a4c-1-g4-base-evidence.md.
   */
  const policyGate = /\n *if \(!isExactDenyOnlyPolicy\(record\.permissions\)\) throw refuse\("the warm-up session does not carry the recorded deny-only policy"\);\n/;
  const mutatedCandidate = { entry: (text: string) => text.replace(policyGate, "\n") };

  test("G1 (RED, method: base prefix — the base's `record.parentID !== null` sees `undefined`): the measured no-parent-KEY session stages ONE record and stops", async () => {
    const f = warmupRoot("g1");
    const armed = await arm(f);
    expect(armed.failure).toBeNull();
    expect(armed.hooks).toEqual(["session:context", "tool:execute.before"]); // the arm fixture really armed
    expect(Object.hasOwn(measuredRecord(), "parentID")).toBe(false); // positive control: the measured shape has no KEY
    expect(Object.hasOwn(warmupRecord(), "parentID")).toBe(false);
    expect(stagedOf(f)).toEqual([]);
    const message = await runCallback(armed.callback, markerEvent());
    // On the base this is "reviewer isolation refused: the warm-up session must not have a parent": `undefined !== null`.
    expect(message).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(f)).toEqual([`${START}.json`]); // one staged record
    expect(readdirSync(f.readinessDir)).toEqual([]); // and still nothing published
  });

  test("G2 (RED, method: base prefix — the base ACCEPTS `null`): a PRESENT parentID of `null` refuses by name and stages nothing", async () => {
    const f = warmupRoot("g2");
    const withNullParent = { ...measuredRecord(), parentID: null };
    expect(Object.hasOwn(withNullParent, "parentID")).toBe(true); // positive control: the KEY is present, only its value is null
    const armed = await arm(f, { session: () => withNullParent });
    expect(armed.failure).toBeNull();
    expect(await runCallback(armed.callback, markerEvent())).toBe("reviewer isolation refused: the warm-up session must not have a parent");
    expect(stagedOf(f)).toEqual([]);
    // Control: the SAME fixture with the key REMOVED stages, so key presence is the only difference.
    const control = warmupRoot("g2-control");
    expect(await runCallback((await arm(control)).callback, markerEvent())).toBe("reviewer isolation stopped: launcher warm-up");
    expect(stagedOf(control)).toEqual([`${START}.json`]);
  });

  test("G3 (CARRY — the base already refuses a real parent): a real parent id refuses with the existing sentence and stages nothing", async () => {
    const f = warmupRoot("g3");
    const armed = await arm(f, { session: () => ({ ...measuredRecord(), parentID: "ses_parent1" }) });
    expect(armed.failure).toBeNull();
    expect(await runCallback(armed.callback, markerEvent())).toBe("reviewer isolation refused: the warm-up session must not have a parent");
    expect(stagedOf(f)).toEqual([]);
  });

  test("G4 (RED, method: the named candidate mutation — ONLY `isExactDenyOnlyPolicy` bypassed; base evidence recorded once in s2a4c-1-g4-base-evidence.md): every non-deny-only policy refuses by name and stages nothing", async () => {
    const absent = { id: WARMUP_SESSION, agent: "asi-review-risk" };
    expect(Object.hasOwn(absent, "permissions")).toBe(false); // positive control: the key really is absent
    const rows: Array<[string, Record<string, unknown>]> = [
      ["an ABSENT permissions key", absent],
      ["effect allow", { ...measuredRecord(), permissions: [{ action: "*", resource: "*", effect: "allow" }] }],
      ["a SECOND rule", { ...measuredRecord(), permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }] }],
      ["a wrong ACTION", { ...measuredRecord(), permissions: [{ action: "read", resource: "*", effect: "deny" }] }],
      ["a wrong RESOURCE", { ...measuredRecord(), permissions: [{ action: "*", resource: "src/**", effect: "deny" }] }],
      ["an EXTRA rule key", { ...measuredRecord(), permissions: [{ action: "*", resource: "*", effect: "deny", reason: "extra" }] }],
    ];
    const policyRefusal = "reviewer isolation refused: the warm-up session does not carry the recorded deny-only policy";
    const stop = "reviewer isolation stopped: launcher warm-up";
    for (const [label, session] of rows) {
      // CANDIDATE: the named policy check is what refuses, and nothing is staged.
      const f = warmupRoot("g4");
      const armed = await arm(f, { session: () => session });
      expect(`${label}:${await runCallback(armed.callback, markerEvent())}`).toBe(`${label}:${policyRefusal}`);
      expect(`${label}:${stagedOf(f).join(",")}`).toBe(`${label}:`);
      // MUTATED CANDIDATE (ONLY `isExactDenyOnlyPolicy` bypassed): the SAME session STAGES, so that check is the reason.
      const candidateMutant = warmupRoot("g4-mut-candidate", { sources: mutatedCandidate });
      const candidateArmed = await arm(candidateMutant, { session: () => session });
      expect(`${label}:${candidateArmed.failure}`).toBe(`${label}:null`);
      expect(`${label}:${await runCallback(candidateArmed.callback, markerEvent())}`).toBe(`${label}:${stop}`);
      expect(`${label}:${stagedOf(candidateMutant).join(",")}`).toBe(`${label}:${START}.json`);
    }
    // G1 CONTROL: the measured policy on the same shape stages, so the refusals above are about the policy alone.
    const control = warmupRoot("g4-control");
    expect(await runCallback((await arm(control)).callback, markerEvent())).toBe(stop);
    expect(stagedOf(control)).toEqual([`${START}.json`]);
  });

  test("G5 (RED, method: base prefix — `persisted.parentID !== null` sees `undefined`): the shared ordinary guard ACCEPTS the measured no-parent-KEY record", async () => {
    const leaf = await loadLeaf();
    expect(Object.hasOwn(persisted(), "parentID")).toBe(false); // positive control: the ordinary fixture has no KEY
    const accepted = await guardFor(leaf).context(contextEvent());
    expect(accepted.system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]); // the event is accepted, not refused
  });

  test("G6 (RED, method: base prefix — the base accepts `null`): the shared ordinary guard REFUSES a present parentID of `null`", async () => {
    const leaf = await loadLeaf();
    await expect(guardFor(leaf, { session: persisted({ parentID: null }) }).context(contextEvent())).rejects.toThrow(
      /the reviewer session must not have a parent/,
    );
    // Control: G5's measured shape on the same guard is accepted, so key presence is the only difference.
    expect((await guardFor(leaf).context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("G7 (CARRY — the base already refuses a real parent): the shared ordinary guard refuses a real parent id", async () => {
    const leaf = await loadLeaf();
    await expect(guardFor(leaf, { session: persisted({ parentID: "ses_parent1" }) }).context(contextEvent())).rejects.toThrow(
      /the reviewer session must not have a parent/,
    );
  });
});

// ── X. S2A-4b-2a-1: the launcher warm-up library (sourced, UNWIRED) ─────────────────────────────────────────────────
// The library is exercised by SOURCING the launcher: that defines the warm-up functions and returns, so these tests never
// start a server, never write a readiness record and never touch the serve path (S2A-4b-2a-2 owns the wiring). The HTTP
// sequence is a FUNCTION-LEVEL double of the ONE transport function, not a stub endpoint.

describe("X. S2A-4b-2a-1 warm-up library, sourced and unwired", () => {
  const START = "e".repeat(32);
  const MANIFEST = "f".repeat(64);
  const PASSWORD = "ab".repeat(32);
  const VERSION = "2.3.2";
  const STOP = "reviewer isolation stopped: launcher warm-up";
  const MARKER = "q178-reviewer-warm-up/v1";
  const ORIGIN = "http://127.0.0.1:4198";
  const SESSION = "ses_warmup-1";
  const PYTHON = /^V2R_BOOTSTRAP_PYTHON="([^"]+)"$/m.exec(readFileSync(CONF, "utf8"))![1]!;
  /** The ONE configured reviewer username, read live from the conf so the pin and the test cannot drift apart. The read is
   * deliberately non-fatal: a missing pin must fail the PIN test with its own message, not crash module load and hide every
   * other row's reason. */
  const confText = readFileSync(CONF, "utf8");
  const USERNAME = /^V2R_WARMUP_USERNAME="([^"]+)"$/m.exec(confText)?.[1] ?? "";
  /** The exact header a correct Basic request carries; `basicAuthorization` is the module-level independent derivation. */
  const EXPECTED_AUTH = basicAuthorization(PASSWORD);
  const FUNCTIONS = [
    "v2r_json_literal", "v2r_warmup_model_json", "v2r_warmup_create_json", "v2r_warmup_binding_json",
    "v2r_publish_warmup_binding", "v2r_warmup_phase", "v2r_warmup_deadline", "v2r_warmup_deadline_check",
    "v2r_warmup_http", "v2r_warmup_http_reason", "v2r_warmup_http_failure", "v2r_json_string_equals",
    "v2r_warmup_session_id", "v2r_warmup_bind_reason", "v2r_validate_warmup_bind",
    "v2r_warmup_admission_reason", "v2r_validate_warmup_admission",
    "v2r_handoff_reason", "v2r_read_handoff", "v2r_warmup_driver",
    "v2r_warmup_version_assignment", "v2r_publish_readiness_record",
  ];
  const shq = (value: string) => `'${value.split("'").join(`'\\''`)}'`;
  let sequence = 0;

  /** One private root: an owner-only control/warmup directory, the fixed location and a place for scripts. */
  function libraryRoot(name: string) {
    sequence += 1;
    const home = join(scratch, `x-${name}-${sequence}`);
    const root = join(home, "reviewer");
    const control = join(root, "control");
    const warmupDir = join(control, "warmup");
    const location = join(root, "location");
    for (const dir of [home, root, control, warmupDir, location]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
    return { home, root, control, warmupDir, location };
  }

  type Root = ReturnType<typeof libraryRoot>;

  /** A FIFO under the private root: a read-write open never reaches EOF, so only a deadline can end the read. */
  function bindingFifo(root: Root, name = "handoff-held.fifo") {
    const path = join(root.home, name);
    const made = run(["mkfifo", "-m", "600", path]);
    expect(made.code).toBe(0);
    return path;
  }

  function shell(root: Root, name: string, body: string, env: Record<string, string> = {}) {
    const file = join(root.home, `${name}.sh`);
    writeFileSync(file, `source ${shq(LAUNCHER)}\n${body}\n`);
    chmodSync(file, 0o600);
    return run(["bash", file], { env: { HOME: root.home, ...env } });
  }

  /** The driver's constants exactly as S2A-4b-2a-2 will pass them from the conf. */
  const driverCall = (root: Root) => [
    "v2r_warmup_driver", `"${PYTHON}"`, `"${ORIGIN}"`, '"asi-review-risk"',
    '"$(v2r_warmup_model_json "openai" "gpt-5.6-sol" "high")"',
    '"q178-reviewer-warm-up"', `"${MARKER}"`, `"${STOP}"`,
    shq(root.warmupDir), '"30"', shq(root.location), `"${START}"`, `"${PASSWORD}"`, `"${MANIFEST}"`, `"${VERSION}"`,
    `"${USERNAME}"`,
  ].join(" ");

  /**
   * `case` rows for the scripted transport double, selected BY REQUEST PHASE (ordinal), assigned to the SAME globals the
   * shipped function fills — so the double runs in the driver's own shell (a `SECONDS` step in a row is observable).
   *
   * S2A-4c-2a: the bind and the later absence read are the SAME `GET /api/session/{id}`, so a key-only `case` cannot tell
   * them apart and would silently answer one with the other's body. Selection is therefore by request ORDINAL, and a
   * request whose method/path does not match the row it lands on REFUSES the transport: a sequence that drifts fails
   * loudly instead of passing on a mis-attributed answer. A request past the last listed row is a transport failure, which
   * is exactly what an unexpected extra request must look like.
   */
  const answers = (...rows: Array<[string, string, string]>) =>
    [
      "    PHASE=$((PHASE + 1))",
      '    case "$PHASE" in',
      ...rows.map(([key, status, payload], index) =>
        `      ${index + 1}) [[ "$method $path" == ${shq(key)} ]] || return 1; V2R_HTTP_STATUS="${status}"; V2R_HTTP_BODY=${shq(payload)}; return 0 ;;`),
      "    esac",
    ].join("\n");

  /**
   * Runs the driver against a scripted double of the ONE transport function. Every request the driver makes is logged
   * as `METHOD|PATH|BODY|USERNAME|BINDING`, so a zero/one-prompt assertion observes the wire sequence itself, not an
   * internal counter — and the BINDING column records, PER REQUEST, whether the launcher had published the binding yet
   * (plan D3: ABSENT at the bind GET, PRESENT at the seam).
   */
  function scripted(root: Root, name: string, responses: string) {
    const log = join(root.home, `${name}.log`);
    const bindingPath = join(root.warmupDir, `${START}.binding.json`);
    const body = [
      `LOG=${shq(log)}`, `BINDING=${shq(bindingPath)}`, ': > "$LOG"', "PHASE=0",
      "v2r_warmup_http() {",
      '  local method="$3" path="$4" body="$5" user="$6" state="ABSENT"',
      '  V2R_HTTP_STATUS=""',
      '  V2R_HTTP_BODY=""',
      '  [[ -f "$BINDING" ]] && state="PRESENT"',
      '  printf "%s|%s|%s|%s|%s\\n" "$method" "$path" "$body" "$user" "$state" >>"$LOG"',
      responses,
      "  return 1",
      "}",
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
      'printf "SESSION=%s\\n" "$V2R_WARMUP_SESSION"',
      'printf "MARKER_ID=%s\\n" "$V2R_WARMUP_MARKER_ID"',
    ].join("\n");
    const result = shell(root, name, body);
    const field = (key: string) => result.out.split("\n").find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
    const requests = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((entry) => entry.length > 0).map((entry) => entry.split("|")) : [];
    return { result, rc: field("RC"), error: field("ERROR"), session: field("SESSION"), markerId: field("MARKER_ID"), requests };
  }

  const count = (requests: string[][], method: string, path: string) => requests.filter(([m, p]) => m === method && p === path).length;

  /** The recorded PRE-PROMPT bind body this fixture's own identities produce (S0e-w: ten keys, NO `parentID` key). */
  const bindBody = (root: Root, model = `{"id":"gpt-5.6-sol","providerID":"openai","variant":"high"}`, mutate?: (data: Record<string, unknown>) => void) => {
    const data: Record<string, unknown> = {
      agent: "asi-review-risk",
      cost: 0,
      id: SESSION,
      location: { directory: root.location },
      model: JSON.parse(model),
      permissions: [{ action: "*", effect: "deny", resource: "*" }],
      projectID: "proj_warmup",
      time: { created: 0, updated: 0 },
      title: "q178-reviewer-warm-up",
      tokens: {},
    };
    if (mutate) mutate(data);
    return JSON.stringify({ data });
  };

  /** The 4c-2b wire prefix in REQUEST ORDER: info, create, bind, ONE admission, then the terminal readback page. */
  const admission = (over: Record<string, unknown> = {}) => {
    const data: Record<string, unknown> = { id: "msg_warmup-1", sessionID: SESSION, type: "user", payload: { text: MARKER } };
    Object.assign(data, over);
    return JSON.stringify({ data, delivery: "steer" });
  };
  /** S0e-w2 recorded records, with the harness's reduced ids/timestamps (ADAPTATION listed in the fixture). */
  const idleRecord = (over: Record<string, unknown> = {}) => ({
    id: "msg_warmup-2", time: { created: 1796231703087 }, type: "idle", outcome: "failed",
    error: { type: "unknown", message: STOP }, ...over,
  });
  const userRecord = (over: Record<string, unknown> = {}) => ({
    id: "msg_warmup-1", time: { created: 1796231702081 }, text: MARKER, type: "user", ...over,
  });
  const messagePage = (records: unknown[], cursor: unknown = { previous: null, next: null }) => JSON.stringify({ data: records, cursor });
  const terminalBody = (idle: unknown = idleRecord(), user: unknown = userRecord()) => messagePage([idle, user]);
  const pendingEmptyBody = () => messagePage([]);
  const pendingUserBody = (user: unknown = userRecord()) => messagePage([user]);
  const MESSAGE_PATH = `/api/session/${SESSION}/message?limit=3`;
  /** The recorded post-DELETE absence body: the bound session ID appears in BOTH occurrences (ADAPTATION: the probe's
   * synthetic ID is replaced by this harness's bound ID; the tag, message template and key set stay recorded). */
  const absentBody = (session = SESSION) => JSON.stringify({ _tag: "SessionNotFoundError", sessionID: session, message: `Session not found: ${session}` });
  const cleanupTail = (): Array<[string, string, string]> => [
    [`DELETE /api/session/${SESSION}`, "204", ""],
    [`GET /api/session/${SESSION}`, "404", absentBody()],
  ];
  const wirePrefix = (root: Root, createBody = `{"data":{"id":"${SESSION}"}}`, bind = bindBody(root), prompt = admission(), message = terminalBody()): Array<[string, string, string]> => [
    ["GET /api/info", "200", `{"version":"${VERSION}"}`],
    ["POST /api/session", "200", createBody],
    [`GET /api/session/${SESSION}`, "200", bind],
    [`POST /api/session/${SESSION}/prompt`, "200", prompt],
    [`GET ${MESSAGE_PATH}`, "200", message],
    ...cleanupTail(),
  ];

  /**
   * A REAL loopback HTTP double: a Python `http.server` child bound to 127.0.0.1:4198, scripted per request, that records
   * the method, path, body length, the Authorization SCHEME and a verdict comparing the received Basic value with the
   * expected one. The credential itself is never recorded and never appears in the log: the expectation is computed here
   * and delivered on the child's stdin, and the log carries only `MATCH`/`MISMATCH`.
   *
   * It also makes "the binding exists at the moment the prompt is served" part of the oracle: when it serves the prompt
   * route it stats the binding path from its own plan and records the result, so a driver that published nothing (or
   * published after the prompt) cannot pass.
   */
  const LOOPBACK_DOUBLE = `
import json, os, sys, base64, time
from http.server import BaseHTTPRequestHandler, HTTPServer

plan_path, log_path = sys.argv[1], sys.argv[2]
with open(plan_path, "r", encoding="utf-8") as handle:
    plan = json.load(handle)
expected_b64 = sys.stdin.readline().strip()
binding_path = plan["bindingPath"]
routes = plan["routes"]

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    def log_message(self, *args):
        return
    def _serve(self, method):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        auth = self.headers.get("Authorization") or ""
        # S2A-4c-2a: ROUTE SELECTION COMES FIRST, then that route's credential. The bind and the later absence read are the
        # same "GET /api/session/<id>"; choosing the route by "first entry that declares expected" let an absence-only
        # credential mismatch reject an earlier bind on the same path. The selected route is the first unconsumed one that
        # matches method and path (in PLAN ORDER, which is request order), and only ITS expected value decides the credential.
        chosen = None
        for route in routes:
            if route["method"] != method or route["path"] != self.path:
                continue
            if route.get("once") and route.get("_used"):
                continue
            chosen = route
            if route.get("once"):
                route["_used"] = True
            break
        route_expected = None if chosen is None else chosen.get("expected")
        wanted = expected_b64 if route_expected is None else route_expected
        if auth.startswith("Basic "):
            scheme, verdict = "Basic", ("MATCH" if auth[len("Basic "):] == wanted else "MISMATCH")
        elif auth.startswith("Bearer "):
            scheme, verdict = "Bearer", "WRONG-SCHEME"
        elif auth == "":
            scheme, verdict = "none", "ABSENT"
        else:
            scheme, verdict = auth.split(" ", 1)[0], "UNKNOWN-SCHEME"
        binding = "-"
        if chosen is not None and chosen.get("checkBinding"):
            binding = "PRESENT" if os.path.isfile(binding_path) else "ABSENT"
        with open(log_path, "a", encoding="utf-8") as log:
            # B1: the body itself is the seventh column, so a live positive control can require the ACTUAL create object
            # and prompt marker rather than only a method/path/authentication sequence.
            log.write("|".join([method, self.path, scheme, verdict, binding, str(len(body)), body.decode("utf-8", "replace")]) + "\\n")
        if method == "POST" and length <= 0:
            # A POST without a Content-Length is not a request the measured wire contract can satisfy.
            self.send_response(400)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if verdict != "MATCH":
            # The response is DECIDED by the Authorization actually received: a missing, wrong, Bearer or unknown-scheme
            # credential gets 401 whatever the plan says, so a scripted 200 can never be observed on an unauthenticated
            # request. 401 is therefore never a scripted absence answer either.
            payload = b'{"message":"unauthorized"}'
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        status = 500 if chosen is None else chosen["status"]
        if method == "DELETE":
            with open(log_path + ".delete", "a", encoding="utf-8") as observed:
                observed.write(str(status) + "|" + verdict + "\\n")
        if chosen is not None and "bodyB64" in chosen:
            payload = base64.b64decode(chosen["bodyB64"])
        else:
            payload = b"" if chosen is None else chosen.get("body", "").encode("utf-8")
        # B3: this route declares MORE than is written and then closes, so the client receives a syntactically complete
        # body that is shorter than its own Content-Length — an interrupted message, not a different answer.
        declared = len(payload) + (chosen.get("short", 0) if chosen is not None else 0)
        if chosen is not None and chosen.get("dribbleHeaders"):
            # Plan:315: dribble the HEADERS too, so the client's header read is an active stream across the deadline.
            self.wfile.write(("HTTP/1.0 " + str(status) + " OK\\r\\nContent-Type: application/json\\r\\n").encode())
            self.wfile.flush()
            time.sleep(chosen["dribbleHeaders"] / 2)
            self.wfile.write(("Content-Length: " + str(declared) + "\\r\\n\\r\\n").encode())
            self.wfile.flush()
        else:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(declared))
            self.end_headers()
        # S2A-4c-2b deadline rows: delay leaves the socket idle after the headers; dribble keeps it ACTIVE by writing
        # half a well-formed body, pausing past the deadline, then writing the rest. Neither is an ordinary timeout.
        if chosen is not None and chosen.get("delay"):
            time.sleep(chosen["delay"])
        if chosen is not None and chosen.get("dribble"):
            # An ACTIVE stream past the whole budget: small chunks with gaps SHORTER than the remaining timeout,
            # for at least the dribble budget in seconds. The helper must interrupt a read; a completed body cannot prove it.
            until = time.monotonic() + chosen["dribble"]
            try:
                while time.monotonic() < until:
                    self.wfile.write(payload[:256])
                    self.wfile.flush()
                    time.sleep(0.25)
            except (BrokenPipeError, ConnectionResetError):
                if chosen.get("dribbleMark"):
                    open(chosen["dribbleMark"], "w").close()
        else:
            self.wfile.write(payload)

    def do_GET(self):
        self._serve("GET")
    def do_POST(self):
        self._serve("POST")
    def do_DELETE(self):
        self._serve("DELETE")

server = HTTPServer(("127.0.0.1", 4198), Handler)
open(plan["readyPath"], "w", encoding="utf-8").close()
server.serve_forever()
`;

  interface DoubleRoute { method: string; path: string; status: number; body: string; bodyB64?: string; expected?: string; once?: boolean; checkBinding?: boolean; short?: number; delay?: number; dribble?: number; dribbleHeaders?: number; dribbleMark?: string }

  /** Waits for a child to EXIT (bounded), so its listener port is released before any later bind. A kill that is never
   * reaped would leave 4198 held and make the NEXT double's bind fail for the wrong reason. The wait is a real
   * `child.exited` await, never a blocking sleep loop: a blocked thread would also block the exit notification. */
  async function reap(child: ReturnType<typeof Bun.spawn>, budgetMs = 5000) {
    const winner = await Promise.race([
      child.exited.then(() => "exited" as const),
      Bun.sleep(budgetMs).then(() => "timeout" as const),
    ]);
    return winner === "exited";
  }

  /**
   * Starts the loopback double, runs `body` (a shell script sourced against the launcher) while it is listening, and always
   * tears the child down AND waits for it to exit. Fails the test if the double cannot bind 127.0.0.1:4198 rather than
   * silently weakening the pinned origin.
   */
  function withLoopback(root: Root, name: string, routes: DoubleRoute[], body: string, waitFor = "") {
    return withLoopbackForcedExpectation(root, name, Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64"), routes, body, waitFor);
  }

  /** The same double with an EXPLICIT expected Basic value, so a wrong-credential control can be run against it. */
  async function withLoopbackForcedExpectation(root: Root, name: string, expected: string, routes: DoubleRoute[], body: string, waitFor = "") {
    const script = join(root.home, `${name}-double.py`);
    const plan = join(root.home, `${name}-plan.json`);
    const ready = join(root.home, `${name}-ready`);
    const log = join(root.home, `${name}-http.log`);
    writeFileSync(script, LOOPBACK_DOUBLE);
    writeFileSync(log, "");
    writeFileSync(`${log}.delete`, "");
    writeFileSync(plan, JSON.stringify({ bindingPath: join(root.warmupDir, `${START}.binding.json`), readyPath: ready, routes }));
    const child = Bun.spawn([PYTHON, "-I", "-S", "-B", script, plan, log], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
    // The expectation may be a full header value (`Basic <b64>`) or bare base64; the double compares base64 only.
    child.stdin.write(`${expected.replace(/^Basic /, "")}\n`);
    child.stdin.end();
    // Wait for the listener (or fail loudly: a double that never bound makes every assertion vacuous).
    let bound = false;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (existsSync(ready)) { bound = true; break; }
      Bun.sleepSync(25);
    }
    if (!bound) {
      child.kill();
      await reap(child);
      throw new Error("the loopback double could not bind 127.0.0.1:4198; the pinned origin is not weakened");
    }
    try {
      const result = shell(root, name, body);
      if (waitFor) {
        const until = Date.now() + 5000;
        while (!existsSync(waitFor) && Date.now() < until) await Bun.sleep(20);
        expect(existsSync(waitFor)).toBe(true); // the double OBSERVED the peer close before teardown
      }
      return result;
    } finally {
      child.kill();
      // The child must be GONE before this helper returns: the next double binds the same literal port.
      if (!(await reap(child))) throw new Error("the loopback double did not exit after termination; the next bind is not proven");
    }
  }

  /** The recorded wire rows of the loopback double: `METHOD|PATH|SCHEME|VERDICT|BINDING|BYTES`. */
  const wireOf = (root: Root, name: string) =>
    readFileSync(join(root.home, `${name}-http.log`), "utf8").split("\n").filter((line) => line.length > 0).map((line) => line.split("|"));

  test("source guard: sourcing defines the library only; the same bytes still refuse when executed", () => {
    const root = libraryRoot("guard");
    const sentinel = join(root.home, "spawned");
    const stubs = join(root.home, "stub-bin");
    mkdirSync(stubs, { recursive: true, mode: 0o700 });
    for (const name of ["python3", "realpath", "stat", "mkdir", "chmod", "rm", "ln", "nono", "basename", "dirname", "head", "tr", "id", "cut", "grep", "wc"]) {
      const stub = join(stubs, name);
      writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' ${name} >> "$SENTINEL"\nexit 1\n`);
      chmodSync(stub, 0o700);
    }
    const body = [
      "umask 0022",
      `source ${shq(LAUNCHER)}`,
      ...FUNCTIONS.map((fn) => `declare -F ${fn} >/dev/null 2>&1 && printf 'FN %s\\n' ${fn}`),
      "declare -F refuse >/dev/null 2>&1 && printf 'PRELUDE-RAN\\n'",
      'printf "OPTS=%s UMASK=%s\\n" "$-" "$(umask)"',
      'printf "AFTER\\n"',
    ].join("\n");
    const sourced = run(["bash", "-c", body], { env: { HOME: root.home, PATH: `${stubs}:/usr/bin:/bin`, SENTINEL: sentinel } });
    expect(sourced.code).toBe(0);
    expect(sourced.err).toBe("");
    for (const fn of FUNCTIONS) expect(sourced.out).toContain(`FN ${fn}`);
    expect(sourced.out).not.toContain("PRELUDE-RAN"); // the prelude never ran
    const opts = /OPTS=([^ ]*) UMASK=([0-7]+)/.exec(sourced.out)!;
    expect(opts[1]).not.toContain("e"); // no errexit added
    expect(opts[1]).not.toContain("u"); // no nounset added
    expect(opts[2]).toBe("0022"); // the caller's umask survives
    expect(sourced.out).toContain("AFTER"); // sourcing never exits
    expect(existsSync(sentinel)).toBe(false); // sourcing spawns nothing
    // The SAME BYTES executed directly still run the prelude in its original order and refuse, and the assertion is now
    // MODE-INDEPENDENT (Tier 2 suite finding B6: the checkout copy restored under umask 0002 is 0775, so executing the
    // checkout file in place fired the launcher's own launcher-mode refusal first and masked everything else). The copy is
    // private, fixed at 0755, and is the ONLY thing executed; nothing chmods the checkout and nothing relaxes the
    // launcher's mode check.
    const copyDir = join(root.home, "exec-copy");
    mkdirSync(copyDir, { recursive: true, mode: 0o700 });
    chmodSync(copyDir, 0o700);
    const copy = join(copyDir, basename(LAUNCHER));
    copyFileSync(LAUNCHER, copy);
    chmodSync(copy, 0o755);
    expect(readFileSync(copy)).toEqual(readFileSync(LAUNCHER)); // the executed bytes ARE the launcher's bytes
    expect(statSync(copy).mode & 0o777).toBe(0o755); // mode-independent: never the checkout's mode
    // The copy sits alone in a private directory, so the prelude reaches its FIRST source-file gate (both confs are absent
    // beside it) and refuses with exit 3 — the same refusal the checkout would have produced under any umask, because the
    // mode of the checkout is no longer an input. The start-directory refusal itself stays covered by the E-group launcher
    // tests, which run the real checkout with its confs present.
    const executed = run(["bash", copy], { cwd: root.home, env: { HOME: root.home } });
    expect(executed.code).toBe(3);
    expect(executed.err).toContain("the reviewer launcher config is not a regular file");
    // Positive control for the mode-independence claim: the SAME copy at a group-writable mode refuses with the
    // launcher-mode message instead — proving the earlier failure was the mode gate, not the bytes.
    chmodSync(copy, 0o775);
    const groupWritable = run(["bash", copy], { cwd: root.home, env: { HOME: root.home } });
    expect(groupWritable.err).toContain("must not be group/other writable");
    chmodSync(copy, 0o755);
    const restored = run(["bash", copy], { cwd: root.home, env: { HOME: root.home } });
    expect(restored.err).toContain("the reviewer launcher config is not a regular file");
  });

  test("the handoff reader accepts ONE framed line and refuses every other shape", () => {
    const root = libraryRoot("handoff");
    const line = (manifest: string, start: string, password: string) => `q178-handoff/v1 ${start} ${manifest} ${password}`;
    const body = [
      "ATTEMPT() {",
      '  local start="" manifest="" password=""',
      `  if v2r_read_handoff "${PYTHON}" 3 "$1" 5 start manifest password; then`,
      '    printf "OK %s %s %s\\n" "$start" "$manifest" "${#password}"',
      "  else",
      '    printf "REFUSE %s\\n" "$V2R_HANDOFF_ERROR"',
      "  fi",
      "}",
      `exec 3<<<${shq(line(MANIFEST, START, PASSWORD))}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(line(MANIFEST, START, PASSWORD).replace("q178-handoff/v1", "q178-handoff/v2"))}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(line(MANIFEST, START.toUpperCase(), PASSWORD))}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(`${line(MANIFEST, START, PASSWORD)}\n${line(MANIFEST, START, PASSWORD)}`)}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(line(MANIFEST, START, "a".repeat(66)))}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(line("a".repeat(64), START, PASSWORD))}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(line(MANIFEST, START, "a".repeat(1100)))}; ATTEMPT ${shq(MANIFEST)}`,
      // A fourth field is not the three-field frame, even when every field is well formed.
      `exec 3<<<${shq(`${line(MANIFEST, START, PASSWORD)} extra`)}; ATTEMPT ${shq(MANIFEST)}`,
      // B2: SAME WIDTH, NON-HEX. The old allowlist admitted any lowercase letter plus `-`, `_` and `.`, so each row is a
      // malformed generation, digest or credential of exactly the right length that the old reader returned as success:
      // one non-hex row PER FIELD, then one uppercase-hex row per field.
      `exec 3<<<${shq(line(MANIFEST, "g".repeat(32), PASSWORD))}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(line("g".repeat(64), START, PASSWORD))}; ATTEMPT ${shq("g".repeat(64))}`,
      `exec 3<<<${shq(line(MANIFEST, START, "g".repeat(64)))}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(line(MANIFEST, START.toUpperCase(), PASSWORD))}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(line(MANIFEST.toUpperCase(), START, PASSWORD))}; ATTEMPT ${shq(MANIFEST)}`,
      `exec 3<<<${shq(line(MANIFEST, START, PASSWORD.toUpperCase()))}; ATTEMPT ${shq(MANIFEST)}`,
    ].join("\n");
    const result = shell(root, "handoff", body);
    expect(result.err).toBe("");
    expect(result.out.split("\n").filter((entry) => entry.length > 0)).toEqual([
      `OK ${START} ${MANIFEST} ${PASSWORD.length}`,
      "REFUSE the warm-up handoff is not the framed q178-handoff/v1 line",
      "REFUSE the warm-up handoff start ID is not a 32-hex generation",
      "REFUSE the warm-up handoff carries more than one line",
      "REFUSE the warm-up handoff password is not a 64-hex credential",
      "REFUSE the warm-up handoff manifest digest differs from the launcher's measurement",
      "REFUSE the warm-up handoff exceeds 1024 bytes",
      "REFUSE the warm-up handoff is not the framed q178-handoff/v1 line",
      "REFUSE the warm-up handoff start ID is not a 32-hex generation",
      "REFUSE the warm-up handoff manifest digest is not a 64-hex SHA-256",
      "REFUSE the warm-up handoff password is not a 64-hex credential",
      "REFUSE the warm-up handoff start ID is not a 32-hex generation",
      "REFUSE the warm-up handoff manifest digest is not a 64-hex SHA-256",
      "REFUSE the warm-up handoff password is not a 64-hex credential",
    ]);
  });

  test("the handoff reader refuses a NUL byte, a missing terminator and an unclosed frame before ONE absolute deadline", () => {
    const root = libraryRoot("handoff-bytes");
    const prefix = Buffer.from(`q178-handoff/v1 ${START} ${MANIFEST} `);
    // A NUL in the credential is refused where it appears: `read -n1` reports it as an empty char with status 0.
    const nul = Buffer.concat([prefix, Buffer.from("aa"), Buffer.from([0]), Buffer.from("bb\n")]);
    const nulPath = join(root.home, "nul");
    writeFileSync(nulPath, nul);
    const attempt = (label: string, fd: string, budget: string) => [
      `  printf '${label}: '`,
      '  local start="" manifest="" password=""',
      `  if v2r_read_handoff "${PYTHON}" ${fd} ${shq(MANIFEST)} ${budget} start manifest password; then`,
      '    printf "OK %s %s %s\\n" "$start" "$manifest" "${#password}"',
      "  else",
      '    printf "REFUSE %s\\n" "$V2R_HANDOFF_ERROR"',
      "  fi",
    ];
    const body = [
      "ATTEMPT_FILE() {",
      ...attempt("NUL", "3", "3"),
      "}",
      "ATTEMPT_TRUNC() {",
      ...attempt("TRUNC", "4", "3"),
      "}",
      "ATTEMPT_HELD() {",
      ...attempt("HELD", "5", "1"),
      "}",
      `exec 3<${shq(nulPath)}; ATTEMPT_FILE`,
      // NO TERMINATOR, then EOF: the frame ends without its newline, so the reader sees EOF where a terminator belongs.
      `exec 4<${shq(join(root.home, "no-terminator"))}; ATTEMPT_TRUNC`,
      // NO TERMINATOR AND NO EOF: a FIFO opened READ-WRITE never reaches EOF (the reader holds the write end), so the ONE
      // absolute deadline is the only thing that can end this read — a per-read timeout restart would never fire.
      `exec 5<>${shq(bindingFifo(root))}; printf '%s' ${shq(`${prefix}aa`)} >&5; ATTEMPT_HELD`,
    ].join("\n");
    writeFileSync(join(root.home, "no-terminator"), Buffer.concat([prefix, Buffer.from("aa")]));
    const started = Date.now();
    const result = shell(root, "handoff-bytes", body);
    const elapsed = Date.now() - started;
    expect(result.err).toBe("");
    expect(result.out.split("\n").filter((entry) => entry.length > 0)).toEqual([
      "NUL: REFUSE the warm-up handoff contains a NUL byte",
      "TRUNC: REFUSE the warm-up handoff ended before its terminator",
      "HELD: REFUSE the warm-up handoff did not arrive before its deadline",
    ]);
    // The deadline really elapsed: the read blocked for its budget instead of returning at once.
    expect(elapsed).toBeGreaterThanOrEqual(900);
  });

  test("B2: an unreadable descriptor refuses as a READ failure, distinctly from EOF", () => {
    const root = libraryRoot("handoff-read-error");
    // A WRITE-ONLY descriptor is readable by select() but os.read fails (EBADF). The old reader mapped that error to an
    // empty read, which the EOF check accepted as a clean close: the run then continued on a frame that never arrived.
    const sink = join(root.home, "write-only");
    const body = [
      "ATTEMPT() {",
      '  local start="" manifest="" password=""',
      `  if v2r_read_handoff "${PYTHON}" "$1" ${shq(MANIFEST)} 3 start manifest password; then`,
      '    printf "OK\\n"',
      "  else",
      '    printf "REFUSE %s\\n" "$V2R_HANDOFF_ERROR"',
      "  fi",
      "}",
      `exec 3>${shq(sink)}; ATTEMPT 3`,
    ].join("\n");
    const result = shell(root, "handoff-read-error", body);
    expect(result.err).toBe("");
    expect(result.out.split("\n").filter((entry) => entry.length > 0)).toEqual([
      "REFUSE the warm-up handoff descriptor failed while being read",
    ]);
    // The refusal is NOT the EOF one: the two causes are reported apart.
    expect(result.out).not.toContain("ended before its terminator");
  });

  test("B2: a valid terminated frame shares ONE deadline with its EOF check", () => {
    const root = libraryRoot("handoff-shared-budget");
    // DISCRIMINATING: the newline arrives only after a MEANINGFUL part of the budget is spent, and the writer's EOF is
    // held until AFTER the original deadline — but INSIDE a fresh close budget from the terminator. A reader granting the
    // close check its own budget would read that EOF as a clean close and ACCEPT; only a shared absolute deadline refuses.
    //   budget 3s | newline at 2.0s | EOF at 4.0s | original deadline 3.0s | fresh close budget would end at 5.0s
    const line = `q178-handoff/v1 ${START} ${MANIFEST} ${PASSWORD}`;
    const body = [
      "ATTEMPT() {",
      '  local start="" manifest="" password=""',
      `  if v2r_read_handoff "${PYTHON}" 3 ${shq(MANIFEST)} 3 start manifest password; then`,
      '    printf "OK\\n"',
      "  else",
      '    printf "REFUSE %s\\n" "$V2R_HANDOFF_ERROR"',
      "  fi",
      "}",
      // A process-substitution pipe (never a read-write FIFO): the parent holds ONLY the read end, so the writer's exit is
      // a REAL EOF. The frame goes out at once; the terminator lands at 2s and the writer exits at 4s.
      `exec 3< <(printf '%s' ${shq(line)}; sleep 2; printf '\\n'; sleep 2)`,
      "ATTEMPT",
    ].join("\n");
    const started = Date.now();
    const result = shell(root, "handoff-shared-budget", body);
    const elapsed = Date.now() - started;
    expect(result.err).toBe("");
    expect(result.out.split("\n").filter((entry) => entry.length > 0)).toEqual([
      "REFUSE the warm-up handoff did not close after its line",
    ]);
    // It gave up at the ORIGINAL deadline (~3s), not at the fresh close budget (~5s), and the frame phase really consumed
    // the sender's delay: a reader that rejected the frame early would have finished long before.
    expect(elapsed).toBeGreaterThanOrEqual(2800);
    expect(elapsed).toBeLessThan(4600);
  });

  test("B2: an oversized frame refuses at the bound with NO terminator in the stream", () => {
    const root = libraryRoot("handoff-oversize-open");
    // 1100 good bytes and then nothing: the reader must refuse at byte 1025 rather than wait for a newline that never
    // comes, and the sender's write end stays open so no EOF can end the read either.
    const body = [
      "ATTEMPT() {",
      '  local start="" manifest="" password=""',
      `  if v2r_read_handoff "${PYTHON}" 3 ${shq(MANIFEST)} 5 start manifest password; then`,
      '    printf "OK\\n"',
      "  else",
      '    printf "REFUSE %s\\n" "$V2R_HANDOFF_ERROR"',
      "  fi",
      "}",
      `exec 3<>${shq(bindingFifo(root, "oversize-open.fifo"))}`,
      `printf '%s' ${shq(`q178-handoff/v1 ${START} ${MANIFEST} ${"a".repeat(1100)}`)} >&3`,
      "ATTEMPT",
    ].join("\n");
    const started = Date.now();
    const result = shell(root, "handoff-oversize-open", body);
    const elapsed = Date.now() - started;
    expect(result.err).toBe("");
    expect(result.out.split("\n").filter((entry) => entry.length > 0)).toEqual([
      "REFUSE the warm-up handoff exceeds 1024 bytes",
    ]);
    // At the BOUND, not at the deadline: a reader that waited for a terminator would have spent the whole budget.
    expect(elapsed).toBeLessThan(3000);
  });

  /**
   * B3: the pinned Python client refuses a body that is not the COMPLETE document BEFORE anything crosses into the shell.
   * Every row drives the SHIPPED transport against a real loopback listener, so the assertion observes the wire: the body
   * is over the cap, undecodable, NUL-bearing or not JSON, and `v2r_warmup_http` must fail with its refusal code kept
   * apart — never hand a truncated or lossy body to a parser.
   */
  test("B3: the transport refuses an over-cap, undecodable, NUL-bearing or non-JSON body before the shell sees it", async () => {
    const root = libraryRoot("b3-body");
    const probe = [
      `ABS="$(v2r_warmup_deadline "${PYTHON}" 30)"`,
      `v2r_warmup_http "${PYTHON}" "${ORIGIN}" "GET" "/api/info" "" "${USERNAME}" "$ABS" "info" <<<"${PASSWORD}"; CALLRC=$?`,
      `printf "CALLRC=%s CODE=[%s] STATUS=[%s] BYTES=[%s] BODY_LEN=%s DIAG=[%s]\\n" "$CALLRC" "\${V2R_HTTP_REFUSAL}" "\${V2R_HTTP_STATUS}" "\${V2R_HTTP_BYTES}" "\${#V2R_HTTP_BODY}" "\${V2R_WARMUP_DIAG:-}"`,
    ].join("\n");
    // One route per run: each body must be refused on its own, and the listener is torn down between runs.
    const rows: Array<[string, DoubleRoute, string]> = [
      ["over the cap", { method: "GET", path: "/api/info", status: 200, body: "", bodyB64: Buffer.from(`{"pad":"${"a".repeat(70000)}"}`).toString("base64") }, "CALLRC=5 CODE=[5] STATUS=[] BYTES=[] BODY_LEN=0"],
      ["undecodable UTF-8", { method: "GET", path: "/api/info", status: 200, body: "", bodyB64: Buffer.from([0x7b, 0x80, 0x7d]).toString("base64") }, "CALLRC=6 CODE=[6] STATUS=[] BYTES=[] BODY_LEN=0"],
      ["a raw NUL", { method: "GET", path: "/api/info", status: 200, body: "", bodyB64: Buffer.from('{"a":"\u0000"}').toString("base64") }, "CALLRC=7 CODE=[7] STATUS=[] BYTES=[] BODY_LEN=0"],
      ["a non-JSON body", { method: "GET", path: "/api/info", status: 200, body: "not json at all" }, "CALLRC=8 CODE=[8] STATUS=[] BYTES=[] BODY_LEN=0"],
      // B3: the body PARSES as a complete JSON document, but the response declared more bytes than it delivered and then
      // closed. Rounding that up to "a body" would accept an interrupted message as a valid answer.
      ["an incomplete declared body", { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}`, short: 4096 }, "CALLRC=9 CODE=[9] STATUS=[] BYTES=[] BODY_LEN=0"],
      // The non-2xx branch feeds the SAME framing check: an incomplete error body is refused, not read as a status.
      ["an incomplete non-2xx body", { method: "GET", path: "/api/info", status: 404, body: '{"name":"NotFound"}', short: 4096 }, "CALLRC=9 CODE=[9] STATUS=[] BYTES=[] BODY_LEN=0"],
      // Precedence: the SAME response is ALSO over the cap, and over-cap wins.
      ["over the cap and short", { method: "GET", path: "/api/info", status: 200, body: "", bodyB64: Buffer.from(`{"pad":"${"a".repeat(70000)}"}`).toString("base64"), short: 4096 }, "CALLRC=5 CODE=[5] STATUS=[] BYTES=[] BODY_LEN=0"],
      // Positive control: the SAME route and the SAME client accept a complete document and report its RECEIVED byte count.
      ["a complete document", { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` }, `CALLRC=0 CODE=[] STATUS=[200] BYTES=[${`{"version":"${VERSION}"}`.length}] BODY_LEN=${`{"version":"${VERSION}"}`.length}`],
    ];
    for (const [label, route, expected] of rows) {
      const caseRoot = libraryRoot(`b3-body-${label.replace(/\W+/g, "-")}`);
      const text = await withLoopback(caseRoot, "b3body", [route], probe);
      const lines = text.out.split("\n").filter((entry) => entry.length > 0);
      expect(`${label}:${lines.join(" ")}`).toBe(`${label}:${expected} DIAG=[Q178-HTTP-PRE info Q178-HTTP-POST info ]`);
      // The refusal never lands in a variable the shell would parse: the status and byte line are empty. Both diagnostics
      // are observable, so a deadline or body refusal cannot be mistaken for a request that never crossed the boundary.
      expect(`${label}:${text.out.includes("Q178-HTTP-PRE info") && text.out.includes("Q178-HTTP-POST info")}`).toBe(`${label}:true`);
      expect(text.out.indexOf("Q178-HTTP-PRE info")).toBeLessThan(text.out.indexOf("Q178-HTTP-POST info"));
    }
  });

  test("B3: the D6 framing-shape refusal keeps code 12 and its sentence through the helper", async () => {
    const root = libraryRoot("b3-code12");
    const probe = [
      `ABS="$(v2r_warmup_deadline ${JSON.stringify(PYTHON)} 30)"`,
      `v2r_warmup_http "${PYTHON}" "${ORIGIN}" "DELETE" "/api/session/test" "" "${USERNAME}" "$ABS" "cleanup" <<<"${PASSWORD}"; RC=$?`,
      'printf "RC=%s CODE=[%s] SENTENCE=[%s]\\n" "$RC" "$V2R_HTTP_REFUSAL" "$(v2r_warmup_http_reason "$V2R_HTTP_REFUSAL")"',
    ].join("\n");
    const text = await withLoopback(root, "b3code12", [
      { method: "DELETE", path: "/api/session/test", status: 200, body: "x" },
    ], probe);
    expect(probeLine(text.out)).toContain("CODE=[12]");
    expect(probeLine(text.out)).toContain("zero body bytes and no positive Content-Length");
  });

  /**
   * B3: the double DECIDES its response from the Authorization it actually received, so an unauthenticated read can never
   * be observed as the scripted answer. Two shapes are exercised: the shipped driver presenting a credential the listener
   * does not accept, and a request carrying NO Authorization header at all (401, recorded as ABSENT). Neither may be read
   * as agreement.
   *
   * S2A-4c-2a: the reachable authenticated READ in this unit is the persisted BIND, so that is the route these controls
   * point at; the absence-readback form of the same oracle returns with the DELETE in 4c-3b. Both controls are kept.
   */
  test("B3: an absent or invalid credential at the bind read is never accepted as a bind", async () => {
    // Shape 1: invalid credential on the BIND route. Every other route accepts the driver's real Basic value.
    const root = libraryRoot("b3-bind-invalid");
    const body = [
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    const wrong = Buffer.from("opencode:not-the-password").toString("base64");
    const invalid = await withLoopback(root, "b3ri", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
      { method: "POST", path: "/api/session", status: 200, body: `{"data":{"id":"${SESSION}"}}` },
      // The bind route accepts a DIFFERENT Basic value, so the driver's own credential is a MISMATCH here.
      { method: "GET", path: `/api/session/${SESSION}`, status: 200, body: bindBody(root), expected: wrong },
    ], body);
    expect(invalid.out).toContain("RC=1");
    expect(invalid.out).toContain("ERROR=the warm-up session bind did not answer 200");
    // No binding was published: an unauthenticated bind can never produce one.
    expect(readdirSync(root.warmupDir)).toEqual([]);
    const wire = wireOf(root, "b3ri");
    const bind = wire.filter(([method, path]) => `${method} ${path}` === `GET /api/session/${SESSION}`);
    expect(bind).toHaveLength(1);
    // The listener really answered 401 because the VALUE did not match: the scripted 200 never reached the client.
    expect(bind[0]![2]).toBe("Basic");
    expect(bind[0]![3]).toBe("MISMATCH");

    // Shape 2: NO Authorization header at all. A raw request to the same route is answered 401 by the listener itself,
    // which records the scheme as `none`: a scripted 200 is unreachable without a credential.
    const rawRoot = libraryRoot("b3-bind-absent");
    const script = join(rawRoot.home, "no-auth.py");
    writeFileSync(script, [
      "import sys, urllib.request",
      "server, path = sys.argv[1], sys.argv[2]",
      "opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))",
      "try:",
      "    print(opener.open(server + path, timeout=5).status)",
      "except Exception as error:",
      "    print(getattr(error, 'code', 'ERR'))",
    ].join("\n"));
    const raw = await withLoopback(rawRoot, "b3ra", [
      { method: "GET", path: `/api/session/${SESSION}`, status: 200, body: bindBody(rawRoot) },
    ], `"${PYTHON}" -I -S -B ${shq(script)} "${ORIGIN}" "/api/session/${SESSION}"`);
    expect(raw.out.trim()).toBe("401");
    const rawWire = wireOf(rawRoot, "b3ra");
    expect(rawWire).toHaveLength(1);
    expect(rawWire[0]![2]).toBe("none"); // no credential was sent
    expect(rawWire[0]![3]).toBe("ABSENT"); // ...and the listener saw that, not a MATCH
  });

  test("a refused handoff leaves no credential in ANY shell global, including BASH_REMATCH", () => {
    const root = libraryRoot("handoff-globals");
    const line = `q178-handoff/v1 ${START} ${MANIFEST} ${PASSWORD}`;
    // The needle is delivered through the environment, so the script itself never contains the credential. Every variable
    // name in the shell is then enumerated and its value tested for the needle, with a positive control proving the scan
    // would have found it.
    const scan = (extra: string[], skip = "_name|LEAKS|PASS_NEEDLE|_value|_hold") => [
      ...extra,
      'LEAKS=""',
      'while read -r _name; do',
      `  case "$_name" in ${skip}) continue ;; esac`,
      // Indirect expansion: `${!_name}` reads the variable NAMED by `_name`. `_hold` is excluded because it holds that
      // one borrowed value for a single iteration; the loop is how every OTHER name is inspected.
      '  _hold="${!_name}"',
      '  [[ "$_hold" == *"${PASS_NEEDLE}"* ]] && LEAKS="${LEAKS:+$LEAKS,}$_name"',
      "done < <(compgen -v)",
      'printf "LEAKS=[%s]\\n" "$LEAKS"',
    ];
    const body = [
      "start=\"\" manifest=\"\" password=\"\"",
      `exec 3<<<${shq(line)}`,
      // A manifest MISMATCH is the case that previously captured the credential into BASH_REMATCH before refusing.
      `v2r_read_handoff "${PYTHON}" 3 ${shq("a".repeat(64))} 5 start manifest password && printf 'UNEXPECTED-OK\\n'`,
      'printf "START=[%s] MANIFEST=[%s] PASSWORD=[%s]\\n" "$start" "$manifest" "$password"',
      // BASH_REMATCH must be empty: no regexp and no interpreter output ever reached it.
      'printf "REMATCH_COUNT=%s\\n" "${#BASH_REMATCH[@]}"',
      'printf "REMATCH=[%s]\\n" "${BASH_REMATCH[0]:-}"',
      ...scan([]),
    ].join("\n");
    const result = shell(root, "handoff-globals", body, { PASS_NEEDLE: PASSWORD });
    expect(result.err).toBe("");
    expect(result.out).toContain("START=[] MANIFEST=[] PASSWORD=[]");
    expect(result.out).toContain("REMATCH_COUNT=0");
    expect(result.out).toContain("REMATCH=[]");
    expect(result.out).toContain("LEAKS=[]");
    // The positive control: the scan really detects a variable holding the needle, so LEAKS=[] means absent. HOLDER is
    // deliberately NOT skipped here — the scan must name it.
    const control = shell(root, "handoff-globals-control", scan([
      'HOLDER="carrying ${PASS_NEEDLE} here"',
      'printf "CONTROL_HOLDER_LEN=%s\\n" "${#HOLDER}"',
    ]).join("\n"), { PASS_NEEDLE: PASSWORD });
    expect(control.out).toContain("LEAKS=[HOLDER]");
    // ...and the READER's own output, when it succeeds, also leaves nothing behind: the success path is scanned too.
    const success = shell(root, "handoff-globals-success", [
      "start=\"\" manifest=\"\" password=\"\"",
      `exec 3<<<${shq(line)}`,
      `v2r_read_handoff "${PYTHON}" 3 ${shq(MANIFEST)} 5 start manifest password || printf 'REFUSED\\n'`,
      'printf "START=[%s] MANIFEST=[%s] PASSWORD_LEN=%s\\n" "$start" "$manifest" "${#password}"',
      'printf "REMATCH_COUNT=%s\\n" "${#BASH_REMATCH[@]}"',
      // The only holder is the caller's own output reference, which the caller is expected to drop; nothing else may
      // carry it, so the scan excludes exactly that one documented holder.
      ...scan([], "_name|LEAKS|PASS_NEEDLE|password|_value|_hold"),
    ].join("\n"), { PASS_NEEDLE: PASSWORD });
    expect(success.out).toContain(`START=[${START}] MANIFEST=[${MANIFEST}] PASSWORD_LEN=${PASSWORD.length}`);
    expect(success.out).toContain("REMATCH_COUNT=0");
    expect(success.out).toContain("LEAKS=[]");
  });

  test("B7: a refused driver leaves no generation credential in ANY shell global, including BASH_REMATCH", () => {
    const root = libraryRoot("driver-globals");
    // The driver's OWN incomplete-inputs refusal is the ordinary path: the password shape was matched FIRST, so a
    // regexp-based match had already published the credential into BASH_REMATCH when the next check returned. Each row
    // omits exactly ONE input, so the refusal comes from that check. The credential is never printed.
    const call = (warmupDir: string, location: string, username: string) => [
      "v2r_warmup_driver", `"${PYTHON}"`, `"${ORIGIN}"`, '"asi-review-risk"',
      '"$(v2r_warmup_model_json "openai" "gpt-5.6-sol" "high")"',
      '"q178-reviewer-warm-up"', `"${MARKER}"`, `"${STOP}"`,
      shq(warmupDir), '"30"', shq(location), `"${START}"`, `"${PASSWORD}"`, `"${MANIFEST}"`, `"${VERSION}"`,
      shq(username),
    ].join(" ");
    const scan = [
      'LEAKS=""',
      'while read -r _name; do',
      // Every name is inspected, BASH_REMATCH included: the whole point is that no name may carry the needle.
      '  case "$_name" in _name|LEAKS|PASS_NEEDLE|_value|_hold) continue ;; esac',
      // Indirect expansion reads the variable NAMED by `_name`; `_hold` is the one borrowed value per iteration.
      '  _hold="${!_name}"',
      '  [[ "$_hold" == *"${PASS_NEEDLE}"* ]] && LEAKS="${LEAKS:+$LEAKS,}$_name"',
      "done < <(compgen -v)",
      'printf "LEAKS=[%s]\\n" "$LEAKS"',
    ];
    const rows: Array<[string, string, string, string]> = [
      ["missing warm-up directory", "", root.location, USERNAME, "the warm-up inputs are incomplete"],
      ["missing location", root.warmupDir, "", USERNAME, "the warm-up inputs are incomplete"],
      ["missing username", root.warmupDir, root.location, "", "the warm-up inputs are incomplete"],
    ];
    let index = 0;
    for (const [label, warmupDir, location, username, cause] of rows) {
      index += 1;
      const body = [
        `${call(warmupDir, location, username)}; rc=$?`,
        'printf "RC=%s\\n" "$rc"',
        'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
        'printf "CRED_LEN=%s\\n" "${#PASS_NEEDLE}"',
        // BASH_REMATCH must be empty. Its VALUE is never printed: only a count, and a boolean comparison against the
        // needle, so a leaked credential cannot reach the test output even on a RED run.
        'printf "REMATCH_COUNT=%s\\n" "${#BASH_REMATCH[@]}"',
        'case "${BASH_REMATCH[0]:-}" in *"${PASS_NEEDLE}"*) printf "REMATCH_CLEAN=no\\n" ;; *) printf "REMATCH_CLEAN=yes\\n" ;; esac',
        ...scan,
      ].join("\n");
      const result = shell(root, `driver-globals-${index}`, body, { PASS_NEEDLE: PASSWORD });
      expect(`${label}:${result.err}`).toBe(`${label}:`);
      expect(`${label}:${result.out}`).toContain("RC=1");
      expect(`${label}:${result.out}`).toContain(`ERROR=${cause}`);
      expect(`${label}:${result.out}`).toContain("REMATCH_COUNT=0");
      expect(`${label}:${result.out}`).toContain("REMATCH_CLEAN=yes");
      // The scan found NO name carrying the credential: the refused call left no copy behind.
      expect(`${label}:${result.out}`).toContain("LEAKS=[]");
      // ...and the credential was really present to be leaked, so an empty scan is not vacuous.
      expect(`${label}:${result.out}`).toContain(`CRED_LEN=${PASSWORD.length}`);
    }
    // Positive control: the SAME scan names a variable that holds the needle, so `LEAKS=[]` above is an absence. HOLDER
    // must exist BEFORE the scan body runs, so it is PREPENDED: appending it after the report line would inspect nothing.
    const control = shell(root, "driver-globals-control", [
      'HOLDER="carrying ${PASS_NEEDLE} here"',
      'printf "CONTROL_HOLDER_LEN=%s\\n" "${#HOLDER}"',
      ...scan,
    ].join("\n"), { PASS_NEEDLE: PASSWORD });
    expect(control.out).toContain("LEAKS=[HOLDER]");
  });

  // ── D1-D6, D9a (S2A-4c-2a): the create, the persisted bind, and the 2a seam ─────────────────────────────────────────
  // Every row's RED method is named: a BASE PREFIX (the shipped `b34e62f5` behaviour its assertion contradicts) or CARRY.
  // The base for RED is `99f23b33`'s own parent, `b34e62f5`; `99f23b33` (4c-1) changed only the plugin guards, so every
  // wire row below is RED on both. Each row also asserts the evidence that its target PHASE ran (a logged request, the
  // request key set, a binding state, or the exact refusal sentence naming that check), so a refusal for a different
  // reason cannot pass it.

  test("D1 (RED, method: base prefix — the base reads a top-level `id`, so `{\"data\":{\"id\":...}}` is \"no usable session ID\"): create positive at `data.id`, the bind GET follows, and the request carries no `parentID` key", () => {
    const root = libraryRoot("d1");
    const r = scripted(root, "d1", answers(...wirePrefix(root)));
    // The FULL sequence ends in the separate post-DELETE absence GET; the driver itself succeeds.
    expect(r.requests.map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info",
      "POST /api/session",
      `GET /api/session/${SESSION}`,
      `POST /api/session/${SESSION}/prompt`,
      `GET ${MESSAGE_PATH}`,
      `DELETE /api/session/${SESSION}`,
      `GET /api/session/${SESSION}`,
    ]);
    expectDriverSuccess(r);
    // The ID really came from `data.id`: it is what the bind path names.
    expect(r.session).toBe(SESSION);
    // EXACT request key set, asserted on the PARSED body rather than a substring, with `parentID` checked as KEY ABSENCE.
    const create = JSON.parse(r.requests[1]![2]!) as Record<string, unknown>;
    expect(Object.keys(create).sort()).toEqual(["agent", "location", "model", "permissions", "title"]);
    expect(Object.hasOwn(create, "parentID")).toBe(false);
    expect(Object.hasOwn(create, "permission")).toBe(false);
    // D3's first half: the binding is ABSENT at the bind GET, so the publish happens after the bind answered.
    expect(r.requests[2]![4]).toBe("ABSENT");
    // The binding then exists, whole, with the closed key set and no temp left behind.
    expect(readdirSync(root.warmupDir)).toEqual([`${START}.binding.json`]);
    expect(JSON.parse(readFileSync(join(root.warmupDir, `${START}.binding.json`), "utf8"))).toEqual({
      schemaVersion: 1, startID: START, manifestSha256: MANIFEST, sessionID: SESSION,
    });
  });

  test("D1b (RED, method: base prefix — the base sends no `permissions` list at all, so `create.permissions` is undefined): the create carries the recorded one-element deny list with exactly its three keys", () => {
    // The positive half of the create body, isolated from the wire rows so a wrong permission list fails HERE by name.
    // OBSERVED on `99f23b33` and `b34e62f5`: `expect(Array.isArray(permissions)).toBe(true)` receives `false`, because the
    // base create body sends the pattern-map `permission:{"*":"deny"}` instead. That is why this row is RED and not a
    // control: it asserts candidate behaviour the base lacks.
    const root = libraryRoot("d1-permissions");
    const r = scripted(root, "d1-permissions", answers(...wirePrefix(root)));
    const create = JSON.parse(r.requests[1]![2]!) as Record<string, unknown>;
    const permissions = create.permissions;
    expect(Array.isArray(permissions)).toBe(true);
    expect(permissions).toHaveLength(1);
    expect(Object.keys((permissions as Array<Record<string, unknown>>)[0]!).sort()).toEqual(["action", "effect", "resource"]);
    expect(permissions).toEqual([{ action: "*", effect: "deny", resource: "*" }]);
    // The model carries the CONFIGURED variant and the exact provider/id pair.
    expect(create.model).toEqual({ id: "gpt-5.6-sol", providerID: "openai", variant: "high" });
    expect(create.agent).toBe("asi-review-risk");
    expect(create.title).toBe("q178-reviewer-warm-up");
    expect(create.location).toEqual({ directory: root.location });
  });

  test("D2 (RED, method: base prefix — the base ACCEPTS a top-level `id`): a 200 create with a top-level `id` and no `data` is refused, with ZERO bind GETs and no binding", () => {
    const root = libraryRoot("d2");
    const r = scripted(root, "d2", answers(
      ["GET /api/info", "200", `{"version":"${VERSION}"}`],
      ["POST /api/session", "200", `{"id":"${SESSION}"}`],
    ));
    expect(r.rc).not.toBe("0");
    expect(r.error).toBe("the warm-up session create returned no usable session ID");
    // NO bind GET: the create refused before the bind, so the sequence stops at the create.
    expect(count(r.requests, "GET", `/api/session/${SESSION}`)).toBe(0);
    expect(r.requests).toHaveLength(2);
    // Nothing was published.
    expect(readdirSync(root.warmupDir)).toEqual([]);
    // Control: the SAME fixture with `data.id` binds — so `data.id` alone is the difference.
    const control = libraryRoot("d2-control");
    const bound = scripted(control, "d2-control", answers(...wirePrefix(control)));
    expectDriverSuccess(bound);
    expect(readdirSync(control.warmupDir)).toEqual([`${START}.binding.json`]);
  });

  test("D3 (RED, method: base prefix — the base issues NO bind GET, so \"absent at bind\" cannot be observed): ABSENT at the bind GET, PRESENT after publication", () => {
    const root = libraryRoot("d3");
    const r = scripted(root, "d3", answers(...wirePrefix(root)));
    // The double records the binding state PER REQUEST from the filesystem at the moment it answers.
    const states = r.requests.map(([, path, , , state]) => `${path}:${state}`);
    expect(states).toEqual([
      "/api/info:ABSENT",
      "/api/session:ABSENT",
      `/api/session/${SESSION}:ABSENT`,
      `/api/session/${SESSION}/prompt:PRESENT`,
      `${MESSAGE_PATH}:PRESENT`,
      `/api/session/${SESSION}:PRESENT`, // the DELETE is logged at the same path
      `/api/session/${SESSION}:PRESENT`, // and the SEPARATE post-DELETE absence GET is its own request
    ]);
    // The publish happens AFTER the bind: by the time the run completes the warm-up the binding is PRESENT.
    expect(readdirSync(root.warmupDir)).toEqual([`${START}.binding.json`]);
    // The binding is PRESENT by the time the admitted prompt is served, and the driver then runs to success.
    expectDriverSuccess(r);
    expect(count(r.requests, "POST", `/api/session/${SESSION}/prompt`)).toBe(1);
  });

  test("D4 (RED, method: base prefix — the base never issues the GET, so the sentence cannot appear): the bind refuses a PRESENT `parentID` (null and a real id), logs ONE bind GET and publishes nothing", () => {
    const rows: Array<[string, unknown]> = [
      ["null", null],
      ["a real id", "ses_parent1"],
    ];
    for (const [label, parent] of rows) {
      const root = libraryRoot(`d4-${label.replace(/\W+/g, "-")}`);
      const bind = bindBody(root, undefined, (data) => { data.parentID = parent; });
      // The body REALLY carries the key, so a check on the key differs from a check on the value.
      expect(`${label}:${Object.hasOwn(JSON.parse(bind).data, "parentID")}`).toBe(`${label}:true`);
      const r = scripted(root, "d4", answers(...wirePrefix(root, `{"data":{"id":"${SESSION}"}}`, bind)));
      expect(`${label}:${r.error}`).toBe(`${label}:the warm-up session bind carries a parentID key; the measured session has none`);
      // The bind GET was attempted EXACTLY once (no retry), and nothing was published.
      expect(`${label}:${count(r.requests, "GET", `/api/session/${SESSION}`)}`).toBe(`${label}:1`);
      expect(`${label}:${readdirSync(root.warmupDir).join(",")}`).toBe(`${label}:`);
      // D1 is the control: the same fixture with the key ABSENT binds, so key presence is the only difference.
    }
    const control = libraryRoot("d4-control");
    expectDriverSuccess(scripted(control, "d4-control", answers(...wirePrefix(control))));
    expect(readdirSync(control.warmupDir)).toEqual([`${START}.binding.json`]);
  });

  test("D5 (RED, method: base prefix — the base never issues the GET): the bind refuses a non-recorded `permissions` value, one named refusal each, and D1 binds", () => {
    const rows: Array<[string, (data: Record<string, unknown>) => void, string]> = [
      // An ABSENT key is a KEY-SET failure (the exact ten-key rule), not a policy failure: the two are named apart so a
      // missing key never masquerades as a bad policy value.
      ["ABSENT (the current launcher body)", (data) => { delete data.permissions; }, "the warm-up session bind does not carry the exact recorded pre-prompt key set"],
      ["a missing rule key", (data) => { data.permissions = [{ action: "*", effect: "deny" }]; }, "the warm-up session bind does not carry the recorded deny-only permission list"],
      ["a SECOND rule", (data) => { data.permissions = [{ action: "*", effect: "deny", resource: "*" }, { action: "read", effect: "allow", resource: "*" }]; }, "the warm-up session bind does not carry the recorded deny-only permission list"],
      ["effect allow", (data) => { data.permissions = [{ action: "*", effect: "allow", resource: "*" }]; }, "the warm-up session bind does not carry the recorded deny-only permission list"],
      ["a wrong action", (data) => { data.permissions = [{ action: "read", effect: "deny", resource: "*" }]; }, "the warm-up session bind does not carry the recorded deny-only permission list"],
      ["a wrong resource", (data) => { data.permissions = [{ action: "*", effect: "deny", resource: "src/**" }]; }, "the warm-up session bind does not carry the recorded deny-only permission list"],
      ["not a list", (data) => { data.permissions = "*:deny"; }, "the warm-up session bind does not carry the recorded deny-only permission list"],
    ];
    for (const [label, mutate, cause] of rows) {
      const root = libraryRoot(`d5-${label.replace(/\W+/g, "-")}`);
      const r = scripted(root, "d5", answers(...wirePrefix(root, `{"data":{"id":"${SESSION}"}}`, bindBody(root, undefined, mutate))));
      expect(`${label}:${r.error}`).toBe(`${label}:${cause}`);
      // Each row proves the bind GET RAN, so the refusal is about the policy and not an earlier phase.
      expect(`${label}:${count(r.requests, "GET", `/api/session/${SESSION}`)}`).toBe(`${label}:1`);
      expect(`${label}:${readdirSync(root.warmupDir).join(",")}`).toBe(`${label}:`);
    }
  });

  test("D6 (RED, method: base prefix — the base never issues the GET): the bind refuses every identity drift by its OWN name", () => {
    const rows: Array<[string, (data: Record<string, unknown>, root: Root) => void, string]> = [
      ["a different id", (data) => { data.id = "ses_other1"; }, "the warm-up session bind reports a different session ID"],
      ["a different location", (data) => { data.location = { directory: "/home/owner/somewhere-else" }; }, "the warm-up session bind reports a different location directory"],
      ["a different title", (data) => { data.title = "a-user-conversation"; }, "the warm-up session bind does not carry the warm-up title"],
      ["a different agent", (data) => { data.agent = "asi-review-plan"; }, "the warm-up session bind reports a different agent"],
      ["a different provider", (data) => { data.model = { id: "gpt-5.6-sol", providerID: "anthropic", variant: "high" }; }, "the warm-up session bind reports a different model provider"],
      ["a different model id", (data) => { data.model = { id: "gpt-5.5", providerID: "openai", variant: "high" }; }, "the warm-up session bind reports a different model id"],
      ["a different variant", (data) => { data.model = { id: "gpt-5.6-sol", providerID: "openai", variant: "low" }; }, "the warm-up session bind does not carry the configured model variant"],
      ["an ABSENT variant (the recorded POST-prompt form drops it)", (data) => { data.model = { id: "gpt-5.6-sol", providerID: "openai" }; }, "the warm-up session bind does not carry the recorded model"],
      ["a missing top-level key", (data) => { delete data.projectID; }, "the warm-up session bind does not carry the exact recorded pre-prompt key set"],
      ["an extra top-level key", (data) => { data.outcome = "failed"; }, "the warm-up session bind does not carry the exact recorded pre-prompt key set"],
      ["a location that is not an object", (data) => { data.location = "/home/owner/direct"; }, "the warm-up session bind reports a different location directory"],
      ["no `data` at all", () => { /* replaced below */ }, "the warm-up session bind does not carry the exact recorded pre-prompt key set"],
    ];
    for (const [label, mutate, cause] of rows) {
      const root = libraryRoot(`d6-${label.replace(/\W+/g, "-")}`);
      const body = label === "no `data` at all" ? JSON.stringify({ session: {} }) : bindBody(root, undefined, (data) => mutate(data, root));
      const r = scripted(root, "d6", answers(...wirePrefix(root, `{"data":{"id":"${SESSION}"}}`, body)));
      expect(`${label}:${r.error}`).toBe(`${label}:${cause}`);
      expect(`${label}:${count(r.requests, "GET", `/api/session/${SESSION}`)}`).toBe(`${label}:1`);
      expect(`${label}:${readdirSync(root.warmupDir).join(",")}`).toBe(`${label}:`);
    }
  });

  test("D9a (RED, method: base prefix — the base never succeeds past the prompt): the driver succeeds after ONE admitted prompt, publishes nothing and reaps the child", () => {
    const root = libraryRoot("d9a");
    const r = scripted(root, "d9a", answers(...wirePrefix(root)));
    // The driver now SUCCEEDS: the exact stop, cleanup and absence phases all passed; only PUBLICATION refuses.
    expect(r.error).toBe("");
    expect(r.rc).toBe("0");
    // The bind and the LATER absence read share `GET /api/session/{id}`, so their ORDER proves they are two requests.
    expect(r.requests.map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info",
      "POST /api/session",
      `GET /api/session/${SESSION}`,
      `POST /api/session/${SESSION}/prompt`,
      `GET ${MESSAGE_PATH}`,
      `DELETE /api/session/${SESSION}`,
      `GET /api/session/${SESSION}`,
    ]);
    expect(count(r.requests, "POST", `/api/session/${SESSION}/prompt`)).toBe(1);
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(1);
    // The binding IS PRESENT (it was published after a successful bind), and no readiness record was written: the
    // readiness slot is not even created by this harness, so the proof is that no `ready.json` exists under the root.
    expect(readdirSync(root.warmupDir)).toEqual([`${START}.binding.json`]);
    expect(walk(root.root).filter((path) => path.endsWith("ready.json"))).toEqual([]);
  });

  test("D9a-control (candidate-only control — NOT RED on base, because the base never succeeds past the prompt): the accepted prefix reaches the driver's full success", () => {
    // A candidate-only control: it repeats the accepted prefix under a different fixture root, so the row cannot pass by
    // reusing the first fixture's published state, and it reaches driver success. It is NOT a RED sibling and does not pass on the
    // base: OBSERVED on `99f23b33` and `b34e62f5`, the base never reaches success and fails here on the same create
    // refusal as D9a. It is a control on the candidate only.
    const control = libraryRoot("d9a-control");
    const r = scripted(control, "d9a-control", answers(...wirePrefix(control)));
    expect(r.error).toBe("");
    expect(readdirSync(control.warmupDir)).toEqual([`${START}.binding.json`]);
    expect(walk(control.root).filter((path) => path.endsWith("ready.json"))).toEqual([]);
  });


  test("B5: an occupied binding name refuses without a prompt, whether it is a file or a directory", () => {
    // S2A-4c-2a (r5 N1): every shape carries a VALID create + bind prefix, so the row actually reaches the binding check
    // instead of stopping at the earlier phase. The previous fixture stopped at the prompt, which this unit cannot reach.
    for (const shape of ["file", "dir", "symlink"] as const) {
      const root = libraryRoot(`b5-${shape}`);
      const final = join(root.warmupDir, `${START}.binding.json`);
      if (shape === "file") writeFileSync(final, "occupied\n");
      else if (shape === "dir") mkdirSync(final, { recursive: true, mode: 0o700 });
      else writeFileSync(join(root.home, "elsewhere"), "target\n"), symlinkSync(join(root.home, "elsewhere"), final);
      const r = scripted(root, `b5-${shape}`, answers(...wirePrefix(root)));
      expect(`${shape}:${r.rc === "0" ? "ran" : "refused"}`).toBe(`${shape}:refused`);
      expect(`${shape}:${/could not be published without replacement/.test(r.error)}`).toBe(`${shape}:true`);
      // The prefix really RAN: the bind GET is logged, so the refusal is the publish and not an earlier phase.
      expect(`${shape}:${count(r.requests, "GET", `/api/session/${SESSION}`)}`).toBe(`${shape}:1`);
      // ZERO prompts: a run without a binding never reaches one.
      expect(`${shape}:${count(r.requests, "POST", `/api/session/${SESSION}/prompt`)}`).toBe(`${shape}:0`);
      // The occupied entry is untouched and no temp was left behind.
      expect(`${shape}:${readdirSync(root.warmupDir).sort().join(",")}`).toBe(`${shape}:${`${START}.binding.json`}`);
      // The directory case in particular never gained a child: `ln` without `-T` would have created one here.
      if (shape === "dir") expect(`${shape}:${readdirSync(final).length}`).toBe(`${shape}:0`);
      if (shape === "symlink") expect(`${shape}:${readFileSync(final, "utf8")}`).toBe(`${shape}:target\n`);
      if (shape === "file") expect(`${shape}:${readFileSync(final, "utf8")}`).toBe(`${shape}:occupied\n`);
    }
  });

  test("B5: a temp cleanup failure is reported with its OWN message, and the driver never continues to the prompt", () => {
    const root = libraryRoot("b5-cleanup");
    // The positive control first: this fixture publishes normally and the driver runs the FULL sequence, so the shared
    // warm-up dir is writable and the helper really does succeed on the ordinary path.
    const r = scripted(root, "b5-cleanup", answers(...wirePrefix(root)));
    expectDriverSuccess(r);
    expect(r.requests.map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info", "POST /api/session", `GET /api/session/${SESSION}`, `POST /api/session/${SESSION}/prompt`,
      `GET ${MESSAGE_PATH}`, `DELETE /api/session/${SESSION}`, `GET /api/session/${SESSION}`,
    ]);
    expect(readdirSync(root.warmupDir)).toEqual([`${START}.binding.json`]);

    // Now the cleanup-failure path: the publish fails (the final name is occupied) AND `rm` fails (a stub on PATH), so the
    // temp really survives. Both facts are reported together and distinctly, never folded into a single "publish failed".
    const blocked = libraryRoot("b5-cleanup-blocked");
    const body = [
      // A stub `rm` that always fails: in this helper `rm` is used for temp cleanup only, so this isolates that branch.
      `STUB=${shq(join(blocked.home, "stub-bin"))}`,
      'mkdir -p "$STUB" || exit 9',
      'printf \'#!/bin/sh\\nexit 1\\n\' > "$STUB/rm" || exit 9',
      'chmod 700 "$STUB/rm" || exit 9',
      'PATH="$STUB:$PATH"',
      // An occupied final name, so `ln -T` refuses and the cleanup branch is reached.
      `printf 'pre\\n' > ${shq(join(blocked.warmupDir, `${START}.binding.json`))}`,
      `if v2r_publish_warmup_binding ${shq(blocked.warmupDir)} ${shq(START)} ${shq(MANIFEST)} ${shq(SESSION)}; then`,
      '  printf "PUBLISHED\\n"',
      "else",
      '  printf "REFUSED %s\\n" "$V2R_BINDING_ERROR"',
      "fi",
    ].join("\n");
    const result = shell(blocked, "b5-cleanup-blocked", body);
    expect(result.err).toBe("");
    // The publish failure is named, and the failed cleanup is named SEPARATELY in the same message.
    expect(result.out).toContain("REFUSED the warm-up binding could not be published without replacement");
    expect(result.out).toContain("and its temp could not be removed");
    expect(result.out).not.toContain("PUBLISHED");
    // The occupied record is untouched and the temp really survived (which is why the message reports it).
    expect(readFileSync(join(blocked.warmupDir, `${START}.binding.json`), "utf8")).toBe("pre\n");
    expect(readdirSync(blocked.warmupDir).some((entry) => entry.startsWith(`.${START}.binding.tmp.`))).toBe(true);
    // And the DRIVER, given the same occupied binding, never reaches a prompt: a cleanup failure after publish stops the
    // run. The create+bind prefix is valid so the row really reaches the binding check.
    const driverRoot = libraryRoot("b5-cleanup-driver");
    writeFileSync(join(driverRoot.warmupDir, `${START}.binding.json`), "pre\n");
    const driverRun = scripted(driverRoot, "b5-cleanup-driver", answers(...wirePrefix(driverRoot)));
    expect(driverRun.rc).not.toBe("0");
    expect(driverRun.error).toMatch(/could not be published without replacement/);
    expect(count(driverRun.requests, "GET", `/api/session/${SESSION}`)).toBe(1);
    expect(count(driverRun.requests, "POST", `/api/session/${SESSION}/prompt`)).toBe(0);
  });

  test("B5: a temp cleanup failure AFTER a successful publish is reported, never hidden as success", () => {
    const root = libraryRoot("b5-cleanup-after");
    const body = [
      // The publish succeeds, then `rm` fails only for the temp: the binding is visible but residue is reported.
      `STUB=${shq(join(root.home, "stub-bin"))}`,
      'mkdir -p "$STUB" || exit 9',
      'printf \'#!/bin/sh\\nexit 1\\n\' > "$STUB/rm" || exit 9',
      'chmod 700 "$STUB/rm" || exit 9',
      'PATH="$STUB:$PATH"',
      `if v2r_publish_warmup_binding ${shq(root.warmupDir)} ${shq(START)} ${shq(MANIFEST)} ${shq(SESSION)}; then`,
      '  printf "PUBLISHED\\n"',
      "else",
      '  printf "REFUSED %s\\n" "$V2R_BINDING_ERROR"',
      "fi",
    ].join("\n");
    const result = shell(root, "b5-cleanup-after", body);
    expect(result.err).toBe("");
    expect(result.out).toContain("REFUSED the warm-up binding was published but its temp could not be removed");
    expect(result.out).not.toContain("PUBLISHED");
    // The binding IS visible (the publish really happened) and the temp really survived.
    expect(JSON.parse(readFileSync(join(root.warmupDir, `${START}.binding.json`), "utf8"))).toEqual({
      schemaVersion: 1, startID: START, manifestSha256: MANIFEST, sessionID: SESSION,
    });
    expect(readdirSync(root.warmupDir).some((entry) => entry.startsWith(`.${START}.binding.tmp.`))).toBe(true);
  });

  /**
   * S2A-4c-2a: the POST-SUBMIT no-retry contract, retargeted at the phase this unit can reach (the persisted BIND). The
   * prompt-stage form of this matrix returns with the admission in 4c-2b; nothing is weakened here — a refused bind must
   * still send exactly ONE bind request, never retry, and never reach a cleanup.
   */
  test("B7a: a refused bind never retries the bind, never publishes a binding and never reaches a cleanup", () => {
    const cases: Array<[string, (root: Root) => string, RegExp]> = [
      ["a lost reply", (root) => answers(
        ["GET /api/info", "200", `{"version":"${VERSION}"}`],
        ["POST /api/session", "200", `{"data":{"id":"${SESSION}"}}`],
      ), /the warm-up session bind transport failed/],
      ["a non-pinned status", (root) => answers(
        ["GET /api/info", "200", `{"version":"${VERSION}"}`],
        ["POST /api/session", "200", `{"data":{"id":"${SESSION}"}}`],
        [`GET /api/session/${SESSION}`, "500", '{"message":"UnknownError"}'],
      ), /the warm-up session bind did not answer 200/],
      ["a non-recorded shape", (root) => answers(
        ["GET /api/info", "200", `{"version":"${VERSION}"}`],
        ["POST /api/session", "200", `{"data":{"id":"${SESSION}"}}`],
        [`GET /api/session/${SESSION}`, "200", bindBody(root, undefined, (data) => { data.outcome = "failed"; })],
      ), /the warm-up session bind does not carry the exact recorded pre-prompt key set/],
    ];
    for (const [label, responses, cause] of cases) {
      const root = libraryRoot(`b7a-${label.replace(/\W+/g, "-")}`);
      const r = scripted(root, "b7a", responses(root));
      expect(`${label}:${r.rc === "0" ? "ran" : "refused"}`).toBe(`${label}:refused`);
      expect(`${label}:${cause.test(r.error)}`).toBe(`${label}:true`);
      // EXACTLY one bind read: a refusal is never a retry signal.
      expect(`${label}:${count(r.requests, "GET", `/api/session/${SESSION}`)}`).toBe(`${label}:1`);
      // And no cleanup, no absence read and no published binding after a refused bind.
      expect(`${label}:${count(r.requests, "DELETE", `/api/session/${SESSION}`)}`).toBe(`${label}:0`);
      expect(`${label}:${readdirSync(root.warmupDir).join(",")}`).toBe(`${label}:`);
    }
  });

  test("W7b: an ambiguous create sends ONE create and ZERO prompts, and publishes no binding", () => {
    const root = libraryRoot("w7b-create");
    const r = scripted(root, "w7b", answers(
      ["GET /api/info", "200", `{"version":"${VERSION}"}`],
      ["POST /api/session", "500", '{"message":"create failed"}'],
    ));
    expect(r.rc).not.toBe("0");
    expect(r.error).toMatch(/not acknowledged \(ambiguous create is not retried\)/);
    expect(count(r.requests, "POST", "/api/session")).toBe(1);
    expect(r.requests.filter(([, path]) => path!.endsWith("/prompt"))).toHaveLength(0);
    expect(readdirSync(root.warmupDir)).toEqual([]);
  });

  test("W7c: a monotonic deadline already expired at entry refuses before the first request and sends nothing", () => {
    const root = libraryRoot("w7c");
    // B2: the SECONDS gate is gone; only the one absolute monotonic instant may name the phase. Override its producer
    // with an already-expired instant, so the driver's entry check must refuse before any transport call is made.
    const r = shell(root, "w7c", [
      'v2r_warmup_deadline() { printf "1"; }',
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n"));
    expect(r.out).toContain("RC=1");
    expect(r.out).toContain("ERROR=the reviewer warm-up deadline expired before the info request was sent");
    // No transport double was wired at all: a request would have failed with a different sentence, never this one.
    expect(existsSync(join(root.home, "w7c.log"))).toBe(false);
  });

  /**
   * B3: the BIND evidence matrix — this unit's one authenticated read. Only the pinned status carrying the recorded shape
   * is a bind: a different status, an unparseable body, a missing `data`, a `data` that is not an object and a nested
   * `data.message` (the old shape, never a fallback) all refuse by their OWN name, and a refused bind never publishes.
   *
   * The terminal-stop matrix this row used to carry returns with the admission in 4c-2b; every one of its factors is
   * reachable there and none is dropped from the slice.
   */
  test("B3: bind evidence is the pinned status + the recorded pre-prompt shape, and nothing else", () => {
    const cases: Array<[string, string, string, RegExp]> = [
      ["a non-pinned status", "500", '{"message":"UnknownError"}', /the warm-up session bind did not answer 200/],
      ["a 401 with the usual body", "401", '{"message":"unauthorized"}', /the warm-up session bind did not answer 200/],
      ["an empty body", "200", "", /the warm-up session bind carries no readable body/],
      ["a non-JSON body", "200", "not json at all", /the warm-up session bind is not the recorded shape/],
      ["no `data` member", "200", `{"id":"${SESSION}"}`, /the warm-up session bind does not carry the exact recorded pre-prompt key set/],
      ["`data` nested under data (no fallback)", "200", `{"data":{"data":{"id":"${SESSION}"}}}`, /the warm-up session bind does not carry the exact recorded pre-prompt key set/],
      ["`data` that is not an object", "200", `{"data":[]}`, /the warm-up session bind does not carry the exact recorded pre-prompt key set/],
      ["the recorded shape at a non-`data` path", "200", `{"session":{"id":"${SESSION}"}}`, /the warm-up session bind does not carry the exact recorded pre-prompt key set/],
    ];
    for (const [label, status, payload, cause] of cases) {
      const root = libraryRoot(`b3-${label.replace(/\W+/g, "-")}`);
      const r = scripted(root, "b3", answers(
        ["GET /api/info", "200", `{"version":"${VERSION}"}`],
        ["POST /api/session", "200", `{"data":{"id":"${SESSION}"}}`],
        [`GET /api/session/${SESSION}`, status, payload],
      ));
      expect(`${label}:${r.rc === "0" ? "ran" : "refused"}`).toBe(`${label}:refused`);
      expect(`${label}:${cause.test(r.error)}`).toBe(`${label}:true`);
      // Exactly one bind read, no retry, and no cleanup/readback after a refused bind.
      expect(`${label}:${count(r.requests, "GET", `/api/session/${SESSION}`)}`).toBe(`${label}:1`);
      expect(`${label}:${count(r.requests, "DELETE", `/api/session/${SESSION}`)}`).toBe(`${label}:0`);
      expect(`${label}:${readdirSync(root.warmupDir).join(",")}`).toBe(`${label}:`);
    }
  });

  /**
   * B3, S2A-4c-2a: the not-found FAMILY cannot satisfy this unit's one authenticated read. The bind is the only GET here,
   * so the "any 404 is not proof" rule is asserted at it: every non-pinned status — including the recorded not-found
   * shape, a 410 and an unauthenticated 401 — refuses by its own status sentence and publishes nothing.
   *
   * The DELETE/absence form of this matrix returns with the cleanup in 4c-3b, where the 404 is again compared as a
   * three-key recorded body. No factor is dropped from the slice.
   */
  test("B3: the bind is never satisfied by a not-found or unauthorised answer", () => {
    const cases: Array<[string, string, string]> = [
      // The recorded absence body, at the recorded status: still NOT a bind, because a bind is 200 with a session.
      ["the recorded three-key absence body", "404", `{"_tag":"SessionNotFoundError","sessionID":"${SESSION}","message":"Session not found: ${SESSION}"}`],
      // The OLD stub body (`{"message":"no session"}`) is a different, unmeasured shape; it is kept as its own row.
      ["the old two-word stub body", "404", '{"message":"no session"}'],
      ["an unrelated message", "404", '{"message":"session is gone"}'],
      ["a 404 whose message is a prefix", "404", '{"message":"no session found"}'],
      ["a 404 with the message nested under data", "404", '{"data":{"message":"no session"}}'],
      ["a non-pinned not-found status", "410", '{"message":"no session"}'],
      // An UNAUTHENTICATED 401 is never a bind, whatever its body says.
      ["an unauthenticated read", "401", '{"message":"unauthorized"}'],
    ];
    for (const [label, status, payload] of cases) {
      const root = libraryRoot(`b3-bind-absent-${label.replace(/\W+/g, "-")}`);
      const r = scripted(root, "b3a", answers(
        ["GET /api/info", "200", `{"version":"${VERSION}"}`],
        ["POST /api/session", "200", `{"data":{"id":"${SESSION}"}}`],
        [`GET /api/session/${SESSION}`, status, payload],
      ));
      expect(`${label}:${r.rc === "0" ? "ran" : "refused"}`).toBe(`${label}:refused`);
      // Every one of these is the STATUS refusal, so the row cannot pass on a different phase's sentence.
      expect(`${label}:${r.error.includes("the warm-up session bind did not answer 200")}`).toBe(`${label}:true`);
      expect(`${label}:${readdirSync(root.warmupDir).join(",")}`).toBe(`${label}:`);
    }
    // A 200 that is not a session is the SHAPE refusal, not the status one: one row, its own sentence, so the two
    // refusals can never be confused with each other.
    const shapeRoot = libraryRoot("b3-bind-bare-2xx");
    const shape = scripted(shapeRoot, "b3s", answers(
      ["GET /api/info", "200", `{"version":"${VERSION}"}`],
      ["POST /api/session", "200", `{"data":{"id":"${SESSION}"}}`],
      [`GET /api/session/${SESSION}`, "200", `{"id":"${SESSION}"}`],
    ));
    expect(shape.error).toBe("the warm-up session bind does not carry the exact recorded pre-prompt key set");
    expect(readdirSync(shapeRoot.warmupDir)).toEqual([]);
  });

  /**
   * B1 + B3 on a REAL loopback HTTP double: the shipped transport is exercised end to end, so the assertions observe the
   * Authorization header a listener actually receives (never a source string), and the double proves the binding is ABSENT
   * when the bind is served and PRESENT at the seam.
   *
   * S2A-4c-2a: the reachable BIND is the phase this row observes. The prompt-time form of the binding oracle returns in
   * 4c-2b; the ABSENT-then-PRESENT oracle itself is kept here, at the phase that exists.
   */
  test("B1: the shipped transport sends HTTP Basic, and the binding is absent at the bind and present at the post-DELETE absence GET", async () => {
    const root = libraryRoot("b1-live");
    const body = [
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    const result = await withLoopback(root, "b1", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
      { method: "POST", path: "/api/session", status: 200, body: `{"data":{"id":"${SESSION}"}}` },
      // The bind route carries the binding-presence oracle: the publish must NOT have happened yet.
      { method: "GET", path: `/api/session/${SESSION}`, status: 200, body: bindBody(root), checkBinding: true, once: true },
      { method: "POST", path: `/api/session/${SESSION}/prompt`, status: 200, body: `{"data":{"id":"msg_warmup-1","sessionID":"${SESSION}","type":"user","payload":{"text":"${MARKER}"}},"delivery":"steer"}` },
      { method: "GET", path: MESSAGE_PATH, status: 200, body: terminalBody() },
      { method: "DELETE", path: `/api/session/${SESSION}`, status: 204, body: "" },
      { method: "GET", path: `/api/session/${SESSION}`, status: 404, body: absentBody() },
    ], body);
    const wire = wireOf(root, "b1");
    // The full sequence really RAN: asserting only the wire rows cannot catch a driver that finished every
    // request and then failed. The driver now succeeds; only the serve-level publication refuses.
    expectDriverSuccess({ rc: /^RC=(.*)$/m.exec(result.out)?.[1] ?? "", error: /^ERROR=(.*)$/m.exec(result.out)?.[1] ?? "" });
    expect(wire.map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info",
      "POST /api/session",
      `GET /api/session/${SESSION}`,
      `POST /api/session/${SESSION}/prompt`,
      `GET ${MESSAGE_PATH}`,
      `DELETE /api/session/${SESSION}`,
      `GET /api/session/${SESSION}`,
    ]);
    // EVERY request is authenticated with Basic and with the expected value: the independent derivation agrees.
    expect(wire.map(([, , scheme]) => scheme)).toEqual(["Basic", "Basic", "Basic", "Basic", "Basic", "Basic", "Basic"]);
    expect(wire.map(([, , , verdict]) => verdict)).toEqual(["MATCH", "MATCH", "MATCH", "MATCH", "MATCH", "MATCH", "MATCH"]);
    expect(EXPECTED_AUTH.startsWith("Basic ")).toBe(true);
    // B1: the two POSTs carried their ACTUAL JSON bodies, framed by Content-Length — not merely the right endpoints.
    const bodies = wire.map((row) => row[6] ?? "");
    expect(bodies[1]).toContain('"permissions":[{"action":"*","effect":"deny","resource":"*"}]');
    expect(bodies[1]).not.toContain("parentID");
    expect(bodies[3]).toBe(`{"text":"${MARKER}"}`);
    // The binding did NOT exist when the bind was served (D3), and it DOES exist once the run reaches the seam.
    expect(wire[2]![4]).toBe("ABSENT");
    expect(readdirSync(root.warmupDir)).toEqual([`${START}.binding.json`]);
    // Positive control for the double's own oracle: it reports PRESENT once the binding path exists. The request is made
    // by the SHIPPED transport against the info route, so the row is real.
    const presentRoot = libraryRoot("b1-oracle-control");
    writeFileSync(join(presentRoot.warmupDir, `${START}.binding.json`), "{}\n");
    await withLoopback(presentRoot, "b1c", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}`, checkBinding: true },
    ], [`ABS="$(v2r_warmup_deadline "${PYTHON}" 30)"`, `v2r_warmup_http "${PYTHON}" "${ORIGIN}" "GET" "/api/info" "" "${USERNAME}" "$ABS" "info" <<<"${PASSWORD}"`, 'printf "PROBE=%s\\n" "$V2R_HTTP_STATUS"'].join("\n"));
    const control = wireOf(presentRoot, "b1c");
    expect(control).toHaveLength(1);
    expect(control[0]![4]).toBe("PRESENT"); // the oracle really distinguishes absent from present
  });

  test("B1: the double refuses a wrong credential, so the MATCH above is not vacuous", async () => {
    const root = libraryRoot("b1-reject");
    // Same driver, same password, but the double expects a DIFFERENT Basic value: it answers 401 and records MISMATCH.
    const body = [
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    const result = await withLoopbackForcedExpectation(root, "b1r", "Basic " + Buffer.from("opencode:not-the-password").toString("base64"), [
      { method: "GET", path: "/api/info", status: 401, body: '{"message":"unauthorized"}' },
    ], body);
    const wire = wireOf(root, "b1r");
    // The transport still SENT Basic, and the server refused the value: the scheme is right and the check is real.
    expect(wire[0]![2]).toBe("Basic");
    expect(wire[0]![3]).toBe("MISMATCH");
    expect(result.out).toContain("RC=1");
    expect(result.out).toContain("ERROR=the authenticated /api/info probe did not answer 200");
  });

  /**
   * S2A-4c-2a: the "a phase that cannot complete refuses without a success claim and without a later request" contract,
   * at the phase this unit owns. W8's DELETE form and W8b's post-DELETE readback form both belong to 4c-3b; the SHAPE of
   * the contract — refuse, name the failing phase, send nothing after it, publish nothing — is kept here against the
   * persisted bind, which is the only write-adjacent phase the unit reaches.
   */
  test("W8: a bind that fails after a successful create refuses without a success claim and sends nothing after it", () => {
    const root = libraryRoot("w8");
    const r = scripted(root, "w8", answers(
      ["GET /api/info", "200", `{"version":"${VERSION}"}`],
      ["POST /api/session", "200", `{"data":{"id":"${SESSION}"}}`],
      [`GET /api/session/${SESSION}`, "500", '{"message":"bind failed"}'],
    ));
    expect(r.rc).not.toBe("0");
    expect(r.error).toBe("the warm-up session bind did not answer 200");
    // Exactly ONE create (no second create after the failed bind) and exactly ONE bind read (no retry).
    expect(count(r.requests, "POST", "/api/session")).toBe(1);
    expect(count(r.requests, "GET", `/api/session/${SESSION}`)).toBe(1);
    // Nothing follows the refusal: no prompt, no DELETE.
    expect(count(r.requests, "POST", `/api/session/${SESSION}/prompt`)).toBe(0);
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(0);
    expect(readdirSync(root.warmupDir)).toEqual([]);
  });

  test("W8b: a create that succeeds but yields no usable ID never reaches the bind, and claims no binding", () => {
    const root = libraryRoot("w8b");
    const r = scripted(root, "w8b", answers(
      ["GET /api/info", "200", `{"version":"${VERSION}"}`],
      // A create whose ID is not in the id charset: the shape check refuses it rather than binding a forged id.
      ["POST /api/session", "200", `{"data":{"id":"ses with a space"}}`],
    ));
    expect(r.rc).not.toBe("0");
    expect(r.error).toBe("the warm-up session create returned no usable session ID");
    expect(count(r.requests, "POST", "/api/session")).toBe(1);
    // NO bind was attempted on a session the run could not name, and nothing was published.
    expect(count(r.requests, "GET", `/api/session/${SESSION}`)).toBe(0);
    expect(readdirSync(root.warmupDir)).toEqual([]);
  });

  test("pins the conf warm-up constants to the leaf literals and the measured binding", async () => {
    const leaf = await loadLeaf();
    const conf = readFileSync(CONF, "utf8");
    const value = (key: string) => new RegExp(`^${key}="([^"]+)"$`, "m").exec(conf)?.[1];
    expect(leaf.WARMUP_AGENT).toBe("asi-review-risk");
    expect(value("V2R_WARMUP_AGENT")).toBe(leaf.WARMUP_AGENT);
    expect(value("V2R_WARMUP_MARKER")).toBe(leaf.WARMUP_MARKER);
    const binding = FRAGMENT_AGENTS["asi-review-risk"]!;
    const [providerID, id] = binding.model.split("/");
    expect(value("V2R_WARMUP_PROVIDER_ID")).toBe(providerID);
    expect(value("V2R_WARMUP_MODEL_ID")).toBe(id);
    expect(value("V2R_WARMUP_VARIANT")).toBe(binding.variant);
    expect(value("V2R_WARMUP_TITLE")).toBe("q178-reviewer-warm-up");
    expect(value("V2R_WARMUP_TITLE")).not.toBe(leaf.WARMUP_AGENT); // never an agent name: not a user session
    expect(value("V2R_WARMUP_ORIGIN")).toBe(ORIGIN);
    expect(value("V2R_WARMUP_DEADLINE_SECONDS")).toMatch(/^[1-9][0-9]*$/);
    expect(value("V2R_WARMUP_HANDOFF_DEADLINE_SECONDS")).toMatch(/^[1-9][0-9]*$/);
    // B1: the ONE reviewer username, as spec r8 :160 pins it. A colon or space would make the Basic value ambiguous, so
    // the shape is asserted here as well as inside the transport.
    expect(value("V2R_WARMUP_USERNAME")).toBe("opencode");
    expect(value("V2R_WARMUP_USERNAME")).not.toMatch(/[:\s]/);
    // S2A-4b-2a-2 fix 1: the terminal stop has ONE authority — `STOP_REFUSAL` in the isolation ENTRY. The conf's
    // `V2R_WARMUP_STOP` copy is pinned to that declaration BY EXTRACTION, so a second, drifting sentence cannot pass.
    // The extraction must FIND the declaration: a pin that finds nothing is vacuous, so an absent/changed declaration
    // FAILS here instead of silently comparing `undefined`.
    const entrySource = readFileSync(ENTRY, "utf8");
    const declared = /^const STOP_REFUSAL = "([^"]+)";$/m.exec(entrySource);
    expect(declared).not.toBeNull();
    const stopLiteral = declared![1]!;
    expect(stopLiteral.length).toBeGreaterThan(0);
    // The pin: byte equality with the authority's own literal.
    expect(value("V2R_WARMUP_STOP")).toBe(stopLiteral);
    // Positive controls, neighbouring-pin style: the extraction really landed on the shipped sentence, and the conf
    // value is a DISTINCT non-empty literal — never the marker, the agent ID or the session title.
    expect(stopLiteral).toBe(STOP);
    expect(value("V2R_WARMUP_STOP")!.length).toBeGreaterThan(0);
    expect(value("V2R_WARMUP_STOP")).not.toBe(value("V2R_WARMUP_MARKER"));
    expect(value("V2R_WARMUP_STOP")).not.toBe(value("V2R_WARMUP_AGENT"));
    expect(value("V2R_WARMUP_STOP")).not.toBe(value("V2R_WARMUP_TITLE"));
    expect(value("V2R_WARMUP_LISTEN_DEADLINE_SECONDS")).toMatch(/^[1-9][0-9]*$/);
  });

  // ── S2A-4b-2a-2: the serve path drives the warm-up and still publishes nothing ─────────────────────────────────────
  test("the serve path calls the 2a-1 driver AFTER the listen wait, and the version joins the rebuilt allowlist", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const serve = source.slice(source.indexOf("# ── 13a. Warm-up wiring"));
    expect(serve.length).toBeGreaterThan(0);
    // The CALL sites, searched from the end of the wiring header: the definitions live in the library above it.
    const listen = serve.indexOf("v2r_wait_for_listen ");
    const driver = serve.indexOf('v2r_warmup_driver "$V2R_BOOTSTRAP_PYTHON_REAL"');
    const handoff = serve.indexOf('v2r_read_handoff "$V2R_BOOTSTRAP_PYTHON_REAL"');
    expect(handoff).toBeGreaterThan(0);
    // Order: handoff -> listen wait -> driver, each strictly after the previous one.
    expect(listen).toBeGreaterThan(handoff);
    expect(driver).toBeGreaterThan(listen);
    // The version producer's output IS in the rebuilt environment now.
    expect(serve).toContain('OPENCODE_V2_REVIEWER_VERSION="$BIN_VERSION"');
    // B2 (fix 2): every terminal path routes through the ONE helper, which discards the credential FIRST and only then
    // stops and reaps under the lock. The order is asserted structurally here and behaviourally below.
    expect(serve).toContain("v2r_finish_warmup()");
    expect((serve.match(/^  v2r_finish_warmup "/gm) ?? []).length).toBe(5); // 2 pipe branches, handoff, listen, driver
    // 3b-1: the old unconditional top-level refusal call is GONE; success and refusal now dispatch on the verdict.
    expect((serve.match(/^v2r_finish_warmup "/gm) ?? []).length).toBe(0);
    expect(serve).toContain('0) v2r_complete_warmup "$V2R_WARMUP_START" ;;');
    const helper = serve.slice(serve.indexOf("v2r_finish_warmup()"), serve.indexOf("if [[ -z \"$V2R_HANDOFF_READ_FD\""));
    expect(helper.indexOf("v2r_discard_warmup_secret")).toBeGreaterThan(0);
    expect(helper.indexOf("stop_server")).toBeGreaterThan(helper.indexOf("v2r_discard_warmup_secret"));
    // The confined bootstrap's own exit 6 is preserved instead of being folded into the warm-up failure.
    expect(serve).toContain('if [[ "${V2R_SERVER_STATUS:-}" == "6" && "${V2R_SERVE_STARTED:-0}" == 0 && "${V2R_WARMUP_PROVEN:-0}" == 0 ]]; then');
    // 3b-1: the successful path PUBLISHES; the refusal terminal is reached only through the verdict case.
    expect(serve).toContain('*) v2r_finish_warmup "${V2R_COMMIT_ERROR:-$V2R_READINESS_REFUSAL}" ;;');
    expect(serve).not.toMatch(/ready\.json/);
    expect(serve).not.toContain("readiness-commit");
  });

  test("the handoff is one inherited pipe on fd 9, made non-inheritable in the bootstrap before exec", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const bootstrap = markedBlock("q178-bootstrap-v1");
    // The bootstrap WRITES the framed line on the fixed fd and CLOSES it before building the server environment, so the
    // serving process inherits no handoff descriptor.
    const write = bootstrap.indexOf("os.write(9,");
    const close = bootstrap.indexOf("os.close(9)");
    const env = bootstrap.indexOf("env = dict(os.environb)");
    expect(write).toBeGreaterThan(0);
    expect(close).toBeGreaterThan(write);
    expect(env).toBeGreaterThan(close);
    expect(bootstrap).toContain("q178-handoff/v1 ");
    // The launcher side: the coproc's descriptors are CAPTURED into plain variables immediately (bash clears the array on
    // reap), the write end is closed in the parent BEFORE the read, and the reader receives the pipe at the CALL SITE
    // (bash marks a coproc's own descriptors close-on-exec, so a persistent `exec 8<&` reaches no child).
    const serve = source.slice(source.indexOf("# ── 13a. Warm-up wiring"));
    const closeWrite = serve.indexOf("V2R_HANDOFF_WRITE_FD");
    const readCall = serve.indexOf('0<&"$V2R_HANDOFF_READ_FD"');
    expect(closeWrite).toBeGreaterThan(0);
    expect(readCall).toBeGreaterThan(closeWrite);
    expect(serve).toContain("exec 9>&1");
    // B1: the descriptors are captured from the array, never re-read from it after the spawn.
    expect(serve).toContain('V2R_HANDOFF_READ_FD="${V2R_HANDOFF[0]:-}"');
    expect(serve).not.toContain('0<&"${V2R_HANDOFF[0]}"');
    // S0e-b is OWNER evidence, never claimed here: the comment names the probe and disclaims it.
    expect(serve).toContain("S0e-b (OWNER evidence, NOT claimed here)");
  });

  test("S2A-4c-2b: the serve path drives info -> create -> bind -> prompt and refuses at the 2b seam", () => {
    const f = fixture("serve-ok");
    const r = launch(f);
        expectPublished(r);
    // The driver really ran, and B4: every request carried an accepted Basic credential, with the binding ABSENT at the
    // bind and PRESENT afterwards. The rows are `METHOD|PATH|SCHEME|VERDICT|BINDING` — redacted verdicts only, never the
    // credential.
    const wire = readFileSync(join(f.home, "serve-stub.log"), "utf8").trim().split("\n").map((line) => line.split("|"));
    expect(wire.map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info",
      "POST /api/session",
      "GET /api/session/ses_warmup-1",
      "POST /api/session/ses_warmup-1/prompt",
      "GET /api/session/ses_warmup-1/message?limit=3",
      "DELETE /api/session/ses_warmup-1",
      "GET /api/session/ses_warmup-1",
    ]);
    expect(wire.map(([, , scheme]) => scheme)).toEqual(["Basic", "Basic", "Basic", "Basic", "Basic", "Basic", "Basic"]);
    expect(wire.map(([, , , verdict]) => verdict)).toEqual(["MATCH", "MATCH", "MATCH", "MATCH", "MATCH", "MATCH", "MATCH"]);
    // D3 at the serve level: the publish happens AFTER the bind answered, so the bind row reports ABSENT.
    expect(wire[2]![4]).toBe("ABSENT");
    // The cleanup DELETE and the SEPARATE absence GET both ran before publication.
    expect(wire.filter(([method]) => method === "DELETE")).toHaveLength(1);
    expect(wire.filter(([method, path]) => method === "GET" && path === "/api/session/ses_warmup-1")).toHaveLength(2);
    // 3b-1: the accepted COMMIT published the record; the success terminal cleared the staged copy.
    expect(readdirSync(join(f.root, "readiness"))).toEqual(["ready.json"]);
    expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
    // The warm-up bound its ONE binding record for the adopted generation, and the server was stopped and reaped.
    expect(readdirSync(join(f.root, "control/warmup"))).toEqual([`${STUB_START}.binding.json`]);
    expect(readFileSync(f.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
  });

  test("S2A-4c-2a: a refused bind stops and reaps the server, publishes nothing and refuses with exit 8", () => {
    for (const [mode, cause] of [
      ["bind-refused", /does not carry the exact recorded pre-prompt key set/],
    ] as const) {
      const f = fixture(`serve-${mode}`, { serveStubMode: mode });
      const r = launch(f);
      expect(`${mode}:${r.code}`).toBe(`${mode}:8`);
      expect(`${mode}:${cause.test(r.err)}`).toBe(`${mode}:true`);
      // Exactly one bind read and NO later request of any kind after the refused bind.
      const wire = readFileSync(join(f.home, "serve-stub.log"), "utf8").trim().split("\n").map((line) => line.split("|"));
      expect(`${mode}:${wire.filter(([method, path]) => `${method} ${path}` === "GET /api/session/ses_warmup-1").length}`).toBe(`${mode}:1`);
      expect(`${mode}:${wire.filter(([, path]) => path!.endsWith("/prompt")).length}`).toBe(`${mode}:0`);
      expect(`${mode}:${wire.filter(([method]) => method === "DELETE").length}`).toBe(`${mode}:0`);
      // B4: the refusal happened on an AUTHENTICATED request — the credential was accepted, so the failure is the bind.
      expect(`${mode}:${wire.filter(([, , scheme, verdict]) => scheme === "Basic" && verdict === "MATCH").length}`).toBe(`${mode}:${wire.length}`);
      // Nothing published or staged, and no binding was adopted on a refused bind.
      expect(`${mode}:${readdirSync(join(f.root, "readiness")).length}`).toBe(`${mode}:0`);
      expect(`${mode}:${readdirSync(join(f.root, "readiness-staging")).length}`).toBe(`${mode}:0`);
      expect(`${mode}:${readdirSync(join(f.root, "control/warmup")).length}`).toBe(`${mode}:0`);
      expect(`${mode}:${existsSync(f.log)}`).toBe(`${mode}:true`);
    }
  });

  test("B2 (order): the credential is discarded AT the stop_server call, on every terminal path", () => {
    // B2 fix 2 pins ORDERING, not eventual emptiness. The instrumented launcher copy prefixes `stop_server` so that the
    // state of the credential slot is captured AT THE INSTANT stop_server is entered — the last moment before the
    // stop/reap window. Eventual emptiness cannot satisfy this: the marker is written from inside the reap window.
    const text = readFileSync(LAUNCHER, "utf8");
    const needle = "stop_server() { # stop and reap the sandboxed server under the lock, on EVERY outcome\n";
    expect(text).toContain(needle); // positive control: the probe target exists
    const probe = [
      "stop_server() { # stop and reap the sandboxed server under the lock, on EVERY outcome",
      '  if declare -p V2R_WARMUP_PASSWORD >/dev/null 2>&1; then',
      '    printf "set:%s exported:%s\\n" "${#V2R_WARMUP_PASSWORD}" "$(export -p | grep -c "^declare -x V2R_WARMUP_PASSWORD=" )" >> "${Q178_B2_MARKER:?}"',
      "  else",
      '    printf "unset\\n" >> "${Q178_B2_MARKER:?}"',
      "  fi",
      "",
    ].join("\n");
    // D9: the publisher entry is a SECOND credential boundary. On the wired success path stop_server is never
    // called, so the refusal-side probe alone cannot observe the credential; the publisher-entry probe can.
    const publisherNeedle = '  V2R_COMMIT_DURABILITY_WARNING=""\n';
    expect(text).toContain(publisherNeedle);
    const publisherProbe = '  V2R_COMMIT_DURABILITY_WARNING=""\n' +
      '  if declare -p V2R_WARMUP_PASSWORD >/dev/null 2>&1; then\n' +
      '    printf "set:%s exported:%s\\n" "${#V2R_WARMUP_PASSWORD}" "$(export -p | grep -c "^declare -x V2R_WARMUP_PASSWORD=" )" >> "${Q178_B2_PUBLISHER_MARKER:?}"\n' +
      '  else\n' +
      '    printf "unset\\n" >> "${Q178_B2_PUBLISHER_MARKER:?}"\n' +
      '  fi\n';
    const instrumented = text.replace(needle, probe).replace(publisherNeedle, publisherProbe);
    expect(instrumented).not.toBe(text);
    expect(instrumented).toContain('>> "${Q178_B2_PUBLISHER_MARKER:?}"'); // the probe really landed
    const copy = repoCopyWith("b2-order", instrumented, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8")).launcher;

    /** Run one fixture path through the instrumented copy and return both markers' first lines. */
    const observe = (name: string, mode: "ok" | "bind-refused" | "no-handoff", extra: Record<string, string> = {}) => {
      const f = fixture(name, { serveStubMode: mode });
      const marker = join(f.home, "b2-marker");
      const publisherMarker = join(f.home, "b2-publisher-marker");
      const bound = createHash("sha256").update(instrumented).digest("hex");
      const boundFixture = fixture(`${name}-m`, { serveStubMode: mode, manifestOverride: (m) => { m.launchPolicy.launcherSha256 = bound; return m; } });
      const result = launch(boundFixture, { ...extra, Q178_B2_MARKER: marker, Q178_B2_PUBLISHER_MARKER: publisherMarker }, [], copy);
      const lines = existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : [];
      const publisherLines = existsSync(publisherMarker) ? readFileSync(publisherMarker, "utf8").trim().split("\n") : [];
      return { f: boundFixture, lines, publisherLines, result };
    };

    // (1) REACHED-SEAM and (2) REFUSED BIND: both discard BEFORE the stop window. S2A-4c-2a retargets these two probes
    // at the phases this unit can reach — the seam refusal (the run got all the way to it) and a refused bind (the run
    // stops earlier) — so each still asserts its OWN terminal branch.
    for (const [label, mode] of [["seam", "ok"], ["bind-refused", "bind-refused"]] as const) {
      const seen = observe(`b2-order-${label}`, mode);
      if (label === "seam") {
        expectPublished(seen.result);
        // The success terminal reaps only: it never calls stop_server, so no stop probe exists on this terminal.
        expect(`${label}:${seen.lines.length}`).toBe(`${label}:0`);
        expect(`${label}:${seen.publisherLines[0]}`).toBe(`${label}:unset`); // D9 publisher-entry boundary
      } else {
        expect(seen.result.err).toMatch(/does not carry the exact recorded pre-prompt key set/);
        expect(`${label}:${seen.lines[0]}`).toMatch(new RegExp(`^${label}:(unset|set:0 exported:0)$`));
      }
    }
    // (3) HANDOFF FAILURE: the no-handoff fixture never delivers a frame, so this row proves the handoff-failure path
    // reaches the helper (and discards first); it does NOT exercise the listen wait. The listen-failure branch shares the
    // same helper and is covered by the structural count/order checks above (a real no-listener fixture would cost the
    // full listen deadline).
    const listenFail = fixture("b2-order-listen", { serveStubMode: "no-handoff" });
    const listenMarker = join(listenFail.home, "b2-marker");
    const listenBound = createHash("sha256").update(instrumented).digest("hex");
    const listenFixture = fixture("b2-order-listen-m", { serveStubMode: "no-handoff", manifestOverride: (m) => { m.launchPolicy.launcherSha256 = listenBound; return m; } });
    const listenResult = launch(listenFixture, { Q178_B2_MARKER: listenMarker }, [], copy);
    expect(listenResult.err).toMatch(/warm-up handoff failed/);
    const listenLines = existsSync(listenMarker) ? readFileSync(listenMarker, "utf8").trim().split("\n") : [];
    // The handoff never arrives on this fixture, so the record proves the handoff-failure path discards first too.
    expect(listenLines[0]).toMatch(/^(unset|set:0 exported:0)$/);

    // (4) NEGATIVE: the PRE-FIX order (stop_server, then discard) must be CAUGHT by the same probe — proving the
    // assertion sees the defect rather than always reading `unset`.
    const reversed = instrumented
      .replace(
        "  # 1. The credential is no longer needed: clear it BEFORE the stop/reap window opens (idempotent).\n  v2r_discard_warmup_secret\n  # 2. Account for the sandboxed server under the operation lock. stop_server forwards TERM and reaps;\n  #    BOTH traps and the lock stay held, and no copy of V2R_STOP_FORWARDED is taken before it.\n  stop_server",
        "  # REVERSED (negative control): stop first, discard afterwards.\n  stop_server\n  v2r_discard_warmup_secret\n  # 2. Account for the sandboxed server under the operation lock.",
      );
    expect(reversed).not.toBe(instrumented); // positive control: the reversal applied ON TOP of the probe
    const reversedCopy = repoCopyWith("b2-order-reversed", reversed, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8")).launcher;
    const reversedBound = createHash("sha256").update(reversed).digest("hex");
    const negFixture = fixture("b2-order-negative", { serveStubMode: "bind-refused", manifestOverride: (m) => { m.launchPolicy.launcherSha256 = reversedBound; return m; } });
    const negMarker = join(negFixture.home, "b2-marker");
    launch(negFixture, { Q178_B2_MARKER: negMarker }, [], reversedCopy);
    const negLines = existsSync(negMarker) ? readFileSync(negMarker, "utf8").trim().split("\n") : [];
    // The reversed order leaves the credential LIVE at the stop window, and the probe records its LENGTH.
    expect(negLines.length).toBeGreaterThan(0);
    expect(negLines[0]).toMatch(/^set:([1-9][0-9]*) exported:0$/);
  }, 60000);

  test("B2: the warm-up password is never exported into a HELPER child (the reader seam)", () => {
    // The server environment is rebuilt by `env -i`, so it can never carry the slot — the real leak is into the helper
    // children the launcher execs: the pinned handoff READER and the transport. `v2r_read_handoff` takes its interpreter
    // as a PARAMETER, which is the honest seam: a recording interpreter stands in and dumps the NAMES it inherited.
    const root = libraryRoot("b2-reader-seam");
    const recorded = join(root.home, "reader-env.txt");
    const interpreter = join(root.home, "reader-shim");
    writeFileSync(interpreter, `#!/bin/sh\nenv | cut -d= -f1 | sort > "${recorded}"\nprintf 'ERR frame\\n'\n`);
    chmodSync(interpreter, 0o700);
    const body = [
      'V2R_WARMUP_PASSWORD="deadbeefdeadbeef"',
      'V2R_WARMUP_START=""',
      'V2R_WARMUP_MANIFEST=""',
      "export V2R_WARMUP_PASSWORD",
      // Exactly the launcher's own names, so the reader's `export -n "$7"` targets the real slot.
      `if v2r_read_handoff ${shq(interpreter)} 0 ${shq(MANIFEST)} 5 V2R_WARMUP_START V2R_WARMUP_MANIFEST V2R_WARMUP_PASSWORD 0<&0; then printf "UNEXPECTED-OK\\n"; fi`,
      'printf "DONE\\n"',
    ].join("\n");
    const result = run(["bash", "-c", `source ${shq(LAUNCHER)}\n${body}`], { env: { HOME: root.home } });
    expect(result.out).toContain("DONE");
    const names = readFileSync(recorded, "utf8").split("\n").filter((line) => line.length > 0);
    expect(names.length).toBeGreaterThan(3); // positive control: the shim really dumped an environment
    // The credential NAME never reaches the helper, so its value cannot either.
    expect(names).not.toContain("V2R_WARMUP_PASSWORD");
  });

  test("B2: without the export-n hardening the same helper DOES inherit the slot — the pin is not vacuous", () => {
    // Same seam, with the one-line defence removed from a launcher copy: the shim now sees the name, so an empty result
    // above is a real absence and not an artefact of the harness.
    const text = readFileSync(LAUNCHER, "utf8");
    const hardened = '  export -n "${7:-_v2r_none}" 2>/dev/null || true\n';
    expect(text).toContain(hardened);
    const copyDir = join(scratch, "b2-unhardened-copy");
    mkdirSync(copyDir, { recursive: true, mode: 0o700 });
    chmodSync(copyDir, 0o700);
    const unhardened = join(copyDir, "launcher");
    writeFileSync(unhardened, text.replace(hardened, ""));
    chmodSync(unhardened, 0o755);
    const root = libraryRoot("b2-reader-seam-unhardened");
    const recorded = join(root.home, "reader-env.txt");
    const interpreter = join(root.home, "reader-shim");
    writeFileSync(interpreter, `#!/bin/sh\nenv | cut -d= -f1 | sort > "${recorded}"\nprintf 'ERR frame\\n'\n`);
    chmodSync(interpreter, 0o700);
    const body = [
      'V2R_WARMUP_PASSWORD="deadbeefdeadbeef"',
      'V2R_WARMUP_START=""',
      'V2R_WARMUP_MANIFEST=""',
      "export V2R_WARMUP_PASSWORD",
      `if v2r_read_handoff ${shq(interpreter)} 0 ${shq(MANIFEST)} 5 V2R_WARMUP_START V2R_WARMUP_MANIFEST V2R_WARMUP_PASSWORD 0<&0; then printf "UNEXPECTED-OK\\n"; fi`,
      'printf "DONE\\n"',
    ].join("\n");
    run(["bash", "-c", `source ${shq(unhardened)}\n${body}`], { env: { HOME: root.home } });
    const names = readFileSync(recorded, "utf8").split("\n").filter((line) => line.length > 0);
    expect(names.length).toBeGreaterThan(3);
    expect(names).toContain("V2R_WARMUP_PASSWORD"); // the leak the shipped hardening prevents
  });

  test("B4: the serve positive is credential-contingent — a wrong expectation refuses as a warm-up failure", () => {
    // The double answers from the Authorization it RECEIVES, so the fixed-stub positive path depends on the launcher
    // threading the frame's password. Here the double expects a DIFFERENT value than the frame carries: every request is
    // answered 401 and the run must fail at the authenticated probe, NOT reach the publication refusal.
    const f = fixture("serve-wrong-credential", { serveStubWrongCredential: true });
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toMatch(/the reviewer warm-up failed: the authenticated \/api\/info probe did not answer 200/);
    // It is NOT the publication refusal: the warm-up itself failed on an unauthenticated request.
    expect(r.err).not.toContain("no S2a readiness record is published");
    const rows = readFileSync(join(f.home, "serve-stub.log"), "utf8").trim().split("\n").map((line) => line.split("|"));
    // The verdict is recorded REDACTED: the credential was rejected, so the sequence stops at the first request.
    expect(rows.map(([, , scheme, verdict]) => `${scheme}:${verdict}`)).toEqual(["Basic:MISMATCH"]);
    expect(rows.map(([method, path]) => `${method} ${path}`)).toEqual(["GET /api/info"]);
    // Nothing was published and no binding was adopted: the run never reached the create.
    expect(readdirSync(join(f.root, "readiness"))).toEqual([]);
    expect(readdirSync(join(f.root, "control/warmup"))).toEqual([]);
  });

  test("4: the launcher stops a LIVE listener and leaves no captured process behind (verified path)", async () => {
    // Re-binding the port alone is insufficient: it proves the port is free, not that the run stopped the process it
    // started. This row proves THREE things — a live listener BEFORE the terminal branch, its captured PID present while
    // serving, and that PID GONE afterwards — on the VERIFIED path and on a REFUSED path.
    const f = fixture("serve-teardown-live");
    const stubPidFile = join(f.home, "serve-stub.log.pid");
    const before = launch(f);
    expectPublished(before);
    // (2) The double reported its own PID when it bound; that exact process is GONE now. This is the captured-process
    // proof the port rebound alone cannot give.
    expect(existsSync(stubPidFile)).toBe(true);
    const stubPid = readFileSync(stubPidFile, "utf8").trim();
    expect(stubPid).toMatch(/^[0-9]+$/);
    // Reap BEFORE report: `launch` is synchronous and the double is the launcher's waited child (reached by exec from
    // the fake nono), so it must already be gone the instant the launcher returns: no grace poll.
    expect(existsSync(`/proc/${stubPid}`)).toBe(false);
    // (1) The harness can now bind the endpoint, so the SERVER's listener is really gone.
    let rebound = false;
    let server: ReturnType<typeof Bun.serve> | null = null;
    try {
      server = Bun.serve({ hostname: "127.0.0.1", port: 4198, fetch: () => new Response("released") });
      rebound = true;
    } catch {
      rebound = false;
    } finally {
      server?.stop(true);
    }
    expect(rebound).toBe(true);
  });

  test("4: the same proof on a REFUSED path — no listener and no captured process survive", async () => {
    // A refused warm-up (wrong credential) must also leave nothing running. The run stops the server it started before
    // reporting, so the endpoint is free and the captured PID is gone even though no warm-up succeeded.
    const f = fixture("serve-teardown-refused", { serveStubWrongCredential: true });
    const stubPidFile = join(f.home, "serve-stub.log.pid");
    const refused = launch(f);
    expect(refused.code).toBe(8);
    expect(refused.err).toMatch(/the authenticated \/api\/info probe did not answer 200/);
    // The same captured-process proof on the refused path.
    expect(existsSync(stubPidFile)).toBe(true);
    const stubPid = readFileSync(stubPidFile, "utf8").trim();
    // Reap BEFORE report: `launch` is synchronous and the double is the launcher's waited child (reached by exec from
    // the fake nono), so it must already be gone the instant the launcher returns: no grace poll.
    expect(existsSync(`/proc/${stubPid}`)).toBe(false);
    let rebound = false;
    let server: ReturnType<typeof Bun.serve> | null = null;
    try {
      server = Bun.serve({ hostname: "127.0.0.1", port: 4198, fetch: () => new Response("released") });
      rebound = true;
    } catch {
      rebound = false;
    } finally {
      server?.stop(true);
    }
    expect(rebound).toBe(true);
  });

  test("4: a LIVE listener exists BEFORE the terminal branch (positive control for the proof above)", async () => {
    // Without this, "the port is free afterwards" could be vacuous: a run that never bound would pass trivially. The
    // double signals readiness exactly when it has bound, and the run is observed while still inside the driver.
    const f = fixture("serve-teardown-live-check", { serveStubMode: "hold-bind", serveStubGate: join(scratch, "teardown-gate") });
    const gate = join(scratch, "teardown-gate");
    rmSync(gate, { force: true });
    rmSync(`${gate}.entered`, { force: true });
    const r = Bun.spawn(["bash", defaultLauncher()], {
      cwd: join(f.root, "control"),
      env: { PATH: `${stubBin}:${process.env.PATH ?? ""}`, HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    try {
      const deadline = Date.now() + 15000;
      while (!existsSync(`${gate}.entered`) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(`${gate}.entered`)).toBe(true);
      // A live listener RIGHT NOW: a connection is accepted while the run is still in flight.
      let accepted = false;
      try {
        const probe = Bun.spawnSync(["bash", "-c", 'exec 3<>/dev/tcp/127.0.0.1/4198'], { env: {} });
        accepted = probe.exitCode === 0;
      } catch {
        accepted = false;
      }
      expect(accepted).toBe(true);
    } finally {
      writeFileSync(gate, "release\n");
      await Promise.race([r.exited, Bun.sleep(20000)]);
      if (r.exitCode === null) r.kill("SIGKILL");
      await r.exited;
    }
  }, 40000);

  test("B4: teardown is proven separately — the double's port is released after the run (harness only)", () => {
    // The run asserts that the launcher STOPPED the server, but a start alone does not prove the port was released. After
    // a completed run the fixed endpoint must be free again: the harness binds it itself. This proves the HARNESS
    // teardown only; real nono process behaviour is S0e-b OWNER evidence and is never claimed here.
    const f = fixture("serve-teardown");
    expectPublished(launch(f));
    let rebound = false;
    let server: ReturnType<typeof Bun.serve> | null = null;
    try {
      server = Bun.serve({ hostname: "127.0.0.1", port: 4198, fetch: () => new Response("released") });
      rebound = true;
    } catch {
      rebound = false;
    } finally {
      server?.stop(true);
    }
    expect(rebound).toBe(true);
  });

  test("BASE-RED: the serve path has a warm-up driver at all (RED on the unwired base)", () => {
    // On `c9186e2` the serve path never called the driver, so a fixture with no handoff line served and exited 0 (or the
    // fake nono's status). The wired launcher must instead refuse with the warm-up failure sentence, and it must reach it
    // WITHOUT a wire request: no credential means no request. This is the STATICALLY red row, distinct from the CARRY row.
    const f = fixture("serve-base-red", { serveStubMode: "no-handoff" });
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toContain("the reviewer warm-up handoff failed");
    // The base produced a bare serve; the wired path must not be satisfiable without a handoff.
    expect(r.err).not.toContain("no S2a readiness record is published");
  });

  test("S2A-4b-2a-2: an absent handoff line is a warm-up failure (exit 8), never a silent bare serve", () => {
    const f = fixture("serve-no-handoff", { serveStubMode: "no-handoff" });
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toMatch(/the reviewer warm-up handoff failed/);
    // No request reached any endpoint: the driver never ran, because there was no credential to authenticate with.
    expect(readFileSync(join(f.home, "serve-stub.log"), "utf8")).toBe("");
    expect(readdirSync(join(f.root, "readiness"))).toEqual([]);
    expect(readdirSync(join(f.root, "control/warmup"))).toEqual([]);
  });

  test("B1: an early-exiting bootstrap keeps exit 6 — the pipe-diagnostic branch never overwrites it", () => {
    // The confined bootstrap refuses BEFORE writing any frame, so the pipe closes with no line and exits 6 fast enough
    // that bash may already have reaped the coproc. Bash CLEARS the coproc array on reap, so a launcher that re-reads
    // `V2R_HANDOFF[0]` AFTER the spawn would see an empty descriptor and report "pipe could not be created" with exit 8,
    // replacing the real refusal. The captured descriptors + stop/reap ordering must keep the bootstrap's own status.
    const f = fixture("serve-early-exit", { passThroughNono: true, serveRecorder: true });
    linkSync(join(f.root, "secrets/server-password"), join(f.home, "second-link"));
    const r = launch(f);
    expect(r.code).toBe(6); // never 8, and never the pipe diagnostic
    expect(r.err).toContain("refusing: the reviewer credential bootstrap failed");
    expect(r.err).not.toMatch(/handoff pipe could not be created|handoff write end/);
    // The child is accounted for: the launcher reported AFTER reaping it, and it never served.
    expect(existsSync(f.serverLog)).toBe(false);
  });

  test("B1: an EXIT-6 bootstrap that also closes the pipe early still reports 6, repeatedly", () => {
    // Repeated runs on fresh fixtures. LIMITATION: these rows (and the one above) prove exit 6, the bootstrap
    // diagnostic and no serve; they do NOT show which descriptor branch ran, or that any run actually saw missing coproc
    // descriptors. The missing-descriptor branch is covered by reading the launcher, not by a deterministic test.
    for (const attempt of ["a", "b", "c"]) {
      const f = fixture(`serve-early-exit-${attempt}`, { passThroughNono: true, serveRecorder: true });
      linkSync(join(f.root, "secrets/server-password"), join(f.home, `second-link-${attempt}`));
      const r = launch(f);
      expect(`${attempt}:${r.code}`).toBe(`${attempt}:6`);
      expect(`${attempt}:${r.err.includes("refusing: the reviewer credential bootstrap failed")}`).toBe(`${attempt}:true`);
      expect(`${attempt}:${r.err.includes("handoff pipe could not be created")}`).toBe(`${attempt}:false`);
    }
  });

  // ── The carried obligation: a full driver run whose create reply is INCOMPLETE ───────────────────────────────────────
  test("CARRY: a full driver run refuses an incomplete create reply (status 200, short body) and STOPS the request sequence before the bind", async () => {
    // worker_done (distinct baselines, recorded): this row is BEHAVIOURAL and is NOT red on `c9186e2` — the 2a-1 commit
    // already shipped both the library and the transport framing check, so the base behaves identically. Its RED evidence
    // is a MUTATION: disabling the framing check (`if not framing(payload, headers)`) makes the short create reply (status
    // 200, valid JSON with `data.id`, Content-Length larger than the bytes sent) pass the transport, so the run proceeds to
    // the bind GET and then this unit's seam instead of stopping at the create. The separate non-2xx transport case is
    // covered by its own row. The static row
    // "an absent handoff line is a warm-up failure" is, by contrast, statically RED on the unwired base (no serve-path
    // driver at all). Do not claim this row fails on `c9186e2`.
    const root = libraryRoot("carry-incomplete");
    const body = [
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    // B2: the framing fault is on the CREATE response. It declares MORE than it delivers and then closes: it parses as a
    // complete JSON document with `data.id`, but is SHORT of its declared Content-Length, so the transport must refuse it
    // rather than hand an interrupted message to the parser. The bind reply is complete, so only the create can stop it.
    const result = await withLoopback(root, "carry", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
      { method: "POST", path: "/api/session", status: 200, body: `{"data":{"id":"${SESSION}"}}`, short: 4096 },
      { method: "GET", path: `/api/session/${SESSION}`, status: 200, body: bindBody(root) },
    ], body);
    expect(result.out).toContain("RC=1");
    expect(result.out).toContain("ERROR=the warm-up session create failed (an ambiguous create is never retried)");
    const wire = wireOf(root, "carry");
    // The sequence STOPS at the refused create: NO bind GET, no prompt and no DELETE.
    expect(wire.map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info",
      "POST /api/session",
    ]);
    expect(wire.filter(([method, path]) => `${method} ${path}` === `GET /api/session/${SESSION}`)).toHaveLength(0);
    expect(wire.filter(([method, path]) => `${method} ${path}` === `POST /api/session/${SESSION}/prompt`)).toHaveLength(0);
    expect(wire.filter(([method, path]) => `${method} ${path}` === `DELETE /api/session/${SESSION}`)).toHaveLength(0);
    // Positive control: the SAME double and the SAME driver ACCEPT the complete create, so the refusal is about framing.
    const controlRoot = libraryRoot("carry-control");
    const controlBody = [
      `${driverCall(controlRoot)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    const control = await withLoopback(controlRoot, "carryc", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
      { method: "POST", path: "/api/session", status: 200, body: `{"data":{"id":"${SESSION}"}}` },
      { method: "GET", path: `/api/session/${SESSION}`, status: 200, body: bindBody(controlRoot), once: true },
      { method: "POST", path: `/api/session/${SESSION}/prompt`, status: 200, body: `{"data":{"id":"msg_warmup-1","sessionID":"${SESSION}","type":"user","payload":{"text":"${MARKER}"}},"delivery":"steer"}` },
      { method: "GET", path: MESSAGE_PATH, status: 200, body: terminalBody() },
      { method: "DELETE", path: `/api/session/${SESSION}`, status: 204, body: "" },
      { method: "GET", path: `/api/session/${SESSION}`, status: 404, body: absentBody() },
    ], controlBody);
    // The complete create is ACCEPTED and the driver SUCCEEDS (RC=0, empty ERROR) through the SEVEN-request sequence.
    expect(control.out).toContain("RC=0");
    expect(control.out).toContain("ERROR=\n");
    expect(wireOf(controlRoot, "carryc").map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info", "POST /api/session", `GET /api/session/${SESSION}`, `POST /api/session/${SESSION}/prompt`,
      `GET ${MESSAGE_PATH}`, `DELETE /api/session/${SESSION}`, `GET /api/session/${SESSION}`,
    ]);
  });

  test("CARRY: a prompt-stage incomplete reply is refused and a complete admission reaches the 2b seam", async () => {
    // B3: the prompt stage gets its OWN framing pair; the create-stage pair above stays. The incomplete reply parses as
    // admission JSON but declares more bytes than it delivers, so the transport must stop the run at the prompt.
    const root = libraryRoot("carry-prompt");
    const driverBody = (r: Root) => [
      `${driverCall(r)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    const admissionBody = `{"data":{"id":"msg_warmup-1","sessionID":"${SESSION}","type":"user","payload":{"text":"${MARKER}"}},"delivery":"steer"}`;
    const prefix = (r: Root): DoubleRoute[] => [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
      { method: "POST", path: "/api/session", status: 200, body: `{"data":{"id":"${SESSION}"}}` },
      { method: "GET", path: `/api/session/${SESSION}`, status: 200, body: bindBody(r), once: true },
    ];
    const short = await withLoopback(root, "carryprompt", [
      ...prefix(root),
      { method: "POST", path: `/api/session/${SESSION}/prompt`, status: 200, body: admissionBody, short: 4096 },
    ], driverBody(root));
    expect(short.out).toContain("RC=1");
    expect(short.out).toContain("ERROR=the warm-up session prompt transport failed");
    const wire = wireOf(root, "carryprompt").map(([method, path]) => `${method} ${path}`);
    expect(wire).toEqual(["GET /api/info", "POST /api/session", `GET /api/session/${SESSION}`, `POST /api/session/${SESSION}/prompt`]);
    expect(wire.filter((row) => row.startsWith("DELETE"))).toHaveLength(0);
    // The binding was published before the prompt, so its presence proves the prompt stage really was reached.
    expect(readdirSync(root.warmupDir)).toEqual([`${START}.binding.json`]);
    // Positive control: the SAME double with a complete admission reaches the seam.
    const control = libraryRoot("carry-prompt-control");
    const complete = await withLoopback(control, "carrypromptc", [
      ...prefix(control),
      { method: "POST", path: `/api/session/${SESSION}/prompt`, status: 200, body: admissionBody },
      { method: "GET", path: MESSAGE_PATH, status: 200, body: terminalBody() },
      { method: "DELETE", path: `/api/session/${SESSION}`, status: 204, body: "" },
      { method: "GET", path: `/api/session/${SESSION}`, status: 404, body: absentBody() },
    ], driverBody(control));
    expect(complete.out).toContain("RC=0");
    expect(complete.out).toContain("ERROR=\n");
    expect(wireOf(control, "carrypromptc").map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info", "POST /api/session", `GET /api/session/${SESSION}`, `POST /api/session/${SESSION}/prompt`,
      `GET ${MESSAGE_PATH}`, `DELETE /api/session/${SESSION}`, `GET /api/session/${SESSION}`,
    ]);
  });

  test("pins the transport, the library boundary and the unwired version producer", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    // S2A-4c-2b: stdlib http.client replaces urllib. With no proxy opener and no redirect handler to disable, an ambient
    // proxy and a redirect are IMPOSSIBLE, not merely switched off. The absolute deadline and its interrupt are pinned.
    expect(source).toContain("import http.client");
    expect(source).not.toContain("urllib");
    expect(source).not.toContain("ProxyHandler");
    expect(source).not.toContain("HTTPRedirectHandler");
    expect(source).toContain("signal.setitimer(signal.ITIMER_REAL, remaining)");
    expect(source).toContain("conn.connect()");
    // R2-B1 order: headers are prepared before the mark, and the first socket write follows the mark.
    expect(source.indexOf("dispatched[0] = True")).toBeGreaterThan(source.indexOf('conn.putheader("Content-Length"'));
    expect(source.indexOf("dispatched[0] = True")).toBeLessThan(source.indexOf("conn.endheaders(payload_body"));
    expect(source).toContain("DEADLINE_DURING, DEADLINE_BEFORE, DELETE_FRAMING = 10, 11, 12");
    expect(source).toContain('str(len(payload))'); // the received-byte line, charged before conversion
    expect(source).toContain("Q178_WARMUP_CLOCK");
    expect(source).toContain("sys.stdin.buffer.read(");
    expect(source).toContain('ORIGIN = "http://127.0.0.1:4198"');
    expect(source).toContain('-I -S -B -c "$Q178_WARMUP_HTTP_CLIENT"');
    expect(source).toContain('<<<"$password"');
    // B1: HTTP Basic with the reviewer username — never a Bearer credential.
    expect(source).toContain('"Basic " + base64.b64encode((username + ":" + password)');
    expect(source).not.toContain('"Bearer "');
    // B2: no regexp ever sees the credential-bearing line, and no capture array survives a refusal.
    const handoff = source.slice(source.indexOf("v2r_read_handoff()"), source.indexOf("# The version producer"));
    expect(handoff.length).toBeGreaterThan(0);
    expect(handoff).not.toContain("BASH_REMATCH");
    expect(handoff).not.toMatch(/=~/);
    // S2A-4c-2b (r5): the pin follows the block this unit SHIPS. The old 500 stop constant is REMOVED (it would refuse
    // the measured admission); the blanket "the driver never contains `data.`" scan stays, because all admission paths
    // live in the wire block and the pinned program, never as literals in the driver.
    const wire = source.slice(source.indexOf("PINNED V2 2.3.2 WIRE SHAPE"), source.indexOf("v2r_json_literal()"));
    expect(wire).not.toContain('V2R_WIRE_STOP_STATUS="500"');
    expect(wire).toContain('V2R_WIRE_ADMISSION_STATUS="200"');
    expect(wire).toContain('V2R_WIRE_ADMISSION_ID_PATH="data.id"');
    expect(wire).toContain('V2R_WIRE_ADMISSION_SESSION_PATH="data.sessionID"');
    expect(wire).toContain('V2R_WIRE_ADMISSION_TEXT_PATH="data.payload.text"');
    expect(wire).toContain('V2R_WIRE_CREATE_STATUS="200"');
    expect(wire).toContain('V2R_WIRE_CREATE_ID_PATH="data.id"');
    expect(wire).toContain('V2R_WIRE_BIND_STATUS="200"');
    expect(wire).toContain('V2R_WIRE_BIND_KEYS="agent cost id location model permissions projectID time title tokens"');
    expect(wire).toContain('V2R_WIRE_BIND_PERMISSION_EFFECT="deny"');
    // 4c-3b: the DELETE/absence pins live in the SAME single wire block, never in a second source of truth.
    expect(wire).toContain('V2R_WIRE_DELETE_STATUS="204"');
    expect(wire).toContain('V2R_WIRE_ABSENT_STATUS="404"');
    expect(wire).toContain('V2R_WIRE_UNAUTHORIZED_STATUS="401"');
    expect(wire).toContain('V2R_WIRE_ABSENT_TAG_KEY="_tag"');
    expect(wire).toContain('V2R_WIRE_ABSENT_TAG="SessionNotFoundError"');
    expect(wire).toContain('V2R_WIRE_ABSENT_SESSION_KEY="sessionID"');
    expect(wire).toContain('V2R_WIRE_ABSENT_MESSAGE_KEY="message"');
    expect(wire).toContain('V2R_WIRE_ABSENT_MESSAGE_PREFIX="Session not found: "');
    // The recorded create omits the parent key and carries the deny list. The pin asserts BOTH directions: no parent key
    // of any spelling, and the recorded one-element list present with its exact keys.
    const createFn = source.slice(source.indexOf("v2r_warmup_create_json()"), source.indexOf("v2r_warmup_binding_json()"));
    expect(createFn.length).toBeGreaterThan(0);
    expect(createFn).not.toContain("parentID");
    // The recorded one-element deny list is what the builder emits, with exact keys and the pinned values substituted.
    expect(createFn).toContain('"permissions":[{"action":"%s","effect":"%s","resource":"%s"}]');
    expect(createFn).toContain('"$V2R_WIRE_BIND_PERMISSION_ACTION" "$V2R_WIRE_BIND_PERMISSION_EFFECT" "$V2R_WIRE_BIND_PERMISSION_RESOURCE"');
    // The legacy pattern-map form is gone: no singular `permission` key and no `"*":"deny"` shortcut survives.
    expect(createFn).not.toContain('"permission":');
    expect(createFn).not.toContain('"*":"deny"');
    // The driver consults the pinned paths through the NAMED variables and adds no second place to look: the create ID
    // path is bound in the session-ID reader, and the bind status is compared by variable in the driver itself.
    const driver = source.slice(source.indexOf("v2r_warmup_driver()"), source.indexOf("# Sourcing yields the library"));
    expect(driver.length).toBeGreaterThan(0);
    expect(driver).toContain('"$V2R_WIRE_BIND_STATUS"');
    expect(driver).toContain('v2r_warmup_session_id "$python" "$V2R_HTTP_BODY"');
    const idReader = source.slice(source.indexOf("v2r_warmup_session_id()"), source.indexOf("# The persisted BIND"));
    expect(idReader.length).toBeGreaterThan(0);
    expect(idReader).toContain('"$V2R_WIRE_CREATE_ID_PATH"');
    // The ONLY `data.` in the driver is the pinned create-ID path the wire block names: no second route, no fallback.
    const dataPaths = driver.split("\n").filter((line) => line.includes("data."));
    expect(dataPaths).toHaveLength(0);
    // The bind program is the ONE reader of the persisted body, and the driver takes its sentence from it.
    expect(source).toContain("v2r_validate_warmup_bind");
    expect(source).toContain("the warm-up session bind carries a parentID key; the measured session has none");
    // B5: the no-replace primitive is `ln -T`, so an occupied DIRECTORY cannot receive the temp as a child.
    expect(source).toContain('ln -T -- "$temp" "$final"');
    // The secret travels on stdin only: every transport call that names it names it on the here-string.
    // Join backslash-continuations FIRST: the cleanup and absence calls are multiline, so a same-line scan would miss
    // the credential they hand over on stdin. The here-string is in-process, never an argv element.
    const joined = source.replace(/\\\n/g, " ");
    const secretCalls = joined.split("\n").filter((line) => line.includes("v2r_warmup_http ") && line.includes("$password"));
    expect(secretCalls).toHaveLength(7); // info, create, bind, prompt, readback, cleanup, absence — EACH one checked below
    for (const line of secretCalls) {
      expect(line).toContain('<<<"$password"');
      // The credential is never an argv element: check the argument text apart from the stdin redirection.
      const [args] = line.split('<<<"$password"');
      expect(args).not.toContain("$password");
    }
    expect(joined).toContain('"cleanup" <<<"$password"');
    expect(joined).toContain('"absence" <<<"$password"');
    // The source guard returns before every prelude statement (no option change, no source of a conf, no spawn).
    const guard = source.indexOf('"${BASH_SOURCE[0]}" != "$0"');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(source.indexOf("set -euo pipefail"));
    const library = source.slice(source.indexOf("# >>> q178-warmup-library"), source.indexOf("# <<< q178-warmup-library"));
    expect(library.length).toBeGreaterThan(0);
    for (const fn of FUNCTIONS) expect(library).toContain(`${fn}()`);
    expect(library).not.toMatch(/^\s*source\s/m);
    expect(library).not.toContain("secure-launcher-v2-reviewer.conf");
    expect(library).not.toContain("NONO_BIN");
    expect(library).not.toContain("PROFILE_FILE=");
    // S2A-4b-2a-2: the version producer's assignment IS in the rebuilt server environment now, because the plugin
    // validates OPENCODE_V2_REVIEWER_VERSION against the manifest at init.
    expect(source).toContain("OPENCODE_V2_REVIEWER_VERSION=%s");
    const serveEnv = source.slice(source.indexOf("-- env -i"), source.indexOf('<<<"$POOL_KEY_VALUE"'));
    expect(serveEnv.length).toBeGreaterThan(0);
    expect(serveEnv).toContain('OPENCODE_V2_REVIEWER_VERSION="$BIN_VERSION"');
  });

  // ── S2A-4c-2b: admission, the 2b seam, and the absolute-deadline boundary ─────────────────────────────────────────
  /** One helper call against the real loopback double, reporting code, exact sentence, byte line and status. */
  const deadlineProbe = (deadline: string, mutation = "", errfile = "") => [
    mutation,
    `v2r_warmup_http "${PYTHON}" "${ORIGIN}" "GET" "/api/info" "" "${USERNAME}" ${deadline} "info" <<<"${PASSWORD}"${errfile ? ` 2>${shq(errfile)}` : ""}; RC=$?`,
    'printf "RC=%s CODE=[%s] ERR=[%s] BYTES=[%s] STATUS=[%s] DIAG=[%s]\\n" "$RC" "$V2R_HTTP_REFUSAL" "$V2R_HTTP_ERROR" "$V2R_HTTP_BYTES" "$V2R_HTTP_STATUS" "${V2R_WARMUP_DIAG:-}"',
    ...(errfile ? ['printf \'%s\' "${V2R_WARMUP_DIAG:-}" > ' + shq(errfile)] : []),
  ].join("\n");
  const probeLine = (text: string) => /RC=([^\n]*)/.exec(text)?.[1] ?? "";
  const PRE = "the reviewer warm-up deadline expired before the info request was sent";
  const POST = "the reviewer warm-up deadline expired during the info request; it may have reached the server and taken effect";
  /** The shipped absolute instant, with a short budget so an inserted sleep crosses it. */
  const shortDeadline = `"$(v2r_warmup_deadline ${JSON.stringify(PYTHON)} 1)"`;

  test("D7: the measured admission is accepted, its id captured, and the FULL sequence succeeds before publication", () => {
    const root = libraryRoot("d7");
    const r = scripted(root, "d7", answers(...wirePrefix(root)));
    expect(r.rc).toBe("0");
    expect(r.error).toBe("");
    expect(count(r.requests, "POST", `/api/session/${SESSION}/prompt`)).toBe(1);
    expect(r.markerId).toBe("msg_warmup-1");
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(1);
    expect(count(r.requests, "GET", `/api/session/${SESSION}`)).toBe(2); // the bind and the SEPARATE absence GET
  });

  test("D8: every admission field and the status refuse by name, once, with no DELETE", () => {
    const admissionData = (JSON.parse(admission()) as { data: Record<string, unknown> }).data;
    const withField = (over: Record<string, unknown>) => JSON.stringify({ data: { ...admissionData, ...over } });
    const noId = JSON.stringify({ data: { sessionID: SESSION, type: "user", payload: { text: MARKER } } });
    const cases: Array<[string, string, string, RegExp]> = [
      ["wrong sessionID", "200", withField({ sessionID: "ses_other" }), /different session ID/],
      ["wrong marker text", "200", withField({ payload: { text: "other marker" } }), /exact marker/],
      ["type not user", "200", withField({ type: "assistant" }), /type is not "user"/],
      ["missing data.id", "200", noId, /no usable message id/],
      ["non-200 status", "500", admission(), /status 500/],
    ];
    for (const [label, status, payload, cause] of cases) {
      const root = libraryRoot(`d8-${label.replace(/\W+/g, "-")}`);
      const r = scripted(root, "d8", answers(
        ...wirePrefix(root).slice(0, 3),
        [`POST /api/session/${SESSION}/prompt`, status, payload],
      ));
      expect(`${label}:${cause.test(r.error)}`).toBe(`${label}:true`);
      expect(`${label}:${count(r.requests, "POST", `/api/session/${SESSION}/prompt`)}`).toBe(`${label}:1`);
      expect(`${label}:${count(r.requests, "DELETE", `/api/session/${SESSION}`)}`).toBe(`${label}:0`);
    }
  });

  test("N3: a 65,536-byte admission is accepted; the here-string terminator is not charged to the cap", () => {
    const root = libraryRoot("n3-cap");
    const base = { data: { id: "msg_1", sessionID: SESSION, type: "user", payload: { text: MARKER }, pad: "" } };
    const json = JSON.stringify({ data: { ...base.data, pad: "x".repeat(65536 - JSON.stringify(base).length) } });
    expect(json.length).toBe(65536);
    const r = shell(root, "n3cap", [
      `JSON=${shq(json)}`,
      `captured=""`,
      `if v2r_validate_warmup_admission "${PYTHON}" "$JSON" "${SESSION}" "${MARKER}" captured; then printf "OK %s\\n" "$captured"; else printf "REFUSE %s\\n" "$V2R_ADMISSION_ERROR"; fi`,
    ].join("\n"));
    expect(r.out).toBe(`OK msg_1\n`);
  });

  test("D9b: the serve path publishes AFTER DELETE and the separate absence GET, with the child reaped and the record in place", () => {
    const f = fixture("serve-2b-seam", { serveStubMode: "prompt" });
    const r = launch(f);
        expectPublished(r);
    const wire = readFileSync(join(f.home, "serve-stub.log"), "utf8").trim().split("\n").map((line) => line.split("|"));
    expect(wire.map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info", "POST /api/session", "GET /api/session/ses_warmup-1", "POST /api/session/ses_warmup-1/prompt",
      "GET /api/session/ses_warmup-1/message?limit=3", "DELETE /api/session/ses_warmup-1", "GET /api/session/ses_warmup-1",
    ]);
    expect(wire.filter(([method]) => method === "DELETE")).toHaveLength(1);
    expect(wire.filter(([method, path]) => method === "GET" && path === "/api/session/ses_warmup-1")).toHaveLength(2);
    expect(readdirSync(join(f.root, "readiness"))).toEqual(["ready.json"]);
    expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
    const pid = readFileSync(join(f.home, "serve-stub.log.pid"), "utf8").trim();
    expect(pid).toMatch(/^[0-9]+$/);
    expect(existsSync(`/proc/${pid}`)).toBe(false);
  });

  test("T1d: a helper that starts AFTER the absolute instant is refused pre-send with ZERO wire requests", async () => {
    const root = libraryRoot("t1d");
    const started = Date.now();
    const text = await withLoopback(root, "t1d", [], deadlineProbe("1"));
    const elapsed = Date.now() - started;
    expect(probeLine(text.out)).toContain("CODE=[11]");
    expect(probeLine(text.out)).toContain(PRE);
    expect(probeLine(text.out)).toContain("BYTES=[] STATUS=[]");
    expect(wireOf(root, "t1d")).toHaveLength(0);
    expect(elapsed).toBeLessThan(4000);
  });

  test("T3: expiry after connect is pre-send, with code 11 and no request after connect", async () => {
    const root = libraryRoot("t3");
    // Force the clock backwards AFTER a successful connect: a pre-write clock check classifies this as code 11.
    // This row does not claim to pin the POST-connect check specifically; the final pre-write check can also catch it.
    const mutation = 'MUT="${Q178_WARMUP_HTTP_CLIENT/sock = conn.sock/sock = conn.sock; deadline = time.monotonic() - 0.01}"; Q178_WARMUP_HTTP_CLIENT="$MUT"';
    const errfile = join(root.home, "t3.err");
    const text = await withLoopback(root, "t3", [], deadlineProbe(shortDeadline, mutation, errfile));
    expect(probeLine(text.out)).toContain("CODE=[11]");
    expect(probeLine(text.out)).toContain(PRE);
    expect(wireOf(root, "t3")).toHaveLength(0);
    expect(readFileSync(errfile, "utf8")).toBe("Q178-HTTP-PRE info\n");
  });

  test("T1g: an alarm AT the dispatch mark is post-send; before the mark it is pre-send", async () => {
    const root = libraryRoot("t1g");
    const errfile = join(root.home, "t1g.err");
    // One-factor mutation: raise SIGALRM at the mark, with no wire byte written and no confirmed byte count.
    const mutation = 'MUT="${Q178_WARMUP_HTTP_CLIENT/0\\] = True/0] = True; os.kill(os.getpid(), signal.SIGALRM)}"; Q178_WARMUP_HTTP_CLIENT="$MUT"';
    const text = await withLoopback(root, "t1g", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
    ], deadlineProbe(shortDeadline, mutation, errfile));
    expect(probeLine(text.out)).toContain("CODE=[10]");
    expect(probeLine(text.out)).toContain(POST);
    expect(probeLine(text.out)).not.toContain(PRE);
    expect(probeLine(text.out)).toContain("BYTES=[]");
    expect(wireOf(root, "t1g")).toHaveLength(0);
    expect(readFileSync(errfile, "utf8")).toBe("Q178-HTTP-PRE info\nQ178-HTTP-POST info\n");
    // Negative control: the SAME kill immediately BEFORE the mark must classify pre-send.
    const before = libraryRoot("t1g-before");
    const neg = 'MUT="${Q178_WARMUP_HTTP_CLIENT/0\\] = True/0] = (os.kill(os.getpid(), signal.SIGALRM) or True)}"; Q178_WARMUP_HTTP_CLIENT="$MUT"';
    const negText = await withLoopback(before, "t1gb", [], deadlineProbe(shortDeadline, neg));
    expect(probeLine(negText.out)).toContain("CODE=[11]");
    expect(probeLine(negText.out)).toContain(PRE);
    expect(probeLine(negText.out)).toContain("BYTES=[]");
    expect(wireOf(before, "t1gb")).toHaveLength(0);
  });

  test("T1a: the timer interrupts an active body read that would last 8 s past a 1 s budget", async () => {
    const root = libraryRoot("t1a");
    const mark = join(root.home, "t1a-client-closed");
    const started = Date.now();
    const text = await withLoopback(root, "t1a", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}","pad":"${"b".repeat(9000)}"}`, dribble: 8, dribbleHeaders: 0.8, dribbleMark: mark },
    ], deadlineProbe(shortDeadline), mark);
    const elapsed = Date.now() - started;
    expect(probeLine(text.out)).toContain("CODE=[10]");
    expect(probeLine(text.out)).toContain(POST);
    expect(elapsed).toBeLessThan(2500);
    expect(existsSync(mark)).toBe(true); // written ONLY in the double's peer-close handler
    // The stream stayed on the wire across the expiry; the LAST request is still the original GET, with no retry.
    const wire = wireOf(root, "t1a");
    expect(wire).toHaveLength(1);
    expect(wire[wire.length - 1]!.slice(0, 2)).toEqual(["GET", "/api/info"]);
  });

  test("T1b: an idle socket at expiry after the write is refused post-send within a bounded wall time", async () => {
    const root = libraryRoot("t1b");
    const errfile = join(root.home, "t1b.err");
    const started = Date.now();
    const text = await withLoopback(root, "t1b", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}`, delay: 1.5 },
    ], deadlineProbe(shortDeadline, "", errfile));
    const elapsed = Date.now() - started;
    expect(probeLine(text.out)).toContain("CODE=[10]");
    expect(probeLine(text.out)).toContain(POST);
    expect(elapsed).toBeLessThan(6000);
    expect(readFileSync(errfile, "utf8")).toBe("Q178-HTTP-PRE info\nQ178-HTTP-POST info\n");
  });

  test("T1c: a well-formed reply arriving after expiry makes the DRIVER refuse, with no later request and no ready.json", async () => {
    const root = libraryRoot("t1c");
    const body = [
      `v2r_warmup_deadline() { printf "%s" "$("${PYTHON}" -I -S -B -c "$Q178_WARMUP_CLOCK" deadline 1)"; }`,
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    const text = await withLoopback(root, "t1c", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}`, delay: 1.5 },
      { method: "POST", path: "/api/session", status: 200, body: `{"data":{"id":"${SESSION}"}}` },
      { method: "GET", path: `/api/session/${SESSION}`, status: 200, body: bindBody(root) },
    ], body);
    expect(text.out).toContain("RC=1");
    expect(text.out).toContain(`ERROR=${POST}`);
    expect(text.out).not.toContain(PUBLICATION_REFUSAL);
    // The driver STOPS at the refused info reply: no create, bind, prompt or DELETE, and no binding or ready record.
    expect(wireOf(root, "t1c").map(([method, path]) => `${method} ${path}`)).toEqual(["GET /api/info"]);
    expect(readdirSync(root.warmupDir)).toEqual([]);
    expect(existsSync(join(root.home, "ready.json"))).toBe(false);
  });

  test("T1c-serve: a late reply through the REAL serve path refuses with no configured readiness record", () => {
    // The helper-only T1c cannot prove the launcher published nothing. This row drives the real serve path with a
    // one-factor shorter budget (1 s) and a double that answers /api/info after 2 s, then checks the CONFIGURED slot.
    const source = readFileSync(LAUNCHER, "utf8");
    const mutated = source.replace('"$V2R_WARMUP_DEADLINE_SECONDS"', '"1"');
    expect(mutated).not.toBe(source); // positive control: the one-factor mutation applied
    const copy = repoCopyWith("t1c-serve", mutated, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8")).launcher;
    const bound = createHash("sha256").update(mutated).digest("hex");
    const f = fixture("serve-t1c-late", {
      serveStubMode: "late-info",
      manifestOverride: (m) => { m.launchPolicy.launcherSha256 = bound; return m; },
    });
    const r = launch(f, {}, [], copy);
    expect(r.code).toBe(8);
    expect(r.err).toContain("the reviewer warm-up deadline expired during the info request");
    const wire = readFileSync(join(f.home, "serve-stub.log"), "utf8").trim().split("\n");
    expect(wire.map((row) => row.split("|").slice(0, 2).join(" "))).toEqual(["GET /api/info"]);
    // The configured slot is <reviewer-root>/readiness/ready.json, not <home>/ready.json.
    expect(existsSync(join(f.root, "readiness/ready.json"))).toBe(false);
    expect(readdirSync(join(f.root, "readiness"))).toEqual([]);
  });

  test("W7c: the between-phase check refuses create after a valid info reply, with no following request", () => {
    const root = libraryRoot("w7c-between");
    const log = join(root.home, "w7c-between.log");
    const marker = join(root.home, "w7c-validated");
    const r = shell(root, "w7c-between", [
      `LOG=${shq(log)}`, ': > "$LOG"',
      "v2r_warmup_http() {",
      '  printf "%s|%s\\n" "$3" "$4" >> "$LOG"',
      `  if [[ "$3 $4" == "GET /api/info" ]]; then V2R_HTTP_STATUS="200"; V2R_HTTP_BODY=${shq(`{"version":"${VERSION}"}`)}; return 0; fi`,
      '  V2R_HTTP_STATUS="500"; V2R_HTTP_BODY="{}"; return 0',
      "}",
      // The wrapper fires ONLY after the shipped version check succeeds: info is validated under a 30 s budget,
      // then the shared absolute instant is moved into the past before the create pre-send check.
      "v2r_json_string_equals() {",
      `  "$1" -I -S -B -c "$Q178_WARMUP_JSON_FIELD" "$3" "$4" <<<"$2" || return $?`,
      `  : > ${shq(marker)}`,
      "  deadline_abs=1.0",
      "  return 0",
      "}",
      `v2r_warmup_deadline_check "${PYTHON}" 1.0 info 0; printf "CHECK=%s ERR=%s\\n" "$?" "$V2R_WARMUP_ERROR"`,
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n"));
    expect(r.out).toContain("CHECK=1 ERR=the reviewer warm-up deadline expired before the info request was sent");
    expect(existsSync(marker)).toBe(true); // the real info validation succeeded before the clock was moved
    expect(r.out).toContain("RC=1");
    expect(r.out).toContain("ERROR=the reviewer warm-up deadline expired before the create request was sent");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["GET|/api/info"]);
  });

  test("R4-B1: cleanup precedes any diagnostic write under stderr backpressure", async () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const mutated = source.replace('"$V2R_WARMUP_DEADLINE_SECONDS"', '"1"');
    expect(mutated).not.toBe(source);
    const copy = repoCopyWith("r4b1", mutated, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8")).launcher;
    const bound = createHash("sha256").update(mutated).digest("hex");
    const f = fixture("serve-r4b1", {
      serveStubMode: "late-info",
      manifestOverride: (m) => { m.launchPolicy.launcherSha256 = bound; return m; },
    });
    const fifo = join(f.home, "diag.fifo");
    const drained = join(f.home, "diag.out");
    run(["mkfifo", fifo]);
    const wrapper = join(f.home, "launch.sh");
    writeFileSync(wrapper, `exec 2>${shq(fifo)}\nexec bash ${shq(copy)}\n`);
    const pidFile = join(f.home, "serve-stub.log.pid");
    const lock = join(f.home, ".local/state/opencode-sandbox/q178-reviewer-apply.lock");
    const deadline = Date.now() + 12000;
    let holder: ReturnType<typeof Bun.spawn> | null = null;
    let filler: ReturnType<typeof Bun.spawn> | null = null;
    let child: ReturnType<typeof Bun.spawn> | null = null;
    let drainer: ReturnType<typeof Bun.spawn> | null = null;
    try {
      holder = Bun.spawn(["bash", "-c", `exec 3<${shq(fifo)}; sleep 60`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      filler = Bun.spawn(["bash", "-c", `head -c 131072 /dev/zero > ${shq(fifo)}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      await Bun.sleep(300);
      child = Bun.spawn(["bash", wrapper], {
        cwd: f.cwd,
        env: { PATH: `${stubBin}:${process.env.PATH ?? ""}`, HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile },
        stdin: "ignore", stdout: "pipe", stderr: "ignore",
      });
      while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(20);
      while (existsSync(pidFile) && existsSync(`/proc/${readFileSync(pidFile, "utf8").trim()}`) && Date.now() < deadline) await Bun.sleep(50);
      expect(existsSync(pidFile)).toBe(true); // the served child really started before any diagnostic write
      expect(existsSync(`/proc/${readFileSync(pidFile, "utf8").trim()}`)).toBe(false); // child reaped while undrained
      expect(existsSync(drained)).toBe(false); // the pipe is STILL undrained
      // The decisive check: the operation lock is re-acquirable BEFORE any drain can unblock a write. The child PID
      // can vanish just before the launcher closes its descriptor, so poll to a fixed bound while stderr stays undrained;
      // the base launcher holds the lock across the blocked write and never reaches 0 inside this bound.
      const lockDeadline = Date.now() + 5000;
      let preDrain = run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", lock]);
      while (preDrain.code !== 0 && Date.now() < lockDeadline) {
        await Bun.sleep(50);
        preDrain = run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", lock]);
      }
      expect(existsSync(drained)).toBe(false); // still undrained when the lock was acquired
      expect(preDrain.code).toBe(0);
      drainer = Bun.spawn(["bash", "-c", `cat ${shq(fifo)} > ${shq(drained)}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const launcherDone = await Promise.race([child.exited.then(() => true), Bun.sleep(12000).then(() => false)]);
      expect(launcherDone).toBe(true);
      expect(child.exitCode).toBe(8);
      holder.kill(); filler.kill(); // the other writers and readers go, so the drainer sees end of file
      const drainDone = await Promise.race([drainer.exited.then(() => true), Bun.sleep(12000).then(() => false)]);
      expect(drainDone).toBe(true); // the drain finished: the file below is complete, not a partial read
      const text = readFileSync(drained, "utf8").replace(/\0/g, "");
      expect(text).toContain(`Q178-HTTP-PRE info\nQ178-HTTP-POST info\nrefusing: the reviewer warm-up failed: ${POST}\n`);
      expect(text.indexOf("Q178-HTTP-PRE info")).toBeLessThan(text.indexOf("Q178-HTTP-POST info"));
    } finally {
      // Kill and await every process this row started, including the separately spawned stub, so a failed assertion
      // leaves nothing that holds port 4198 or the FIFO.
      for (const p of [child, drainer, holder, filler]) if (p && p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
      await Promise.all([child, drainer, holder, filler].map((p) => (p ? p.exited : Promise.resolve(0))));
      // The stub is not our child, so it is matched by its own per-row script path (unique to this fixture home), never
      // by a saved PID number that the OS may have reused. Then wait, bounded, until no such process remains.
      // Match is EXACT on argv (no regex): a process whose own argument list carries this script path as an argument.
      const stubScript = join(f.home, "serve-stub.py");
      const stubPids = () => readdirSync("/proc").filter((d) => /^[0-9]+$/.test(d)).filter((d) => {
        try { return readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").slice(0, 3).includes(stubScript); } catch { return false; }
      });
      for (const pid of stubPids()) { try { process.kill(Number(pid), "SIGKILL"); } catch {} }
      const stubDeadline = Date.now() + 5000;
      while (stubPids().length > 0 && Date.now() < stubDeadline) await Bun.sleep(50);
      expect(stubPids()).toEqual([]); // no stub left to hold port 4198
    }
  }, 40000);

  test("R2-B1: the helper never touches fd 2", async () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const client = source.slice(source.indexOf("Q178_WARMUP_HTTP_CLIENT='"), source.indexOf("\nv2r_warmup_http()"));
    expect(client).not.toContain("set_blocking");
    expect(client).not.toContain("os.write(2");
    expect(client).not.toContain("sys.stderr");
    const arm = client.indexOf("signal.setitimer(signal.ITIMER_REAL, remaining)");
    const disarm = client.indexOf("signal.setitimer(signal.ITIMER_REAL, 0)", arm);
    expect(client.slice(arm, disarm)).not.toContain("except BaseException");
    const root = libraryRoot("r2b1-no-fd2");
    const marker = join(root.home, "r2b1-watchdog");
    const body = [
      // fd 2 is a full, undrained pipe. The RAW helper must finish from its own timer alone.
      "exec 2> >(sleep 12 >/dev/null)",
      '( head -c 131072 /dev/zero >&2 ) & FILLER=$!',
      "sleep 0.3",
      `( sleep 5; printf 'WATCHDOG\\n' >> ${shq(marker)}; kill -9 $$ ) & WATCH=$!`,
      "START=$SECONDS",
      `"${PYTHON}" -I -S -B -c "$Q178_WARMUP_HTTP_CLIENT" "${ORIGIN}" "GET" "/api/info" "" "${USERNAME}" "$("${PYTHON}" -I -S -B -c "$Q178_WARMUP_CLOCK" deadline 1)" "info" <<<"${PASSWORD}"; RC=$?`,
      "FINISH=$SECONDS",
      'printf "RC=%s ELAPSED=%s\\n" "$RC" "$((FINISH-START))"',
      "kill $FILLER $WATCH 2>/dev/null || true",
    ].join("\n");
    const text = await withLoopback(root, "r2b1", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}`, delay: 1.5 },
    ], body);
    const observed = /RC=([^\n]*)/.exec(text.out)?.[1] ?? "";
    expect(observed).toMatch(/^10 ELAPSED=[0-3]$/);
    expect(existsSync(marker)).toBe(false);
    expect(text.out).toContain(POST); // the helper's ONE sentence, never a diagnostic line
  });

  test("T1e: a 200 under the deadline is accepted and both diagnostics are observable", async () => {
    const root = libraryRoot("t1e");
    const text = await withLoopback(root, "t1e", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
    ], deadlineProbe(`"$(v2r_warmup_deadline ${JSON.stringify(PYTHON)} 30)"`));
    expect(probeLine(text.out)).toContain(`STATUS=[200]`);
    expect(probeLine(text.out)).toContain(`BYTES=[${`{"version":"${VERSION}"}`.length}]`);
    expect(probeLine(text.out)).toContain("CODE=[]");
    expect(text.out).toContain("Q178-HTTP-PRE info");
    expect(text.out).toContain("Q178-HTTP-POST info");
  });

  test("T1f: a non-200 under the deadline keeps its ORDINARY sentence, not a deadline sentence", async () => {
    const root = libraryRoot("t1f");
    const body = [
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    const text = await withLoopback(root, "t1f", [
      { method: "GET", path: "/api/info", status: 401, body: '{"message":"unauthorized"}' },
    ], body);
    expect(text.out).toContain("RC=1");
    expect(text.out).toContain("ERROR=the authenticated /api/info probe did not answer 200");
    expect(text.out).not.toContain("deadline expired");
  });
  // ── S2A-4c-3a: readback acceptance, pending, the wait, the bytes and the message stub ───────────────────────────────
  /** The prefix ends at the admission; every page row after it is `?limit=3` with NO cursor. */
  const rb = (root: Root, name: string, pages: Array<[string, string]>) =>
    scripted(root, name, answers(...wirePrefix(root).slice(0, 4),
      ...pages.map(([status, body]): [string, string, string] => [`GET ${MESSAGE_PATH}`, status, body]),
      ...cleanupTail()));
  const readbacksOf = (requests: string[][]) => requests.filter(([method, path]) => method === "GET" && path === MESSAGE_PATH);
  const promptsOf = (requests: string[][]) => count(requests, "POST", `/api/session/${SESSION}/prompt`);
  const wireOfStub = (f: ReturnType<typeof fixture>) =>
    readFileSync(join(f.home, "serve-stub.log"), "utf8").trim().split("\n").filter((line) => line.length > 0).map((line) => line.split("|"));

  test("S2A-4c-3a/S1: a terminal page at ?limit=3 is accepted with exact newest-first fields and the full cleanup", () => {
    const root = libraryRoot("3a-s1");
    const r = rb(root, "3a-s1", [["200", terminalBody()]]);
    expect(r.rc).toBe("0");
    expect(r.error).toBe(""); // the driver succeeded; only the serve-level publication refuses
    expect(readbacksOf(r.requests)).toHaveLength(1); // no readback after the stop proof
    expect(promptsOf(r.requests)).toBe(1);
    expect(r.markerId).toBe("msg_warmup-1");
    expect(r.session).toBe(SESSION);
    const page = JSON.parse(terminalBody());
    expect(page.data.map((record: any) => record.type)).toEqual(["idle", "user"]); // newest first
    expect(page.data[0].error.message).toBe(STOP);
    expect(page.data[1].id).toBe(r.markerId); // correlation with the prompt admission
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(1);
    expect(count(r.requests, "GET", `/api/session/${SESSION}`)).toBe(2); // bind + separate absence GET
  });

  test("S2A-4c-3a/S2: a reversed two-record array is refused by name, once, with no DELETE", () => {
    const root = libraryRoot("3a-s2");
    const r = rb(root, "3a-s2", [["200", terminalBody(userRecord(), idleRecord())]]);
    expect(r.error).toMatch(/not newest idle followed by the prompt's user record/);
    expect(readbacksOf(r.requests)).toHaveLength(1);
    expect(promptsOf(r.requests)).toBe(1);
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(0);
  });

  test("S2A-4c-3a/S3: three records and a one-record idle list each refuse by their own name", () => {
    const cases: Array<[string, string, RegExp]> = [
      ["three-records", messagePage([idleRecord(), userRecord(), userRecord()]), /exactly the terminal record count/],
      ["idle-only", messagePage([idleRecord()]), /idle record without its prompt user record/],
    ];
    for (const [label, body, cause] of cases) {
      const root = libraryRoot(`3a-s3-${label}`);
      const r = rb(root, `3a-s3-${label}`, [["200", body]]);
      expect(`${label}:${cause.test(r.error)}`).toBe(`${label}:true`);
      expect(`${label}:${readbacksOf(r.requests).length}`).toBe(`${label}:1`);
      expect(`${label}:${count(r.requests, "DELETE", `/api/session/${SESSION}`)}`).toBe(`${label}:0`);
    }
  });

  test("S2A-4c-3a/S4: each wrong idle field names its own refusal, once, with no DELETE", () => {
    const cases: Array<[string, unknown, RegExp]> = [
      ["outcome", idleRecord({ outcome: "succeeded" }), /outcome is not "failed"/],
      ["error-type", idleRecord({ error: { type: "other", message: STOP } }), /error type is not "unknown"/],
      ["one-byte", idleRecord({ error: { type: "unknown", message: STOP + "x" } }), /error message is not the warm-up stop literal/],
      ["trailing-newline", idleRecord({ error: { type: "unknown", message: STOP + "\n" } }), /error message is not the warm-up stop literal/],
      ["leading-space", idleRecord({ error: { type: "unknown", message: " " + STOP } }), /error message is not the warm-up stop literal/],
    ];
    for (const [label, idle, cause] of cases) {
      const root = libraryRoot(`3a-s4-${label}`);
      const r = rb(root, `3a-s4-${label}`, [["200", terminalBody(idle)]]);
      expect(`${label}:${cause.test(r.error)}`).toBe(`${label}:true`);
      expect(`${label}:${readbacksOf(r.requests).length}`).toBe(`${label}:1`);
      expect(`${label}:${count(r.requests, "DELETE", `/api/session/${SESSION}`)}`).toBe(`${label}:0`);
    }
  });

  test("S2A-4c-3a/S5: wrong user text, a non-admission id and a foreign id each name their factor", () => {
    const cases: Array<[string, unknown, RegExp]> = [
      ["text", userRecord({ text: "other marker" }), /user record does not carry the exact marker/],
      ["id", userRecord({ id: "msg_warmup-2" }), /id is not the prompt admission message id/],
      ["foreign", userRecord({ id: "foreign id" }), /id is not a recorded message id shape/],
    ];
    for (const [label, user, cause] of cases) {
      const root = libraryRoot(`3a-s5-${label}`);
      const r = rb(root, `3a-s5-${label}`, [["200", terminalBody(idleRecord(), user)]]);
      expect(`${label}:${cause.test(r.error)}`).toBe(`${label}:true`);
      expect(`${label}:${readbacksOf(r.requests).length}`).toBe(`${label}:1`);
      expect(`${label}:${count(r.requests, "DELETE", `/api/session/${SESSION}`)}`).toBe(`${label}:0`);
    }
  });

  test("S2A-4c-3a/S6: pending [] then terminal takes exactly two readbacks and ONE prompt", () => {
    const root = libraryRoot("3a-s6");
    const r = rb(root, "3a-s6", [["200", pendingEmptyBody()], ["200", terminalBody()]]);
    expectDriverSuccess(r);
    expect(readbacksOf(r.requests)).toHaveLength(2);
    expect(promptsOf(r.requests)).toBe(1);
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(1);
  });

  test("S2A-4c-3a/S7: pending [user] then terminal takes two or more readbacks and ONE prompt", () => {
    const root = libraryRoot("3a-s7");
    const r = rb(root, "3a-s7", [["200", pendingUserBody()], ["200", pendingUserBody()], ["200", terminalBody()]]);
    expectDriverSuccess(r);
    expect(readbacksOf(r.requests).length).toBeGreaterThanOrEqual(2);
    expect(promptsOf(r.requests)).toBe(1);
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(1);
  });

  test("S2A-4c-3a/S8: pending to the bound issues exactly 20 readbacks, ONE prompt, and the exhaustion sentence", () => {
    const root = libraryRoot("3a-s8");
    const r = rb(root, "3a-s8", Array.from({ length: 20 }, () => ["200", pendingEmptyBody()] as [string, string]));
    expect(r.error).toMatch(/did not reach a terminal record within 20 attempts/);
    expect(readbacksOf(r.requests)).toHaveLength(20);
    expect(promptsOf(r.requests)).toBe(1);
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(0);
  }, 40000);

  test("S2A-4c-3a/S9: a short body at /message is one framing refusal, no retry and no DELETE", () => {
    const f = fixture("serve-3a-short", { serveStubMode: "message-short" });
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toContain("the warm-up message readback transport failed");
    const wire = wireOfStub(f);
    expect(wire.filter(([method, path]) => method === "GET" && path!.startsWith("/api/session/ses_warmup-1/message"))).toHaveLength(1);
    expect(wire.filter(([method, path]) => method === "POST" && path!.endsWith("/prompt"))).toHaveLength(1);
    expect(wire.filter(([method]) => method === "DELETE")).toHaveLength(0);
    expect(wire.every(([, , scheme, verdict]) => scheme === "Basic" && verdict === "MATCH")).toBe(true);
  });

  test("S2A-4c-3a/T2: a pending wait crossing the absolute instant names the wait phase and issues no further readback", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const mutated = source.replace('"$V2R_WARMUP_DEADLINE_SECONDS"', '"3"');
    expect(mutated).not.toBe(source); // positive control: the one-factor budget mutation applied
    const copy = repoCopyWith("3a-t2", mutated, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8")).launcher;
    const bound = createHash("sha256").update(mutated).digest("hex");
    const f = fixture("serve-3a-wait", { serveStubMode: "message-pending-slow", manifestOverride: (m) => { m.launchPolicy.launcherSha256 = bound; return m; } });
    const r = launch(f, {}, [], copy);
    expect(r.code).toBe(8);
    expect(r.err).toContain("the reviewer warm-up deadline expired during the readback wait");
    expect(r.err).not.toContain(PUBLICATION_REFUSAL);
    const wire = wireOfStub(f);
    expect(wire.filter(([method, path]) => method === "GET" && path!.startsWith("/api/session/ses_warmup-1/message"))).toHaveLength(1);
    expect(wire.filter(([method]) => method === "DELETE")).toHaveLength(0);
  }, 30000);

  test("S2A-4c-3a/S14a-b: a non-200 with a valid body refuses immediately, once, with no DELETE", () => {
    for (const mode of ["message-non200-pending", "message-non200-terminal"] as const) {
      const f = fixture(`serve-3a-${mode}`, { serveStubMode: mode });
      const r = launch(f);
      expect(`${mode}:${r.code}`).toBe(`${mode}:8`);
      expect(`${mode}:${/did not answer 200/.test(r.err)}`).toBe(`${mode}:true`);
      const wire = wireOfStub(f);
      expect(`${mode}:${wire.filter(([method, path]) => method === "GET" && path!.startsWith("/api/session/ses_warmup-1/message")).length}`).toBe(`${mode}:1`);
      expect(`${mode}:${wire.filter(([method]) => method === "DELETE").length}`).toBe(`${mode}:0`);
    }
  });

  test("S2A-4c-3a/S14c-d: a 200 without an array data envelope refuses by name, once", () => {
    const cases: Array<[string, string, RegExp]> = [
      ["missing", messagePage([]).replace('"data":[]', '"cursor":{"previous":null,"next":null}'), /not an object with a data array/],
      ["not-array", messagePage({}), /not an object with a data array/],
    ];
    for (const [label, body, cause] of cases) {
      const root = libraryRoot(`3a-s14-${label}`);
      const r = rb(root, `3a-s14-${label}`, [["200", body]]);
      expect(`${label}:${cause.test(r.error)}`).toBe(`${label}:true`);
      expect(`${label}:${readbacksOf(r.requests).length}`).toBe(`${label}:1`);
      expect(`${label}:${count(r.requests, "DELETE", `/api/session/${SESSION}`)}`).toBe(`${label}:0`);
    }
  });

  test("S2A-4c-3a/S14e: the status check is a plain 200 equality, never a 401 special case", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const loop = source.slice(source.indexOf("The 3a readback"), source.indexOf("attempt=$((attempt + 1))"));
    expect(loop.length).toBeGreaterThan(0); // positive control: the readback block was located
    expect(loop).toContain('"$V2R_HTTP_STATUS" == "$V2R_WIRE_MESSAGE_STATUS"');
    expect(loop).not.toContain("401");
    // Control: the refusal is exercised with a NON-401 non-2xx (S14a/b), so nothing can pass by isolating 401.
    expect(loop).toContain("did not answer");
  });

  test("S2A-4c-3a/S14f: a correct two-record page with a null cursor is accepted", () => {
    const root = libraryRoot("3a-s14f");
    const r = rb(root, "3a-s14f", [["200", messagePage([idleRecord(), userRecord()], null)]]);
    expectDriverSuccess(r);
    expect(readbacksOf(r.requests)).toHaveLength(1);
    expect(promptsOf(r.requests)).toBe(1);
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(1);
  });

  test("S2A-4c-3a/S12: the aggregate cap is charged on received bytes by the REAL transport", () => {
    const f = fixture("serve-3a-s12-real", { serveStubMode: "message-overflow" });
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toContain("the warm-up message readbacks exceeded the 262144-byte aggregate received-byte cap");
    const wire = wireOfStub(f);
    expect(wire.filter(([method, path]) => method === "GET" && path!.startsWith("/api/session/ses_warmup-1/message"))).toHaveLength(5);
    expect(wire.filter(([method, path]) => method === "POST" && path!.endsWith("/prompt"))).toHaveLength(1);
    expect(wire.filter(([method]) => method === "DELETE")).toHaveLength(0);
  }, 20000);

  test("S2A-4c-3a/S12-order: the over-budget body is refused BEFORE it is decoded or parsed", () => {
    // The fifth page would fail UTF-8 decoding (code 6) if the helper converted first. The named AGGREGATE refusal
    // through this REAL transport is the only way to pass, so this row proves the charge precedes conversion.
    const f = fixture("serve-3a-s12-order", { serveStubMode: "message-overflow-invalid" });
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toContain("the warm-up message readbacks exceeded the 262144-byte aggregate received-byte cap");
    expect(r.err).not.toContain("the warm-up HTTP transport refused the response (code 6)");
    const wire = wireOfStub(f);
    expect(wire.filter(([method, path]) => method === "GET" && path!.startsWith("/api/session/ses_warmup-1/message"))).toHaveLength(5);
    expect(wire.filter(([method]) => method === "DELETE")).toHaveLength(0);
  }, 20000);

  test("S2A-4c-3a/R1-2: a valid admitted id without msg_ is accepted on pending and terminal pages", () => {
    const root = libraryRoot("3a-r1-2");
    const id = "warmup-1"; // D3 shape: 1-64 chars from the approved set; deliberately no msg_ prefix
    const r = scripted(root, "3a-r1-2", answers(
      ...wirePrefix(root).slice(0, 3),
      [`POST /api/session/${SESSION}/prompt`, "200", admission({ id })],
      [`GET ${MESSAGE_PATH}`, "200", pendingUserBody(userRecord({ id }))],
      [`GET ${MESSAGE_PATH}`, "200", terminalBody(idleRecord(), userRecord({ id }))],
      ...cleanupTail(),
    ));
    expect(r.markerId).toBe(id);
    expectDriverSuccess(r);
    expect(readbacksOf(r.requests)).toHaveLength(2);
    expect(promptsOf(r.requests)).toBe(1);
    expect(count(r.requests, "DELETE", `/api/session/${SESSION}`)).toBe(1);
  });

  test("S2A-4c-3a/R1-3: the fixture marks ?limit=3 as policy and cites the w22 capture", () => {
    const doc = JSON.parse(readFileSync(join(ROOT, "broker/tests/fixtures/q178-warmup-wire-v1.json"), "utf8"));
    expect(doc.message.request.policy).toBe(true);
    expect(doc.message.admission.capture).toBe("w22-delay1s-prompt.json");
    // Recorded values are untouched: the two-record terminal page and the 50-byte empty page stay as captured.
    expect(doc.message.terminal.body.data).toHaveLength(2);
    expect(doc.message.pendingEmpty.bytes).toBe(50);
    // 4c-3b: only the recorded DELETE facts live in `measured`; the header rule is the plan's acceptance rule.
    expect(doc.delete.response.status).toBe(204);
    expect(doc.delete.response.bodyBytesRead).toBe(0);
    expect(doc.delete.response.recordedHeadersSaved).toEqual(["Content-Type", "Location"]);
  });

  // ── S2A-4c-3b: the DELETE, the SEPARATE absence GET, the final clock and the wired serve publication ─────────────
  const DELETE_PATH = `/api/session/${SESSION}`;
  const DELETE_REFUSAL = "the warm-up cleanup response is not the recorded 204 with zero body bytes and no positive Content-Length";
  const AUTH_REFUSAL = "the warm-up session absence readback was not authenticated";
  const ABSENCE_POST = "the reviewer warm-up deadline expired during the absence request; it may have reached the server and taken effect";

  test("S10 (LIVE helper): 204/empty is accepted; 200 and 202 reach DELETE through the PINNED transport and are refused there with NO absence GET", () => {
    // Candidate-only control, NOT the RED: a 500 prompt reply is no longer stop evidence, so the candidate refuses at
    // the admission and cannot reach DELETE. It is kept separate from the live status cases below.
    const base = libraryRoot("3b-s10-base-prefix");
    const baseR = scripted(base, "3b-s10-base", answers(
      ["GET /api/info", "200", `{"version":"${VERSION}"}`],
      ["POST /api/session", "200", `{"data":{"id":"${SESSION}"}}`],
      [`GET /api/session/${SESSION}`, "200", bindBody(base)],
      [`POST /api/session/${SESSION}/prompt`, "500", `{"message":"${STOP}"}`],
    ));
    expect(baseR.error).toContain("the warm-up prompt was not admitted (status 500)");
    expect(count(baseR.requests, "DELETE", DELETE_PATH)).toBe(0);
    for (const status of ["200", "202"]) {
      const f = fixture(`serve-3b-s10-${status}`, { serveStubMode: `delete-${status}` as any });
      const r = launch(f);
      const wire = wireOfStub(f);
      expect(`${status}:${r.code}`).toBe(`${status}:8`);
      expect(`${status}:${r.err.includes(DELETE_REFUSAL)}`).toBe(`${status}:true`);
      // The double recorded the ACTUAL status and credential verdict at the DELETE dispatch.
      expect(`${status}:${readFileSync(join(f.home, "serve-stub.log.delete"), "utf8").trim()}`).toBe(`${status}:${status}|MATCH`);
      expect(`${status}:${wire.filter(([method]) => method === "DELETE").length}`).toBe(`${status}:1`);
      expect(`${status}:${wire.filter(([method, path]) => method === "GET" && path === DELETE_PATH).length}`).toBe(`${status}:1`);
      expect(`${status}:${readdirSync(join(f.root, "readiness")).length}`).toBe(`${status}:0`);
    }
    // Named comparison (only the DELETE status policy changes, in BOTH enforcement points): with the exact-204 rule
    // removed, the SAME live 200/202 replies pass DELETE and reach the separate GET. Under the candidate policy the
    // failed assertion is `${status}:true` on `r.err.includes(DELETE_REFUSAL)` above.
    const policySource = readFileSync(LAUNCHER, "utf8")
      .replace("if status != 204 or len(payload) > 0 or positive:", "if len(payload) > 0 or positive:")
      .replace('[[ "$V2R_HTTP_STATUS" == "$V2R_WIRE_DELETE_STATUS" ]] || {', ": || {");
    expect(policySource).not.toBe(readFileSync(LAUNCHER, "utf8"));
    const copy = repoCopyWith("s10-policy", policySource, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8")).launcher;
    const bound = createHash("sha256").update(policySource).digest("hex");
    for (const status of ["200", "202"]) {
      const f = fixture(`serve-3b-s10-policy-${status}`, { serveStubMode: `delete-${status}` as any, manifestOverride: (m) => { m.launchPolicy.launcherSha256 = bound; return m; } });
      const r = launch(f, {}, [], copy);
      expect(`${status}:${r.err.includes(DELETE_REFUSAL)}`).toBe(`${status}:false`);
      expect(`${status}:${wireOfStub(f).filter(([method, path]) => method === "GET" && path === DELETE_PATH).length}`).toBe(`${status}:2`);
    }
    const ok = fixture("serve-3b-s10-204");
    const r = launch(ok);
    expectPublished(r);
    const wire = wireOfStub(ok);
    expect(readFileSync(join(ok.home, "serve-stub.log.delete"), "utf8").trim()).toBe("204|MATCH");
    expect(wire.map(([method, path]) => `${method} ${path}`).slice(5).join(",")).toBe(`DELETE ${DELETE_PATH},GET ${DELETE_PATH}`);
  }, 30000);

  test("S10c (CARRY): a DELETE answered 500 refuses with the named framing sentence and sends NO absence GET", () => {
    const f = fixture("serve-3b-s10c", { serveStubMode: "delete-500" });
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toContain(DELETE_REFUSAL);
    const wire = wireOfStub(f);
    expect(wire.filter(([method]) => method === "DELETE")).toHaveLength(1);
    expect(wire.filter(([method, path]) => method === "GET" && path === DELETE_PATH)).toHaveLength(1);
  });

  test("S10d (CARRY): a 204 with a positive Content-Length and a short body refuses, with no absence GET", () => {
    const f = fixture("serve-3b-s10d", { serveStubMode: "delete-positive-length" });
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toContain("the warm-up cleanup DELETE transport failed");
    expect(r.err).not.toContain(PUBLICATION_REFUSAL);
    const wire = wireOfStub(f);
    expect(wire.filter(([method]) => method === "DELETE")).toHaveLength(1);
    expect(wire.filter(([method, path]) => method === "GET" && path === DELETE_PATH)).toHaveLength(1);
  });

  test("S11a (CARRY against c413caf3 — HEAD already refuses a 401 readback before the terminal block): its own sentence and ZERO DELETEs", async () => {
    const root = libraryRoot("3b-s11a");
    const result = await withLoopback(root, "s11a", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
      { method: "POST", path: "/api/session", status: 200, body: `{"data":{"id":"${SESSION}"}}` },
      { method: "GET", path: DELETE_PATH, status: 200, body: bindBody(root) },
      { method: "POST", path: `${DELETE_PATH}/prompt`, status: 200, body: admission() },
      { method: "GET", path: MESSAGE_PATH, status: 401, body: terminalBody() },
    ], [`${driverCall(root)}; rc=$?`, 'printf "RC=%s\\n" "$rc"', 'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"'].join("\n"));
    expect(result.out).toContain("RC=1");
    expect(result.out).not.toContain("RC=0");
    expect(result.out).toContain("ERROR=the warm-up message readback did not answer 200");
    const wire = wireOf(root, "s11a");
    expect(wire.filter(([method, path]) => method === "GET" && path === MESSAGE_PATH)).toHaveLength(1);
    expect(wire.filter(([method]) => method === "DELETE")).toHaveLength(0);
  });

  test("S11b (candidate-only matrix, no comparison run here): the recorded-body 404 reaches publication and every negative is refused with exit 8 AFTER an OBSERVED 204 DELETE and its OWN absence GET", () => {
    const cases: Array<[string, string, string, boolean?]> = [
      ["recorded-404", "ok", ""], // CARRY: the recorded three-key body is accepted; this is NOT the historical bare-404 case
      ["bare-404-empty", "absence-empty", "the warm-up absence read transport failed"],
      ["tag", "absence-wrong-tag", "the warm-up absence reply is not a SessionNotFoundError"],
      ["both-sessionIDs", "absence-session-mismatch", "the warm-up absence reply does not name the bound session ID"],
      ["message-id-only", "absence-message-id-mismatch", "the warm-up absence reply message does not repeat the bound session ID"], // recorded prefix and correct sessionID field; only the ID in the message is wrong
      ["message", "absence-message-mismatch", "the warm-up absence reply message does not repeat the bound session ID"],
      ["present", "absence-200", "the warm-up absence read did not answer 404"], // CARRY
      ["unauthorized", "absence-401", AUTH_REFUSAL], // D6: 401 keeps its OWN sentence, never the 200 sentence
      ["wrong-credential", "absence-wrong-credential", AUTH_REFUSAL, true],
    ];
    for (const [label, mode, cause, wrongAbsenceCredential] of cases) {
      const f = fixture(`serve-3b-s11b-${label}`, { serveStubMode: mode as any, serveStubAbsenceWrongCredential: wrongAbsenceCredential === true });
      const r = launch(f);
      const wire = wireOfStub(f);
      // The BIND proof is the double's PER-REQUEST binding oracle, which reads the exact path the running launcher
      // uses: ABSENT at the bind (publish happens AFTER a successful bind) and PRESENT at the separate absence GET.
      // A post-run readdir is NOT the contract evidence — the run may clean or relocate that directory after the verdict.
      expect(`${label}:${wire[2]![4]}`).toBe(`${label}:ABSENT`);
      expect(`${label}:${wire[6]![4]}`).toBe(`${label}:PRESENT`);
      // The driver only sends a second GET of the session path AFTER the DELETE answered exactly 204; a refused DELETE
      // has no absence request, so this ORDER plus the single DELETE row proves the cleanup phase ran and succeeded.
      expect(`${label}:${wire.map(([method, path]) => `${method} ${path}`).slice(5).join(",")}`).toBe(
        `${label}:DELETE ${DELETE_PATH},GET ${DELETE_PATH}`,
      );
      expect(`${label}:${wire.filter(([method]) => method === "DELETE").length}`).toBe(`${label}:1`);
      // The stub records the DELETE response status and the credential verdict it actually saw at dispatch time.
      expect(`${label}:${readFileSync(join(f.home, "serve-stub.log.delete"), "utf8").trim()}`).toBe(`${label}:204|MATCH`);
      if (wrongAbsenceCredential === true) expect(`${label}:${wire[6]![2]}:${wire[6]![3]}`).toBe(`${label}:Basic:MISMATCH`);
      if (cause === "") {
        expectPublished(r);
      } else {
        expect(`${label}:${r.code}`).toBe(`${label}:8`);
        expect(`${label}:${r.err.includes(cause)}`).toBe(`${label}:true`);
        expect(`${label}:${r.err.includes(PUBLICATION_REFUSAL)}`).toBe(`${label}:false`);
      }
      expect(`${label}:${readdirSync(join(f.root, "readiness")).length}`).toBe(`${label}:${cause === "" ? 1 : 0}`);
    }
  }, 30000);

  test("S11b-no-credential (candidate-only negative input, no comparison run here — a launcher copy omits the credential on the absence GET only): the double's OWN credential verdict refuses the absence read", async () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const needle = 'conn.putheader("Authorization", "Basic " + base64.b64encode((username + ":" + password).encode("ascii")).decode("ascii"))';
    const mutated = source.replace(needle, 'if phase != "absence":\n            ' + needle);
    expect(mutated).not.toBe(source); // one-factor mutation: only the absence phase loses Authorization
    const root = libraryRoot("3b-s11b-no-cred");
    const body = [
      `source ${shq(join(root.home, "no-cred-launcher"))}`,
      `${driverCall(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    writeFileSync(join(root.home, "no-cred-launcher"), mutated);
    const result = await withLoopback(root, "s11b-nocred", [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
      { method: "POST", path: "/api/session", status: 200, body: `{"data":{"id":"${SESSION}"}}` },
      { method: "GET", path: DELETE_PATH, status: 200, body: bindBody(root), once: true, checkBinding: true },
      { method: "POST", path: `${DELETE_PATH}/prompt`, status: 200, body: admission() },
      { method: "GET", path: MESSAGE_PATH, status: 200, body: terminalBody() },
      { method: "DELETE", path: DELETE_PATH, status: 204, body: "" },
      { method: "GET", path: DELETE_PATH, status: 404, body: absentBody(), checkBinding: true },
    ], body);
    expect(result.out).toContain("RC=1");
    expect(result.out).not.toContain("RC=0");
    expect(result.out).toContain(`ERROR=${AUTH_REFUSAL}`);
    const wire = wireOf(root, "s11b-nocred");
    expect(wire[6]![2]).toBe("none"); // the double saw NO credential on the absence GET
    expect(wire[6]![3]).toBe("ABSENT");
    // The double carried the same valid 404 route; only the absent credential turned it into 401.
    expect(wire[2]![4]).toBe("ABSENT"); // bind answered before publication
    expect(wire[6]![4]).toBe("PRESENT"); // binding published and visible at the absence GET
    expect(readFileSync(join(root.home, "s11b-nocred-http.log.delete"), "utf8").trim()).toBe("204|MATCH");
    expect(wire[5]![0]).toBe("DELETE");
    expect(wire.map(([method, path]) => `${method} ${path}`).slice(5).join(",")).toBe(`DELETE ${DELETE_PATH},GET ${DELETE_PATH}`);
    expect(walk(root.root).filter((path) => path.endsWith("ready.json"))).toEqual([]);
  }, 30000);

  test("S13 (3b-1 positive): the serve sequence ends in a published ready.json and the child reaped", () => {
    const f = fixture("serve-3b-s13");
    const r = launch(f);
    expectPublished(r);
    const wire = wireOfStub(f);
    expect(wire.map(([method, path]) => `${method} ${path}`)).toEqual([
      "GET /api/info", "POST /api/session", "GET /api/session/ses_warmup-1", "POST /api/session/ses_warmup-1/prompt",
      "GET /api/session/ses_warmup-1/message?limit=3", "DELETE /api/session/ses_warmup-1", "GET /api/session/ses_warmup-1",
    ]);
    const pid = readFileSync(join(f.home, "serve-stub.log.pid"), "utf8").trim();
    expect(pid).toMatch(/^[0-9]+$/);
    expect(existsSync(`/proc/${pid}`)).toBe(false);
    expect(readdirSync(join(f.root, "readiness"))).toEqual(["ready.json"]);
    expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
    // CARRY guards: none of the earlier phase refusals may be relabelled as a success.
    expect(r.err).not.toContain("the warm-up session bind does not carry the exact recorded pre-prompt key set");
    expect(r.err).not.toContain("the warm-up prompt was not admitted");
    expect(r.err).not.toContain("the warm-up absence reply");
  });

  test("S15a (CARRY — the helper deadline and the final driver check already enforce the deadline; no comparison run): a late absence reply names the post-send phase, never success", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const mutated = source.replace('"$V2R_WARMUP_DEADLINE_SECONDS"', '"2"');
    expect(mutated).not.toBe(source);
    const copy = repoCopyWith("3b-s15a", mutated, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8")).launcher;
    const bound = createHash("sha256").update(mutated).digest("hex");
    const f = fixture("serve-3b-s15a", { serveStubMode: "absence-late", manifestOverride: (m) => { m.launchPolicy.launcherSha256 = bound; return m; } });
    const r = launch(f, {}, [], copy);
    expect(r.code).toBe(8);
    expect(r.code).not.toBe(0); // no success, only the post-send deadline refusal
    expect(r.err).toContain(ABSENCE_POST);
    expect(r.err).not.toContain(PUBLICATION_REFUSAL);
    expect(readdirSync(join(f.root, "readiness"))).toEqual([]);
    expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
    expect(wireOfStub(f).filter(([method]) => method === "DELETE")).toHaveLength(1);
    expect(existsSync(join(f.home, "serve-stub.log.absence-reached"))).toBe(true); // the delayed absence branch WAS entered (marker proves entry, not that the reply was sent)
  }, 30000);

  test("S15b (RED, method: one-factor mutation — remove ONLY the final clock check): validation crosses the instant after a timely 404; the shipped check refuses, removing only that check succeeds on the SAME timing", async () => {
    const original = readFileSync(LAUNCHER, "utf8");
    const call = (root: Root) => driverCall(root).replace('"30"', '"2"'); // short but real absolute budget
    // Plain-text substitution into a TEST COPY (no eval): the delay surrounds the real validator, and the marker is
    // written when its token decision is reached, so real validation completion is observable in the checked run.
    const local = '  local python="${1:-}" json="${2:-}" session="${3:-}" raw="" token=""';
    const token = '  [[ "$token" == "OK" ]] && return 0';
    const source = original.replace(local, `  sleep 2\n${local}`)
      .replace(token, '  [[ -n "${Q178_VALIDATION_MARK:-}" ]] && : > "$Q178_VALIDATION_MARK"\n' + token);
    expect(source).not.toBe(original);
    expect(source).toContain("sleep 2");
    expect(source).toContain("Q178_VALIDATION_MARK");
    const needle = '        v2r_warmup_deadline_check "$python" "$deadline_abs" "absence" 1 || return 1';
    const at = source.lastIndexOf(needle);
    expect(at).toBeGreaterThan(0); // the FINAL check, after the post-response check, was located
    const noFinal = source.slice(0, at) + source.slice(at + needle.length);
    expect(noFinal).not.toBe(source); // one-factor mutation: only the final check removed
    const routes = (root: Root): DoubleRoute[] => [
      { method: "GET", path: "/api/info", status: 200, body: `{"version":"${VERSION}"}` },
      { method: "POST", path: "/api/session", status: 200, body: `{"data":{"id":"${SESSION}"}}` },
      { method: "GET", path: DELETE_PATH, status: 200, body: bindBody(root), once: true },
      { method: "POST", path: `${DELETE_PATH}/prompt`, status: 200, body: admission() },
      { method: "GET", path: MESSAGE_PATH, status: 200, body: terminalBody() },
      { method: "DELETE", path: DELETE_PATH, status: 204, body: "" },
      { method: "GET", path: DELETE_PATH, status: 404, body: absentBody() },
    ];
    // The 404 arrives in time; the VALIDATION itself crosses the one absolute instant. The shipped final check is
    // the only thing that turns that crossing into a refusal; its removal must flip the same timing to success.
    const body = (copy: string, root: Root) => [
      `export Q178_VALIDATION_MARK=${shq(join(root.home, "validation.completed"))}`,
      `source ${shq(copy)}`,
      `${call(root)}; rc=$?`,
      'printf "RC=%s\\n" "$rc"',
      'printf "ERROR=%s\\n" "$V2R_WARMUP_ERROR"',
    ].join("\n");
    const shipped = libraryRoot("3b-s15b-shipped");
    const shippedCopy = join(shipped.home, "shipped-launcher");
    writeFileSync(shippedCopy, source);
    const result = await withLoopback(shipped, "s15b", routes(shipped), body(shippedCopy, shipped));
    expect(result.out).toContain(`ERROR=${ABSENCE_POST}`);
    expect(result.out).toContain("RC=1");
    expect(result.out).not.toContain("RC=0");
    const wire = wireOf(shipped, "s15b");
    expect(wire.map(([method, path]) => `${method} ${path}`)).toHaveLength(7);
    expect(wire.map(([method, path]) => `${method} ${path}`).slice(5).join(",")).toBe(`DELETE ${DELETE_PATH},GET ${DELETE_PATH}`);
    expect(walk(shipped.root).filter((path) => path.endsWith("ready.json"))).toEqual([]);
    expect(existsSync(join(shipped.home, "validation.completed"))).toBe(true); // the real validator reached its verdict
    const control = libraryRoot("3b-s15b-control");
    const controlCopy = join(control.home, "no-final-check-launcher");
    writeFileSync(controlCopy, noFinal);
    const ok = await withLoopback(control, "s15bc", routes(control), body(controlCopy, control));
    expect(ok.out).toContain("RC=0");
    expect(ok.out).toContain("ERROR=\n");
  }, 30000);
});

// ── Y. S2A-4b-2b-2: the ONE readiness commit, from validated bytes only ────────────────────────────────────────────────
// The commit is exercised by SOURCING the launcher and then defining the SHIPPED prelude helpers it reuses (sliced out of
// the same file, never re-implemented), so the reuse chain is the real one: `clear_launcher_residue` ->
// `inspect_launcher_residue` -> `check_readiness_slot`. No server is spawned and the serve path is never reached.
describe("Y. S2A-4b-2b-2 readiness commit from validated bytes", () => {
  const text = readFileSync(LAUNCHER, "utf8");
  /** The REAL prelude helper, sliced by name, so the commit runs against the shipped gates and not a stand-in. */
  const fn = (name: string) => {
    const from = text.indexOf(`\n${name}() {`);
    if (from < 0) throw new Error(`the launcher does not define ${name}`);
    const line = text.slice(from + 1, text.indexOf("\n", from + 1));
    return line.trimEnd().endsWith("}") ? line : text.slice(from + 1, text.indexOf("\n}\n", from) + 2);
  };
  const PRELUDE = ["refuse", "has_symlink_component", "check_readiness_dir", "check_readiness_devices", "check_warmup_dir", "check_readiness_slot", "inspect_readiness_slot", "clear_readiness_slot", "inspect_launcher_residue", "clear_launcher_residue"].map(fn).join("\n");
  const shq = (value: string) => `'${value.split("'").join(`'\\''`)}'`;
  const START = "c".repeat(32);
  const HEX = "1".repeat(64);
  const RUNTIME = Bun.which("bun") ?? Bun.which("node") ?? "bun";
  const AGENTS = Object.keys(FRAGMENT_AGENTS).sort();
  const entryOf = (name: string) => {
    const [providerID, id] = FRAGMENT_AGENTS[name]!.model.split("/");
    return { providerID: providerID!, id: id!, variant: FRAGMENT_AGENTS[name]!.variant ?? null, promptSha256: HEX };
  };
  let seq = 0;
  /** One private root: the four installer-provisioned directories, a trusted anchor OUTSIDE it and a lock file. */
  function store(over: { agents?: string[]; builtins?: string[]; plugins?: string[] } = {}) {
    seq += 1;
    const home = join(scratch, `y-${seq}`);
    const dirs = { root: join(home, "reviewer"), anchor: join(home, "manifest-anchor.json"), lock: join(home, "lock") };
    const paths = { ready: join(dirs.root, "readiness"), staging: join(dirs.root, "readiness-staging"), commit: join(dirs.root, "readiness-commit"), warmup: join(dirs.root, "control/warmup") };
    for (const dir of [dirs.root, ...Object.values(paths)]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
    const plugins = Object.fromEntries((over.plugins ?? ["reviewer-server-isolation.ts", "lib/reviewer-isolation-policy.ts"]).map((name) => [name, HEX]));
    const agents = Object.fromEntries((over.agents ?? AGENTS).map((name) => [name, entryOf(name)]));
    // fix cycle 1 (4): the anchor carries the MEASURED version and config digest the record is bound to, not only its
    // three contract sets — a record that merely agrees with itself must not pass.
    const anchorText = JSON.stringify({ schemaVersion: 1, binary: { version: "2.3.2" }, configSha256: HEX, plugins, agents, deniedBuiltins: over.builtins ?? PINNED_BUILTINS.slice().sort() }, null, 2) + "\n";
    writeFileSync(dirs.anchor, anchorText);
    writeFileSync(dirs.lock, "");
    for (const path of [dirs.anchor, dirs.lock]) chmodSync(path, 0o600);
    return { home, ...dirs, ...paths, staged: join(paths.staging, `${START}.json`), digest: sha256(anchorText) };
  }
  type Store = ReturnType<typeof store>;
  /** A COMPLETE v1 record. Every negative below changes exactly one thing away from here. */
  const record = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    schemaVersion: 1, startID: START, manifestSha256: "", opencodeVersion: "2.3.2", configSha256: HEX,
    plugins: { "reviewer-server-isolation.ts": HEX, "lib/reviewer-isolation-policy.ts": HEX },
    agents: Object.fromEntries(AGENTS.map((name) => [name, entryOf(name)])),
    deniedBuiltins: PINNED_BUILTINS.slice().sort(), ...over,
  });
  const bytesFor = (s: Store, over: Record<string, unknown> = {}) => JSON.stringify(record({ manifestSha256: s.digest, ...over }));
  /** Runs the SHIPPED commit against `s` under the SHIPPED preflight, printing RC / ERROR / SHA. */
  function commit(s: Store, over: { digest?: string; noLock?: boolean; unlockedDescriptor?: boolean; lockTarget?: string; runtime?: string; env?: Record<string, string> } = {}) {
    const script = join(s.home, "commit.sh");
    writeFileSync(script, [
      "set -euo pipefail", `source ${shq(LAUNCHER)}`, PRELUDE,
      ...Object.entries({ V2R_READINESS_DIR: s.ready, V2R_READINESS_STAGING_DIR: s.staging, V2R_READINESS_COMMIT_DIR: s.commit, V2R_WARMUP_DIR: s.warmup }).map(([key, value]) => `${key}=${shq(value)}`),
      'V2R_COMMIT_TEMP_PREFIX=".ready.json.tmp."', `ROOT_CANON=$(realpath -m ${shq(s.root)})`,
      'SYMLINK_COMPONENT=""', "V2R_STALE=()", "V2R_RESIDUE=()", `exec 7>>${shq(over.lockTarget ?? s.lock)}`,
      // A SUCCESS row must hold the REAL lock. `noLock`/`unlockedDescriptor` leave descriptor 7 OPEN but never flock it
      // (the valid-format-but-unlocked case); `lockTarget` opens a DIFFERENT file so identity cannot match.
      ...(over.noLock || over.unlockedDescriptor ? [] : ["flock -n 7"]),
      `if v2r_publish_readiness_record "${over.runtime ?? RUNTIME}" clear_launcher_residue ${shq(s.ready)} ${shq(s.staging)} \\`,
      `    ${shq(s.commit)} ${shq(s.anchor)} ${shq(over.digest ?? s.digest)} ${shq(START)} ".ready.json.tmp." 65536 7 ${shq(s.lock)}; then`,
      '  printf "RC=0\\n"', "else", '  printf "RC=1\\n"', "fi",
      'printf "ERROR=%s\\n" "${V2R_COMMIT_ERROR:-}"', 'printf "SHA=%s\\n" "${V2R_COMMIT_SHA256:-}"',
      'printf "DURABILITY=%s\\n" "${V2R_COMMIT_DURABILITY_WARNING:-}"',
    ].join("\n"));
    chmodSync(script, 0o600);
    return run(["bash", script], { env: { HOME: s.home, ...(over.env ?? {}) } });
  }
  const field = (out: string, key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(out)?.[1] ?? "";
  const listing = (dir: string) => readdirSync(dir).sort();
  const planted = (s: Store, value: string | Uint8Array) => { writeFileSync(s.staged, value); chmodSync(s.staged, 0o600); };
  /**
   * fix cycle 1 fault harness: a runtime WRAPPER that preloads a hook, so a row can inject a fault inside the shipped child.
   * The hook fires on the FIRST fsync/close of `Q178_TARGET`, records that it ran to a marker, and throws (or tampers first).
   */
  function hookFor(s: Store, over: { on: "fsync" | "close"; target: string; fault?: boolean; tamper?: string }) {
    const hook = join(s.home, `hook-${over.on}.mjs`);
    const marker = join(s.home, `marker-${over.on}.txt`);
    writeFileSync(hook, [
      'import { createRequire } from "node:module";',
      'import { writeFileSync, readlinkSync } from "node:fs";',
      'const fs = createRequire(import.meta.url)("node:fs");',
      'const target = process.env.Q178_TARGET, marker = process.env.Q178_MARKER;',
      'const tamper = process.env.Q178_TAMPER, fault = process.env.Q178_FAULT === "1";',
      `const original = fs.${over.on}Sync;`,
      'let fired = false;',
      `fs.${over.on}Sync = function (fd) {`,
      '  let path = ""; try { path = readlinkSync("/proc/self/fd/" + fd); } catch {}',
      '  if (!fired && path === target) { fired = true; writeFileSync(marker, "fired\\n");',
      '    if (tamper) writeFileSync(tamper, "{\\"tampered\\":true}\\n");',
      '    if (fault) { const e = new Error("injected durability fault"); e.code = "EIO"; throw e; } }',
      '  return original.call(fs, fd);',
      '};',
    ].join("\n"));
    const wrapper = join(s.home, `wrapped-${over.on}.sh`);
    writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${RUNTIME} --preload ${hook} "$@"\n`);
    chmodSync(wrapper, 0o755);
    const env: Record<string, string> = { Q178_TARGET: over.target, Q178_MARKER: marker, Q178_FAULT: over.fault ? "1" : "0" };
    if (over.tamper) env.Q178_TAMPER = over.tamper;
    return { runtime: wrapper, env, marker };
  }

  test("Y1: each malformed staged record is REFUSED, publishes nothing and leaves no temp", () => {
    const rows: Array<[string, (s: Store) => void, RegExp]> = [
      ["missing", () => {}, /is missing/],
      ["empty", (s) => planted(s, ""), /is empty/],
      ["truncated", (s) => planted(s, bytesFor(s).slice(0, 40)), /truncated|not valid JSON/],
      ["BOM", (s) => planted(s, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(bytesFor(s))])), /carries a UTF-8 BOM/],
      ["fatal-utf8", (s) => planted(s, Buffer.concat([Buffer.from('{"schemaVersion":1,"startID":"'), Buffer.from([0xc3, 0x28])])), /not valid UTF-8/],
      ["extra-key", (s) => planted(s, bytesFor(s, { extra: 1 })), /does not carry the exact v1 key set/],
      ["partial-entry", (s) => {
        const agents = Object.fromEntries(AGENTS.map((name) => [name, entryOf(name)]));
        const row: Record<string, unknown> = entryOf(AGENTS[0]!);
        delete row.promptSha256;
        agents[AGENTS[0]!] = row;
        planted(s, bytesFor(s, { agents }));
      }, /agent entry does not carry the exact v1 key set/],
      ["duplicate-key", (s) => planted(s, bytesFor(s).replace(`"startID":"${START}"`, `"startID":"${START}","startID":"${START}"`)), /DUPLICATE object key/],
      ["escaped-key", (s) => planted(s, bytesFor(s).replace('"schemaVersion"', '"\\u0073chemaVersion"')), /ESCAPED object key/],
    ];
    for (const [label, plant, cause] of rows) {
      const s = store();
      plant(s);
      const r = commit(s);
      expect(`${label}:${field(r.out, "RC")}:${cause.test(field(r.out, "ERROR"))}`).toBe(`${label}:1:true`);
      expect(`${label}:${listing(s.ready).length}:${listing(s.commit).length}`).toBe(`${label}:0:0`);
    }
    // POSITIVE CONTROL on the same fixture shape: the untouched record publishes, and it publishes THESE bytes.
    const control = store();
    planted(control, bytesFor(control));
    const ok = commit(control);
    expect(field(ok.out, "RC")).toBe("0");
    expect(field(ok.out, "ERROR")).toBe("");
    expect(field(ok.out, "SHA")).toBe(sha256(bytesFor(control)));
    expect(listing(control.ready)).toEqual(["ready.json"]);
  });

  test("Y2: CONTRACT-SOURCE is the anchor, proven by ONE record shape under three disagreeing anchors", () => {
    // Each store hashes its OWN anchor, so the staged bytes differ, and so does the record's `manifestSha256`: the child
    // re-hashes the anchor and refuses a digest mismatch BEFORE any set comparison, so a record can only ever reach the
    // sets bound to its own anchor. What stays IDENTICAL across the three rows is the record's three contract sets (always
    // the full sets); each row's ANCHOR is the one shortened by a single member. So each row refuses, and the refusal
    // names the section that row's anchor shortened — the verdicts track the ANCHOR, not the record. A record that
    // supplied its own contract would pass all three rows, which is what makes the outcome set non-tautological. The
    // anchor is also the source of every MEASURED value (version, config digest, plugin digests, agent bindings): these
    // three rows isolate the SET comparison, and Y8 isolates the value binding.
    for (const [label, over, cause] of [
      ["agents", { agents: AGENTS.slice(1) }, /agent set is not the exact set the measured manifest anchor binds/],
      ["plugins", { plugins: ["reviewer-server-isolation.ts"] }, /plugin set is not the exact set the measured manifest anchor binds/],
      ["builtins", { builtins: PINNED_BUILTINS.slice(1) }, /denied built-in set is not the exact set the measured manifest anchor binds/],
    ] as const) {
      const s = store(over);
      planted(s, bytesFor(s));
      const r = commit(s);
      expect(`${label}:${field(r.out, "RC")}:${cause.test(field(r.out, "ERROR"))}`).toBe(`${label}:1:true`);
      expect(`${label}:${listing(s.ready).length}`).toBe(`${label}:0`);
    }
    const agreeing = store();
    planted(agreeing, bytesFor(agreeing));
    expect(field(commit(agreeing).out, "RC")).toBe("0");
    expect(listing(agreeing.ready)).toEqual(["ready.json"]);
  });
  test("Y3 (W9): a fault AFTER temp creation publishes nothing and leaves no temp anywhere", () => {
    // The 2b-2 row injected the fault BEFORE temp creation (a wrong anchor digest), so "no temp" was trivially true and not
    // the claim W9 makes. Here the record VALIDATES and the temp exists before the commit directory fsync faults.
    const s = store();
    planted(s, bytesFor(s));
    const hook = hookFor(s, { on: "fsync", target: s.commit, fault: true });
    const r = commit(s, hook);
    expect(field(r.out, "RC")).toBe("1");
    // The fault PROVABLY ran: without this the row would pass on a run that never reached the fault at all.
    expect(readFileSync(hook.marker, "utf8")).toBe("fired\n");
    expect(field(r.out, "ERROR")).toMatch(/could not be fsynced before the rename/);
    // No temp survives in EITHER own directory, and the slot holds no record.
    expect(`${listing(s.ready).length}:${listing(s.commit).length}:${listing(s.staging).length}`).toBe("0:0:1");
    expect(existsSync(join(s.ready, "ready.json"))).toBe(false);
    // Positive control: the SAME staging bytes, without the fault, publish.
    const agreeing = store();
    planted(agreeing, bytesFor(agreeing));
    expect(field(commit(agreeing).out, "RC")).toBe("0");
  });

  test("Y4 (W10c): the slot holds exactly the VALIDATED bytes, never a re-serialization", () => {
    const s = store();
    // Pretty-printed: JSON.parse plus JSON.stringify (no indent) yields DIFFERENT bytes for the same value.
    const pretty = JSON.stringify(record({ manifestSha256: s.digest }), null, 2) + "\n";
    expect(pretty).not.toBe(bytesFor(s));
    expect(JSON.stringify(JSON.parse(pretty))).not.toBe(pretty);
    planted(s, pretty);
    const r = commit(s);
    expect(field(r.out, "RC")).toBe("0");
    expect(field(r.out, "SHA")).toBe(sha256(pretty));
    expect(readFileSync(join(s.ready, "ready.json"), "utf8")).toBe(pretty);
  });

  test("Y4b (W10c, fix cycle 1): bytes changed AFTER the first read but BEFORE the rename still publish the ORIGINAL", () => {
    // The 2b-2 row changed the staging file only after the whole run had finished, so it proved "no second read" by
    // sequencing — not the claim W10c makes. Here the change lands INSIDE the run and is PROVEN by an observable marker.
    const s = store();
    const original = JSON.stringify(record({ manifestSha256: s.digest }), null, 2) + "\n";
    planted(s, original);
    // The tamper is anchored on the CLOSE of the staged descriptor: `readBounded` has finished reading, validation and the
    // rename have not started.
    const hook = hookFor(s, { on: "close", target: s.staged, tamper: s.staged });
    const r = commit(s, hook);
    expect(field(r.out, "RC")).toBe("0");
    // The fault RAN: without this marker the row would pass on a staging file that was simply never touched.
    expect(readFileSync(hook.marker, "utf8")).toBe("fired\n");
    // The staging file really was replaced on disk...
    expect(readFileSync(s.staged, "utf8")).toBe('{"tampered":true}\n');
    // ...and the slot still holds the ORIGINAL validated bytes, byte for byte.
    expect(readFileSync(join(s.ready, "ready.json"), "utf8")).toBe(original);
    expect(field(r.out, "SHA")).toBe(sha256(original));
  });

  test("Y4c (fix cycle 1): the published file is exactly mode 0600 even under a permissive umask", () => {
    const s = store();
    planted(s, bytesFor(s));
    const r = commit(s);
    expect(field(r.out, "RC")).toBe("0");
    expect(statSync(join(s.ready, "ready.json")).mode & 0o777).toBe(0o600);
  });

  test("Y5 (W10d): an unexpected entry in readiness/ is refused, disposed only by the checked cleanup, never replaced", () => {
    const s = store();
    planted(s, bytesFor(s));
    const foreign = join(s.ready, "someone-elses-record.json");
    const foreignBytes = Buffer.from('{"schemaVersion":1}\n');
    writeFileSync(foreign, foreignBytes);
    chmodSync(foreign, 0o600);
    const r = commit(s);
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toMatch(/readiness slot is not empty \(refused, never replaced\)/);
    // Checked disposal: the foreign entry survives byte-for-byte, ready.json was never created, and OUR temp is gone.
    expect(readFileSync(foreign)).toEqual(foreignBytes);
    expect(listing(s.ready)).toEqual(["someone-elses-record.json"]);
    expect(existsSync(join(s.ready, "ready.json"))).toBe(false);
    expect(listing(s.commit).length).toBe(0);
  });
  test("Y7 (fix cycle 1, blockers 1/2/3): a MALFORMED key, a MISSING variant key and a NUL-bearing name are all refused", () => {
    // (1) The key parser must REQUIRE the opening quote. ONLY the opening quote is removed and the CLOSING quote kept,
    // so the refusal is the missing opener and not some other malformed-JSON shape.
    const malformed = store();
    // The opener is REPLACED by a stray character (xK" for "K"): the OLD scanner skipped one character and read the VALID
    // key `schemaVersion`, so it would ACCEPT this record; only the new opening-quote check refuses it.
    const opened = bytesFor(malformed).replace('"schemaVersion"', 'xschemaVersion"');
    expect(opened).toContain('xschemaVersion"');
    expect(opened).not.toContain('"schemaVersion"');
    planted(malformed, opened);
    const m = commit(malformed);
    expect(field(m.out, "RC")).toBe("1");
    expect(field(m.out, "ERROR")).toMatch(/not valid JSON \(a string does not open with a quote\)/);
    expect(field(m.out, "ERROR")).not.toMatch(/exact v1 key set/);
    expect(`${listing(malformed.ready).length}:${listing(malformed.commit).length}`).toBe("0:0");

    // (2) ALL FOUR agent-entry keys are required. `variant` may be null, but it may not be ABSENT.
    const missing = store();
    const agentsMissing = Object.fromEntries(AGENTS.map((name) => [name, entryOf(name)]));
    const row: Record<string, unknown> = entryOf(AGENTS[0]!);
    delete row.variant;
    agentsMissing[AGENTS[0]!] = row;
    planted(missing, bytesFor(missing, { agents: agentsMissing }));
    const mv = commit(missing);
    expect(field(mv.out, "RC")).toBe("1");
    expect(field(mv.out, "ERROR")).toMatch(/agent entry does not carry the exact v1 key set/);
    expect(listing(missing.ready).length).toBe(0);
    // Positive control for (2): the SAME entry with an explicit `variant: null` publishes, so the refusal is the MISSING
    // key and not the null variant.
    const nullVariant = store();
    const agentsNull = Object.fromEntries(AGENTS.map((name) => [name, entryOf(name)]));
    agentsNull[AGENTS[0]!] = { ...entryOf(AGENTS[0]!), variant: null };
    // The anchor must bind the same null variant, or (4) correctly refuses the disagreement.
    const nullAnchor = JSON.stringify({ schemaVersion: 1, binary: { version: "2.3.2" }, configSha256: HEX, plugins: { "reviewer-server-isolation.ts": HEX, "lib/reviewer-isolation-policy.ts": HEX }, agents: agentsNull, deniedBuiltins: PINNED_BUILTINS.slice().sort() }, null, 2) + "\n";
    writeFileSync(nullVariant.anchor, nullAnchor);
    planted(nullVariant, bytesFor(nullVariant, { agents: agentsNull, manifestSha256: sha256(nullAnchor) }));
    const rn0 = commit(nullVariant, { digest: sha256(nullAnchor) });
    expect(`${field(rn0.out, "RC")}:${field(rn0.out, "ERROR")}`).toBe("0:");

    // (3) Set comparison is COUNT plus each member, never a joined string. The colliding shape is in `deniedBuiltins`,
    // the one string ARRAY: two adjacent members replaced by a single NUL-bearing member produce the SAME joined string
    // as the anchor's set while being a different set. The scanner accepts it (a NUL is legal in an array string as
    // `\u0000`; only OBJECT keys are refused when escaped), so `sameSet` is the only thing that can refuse.
    const nul = store();
    const pinned = PINNED_BUILTINS.slice().sort();
    const merged = `${pinned[0]}\u0000${pinned[1]}`;
    const colliding = [merged, ...pinned.slice(2)];
    // The collision is real under the OLD implementation: the joined strings are identical.
    const join = (values: string[]) => [...values].sort().join("\u0000");
    expect(colliding.length).not.toBe(pinned.length);
    expect(join(colliding)).toBe(join(pinned));
    planted(nul, bytesFor(nul, { deniedBuiltins: [...colliding].sort() }));
    const rn = commit(nul);
    expect(field(rn.out, "RC")).toBe("1");
    expect(field(rn.out, "ERROR")).toMatch(/denied built-in set is not the exact set the measured manifest anchor binds/);
    expect(`${listing(nul.ready).length}:${listing(nul.commit).length}`).toBe("0:0");
  });

  test("Y8 (fix cycle 1, blocker 4): each MEASURED value the anchor binds is verified by exact equality", () => {
    // Every row keeps the record self-consistent and only disagrees with the ANCHOR, so only value binding can refuse.
    const cases: Array<[string, (r: Record<string, unknown>) => void, RegExp]> = [
      ["version", (r) => { r.opencodeVersion = "9.9.9"; }, /OpenCode version is not the version the measured manifest anchor binds/],
      ["config", (r) => { r.configSha256 = "9".repeat(64); }, /config digest is not the config digest the measured manifest anchor binds/],
      ["plugin", (r) => { (r.plugins as Record<string, string>)["reviewer-server-isolation.ts"] = "9".repeat(64); }, /plugin digest differs from the measured manifest anchor for reviewer-server-isolation\.ts/],
      ["agent-binding", (r) => { (r.agents as Record<string, Record<string, unknown>>)[AGENTS[0]!]!.id = "different-model"; }, /reviewer binding differs from the measured manifest anchor/],
    ];
    for (const [label, mutate, cause] of cases) {
      const s = store();
      const value = record({ manifestSha256: s.digest });
      mutate(value);
      planted(s, JSON.stringify(value));
      const r = commit(s);
      expect(`${label}:${field(r.out, "RC")}:${cause.test(field(r.out, "ERROR"))}`).toBe(`${label}:1:true`);
      expect(`${label}:${listing(s.ready).length}:${listing(s.commit).length}`).toBe(`${label}:0:0`);
    }
    // Positive control: the untouched record publishes, so the four refusals above are about the value, not the shape.
    const agreeing = store();
    planted(agreeing, bytesFor(agreeing));
    expect(field(commit(agreeing).out, "RC")).toBe("0");
  });

  test("Y9 (fix cycle 1, blockers 5/6/7): mode, held lock and post-rename durability are each proven", () => {
    // (5) The STAGED file must be EXACTLY 0600, checked on the opened descriptor before the first byte.
    const loose = store();
    writeFileSync(loose.staged, bytesFor(loose));
    chmodSync(loose.staged, 0o644);
    const r5 = commit(loose);
    expect(field(r5.out, "RC")).toBe("1");
    expect(field(r5.out, "ERROR")).toMatch(/staged readiness record must be exactly mode 0600/);
    expect(`${listing(loose.ready).length}:${listing(loose.commit).length}`).toBe("0:0");
    // (5b) The mode is the FULL 12-bit value: 04600 masks to 0600 under 0o777, so a special-bit mode must still refuse.
    // The probe uses the EXTERNAL chmod because Bun's chmodSync drops the special bits it is given (observed here), which
    // would make the fixture silently identical to the 0600 positive control.
    const special = store();
    writeFileSync(special.staged, bytesFor(special));
    expect(run(["chmod", "4600", special.staged]).code).toBe(0);
    expect(statSync(special.staged).mode & 0o7777).toBe(0o4600); // the fixture really carries the special bit
    expect(statSync(special.staged).mode & 0o777).toBe(0o600); // ...and the old 0o777 mask cannot see it
    const r5b = commit(special);
    expect(field(r5b.out, "RC")).toBe("1");
    expect(field(r5b.out, "ERROR")).toMatch(/staged readiness record must be exactly mode 0600/);
    expect(`${listing(special.ready).length}:${listing(special.commit).length}`).toBe("0:0");

    // (6a) A NO-LOCK caller with a VALID-FORMAT descriptor is refused: the digit alone is not exclusion.
    const unlocked = store();
    planted(unlocked, bytesFor(unlocked));
    const r6 = commit(unlocked, { noLock: true });
    expect(field(r6.out, "RC")).toBe("1");
    expect(field(r6.out, "ERROR")).toMatch(/requires a HELD reviewer operation lock/);
    expect(`${listing(unlocked.ready).length}:${listing(unlocked.commit).length}`).toBe("0:0");
    // (6b) A descriptor LOCKED on a DIFFERENT file is refused: lockedness without identity is not the reviewer lock.
    const wrongFile = store();
    const decoy = join(wrongFile.home, "not-the-reviewer-lock");
    writeFileSync(decoy, "");
    chmodSync(decoy, 0o600);
    planted(wrongFile, bytesFor(wrongFile));
    const r6b = commit(wrongFile, { lockTarget: decoy });
    expect(field(r6b.out, "RC")).toBe("1");
    expect(field(r6b.out, "ERROR")).toMatch(/is open on .*not-the-reviewer-lock, not/);
    expect(`${listing(wrongFile.ready).length}:${listing(wrongFile.commit).length}`).toBe("0:0");
    // (6c) Positive control: the SAME fixture with the REAL lock held publishes, so the refusal is the lock.
    const locked = store();
    planted(locked, bytesFor(locked));
    expect(field(commit(locked).out, "RC")).toBe("0");
    expect(listing(locked.ready)).toEqual(["ready.json"]);

    // (7) A directory-fsync failure AFTER a successful rename publishes the record AND reports a DISTINCT warning.
    const durable = store();
    planted(durable, bytesFor(durable));
    // Only readiness/ is fsynced AFTER the rename, so this hook fires on the post-commit durability path.
    const hook = hookFor(durable, { on: "fsync", target: durable.ready, fault: true });
    const r7 = commit(durable, hook);
    expect(readFileSync(hook.marker, "utf8")).toBe("fired\n");
    // PUBLISHED, not refused: success plus a distinct warning, and no temp left behind.
    expect(field(r7.out, "RC")).toBe("0");
    expect(field(r7.out, "ERROR")).toBe("");
    expect(field(r7.out, "SHA")).toBe(sha256(bytesFor(durable)));
    expect(field(r7.out, "DURABILITY")).toMatch(/injected durability fault/);
    expect(readFileSync(join(durable.ready, "ready.json"), "utf8")).toBe(bytesFor(durable));
    expect(listing(durable.commit).length).toBe(0);
  });

  test("Y11 (fix cycle 2, blocker A): OWNERSHIP of the locked description, never mere contention", async () => {
    // (b) A DIFFERENT process holds the lock while the caller's descriptor is OPEN but UNLOCKED on the same file. Mere
    // contention passes here (SOME process holds it); only step 2 can show that holder is not the caller's description.
    const other = store();
    planted(other, bytesFor(other));
    const ready = join(other.home, "holder-ready");
    // The holder keeps the lock until its stdin reaches EOF (the test signals release); no fixed sleep.
    const holder = Bun.spawn(["flock", "-n", other.lock, "sh", "-c", `echo held > ${shq(ready)}; cat >/dev/null`], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    try {
      for (let i = 0; i < 250 && !existsSync(ready); i += 1) await Bun.sleep(20);
      expect(existsSync(ready)).toBe(true); // the OTHER process provably holds it before the caller runs
      const r = commit(other, { unlockedDescriptor: true });
      expect(field(r.out, "RC")).toBe("1");
      expect(field(r.out, "ERROR")).toMatch(/descriptor 7 is not the holder/);
      expect(`${listing(other.ready).length}:${listing(other.commit).length}`).toBe("0:0");
      expect(existsSync(join(other.ready, "ready.json"))).toBe(false);
    } finally {
      try { holder.stdin.end(); } catch { /* already closed */ }
      holder.kill();
      await holder.exited;
    }

    // (c) NOBODY holds it: step 1 MUST succeed, so a caller whose descriptor merely EXISTS is refused.
    const lonely = store();
    planted(lonely, bytesFor(lonely));
    const rc = commit(lonely, { unlockedDescriptor: true });
    expect(field(rc.out, "RC")).toBe("1");
    expect(field(rc.out, "ERROR")).toMatch(/no process holds the lock/);
    expect(`${listing(lonely.ready).length}:${listing(lonely.commit).length}`).toBe("0:0");

    // (a) Positive control: the SAME fixture with the caller's descriptor REALLY held publishes.
    const owned = store();
    planted(owned, bytesFor(owned));
    expect(field(commit(owned).out, "RC")).toBe("0");
    expect(listing(owned.ready)).toEqual(["ready.json"]);
  });

  test("Y12 (fix cycle 2, blocker B): an ANCHOR whose bytes moved under the SAME measured digest is refused", () => {
    // The staged record AND the measured digest stay EXACTLY as measured; only the anchor's bytes change.
    const s = store();
    planted(s, bytesFor(s));
    appendFileSync(s.anchor, "\n");
    expect(sha256(readFileSync(s.anchor, "utf8"))).not.toBe(s.digest); // the anchor really moved, the digest did not
    const r = commit(s);
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toMatch(/does not re-hash to the measured digest/);
    expect(`${listing(s.ready).length}:${listing(s.commit).length}`).toBe("0:0");
    expect(existsSync(join(s.ready, "ready.json"))).toBe(false);
    // Positive control: the SAME record and the SAME digest, anchor untouched, publish.
    const agreeing = store();
    planted(agreeing, bytesFor(agreeing));
    expect(field(commit(agreeing).out, "RC")).toBe("0");
  });

  test("Y10 (fix cycle 1, W10d addition): a PRE-EXISTING ready.json is refused, bytes unchanged and no temp left", () => {
    const s = store();
    planted(s, bytesFor(s));
    const existing = join(s.ready, "ready.json");
    const existingBytes = Buffer.from('{"schemaVersion":1,"startId":"previous"}\n');
    writeFileSync(existing, existingBytes);
    chmodSync(existing, 0o600);
    const r = commit(s);
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toMatch(/readiness slot is not empty \(refused, never replaced\)/);
    // Byte-for-byte unchanged, nothing else created, and OUR temp is gone.
    expect(readFileSync(existing)).toEqual(existingBytes);
    expect(listing(s.ready)).toEqual(["ready.json"]);
    expect(listing(s.commit).length).toBe(0);
  });

  test("Y6 (W10e): launcher residue is cleared before a fresh generation publishes; a foreign entry refuses", () => {
    const s = store(); // (a) OWN residue only: a stale commit temp and a stale binding, swept by the SHIPPED preflight.
    const staleTemp = join(s.commit, `.ready.json.tmp.${"b".repeat(32)}.4242`);
    const staleBinding = join(s.warmup, `${"b".repeat(32)}.binding.json`);
    for (const path of [staleTemp, staleBinding]) { writeFileSync(path, "stale\n"); chmodSync(path, 0o600); }
    planted(s, bytesFor(s));
    expect(field(commit(s).out, "RC")).toBe("0");
    expect(listing(s.ready)).toEqual(["ready.json"]);
    expect(`${listing(s.commit).length}:${existsSync(staleTemp)}:${existsSync(staleBinding)}`).toBe("0:false:false");
    // (b) A FOREIGN entry refuses with the reused inspection's exit 8, and is never deleted or replaced.
    const foreign = store();
    const plantedForeign = join(foreign.commit, "not-a-launcher-temp");
    writeFileSync(plantedForeign, "keep me\n");
    chmodSync(plantedForeign, 0o600);
    planted(foreign, bytesFor(foreign));
    const refused = commit(foreign);
    expect(refused.code).toBe(8);
    expect(refused.err).toContain("the reviewer readiness commit directory holds a foreign entry (refused, never deleted)");
    expect(readFileSync(plantedForeign, "utf8")).toBe("keep me\n");
    expect(listing(foreign.ready).length).toBe(0);
  });
});

// ── Z. S2A-4b-2b-3a: the prepare / admission / commit boundary, sourced and UNWIRED ──────────────────────────────────
// 3a builds the boundary ONLY: the serve path never calls the publisher in this slice, so nothing can publish from serve.
// Every row SOURCES the launcher and defines the shipped prelude helpers it reuses (sliced from the same file), so the reuse
// chain is the real one (`check_readiness_slot` -> `inspect_readiness_slot` -> `inspect_launcher_residue`), no stand-in decides a check, and each seam run carries its OWN `timeout` (A11).
describe("Z. S2A-4b-2b-3a prepare, admission and the commit boundary (sourced, unwired)", () => {
  const text = readFileSync(LAUNCHER, "utf8");
  /** The REAL prelude helper, sliced by name, so the publisher runs against the shipped gates and not a stand-in. */
  const fn = (name: string) => {
    const from = text.indexOf(`\n${name}() {`);
    if (from < 0) throw new Error(`the launcher does not define ${name}`);
    const line = text.slice(from + 1, text.indexOf("\n", from + 1));
    return line.trimEnd().endsWith("}") ? line : text.slice(from + 1, text.indexOf("\n}\n", from) + 2);
  };
  const PRELUDE = ["refuse", "has_symlink_component", "check_readiness_dir", "check_readiness_devices", "check_warmup_dir", "check_readiness_slot", "inspect_readiness_slot", "clear_readiness_slot", "inspect_launcher_residue", "clear_launcher_residue"].map(fn).join("\n");
  const shq = (value: string) => `'${value.split("'").join(`'\\''`)}'`;
  const START = "d".repeat(32);
  const HEX = "1".repeat(64);
  const RUNTIME = Bun.which("bun") ?? Bun.which("node") ?? "bun";
  const AGENTS = Object.keys(FRAGMENT_AGENTS).sort();
  const plugins = { "reviewer-server-isolation.ts": HEX, "lib/reviewer-isolation-policy.ts": HEX };
  const agents = Object.fromEntries(AGENTS.map((name) => {
    const [providerID, id] = FRAGMENT_AGENTS[name]!.model.split("/");
    return [name, { providerID: providerID!, id: id!, variant: FRAGMENT_AGENTS[name]!.variant ?? null, promptSha256: HEX }];
  }));
  const builtins = PINNED_BUILTINS.slice().sort();
  let seq = 0;
  /** One private root: the four installer-provisioned directories, a trusted anchor OUTSIDE it and a lock file. */
  function store() {
    seq += 1;
    const home = join(scratch, `z-${seq}`);
    const root = join(home, "reviewer");
    const anchor = join(home, "manifest-anchor.json");
    const lock = join(home, "lock");
    const paths = { ready: join(root, "readiness"), staging: join(root, "readiness-staging"), commit: join(root, "readiness-commit"), warmup: join(root, "control/warmup") };
    for (const dir of [root, join(root, "control"), ...Object.values(paths)]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
    const anchorText = JSON.stringify({ schemaVersion: 1, binary: { version: "2.3.2" }, configSha256: HEX, plugins, agents, deniedBuiltins: builtins }, null, 2) + "\n";
    writeFileSync(anchor, anchorText);
    writeFileSync(lock, "");
    for (const path of [anchor, lock]) chmodSync(path, 0o600);
    return { home, root, anchor, lock, ...paths, staged: join(paths.staging, `${START}.json`), digest: sha256(anchorText), anchorLen: anchorText.length };
  }
  type Store = ReturnType<typeof store>;
  /** A COMPLETE v1 record: the exact contract PREPARE compares against the re-hashed anchor. */
  const bytesFor = (s: Store) => JSON.stringify({
    schemaVersion: 1, startID: START, manifestSha256: s.digest, opencodeVersion: "2.3.2", configSha256: HEX,
    plugins, agents, deniedBuiltins: builtins,
  });
  const planted = (s: Store) => { writeFileSync(s.staged, bytesFor(s)); chmodSync(s.staged, 0o600); };
  const field = (out: string, key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(out)?.[1] ?? "";
  const listing = (dir: string) => readdirSync(dir).sort();
  const entryPath = (s: Store) => join(s.ready, "ready.json");
  /** The publisher as production calls it, under the real lock on descriptor 7; `runtime` may be a seam wrapper and `cap`
   *  overrides the byte cap so a row can prove the cap is the ARGUMENT and not a fixed literal. */
  const publish = (s: Store, preflight = "v2r_commit_preflight", runtime = RUNTIME, cap = "65536") => [
    `if v2r_publish_readiness_record ${shq(runtime)} ${preflight} ${shq(s.ready)} ${shq(s.staging)} ${shq(s.commit)} ${shq(s.anchor)} ${shq(s.digest)} ${shq(START)} ".ready.json.tmp." ${cap} 7 ${shq(s.lock)}; then printf "RC=0\\n"; else printf "RC=1\\n"; fi`,
    'printf "ERROR=%s\\n" "${V2R_COMMIT_ERROR:-}"',
    'printf "SHA=%s\\n" "${V2R_COMMIT_SHA256:-}"',
    'printf "PREPARE=%s\\n" "${V2R_COMMIT_PREPARE_SHA256:-}"',
    'printf "DURABILITY=%s\\n" "${V2R_COMMIT_DURABILITY_WARNING:-}"',
  ];
  /** A sourced seam run: the shipped library plus the shipped prelude, under the real lock and its OWN time limit. */
  function seam(s: Store, name: string, lines: string[], over: { env?: Record<string, string>; timeout?: number } = {}) {
    const script = join(s.home, `${name}.sh`);
    writeFileSync(script, [
      "set -euo pipefail", `source ${shq(LAUNCHER)}`, PRELUDE,
      ...Object.entries({ V2R_READINESS_DIR: s.ready, V2R_READINESS_STAGING_DIR: s.staging, V2R_READINESS_COMMIT_DIR: s.commit, V2R_WARMUP_DIR: s.warmup }).map(([key, value]) => `${key}=${shq(value)}`),
      'V2R_COMMIT_TEMP_PREFIX=".ready.json.tmp."', 'V2R_READINESS_MAX_BYTES="65536"', `ROOT_CANON=$(realpath -m ${shq(s.root)})`, 'SYMLINK_COMPONENT=""', "V2R_STALE=()", "V2R_RESIDUE=()",
      `exec 7>>${shq(s.lock)}`, "flock -n 7", ...lines,
    ].join("\n"));
    chmodSync(script, 0o600);
    const result = run(["timeout", String(over.timeout ?? 120), "bash", script], { env: { HOME: s.home, ...(over.env ?? {}) } });
    expect(result.code).not.toBe(124); // the bound was never hit: the run finished, it did not hang
    return result;
  }
  /** The ONE seam wrapper. PREPARE and the recovery VERIFY always run for real and unchanged; ONLY the short commit child
   *  (the single program carrying the REFUSE token) is intercepted by default. `hook` is `--preload`ed into every real program
   *  so a probe can fire inside PREPARE (A9) or change a descriptor's reported metadata (A5c); `prologue` runs AT the commit
   *  seam before the rename (A10); `silent` makes the commit child produce NO verdict and `plant` runs there first (A5);
   *  `verify` replaces the recovery VERIFY program (F3). */
  function seamRuntime(s: Store, over: { hook?: string; prologue?: string[]; plant?: string[]; silent?: boolean; verify?: string[] } = {}) {
    const env: Record<string, string> = {};
    let runtime = shq(RUNTIME);
    if (over.hook) {
      Object.assign(env, { Q178_PREFIX: join(s.commit, ".ready.json.tmp."), Q178_MARKER: join(s.home, "probe.txt"), Q178_LOCK: s.lock, Q178_ENTRY: entryPath(s) });
      runtime += ` --preload ${shq(over.hook)}`;
    }
    const silent = over.silent ?? over.plant !== undefined;
    const wrapper = join(s.home, `seam-${(seq += 1)}.sh`);
    const real = `exec ${runtime} "$@"`;
    const commitBranch = [...(over.prologue ?? []), ...(over.plant ?? []), silent ? "exit 0" : real];
    // `$2` is the program SOURCE, and each program carries its own unique token, so the branches cannot overlap.
    writeFileSync(wrapper, ["#!/usr/bin/env bash", 'case "$2" in',
      `  *Q178-READINESS-REFUSE*)`, ...commitBranch.map((line) => `    ${line}`), "    ;;",
      `  *Q178-READINESS-ABSENT*)`, ...(over.verify ?? [real]).map((line) => `    ${line}`), "    ;;",
      `  *) ${real} ;;`, "esac", ""].join("\n"));
    chmodSync(wrapper, 0o755);
    return { runtime: wrapper, env };
  }
  /** A5c's wrong-owner case: the descriptor's REPORTED metadata is changed by a `--preload`, with no privileges and no
   *  file mutation at all — the type, mode and bytes on disk stay exactly as they were, so the refusal can only come from
   *  the descriptor check and the entry is provably untouched. */
  function ownerHook(s: Store) {
    const hook = join(s.home, "owner.mjs");
    writeFileSync(hook, [
      'import { createRequire } from "node:module";', 'import { readlinkSync } from "node:fs";',
      'const fs = createRequire(import.meta.url)("node:fs");',
      'const entry = process.env.Q178_ENTRY;',
      "const original = fs.fstatSync;",
      "fs.fstatSync = function (fd) {",
      "  const stat = original.call(fs, fd);",
      '  let path = ""; try { path = readlinkSync("/proc/self/fd/" + fd); } catch {}',
      "  if (path !== entry) return stat;",
      "  const clone = Object.create(stat);",
      '  Object.defineProperty(clone, "uid", { value: stat.uid + 1 });',
      "  return clone;",
      "};",
    ].join("\n"));
    return hook;
  }
  /** A9's hook: the SAME preload technique as `hookFor`, with a bounded `flock -n <path> <command>` probe fired on the FIRST
   *  fsync of a temp under readiness-commit/ (PREPARE's file fsync) — inside the window the operation lock must be held.
   *  The probe carries a COMMAND, because `flock -n <path>` without one is a USAGE error whose status would be read as
   *  contention. The raw status is recorded, so a spawn error or any status other than the expected one fails the row. */
  function lockProbeHook(s: Store) {
    const hook = join(s.home, "probe.mjs");
    writeFileSync(hook, [
      'import { createRequire } from "node:module";', 'import { writeFileSync, readlinkSync } from "node:fs";', 'import { spawnSync } from "node:child_process";',
      'const fs = createRequire(import.meta.url)("node:fs");',
      'const prefix = process.env.Q178_PREFIX, marker = process.env.Q178_MARKER, lock = process.env.Q178_LOCK;',
      "const original = fs.fsyncSync; let fired = false;",
      "fs.fsyncSync = function (fd) {",
      '  let path = ""; try { path = readlinkSync("/proc/self/fd/" + fd); } catch {}',
      '  if (!fired && path.startsWith(prefix)) { fired = true;',
      '    const probe = spawnSync("flock", ["-n", lock, "true"], { stdio: "ignore" });',
      '    writeFileSync(marker, String(probe.status === null ? "spawn-error" : probe.status) + "\\n"); }',
      "  return original.call(fs, fd); };",
    ].join("\n"));
    return hook;
  }
  /** A10's bounded COMMIT seam prologue: at ENTRY to the short commit child — after admission, before the verdict and the
   *  rename — the lock is probed with the SAME `flock -n <path> <command>` form (a command is REQUIRED: the bare form is a
   *  usage error), the slot is recorded, and a bounded delay lets the commit window pass. The RAW status is recorded, so a
   *  spawn error or any status other than 1 fails the row. */
  const seamPrologue = (s: Store, delay = 3) => [
    `probe=0; flock -n ${shq(s.lock)} true 2>/dev/null || probe=$?`,
    `if [[ -e ${shq(entryPath(s))} ]]; then slot="OCCUPIED"; else slot="EMPTY"; fi`,
    `printf '%s:%s\\n' "$probe" "$slot" > ${shq(join(s.home, "seam.txt"))}`,
    `sleep ${delay}`,
    `date +%s > ${shq(join(s.home, "seam-at.txt"))}`,
  ];

  test("A1 (RED, method: original callback — the base publishes with no PREPARE marker): with NO admission input a 2b-2 row still publishes, and PREPARE now runs", () => {
    // ADDITIVITY, asserted as ONE row: this call is the EXACT 2b-2 call site (twelve arguments, the shipped deleting preflight,
    // neither admission global set), so the Y rows keep working unchanged. Only the split boundary's own marker is new.
    const s = store();
    planted(s);
    const r = seam(s, "a1", publish(s, "clear_launcher_residue"));
    expect(field(r.out, "RC")).toBe("0");
    expect(field(r.out, "ERROR")).toBe("");
    expect(field(r.out, "PREPARE")).toBe(sha256(bytesFor(s))); // the split boundary really ran
    expect(field(r.out, "SHA")).toBe(sha256(bytesFor(s)));
    expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s));
    expect(listing(s.commit).length).toBe(0);
  });

  test("A2 (RED, method: original callback — the base publishes with no veto): a sticky interruption vetoes ADMISSION, removes OUR temp and leaves the staged record", () => {
    const s = store();
    planted(s);
    const r = seam(s, "a2", ["V2R_WARMUP_INTERRUPTED=1", ...publish(s, "clear_launcher_residue")]);
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toMatch(/interrupted, so the publication phase never opened/);
    // The PREPARE digest is PRESENT, which proves the refusal happened AFTER PREPARE ran (the veto is the admission
    // decision, not an early argument check).
    expect(field(r.out, "PREPARE")).toBe(sha256(bytesFor(s)));
    expect(listing(s.ready)).toEqual([]);
    expect(listing(s.commit)).toEqual([]); // PREPARE's temp is OURS and goes
    expect(listing(s.staging)).toEqual([`${START}.json`]); // the terminal (3b) owns the staged record
    expect(readFileSync(s.staged, "utf8")).toBe(bytesFor(s)); // and the publisher did not modify its BYTES either
    // Structural: both sticky flags are declared ONCE and NEVER cleared, unlike V2R_SIGNALLED (reset by reap_server at the top
    // of every loop), and both are SET where they belong: the veto in the TERM/INT trap, the exit status only on a SUCCESSFUL kill.
    expect(text.match(/^V2R_WARMUP_INTERRUPTED=0$/gm) ?? []).toHaveLength(1);
    expect(text.match(/^V2R_STOP_FORWARDED=0$/gm) ?? []).toHaveLength(1);
    expect(text.match(/^\s*V2R_SIGNALLED=0$/gm) ?? []).toHaveLength(2); // declaration + the reap loop's reset
    expect(text).toContain("V2R_WARMUP_INTERRUPTED=1");
    expect(text).toMatch(/if kill -s "\$1" "\$V2R_CHILD_PID" 2>\/dev\/null; then V2R_STOP_FORWARDED=1; fi/);
  });

  test("A3 (RED, method: original callback — the base publishes with no deadline check): a passed commit deadline refuses before admission with the phase sentence", () => {
    const s = store();
    planted(s);
    const r = seam(s, "a3", ["V2R_COMMIT_AT=$((SECONDS + 1))", "sleep 2", ...publish(s, "clear_launcher_residue")]);
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toMatch(/deadline passed before admission, so the publication phase never opened/);
    // PREPARE ran BEFORE the deadline was consulted, so the refusal is the admission decision and not a pre-PREPARE argument one.
    expect(field(r.out, "PREPARE")).toBe(sha256(bytesFor(s)));
    expect(listing(s.ready)).toEqual([]);
    expect(listing(s.commit)).toEqual([]);
    expect(listing(s.staging)).toEqual([`${START}.json`]);
  });

  test("A4 (RED, two methods: the original callback on base, which emits no PREPARE marker; and COMMIT bypassed on the candidate): admitted, COMMIT publishes exactly the PREPARE digest", () => {
    // B7: on the BASE `3dfcb78b` the publisher has no PREPARE marker, so the `PREPARE=` assertion below fails. On the
    // candidate with COMMIT bypassed, nothing is renamed, so the publication assertions (`RC`, `SHA`, the slot) fail.
    const s = store();
    planted(s);
    // The seam prologue records the lock and the slot at ENTRY to the commit child: the slot is still EMPTY at that instant.
    const r = seam(s, "a4", ["V2R_COMMIT_AT=$((SECONDS + 3600))", ...publish(s, "v2r_commit_preflight", seamRuntime(s, { prologue: seamPrologue(s, 0) }).runtime)]);
    expect(field(r.out, "RC")).toBe("0");
    const prepared = field(r.out, "PREPARE");
    expect(prepared).toBe(sha256(bytesFor(s)));
    expect(field(r.out, "SHA")).toBe(prepared); // ONE digest carried PREPARE -> COMMIT -> the slot
    expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s));
    expect(listing(s.commit).length).toBe(0); // the temp BECAME the published name
    expect(listing(s.ready)).toEqual(["ready.json"]);
    // The BEFORE-RENAME empty-slot assertion lives here as well as in A10: at the commit seam the lock is held and the slot
    // is empty, so the rename below is never a replacement.
    expect(readFileSync(join(s.home, "seam.txt"), "utf8")).toBe("1:EMPTY\n");
  });

  test("A5a (RED, method: named mutation — recovery dispatch removed on the candidate): result (a) published, with the durability-not-confirmed warning", () => {
    const s = store();
    planted(s);
    const runtime = seamRuntime(s, { plant: [`printf '%s' ${shq(bytesFor(s))} > ${shq(entryPath(s))}`, `chmod 600 ${shq(entryPath(s))}`] }).runtime;
    const r = seam(s, "a5a", publish(s, "v2r_commit_preflight", runtime));
    expect(field(r.out, "RC")).toBe("0");
    expect(field(r.out, "ERROR")).toBe("");
    expect(field(r.out, "SHA")).toBe(sha256(bytesFor(s)));
    expect(field(r.out, "DURABILITY")).toMatch(/durability is not confirmed/);
    expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s));
  });

  test("A5b (RED, method: named mutation — recovery dispatch removed on the candidate): result (b) confirmed ABSENT refuses, and its filesystem effects follow", () => {
    const s = store();
    planted(s);
    const r = seam(s, "a5b", publish(s, "v2r_commit_preflight", seamRuntime(s, { silent: true }).runtime)); // the slot is empty
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toMatch(/produced no verdict and the slot is confirmed absent/);
    expect(listing(s.ready)).toEqual([]); // not published
    expect(listing(s.commit)).toEqual([]); // OUR temp is removed
    expect(listing(s.staging)).toEqual([`${START}.json`]);
  });

  test("A5c (RED, method: named mutation per case — the matching entry refusal bypassed on the candidate): result (c) — a digest mismatch or ANY failed entry check refuses, entry unchanged", () => {
    // SEC1: the `nlink` row is the EQUAL-BYTES control — the entry carries the validated bytes with one extra link and must
    // still be REFUSED, left exactly as it was. Every row asserts (c) and NOT (d), that OUR temp is gone, and that the shape
    // is unchanged: B5 requires the retained TYPE, the EXACT mode and the LINK COUNT, each by lstat (a symlink is never followed),
    // and the bytes OR the symlink target in every case.
    const mode = (s: Store) => lstatSync(entryPath(s)).mode & 0o7777;
    const regular = (s: Store, bits: number, links = 1) => { expect(`${bits}:${lstatSync(entryPath(s)).isFile()}`).toBe(`${bits}:true`); expect(mode(s)).toBe(bits); expect(lstatSync(entryPath(s)).nlink).toBe(links); };
    const rows: Array<[string, (s: Store) => string[], RegExp, (s: Store) => void]> = [
      ["digest", (s) => [`printf '%s' 'other bytes' > ${shq(entryPath(s))}`, `chmod 600 ${shq(entryPath(s))}`], /does not carry the validated bytes/, (s) => {
        regular(s, 0o600);
        expect(readFileSync(entryPath(s), "utf8")).toBe("other bytes");
      }],
      ["mode", (s) => [`printf '%s' ${shq(bytesFor(s))} > ${shq(entryPath(s))}`, `chmod 644 ${shq(entryPath(s))}`], /not exactly mode 0600/, (s) => {
        regular(s, 0o644);
        expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s));
      }],
      ["symlink", (s) => [`ln -s ${shq(s.staged)} ${shq(entryPath(s))}`, `stat -c %a ${shq(entryPath(s))} > ${shq(join(s.home, "symlink-mode.txt"))}`], /is a symlink/, (s) => {
        expect(lstatSync(entryPath(s)).isSymbolicLink()).toBe(true);
        expect(mode(s)).toBe(parseInt(readFileSync(join(s.home, "symlink-mode.txt"), "utf8").trim(), 8)); // the planted link's own mode, unchanged
        expect(lstatSync(entryPath(s)).nlink).toBe(1);
        expect(readlinkSync(entryPath(s))).toBe(s.staged); // the TARGET is the prepared staged record, unchanged
      }],
      // A NON-REGULAR entry in the slot: the checked open succeeds (a FIFO opens non-blocking), and the descriptor TYPE is
      // what refuses it. Its mode is 0600 so the refusal can only be the type, and the entry survives as a FIFO.
      ["nonregular", (s) => [`mkfifo ${shq(entryPath(s))}`, `chmod 600 ${shq(entryPath(s))}`], /is not a regular file/, (s) => {
        expect(lstatSync(entryPath(s)).isFIFO()).toBe(true);
        expect(mode(s)).toBe(0o600);
        expect(lstatSync(entryPath(s)).nlink).toBe(1);
      }],
      // A WRONG-OWNER entry with the VALIDATED bytes and exact mode 0600: only the descriptor's owner check can refuse it,
      // and the preload changes the REPORTED metadata without privileges and without touching the file.
      ["owner", (s) => [`printf '%s' ${shq(bytesFor(s))} > ${shq(entryPath(s))}`, `chmod 600 ${shq(entryPath(s))}`], /is not owned by the launching user/, (s) => {
        regular(s, 0o600);
        expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s));
      }],
      ["nlink", (s) => [`printf '%s' ${shq(bytesFor(s))} > ${shq(entryPath(s))}`, `chmod 600 ${shq(entryPath(s))}`, `ln ${shq(entryPath(s))} ${shq(join(s.home, "second-link"))}`], /2 links/, (s) => {
        regular(s, 0o600, 2);
        expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s));
      }],
    ];
    for (const [label, plant, cause, shape] of rows) {
      const s = store();
      planted(s);
      // The wrong-owner case needs a preload that changes only the DESCRIPTOR's reported metadata: no privilege, no file
      // mutation. It is applied to the real programs, and the row still asserts the on-disk shape is untouched.
      const owner = label === "owner" ? ownerHook(s) : undefined;
      const wrapper = seamRuntime(s, { plant: plant(s), ...(owner ? { hook: owner } : {}) });
      const env = owner ? { ...wrapper.env, Q178_ENTRY: entryPath(s) } : {};
      const r = seam(s, `a5c-${label}`, publish(s, "v2r_commit_preflight", wrapper.runtime), { env });
      expect(`${label}:${field(r.out, "RC")}:${cause.test(field(r.out, "ERROR"))}`).toBe(`${label}:1:true`);
      expect(`${label}:${/publication state unknown/.test(field(r.out, "ERROR"))}`).toBe(`${label}:false`); // (c), never (d)
      expect(`${label}:${listing(s.commit).length}`).toBe(`${label}:0`);
      shape(s); // the retained type, exact mode and bytes/target for THIS case
    }
  });

  test("A5d (RED, method: named mutation — the recovery directory gate removed, and an indeterminate open misclassified as absence): result (d) publication state unknown, with NO claim and NO filesystem change", () => {
    // TWO cases, BOTH result (d), and in EACH the bytes are unchanged: (1) the ENTRY cannot be read (mode 000, so the
    // checked open fails for a reason that is neither absence nor a checked property); (2) the DIRECTORY check itself fails,
    // which is (d) because nothing about the entry can be decided from a broken directory.
    const cases: Array<[string, (s: Store) => string[], RegExp, (s: Store, before: { ino: number; size: number }) => void]> = [
      // (1) THE ENTRY cannot be opened (mode 000): the checked open fails for a reason that is neither ENOENT nor a checked
      //     property. The test cannot read a 000 file either, so the BYTES are proven unchanged by the identity (inode) and
      //     the SIZE recorded INSIDE the seam, and the content is read after the test restores its own read permission.
      ["entry", (s) => [`printf '%s' ${shq(bytesFor(s))} > ${shq(entryPath(s))}`, `chmod 000 ${shq(entryPath(s))}`, `stat -c '%i %s' ${shq(entryPath(s))} > ${shq(join(s.home, "before.txt"))}`], /publication state unknown/, (s, before) => {
        expect(lstatSync(entryPath(s)).ino).toBe(before.ino);
        expect(lstatSync(entryPath(s)).size).toBe(before.size);
        expect(lstatSync(entryPath(s)).mode & 0o777).toBe(0);
        chmodSync(entryPath(s), 0o600); // the TEST's own read permission, restored only to compare the bytes
        expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s));
      }],
      // (2) THE DIRECTORY check itself fails: nothing about the entry can be decided from a broken directory, so this is (d).
      //     A5d asserts the DIRECTORY-specific diagnostic here, not only the generic unknown-state text.
      ["directory", (s) => [`printf '%s' ${shq(bytesFor(s))} > ${shq(entryPath(s))}`, `chmod 600 ${shq(entryPath(s))}`, `stat -c '%i %s' ${shq(entryPath(s))} > ${shq(join(s.home, "before.txt"))}`, `chmod 755 ${shq(s.ready)}`], /the reviewer readiness directory cannot be verified/, (s, before) => {
        expect(statSync(s.ready).mode & 0o777).toBe(0o755);
        expect(lstatSync(entryPath(s)).ino).toBe(before.ino);
        expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s));
      }],
    ];
    for (const [label, plant, diagnostic, unchanged] of cases) {
      const s = store();
      planted(s);
      const r = seam(s, `a5d-${label}`, publish(s, "v2r_commit_preflight", seamRuntime(s, { plant: plant(s) }).runtime));
      // The identity recorded INSIDE the seam, before the refused publication attempt.
      const [ino, size] = readFileSync(join(s.home, "before.txt"), "utf8").trim().split(" ").map(Number);
      const before = { ino: ino!, size: size! };
      expect(`${label}:${field(r.out, "RC")}:${/publication state unknown/.test(field(r.out, "ERROR"))}`).toBe(`${label}:1:true`);
      expect(`${label}:${diagnostic.test(field(r.out, "ERROR"))}`).toBe(`${label}:true`); // the case's OWN diagnostic
      expect(`${label}:${/was not published/.test(field(r.out, "ERROR"))}`).toBe(`${label}:false`); // the rename is NEVER denied on unknown state
      expect(`${label}:${field(r.out, "SHA")}`).toBe(`${label}:`);
      expect(`${label}:${listing(s.ready).length}`).toBe(`${label}:1`); // the slot is untouched
      expect(`${label}:${listing(s.commit).length}`).toBe(`${label}:1`); // and so is OUR temp: no filesystem change at all
      // The retained temp is still EXACTLY the bytes PREPARE wrote, in BOTH cases.
      expect(`${label}:${readFileSync(join(s.commit, listing(s.commit)[0]!), "utf8")}`).toBe(`${label}:${bytesFor(s)}`);
      unchanged(s, before); // the entry's bytes are unchanged in BOTH cases
    }
  });

  test("A6 (RED, method: original callback — the base permits a stale ready.json and refuses later at the rename): the occupied slot refuses with its OWN diagnostic", () => {
    const s = store();
    planted(s);
    writeFileSync(entryPath(s), bytesFor(s)); // already holding the PREPARE bytes
    chmodSync(entryPath(s), 0o600);
    const r = seam(s, "a6", publish(s));
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toMatch(/the reviewer readiness slot is not empty before the publication commit \(refused, never replaced\): ready\.json/);
    expect(field(r.out, "PREPARE")).toBe(""); // PREPARE never ran: no marker line...
    expect(listing(s.commit)).toEqual([]); // ...and no temp
    expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s)); // unchanged, never reported as published
    expect(field(r.out, "SHA")).toBe("");
  });

  test("A7 (RED, method: named mutation — the legacy deleting callback replaces the read-only preflight): the read-only preflight preserves it", () => {
    // B6: the fixture is a REALISTIC current-generation binding — its filename carries the START generation and its BODY
    // binds that same generation — so the row would fail if the preflight treated the current generation's own binding as
    // foreign, and an entry for ANOTHER generation would not pass as this one.
    const binding = (s: Store) => join(s.warmup, `${START}.binding.json`);
    // The shipped v1 binding body for THIS generation, rendered exactly as the launcher's own producer does, so the fixture
    // binds the same generation its filename names.
    const bindingBody = (s: Store) => JSON.stringify({ manifestSha256: s.digest, schemaVersion: 1, sessionID: "session-1", startID: START });
    // CONTROL (passes on the base): the DELETING preflight sweeps the driver's own current-generation binding.
    const swept = store();
    planted(swept);
    writeFileSync(binding(swept), bindingBody(swept));
    chmodSync(binding(swept), 0o600);
    const c = seam(swept, "a7-swept", publish(swept, "clear_launcher_residue"));
    expect(field(c.out, "RC")).toBe("0");
    expect(existsSync(binding(swept))).toBe(false); // the deleting preflight is the defect this row measures
    // PRODUCTION: the read-only preflight keeps it, and the publication still succeeds.
    const kept = store();
    planted(kept);
    writeFileSync(binding(kept), bindingBody(kept));
    chmodSync(binding(kept), 0o600);
    const r = seam(kept, "a7-kept", publish(kept));
    expect(field(r.out, "RC")).toBe("0");
    expect(listing(kept.ready)).toEqual(["ready.json"]);
    expect(readFileSync(binding(kept), "utf8")).toBe(bindingBody(kept)); // survives publication, by name AND by body
    expect(JSON.parse(readFileSync(binding(kept), "utf8")).startID).toBe(START); // and it is THIS generation that survives
    // A FOREIGN entry still refuses with the ORIGINAL sentence and is never deleted.
    const foreign = store();
    planted(foreign);
    const plantedForeign = join(foreign.warmup, "not-a-binding");
    writeFileSync(plantedForeign, "keep me\n");
    chmodSync(plantedForeign, 0o600);
    const f = seam(foreign, "a7-foreign", publish(foreign));
    expect(field(f.out, "RC")).toBe("1");
    expect(field(f.out, "ERROR")).toContain("the reviewer warm-up binding directory holds a foreign entry (refused, never deleted): not-a-binding");
    expect(readFileSync(plantedForeign, "utf8")).toBe("keep me\n");
    expect(listing(foreign.ready)).toEqual([]); // nothing was published
  });

  test("CARRY A8: the TRUSTED path closes its lock only in the terminal after reap; the confined child's own close is expected", () => {
    // CARRY: true on `3dfcb78b` too (the r2-6 wiring already had it), re-derived here because 3a's boundary is exactly where a
    // second publisher could have taken, dropped or re-opened the descriptor.
    expect(text.match(/exec \{V2R_LOCK_FD\}>>/g) ?? []).toHaveLength(1); // ONE open, under open_reviewer_operation_lock
    expect(text).not.toMatch(/flock\s+(-u|--unlock)/); // no unlock anywhere
    expect(text).not.toMatch(/lock_fd\}<&-|V2R_LOCK_FD\}\s*<\&-/); // the trusted descriptor is never closed
    // FIVE closes: the confined server's own copy on its way into nono, the wired completion terminal, and the three
    // refusal-terminal outcomes (exit 6, recovered publication, ordinary refusal). Every one is after reap and before
    // its own diagnostic write. No path unlocks the lock.
    const closes = text.split("\n").filter((line) => line.includes("{V2R_LOCK_FD}>&-"));
    expect(closes).toHaveLength(5);
    expect(closes.some((line) => line.includes("serve --hostname"))).toBe(true);
    const completeStart = text.indexOf("v2r_complete_warmup() {");
    const completeBody = text.slice(completeStart, text.indexOf("\n}\n", completeStart));
    expect(completeBody).toContain("exec {V2R_LOCK_FD}>&-");
    expect(completeBody.indexOf("reap_server")).toBeLessThan(completeBody.indexOf("exec {V2R_LOCK_FD}>&-"));
    expect(completeBody.indexOf("exec {V2R_LOCK_FD}>&-")).toBeLessThan(completeBody.indexOf('exit "${V2R_PUBLICATION_DECIDED:-0}"'));
    const decisionBody = text.slice(text.indexOf("v2r_publication_child_decision() {"),
      text.indexOf("\n}\n", text.indexOf("v2r_publication_child_decision() {")));
    d2Order(completeBody, decisionBody); // B4: the SAME ordered D2 check in the 3a describe
    const from = text.indexOf("v2r_finish_warmup()");
    const finish = text.slice(from, text.indexOf('if [[ -z "$V2R_HANDOFF_READ_FD"', from));
    expect(finish).toContain("exec {V2R_LOCK_FD}>&-");
    expect(finish.indexOf("stop_server")).toBeLessThan(finish.indexOf("exec {V2R_LOCK_FD}>&-"));
    expect(finish.indexOf("exec {V2R_LOCK_FD}>&-")).toBeLessThan(finish.indexOf("V2R_WARMUP_DIAG"));
    // The publisher's ownership probe uses its OWN descriptor and closes only that one.
    expect(text).toContain("exec {probe_fd}<&-");
  });

  test("CARRY A9: the operation lock is HELD at PREPARE's temp fsync, and free once the run returns", () => {
    const s = store();
    planted(s);
    const wrapper = seamRuntime(s, { hook: lockProbeHook(s) });
    const r = seam(s, "a9", publish(s, "v2r_commit_preflight", wrapper.runtime), { env: wrapper.env });
    expect(field(r.out, "RC")).toBe("0");
    // The bounded `flock -n <path> <command>` probe MUST FAIL with status 1 inside that window: the publisher provably
    // holds the lock while PREPARE runs. A spawn error (recorded as `spawn-error`) or any other status fails the row.
    expect(readFileSync(join(s.home, "probe.txt"), "utf8")).toBe("1\n");
    // Control: after release the SAME probe form succeeds with status 0, so the inside-window result is contention and not
    // a broken invocation.
    expect(run(["flock", "-n", s.lock, "true"]).code).toBe(0);
  });

  test("A10 (RED, method: named mutation — a deadline veto added after the real COMMIT child returns): deadline expiry after admission does not change the result, and the lock is HELD at that seam", () => {
    // B4: admission gets a 15 s budget, far more than PREPARE's tens of milliseconds, and the commit seam then holds for 16 s,
    // The deadline expires after admission and before real COMMIT begins. `V2R_COMMIT_AT` is set FIRST and the epoch upper bound
    // is sampled AFTER it, so the bound is at or after the real deadline: SECONDS has whole-second resolution, so the real
    // deadline is at or before now + 15, and `date +%s` floors, so one more second keeps the bound on the safe side. The
    // epoch recorded in the seam AFTER the delay and BEFORE the real COMMIT child must reach that bound; the verdict comes
    // after that timestamp, so the deadline passed before the verdict. The publication still stands: 3a has no deadline
    // check after admission.
    const s = store();
    planted(s);
    const deadlineFile = join(s.home, "deadline.txt");
    const r = seam(s, "a10", [
      "V2R_COMMIT_AT=$((SECONDS + 15))",
      `printf '%s\\n' "$(( $(date +%s) + 16 ))" > ${shq(deadlineFile)}`,
      ...publish(s, "v2r_commit_preflight", seamRuntime(s, { prologue: seamPrologue(s, 16) }).runtime),
    ], { timeout: 60 });
    expect(field(r.out, "RC")).toBe("0");
    expect(field(r.out, "PREPARE")).toBe(sha256(bytesFor(s))); // admitted first: the seam exists only after PREPARE
    expect(field(r.out, "SHA")).toBe(sha256(bytesFor(s)));
    // The deadline had PASSED before the verdict became available, and the verdict was STILL a publication.
    const deadline = Number(readFileSync(deadlineFile, "utf8").trim());
    expect(Number(readFileSync(join(s.home, "seam-at.txt"), "utf8").trim())).toBeGreaterThanOrEqual(deadline);
    // Contention is asserted AT THE SEAM and BEFORE the rename, with the slot still empty.
    expect(readFileSync(join(s.home, "seam.txt"), "utf8")).toBe("1:EMPTY\n");
    expect(listing(s.ready)).toEqual(["ready.json"]);
  }, 90000);

  test("A10b (RED, method: named mutation — a TERM trap must not veto after admission): a TERM after admission fires the trap, and the published result is unchanged", () => {
    // B4: the trap is installed in the SOURCED test shell and the seam sends TERM to THAT shell after admission, so this is
    // the deferred-trap window the design claims and not a signal to a child. The trap must RUN, and the publication must
    // then stand with the exact bytes and digest. The clock is generous (60 s) so the admission cannot expire first.
    const s = store();
    planted(s);
    const marker = join(s.home, "trap.txt");
    const prologue = [`kill -TERM "$V2R_TEST_PID"`, ...seamPrologue(s, 1)];
    const r = seam(s, "a10b", [
      "export V2R_TEST_PID=$$",
      `trap 'printf "trap\\n" > ${shq(marker)}; V2R_WARMUP_INTERRUPTED=1' TERM`,
      "V2R_COMMIT_AT=$((SECONDS + 60))",
      ...publish(s, "v2r_commit_preflight", seamRuntime(s, { prologue }).runtime),
    ]);
    expect(field(r.out, "RC")).toBe("0"); // admitted before the signal: only the verdict decides
    expect(readFileSync(marker, "utf8")).toBe("trap\n"); // the TRAP RAN, so the signal was delivered to this shell
    expect(field(r.out, "SHA")).toBe(sha256(bytesFor(s))); // the exact published digest
    expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s)); // and the exact published bytes
    expect(sha256(readFileSync(entryPath(s), "utf8"))).toBe(sha256(bytesFor(s)));
    expect(readFileSync(join(s.home, "seam.txt"), "utf8")).toBe("1:EMPTY\n"); // lock HELD and slot EMPTY before the rename
  });

  test("control A11: every sourced seam run is BOUNDED by its own limit (a hang is cut, never waited out)", () => {
    const s = store();
    expect(run(["timeout", "1", "bash", "-c", `source ${shq(LAUNCHER)}; sleep 5`], { env: { HOME: s.home } }).code).toBe(124);
    expect(run(["timeout", "120", "bash", "-c", `source ${shq(LAUNCHER)}; exit 0`], { env: { HOME: s.home } }).code).toBe(0);
  });

  test("F1 (RED: REFUSE after the rename): a post-rename error sends NO REFUSE, so recovery finds result (a)", () => {
    // The hook makes the COMMIT program's own stdout write throw AFTER the rename and BEFORE the COMMIT line. On the base the
    // outer catch then sent REFUSE, which stopped recovery and denied a publication that had already happened.
    const s = store();
    planted(s);
    const hook = join(s.home, "postrename.mjs");
    writeFileSync(hook, ['import { createRequire } from "node:module"; const fs = createRequire(import.meta.url)("node:fs"); let fired = false;',
      'const write = process.stdout.write.bind(process.stdout);',
      'process.stdout.write = (chunk, ...rest) => { if (!fired && String(chunk).startsWith("Q178-READINESS-COMMIT ")) { fired = true; throw new Error("fault after the rename"); } return write(chunk, ...rest); };'].join("\n"));
    const r = seam(s, "f1", publish(s, "v2r_commit_preflight", seamRuntime(s, { hook, verify: [`exec ${shq(RUNTIME)} "$@"`] }).runtime));
    expect(field(r.out, "RC")).toBe("0"); // the publication STANDS: no REFUSE denied it
    expect(field(r.out, "ERROR")).toBe("");
    expect(field(r.out, "SHA")).toBe(sha256(bytesFor(s))); // recovery result (a), by the exact digest
    expect(field(r.out, "DURABILITY")).toMatch(/durability is not confirmed/);
    expect(readFileSync(entryPath(s), "utf8")).toBe(bytesFor(s));
  });

  test("F3 (RED: bare exit code): code 3 and code 4 WITHOUT their verdict line are result (d), no filesystem change", () => {
    // A runtime may return 3 or 4 for its OWN failure, so the code alone must never decide; the VERIFY seam prints NO line.
    for (const code of [3, 4]) {
      const s = store();
      planted(s);
      const r = seam(s, `f3-${code}`, publish(s, "v2r_commit_preflight", seamRuntime(s, { silent: true, verify: [`exit ${code}`] }).runtime));
      expect(`${code}:${field(r.out, "RC")}:${/publication state unknown/.test(field(r.out, "ERROR"))}`).toBe(`${code}:1:true`);
      expect(`${code}:${/confirmed absent|not a valid publication/.test(field(r.out, "ERROR"))}`).toBe(`${code}:false`);
      expect(`${code}:${listing(s.ready).length}:${listing(s.commit).length}:${listing(s.staging).length}`).toBe(`${code}:0:1:1`);
    }
  });

  test("F4 (RED: a malformed verdict decides): two COMMIT lines, a wrong digest and COMMIT+REFUSE are NOT a verdict", () => {
    // Each plant writes a syntactically valid line set the base ACCEPTED as a publication, but none renamed anything, so each
    // must fall through to recovery and be reported as the confirmed absence it really is.
    const good = sha256(bytesFor(store())); // one digest for every row: the bytes are identical across fixtures
    const rows: Array<[string, string[]]> = [
      ["two-commit", [`printf 'Q178-READINESS-COMMIT %s\\nQ178-READINESS-COMMIT %s\\n' ${good} ${good}`]],
      ["wrong-digest", [`printf 'Q178-READINESS-COMMIT %s\\n' ${"c".repeat(64)}`]],
      ["commit-and-refuse", [`printf 'Q178-READINESS-COMMIT %s\\nQ178-READINESS-REFUSE not really\\n' ${good}`]],
    ];
    for (const [label, plant] of rows) {
      const s = store();
      planted(s);
      const r = seam(s, `f4-${label}`, publish(s, "v2r_commit_preflight", seamRuntime(s, { plant }).runtime));
      expect(`${label}:${field(r.out, "RC")}:${field(r.out, "SHA")}`).toBe(`${label}:1:`); // never published, no digest leak
      expect(`${label}:${/produced no verdict/.test(field(r.out, "ERROR"))}:${listing(s.ready).length}`).toBe(`${label}:true:0`);
    }
  });

  test("B1 (RED, method: named mutation — the readiness directory re-check bypassed): a readiness directory changed after PREPARE refuses at COMMIT", () => {
    // The seam changes the readiness directory's MODE after PREPARE returned and before the commit child runs, so the only
    // thing that can refuse is COMMIT's own re-check of the directory it is about to rename into. A preflight re-run cannot
    // cover this: the preflight already ran, and its callback deletes residue.
    const s = store();
    planted(s);
    const prologue = [`chmod 755 ${shq(s.ready)}`];
    const r = seam(s, "b1", publish(s, "v2r_commit_preflight", seamRuntime(s, { prologue }).runtime));
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toContain(`the readiness commit refused: the reviewer readiness directory is not exactly mode 0700 at the readiness commit (found 0755): ${s.ready}`);
    expect(field(r.out, "SHA")).toBe("");
    expect(listing(s.ready)).toEqual([]); // no ready.json: nothing was renamed into the changed directory
    expect(statSync(s.ready).mode & 0o777).toBe(0o755); // the row's own stimulus is what it says it is
  });

  test("B1c (RED, method: named mutation — the mode rule for the commit directory bypassed in BOTH checkCommitDir calls, the stat result and the device check kept): the commit directory is re-checked too, with its own sentence", () => {
    // The same seam against the OTHER directory the rename crosses, so neither side can be missing while this row passes.
    const s = store();
    planted(s);
    const prologue = [`chmod 750 ${shq(s.commit)}`];
    const r = seam(s, "b1c", publish(s, "v2r_commit_preflight", seamRuntime(s, { prologue }).runtime));
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toContain(`the readiness commit refused: the reviewer readiness commit directory is not exactly mode 0700 at the readiness commit (found 0750): ${s.commit}`);
    expect(listing(s.ready)).toEqual([]);
    expect(existsSync(entryPath(s))).toBe(false);
  });

  test("B1d (RED, two launcher mutations, each run separately: (i) only the FIRST checkCommitDir call before readTemp removed; (ii) the cleanup helper replaced by an unchecked removal): the commit directory swapped for a symlink to a decoy keeps both files", () => {
    // S1 phase seam: after PREPARE the prepared temp is put ASIDE in a third location, and the commit directory is REPLACED by a
    // symlink to another directory holding a DIFFERENT regular file (mode 0600, other bytes) under the SAME basename. The COMMIT
    // program must refuse by the NAMED symlink sentence before it reads anything: with (i) the read follows the symlink, reaches
    // the decoy, and the digest refusal replaces the named one. The cleanup must NOT unlink: with (ii) it removes the decoy.
    const s = store();
    planted(s);
    const other = join(s.home, "other-commit");
    const aside = join(s.home, "aside");
    const decoy = "decoy bytes, not the prepared record";
    const prologue = [
      `mkdir -p ${shq(other)} ${shq(aside)} && chmod 700 ${shq(other)} ${shq(aside)}`,
      `t=$(basename ${shq(s.commit)}/.ready.json.tmp.*)`,
      `printf '%s' "$t" > ${shq(join(s.home, "tname.txt"))}`,
      `mv ${shq(s.commit)}/"$t" ${shq(aside)}/"$t"`,
      `printf '%s' ${shq(decoy)} > ${shq(other)}/"$t" && chmod 600 ${shq(other)}/"$t"`,
      `rmdir ${shq(s.commit)}`,
      `ln -s ${shq(other)} ${shq(s.commit)}`,
    ];
    const r = seam(s, "b1d", publish(s, "v2r_commit_preflight", seamRuntime(s, { prologue }).runtime));
    expect(field(r.out, "RC")).toBe("1");
    // The NAMED refusal, and the explicit report that the cleanup did not run.
    expect(field(r.out, "ERROR")).toContain(`the readiness commit refused: the reviewer readiness commit directory is a symlink at the readiness commit (refused, never followed): ${s.commit}`);
    expect(field(r.out, "ERROR")).toContain("the readiness commit temp cleanup did not run");
    expect(field(r.out, "SHA")).toBe("");
    expect(listing(s.ready)).toEqual([]); // the slot stayed EMPTY
    expect(lstatSync(s.commit).isSymbolicLink()).toBe(true);
    expect(readlinkSync(s.commit)).toBe(other); // the row's own stimulus is what it says it is
    // The decoy and the set-aside prepared temp BOTH remain, each with its OWN bytes.
    const name = readFileSync(join(s.home, "tname.txt"), "utf8");
    expect(name.startsWith(".ready.json.tmp.")).toBe(true);
    expect(readdirSync(other)).toEqual([name]);
    expect(readFileSync(join(other, name), "utf8")).toBe(decoy);
    expect(readdirSync(aside)).toEqual([name]);
    expect(readFileSync(join(aside, name), "utf8")).toBe(bytesFor(s));
  });

  test("D1 (RED, method: named mutation — the warning is assigned PUBLICLY and eagerly when its line is parsed): the durability warning is held for the COMMIT verdict", () => {
    // A REFUSE and a DURABILITY line in ONE verdict set is not a publication: with the eager public assignment, the warning from the commit
    // child would be reported by a run whose result is a refusal, claiming durability for a record that was never committed.
    const s = store();
    planted(s);
    const plant = [`printf 'Q178-READINESS-REFUSE not really\\nQ178-READINESS-DURABILITY a stray fault\\n'`];
    const r = seam(s, "d1", publish(s, "v2r_commit_preflight", seamRuntime(s, { plant }).runtime));
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toContain("the readiness commit refused: not really");
    expect(field(r.out, "DURABILITY")).toBe(""); // the held warning is NOT released: nothing was committed
    expect(field(r.out, "SHA")).toBe("");
    // Control: the same warning on a PUBLISHING run IS released, so the row measures the hold and not a dropped warning.
    const ok = store();
    planted(ok);
    const good = sha256(bytesFor(ok));
    const publishing = [`printf 'Q178-READINESS-COMMIT %s\\nQ178-READINESS-DURABILITY the readiness directory could not be fsynced\\n' ${good}`, `printf '%s' ${shq(bytesFor(ok))} > ${shq(entryPath(ok))}`, `chmod 600 ${shq(entryPath(ok))}`];
    const c = seam(ok, "d1-control", publish(ok, "v2r_commit_preflight", seamRuntime(ok, { plant: publishing }).runtime));
    expect(field(c.out, "RC")).toBe("0");
    expect(field(c.out, "DURABILITY")).toBe("the readiness directory could not be fsynced");
    // D1 non-blocking: a STRAY durability warning with NO valid verdict at all. Recovery (b) confirms absence, so nothing was
    // published: the (b) diagnostic stands, the publication digest is EMPTY and the warning is NEVER released.
    const stray = store();
    planted(stray);
    const s2 = seam(stray, "d1-stray", publish(stray, "v2r_commit_preflight", seamRuntime(stray, { plant: [`printf 'Q178-READINESS-DURABILITY a stray fault\\n'`] }).runtime));
    expect(field(s2.out, "RC")).toBe("1");
    expect(field(s2.out, "ERROR")).toContain("produced no verdict and the slot is confirmed absent");
    expect(field(s2.out, "SHA")).toBe("");
    expect(field(s2.out, "DURABILITY")).toBe("");
    expect(listing(stray.ready)).toEqual([]);
  });

  test("F5a (RED, method: named mutation — the COMMIT temp-mode check bypassed): a 0644 temp at the COMMIT seam refuses by mode and leaves the slot empty", () => {
    // BEHAVIOUR, not a source pin: at the COMMIT seam the temp is chmodded to 0644 with its bytes UNCHANGED, so the ONLY
    // difference from a publishing run is the mode. COMMIT must refuse on the descriptor mode check and never rename.
    const s = store();
    planted(s);
    const prologue = [`chmod 644 ${shq(s.commit)}/.ready.json.tmp.*`];
    const r = seam(s, "f5a", publish(s, "v2r_commit_preflight", seamRuntime(s, { prologue }).runtime));
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toMatch(/^the readiness commit refused: the readiness commit temp is not exactly mode 0600 \(found 0644\), refused before any read: /);
    expect(field(r.out, "SHA")).toBe(""); // never reported as published
    expect(listing(s.ready)).toEqual([]); // the slot is EMPTY: nothing was renamed
    expect(listing(s.commit)).toEqual([]); // the refused temp is OUR temp: the publisher removes it
  });

  test("F5b (RED, two separate named mutations: the default cap in COMMIT; the default cap in VERIFY): a non-default cap refuses by CAP at COMMIT and at recovery, never as a digest mismatch", () => {
    // BEHAVIOUR: the cap is the ARGUMENT at BOTH readers. In EACH case the NON-DEFAULT cap is checked BEFORE the digest
    // comparison, so the size refusal is what names the cap; a bytes comparison would have produced the OTHER sentence.
    // (1) COMMIT: PREPARE runs at a cap that exactly fits the record AND the anchor it re-hashes, so PREPARE succeeds; at the
    //     COMMIT seam the temp is grown PAST that cap, so ONLY the commit child's own cap-bounded read can refuse it. The
    //     size check runs BEFORE the digest comparison, so the refusal must name the cap and not the bytes.
    const s = store();
    planted(s);
    const cap = Math.max(s.anchorLen, bytesFor(s).length);
    const prologue = [`truncate -s ${cap + 64} ${shq(s.commit)}/.ready.json.tmp.*`];
    const r = seam(s, "f5b-commit", publish(s, "v2r_commit_preflight", seamRuntime(s, { prologue }).runtime, String(cap)));
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "ERROR")).toContain(`the readiness commit temp exceeds the record cap of ${cap} bytes`);
    expect(field(r.out, "ERROR")).not.toMatch(/no longer carries the validated bytes/); // the cap, never a digest mismatch
    expect(listing(s.ready)).toEqual([]);
    // (2) RECOVERY: the commit child produces no verdict and the entry is planted PAST the same cap, so the VERIFY program is
    //     the only reader left and it must use the SAME cap argument. The size check precedes the digest comparison, so the
    //     diagnostic names the cap even though the bytes also differ.
    const rec = store();
    planted(rec);
    const recCap = Math.max(rec.anchorLen, bytesFor(rec).length);
    const oversized = `${bytesFor(rec)}${" ".repeat(recCap + 64 - bytesFor(rec).length)}`;
    const runtime = seamRuntime(rec, { silent: true, plant: [`printf '%s' ${shq(oversized)} > ${shq(entryPath(rec))}`, `chmod 600 ${shq(entryPath(rec))}`] }).runtime;
    const rr = seam(rec, "f5b-recovery", publish(rec, "v2r_commit_preflight", runtime, String(recCap)));
    expect(field(rr.out, "RC")).toBe("1");
    expect(field(rr.out, "ERROR")).toContain(`the readiness entry exceeds the record cap of ${recCap} bytes`);
    expect(field(rr.out, "ERROR")).not.toMatch(/does not carry the validated bytes/);
  });
});

/**
 * S2A-4b-2b-3b-0: DEFINITIONS ONLY. Every row here proves a phase ran (a seam marker, a source marker, a renderer
 * snapshot or a written term marker) as well as its result. No serve outcome, terminal or dispatch case changes.
 */
describe("Z0. S2A-4b-2b-3b-0 definitions, absence proof and test seams", () => {
  const text = readFileSync(LAUNCHER, "utf8");
  const confText = readFileSync(CONF, "utf8");
  /** One `NAME="literal"` declaration. A missing or empty declaration FAILS; the pin can never compare undefined. */
  const literalOf = (source: string, name: string) => {
    const found = new RegExp(`^${name}="([^"]+)"$`, "m").exec(source);
    expect(found).not.toBeNull();
    expect(found![1]!.length).toBeGreaterThan(0);
    return found![1]!;
  };
  /** B4: order is checked on EXECUTABLE lines only; comments are stripped, and `${NAME...}` expansions are detected. */
  const orderOf = (terminal: string, decision: string) => d2Order(terminal, decision); // B4: reap < rule < disarm < close
  const fn = (name: string) => {
    const from = text.indexOf(`\n${name}() {`);
    if (from < 0) throw new Error(`the launcher does not define ${name}`);
    const line = text.slice(from + 1, text.indexOf("\n", from + 1));
    return line.trimEnd().endsWith("}") ? line : text.slice(from + 1, text.indexOf("\n}\n", from) + 2);
  };
  const PRELUDE = ["refuse", "has_symlink_component", "check_readiness_dir", "check_readiness_devices", "check_warmup_dir", "check_readiness_slot", "inspect_readiness_slot", "clear_readiness_slot", "inspect_launcher_residue", "clear_launcher_residue"].map(fn).join("\n");
  const shq = (value: string) => `'${value.split("'").join(`'\\''`)}'`;
  const BIN = Bun.which("bun") ?? Bun.which("node") ?? "bun";
  const START = "d".repeat(32);
  const HEX = "1".repeat(64);
  const plugins = { "reviewer-server-isolation.ts": HEX, "lib/reviewer-isolation-policy.ts": HEX };
  const agents = Object.fromEntries(Object.keys(FRAGMENT_AGENTS).sort().map((name) => {
    const [providerID, id] = FRAGMENT_AGENTS[name]!.model.split("/");
    return [name, { providerID, id, variant: FRAGMENT_AGENTS[name]!.variant ?? null, promptSha256: HEX }];
  }));
  const builtins = PINNED_BUILTINS.slice().sort();
  let seq = 0;
  function mk() {
    seq += 1;
    const home = join(scratch, `z0-${seq}`);
    const root = join(home, "reviewer");
    const paths = { ready: join(root, "readiness"), staging: join(root, "readiness-staging"), commit: join(root, "readiness-commit"), warmup: join(root, "control/warmup") };
    for (const dir of [root, join(root, "control"), ...Object.values(paths)]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
    const lock = join(home, "lock");
    writeFileSync(lock, "");
    const anchor = join(home, "anchor.json");
    const anchorText = JSON.stringify({ schemaVersion: 1, binary: { version: "2.3.2" }, configSha256: HEX, plugins, agents, deniedBuiltins: builtins }, null, 2) + "\n";
    writeFileSync(anchor, anchorText);
    return { home, root, anchor, lock, ...paths, staged: join(paths.staging, `${START}.json`), record: JSON.stringify({ schemaVersion: 1, startID: START, manifestSha256: sha256(anchorText), opencodeVersion: "2.3.2", configSha256: HEX, plugins, agents, deniedBuiltins: builtins }), digest: sha256(anchorText) };
  }
  type Store = ReturnType<typeof mk>;
  const planted = (s: Store) => { writeFileSync(s.staged, s.record); chmodSync(s.staged, 0o600); };
  const field = (out: string, key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(out)?.[1] ?? "";
  /** B6: the deadline decides ONLY when to kill; then await the handle, including signal exits, before any restore. */
  async function settleChild(child: ReturnType<typeof Bun.spawn>, boundMs = 5000) {
    const by = Date.now() + boundMs;
    while (child.exitCode === null && child.signalCode === null && Date.now() < by) await Bun.sleep(20);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited; // resolves for a signal termination even when exitCode stays null
  }
  function shell(name: string, lines: string[], env: Record<string, string> = {}) {
    const script = join(scratch, `z0-${name}.sh`);
    writeFileSync(script, ["set -u", `source ${shq(LAUNCHER)}`, ...lines].join("\n"));
    return run(["timeout", "60", "bash", script], { env: { HOME: join(scratch, `z0-home-${name}`), ...env } });
  }
  function seam(s: Store, name: string, lines: string[], launcher = LAUNCHER) {
    const script = join(s.home, `${name}.sh`);
    writeFileSync(script, [
      "set -euo pipefail", `source ${shq(launcher)}`, PRELUDE,
      ...Object.entries({ V2R_READINESS_DIR: s.ready, V2R_READINESS_STAGING_DIR: s.staging, V2R_READINESS_COMMIT_DIR: s.commit, V2R_WARMUP_DIR: s.warmup }).map(([key, value]) => `${key}=${shq(value)}`),
      `ROOT_CANON=$(realpath -m ${shq(s.root)})`, 'SYMLINK_COMPONENT=""', "V2R_STALE=()", "V2R_RESIDUE=()",
      `exec 7>>${shq(s.lock)}`, "flock -n 7", ...lines,
    ].join("\n"));
    const r = run(["timeout", "90", "bash", script], { env: { HOME: s.home } });
    expect(r.code).not.toBe(124);
    return r;
  }
  function commitSeam(s: Store, prologue: string[]) {
    const wrapper = join(s.home, "commit-seam.sh");
    writeFileSync(wrapper, ["#!/usr/bin/env bash", 'case "$2" in', "  *Q178-READINESS-REFUSE*)", ...prologue.map((line) => `    ${line}`), `    exec ${shq(BIN)} "$@"`, "    ;;", `  *) exec ${shq(BIN)} "$@" ;;`, "esac", ""].join("\n"));
    chmodSync(wrapper, 0o755);
    return wrapper;
  }
  const publish = (s: Store, runtime: string) => [
    `if v2r_publish_readiness_record ${shq(runtime)} v2r_commit_preflight ${shq(s.ready)} ${shq(s.staging)} ${shq(s.commit)} ${shq(s.anchor)} ${shq(s.digest)} ${shq(START)} ".ready.json.tmp." 65536 7 ${shq(s.lock)}; then printf 'RC=0\\n'; else printf 'RC=1\\n'; fi`,
    'printf "ERROR=%s\\n" "${V2R_COMMIT_ERROR:-}"',
    'printf "CLEANUP=%s\\n" "${V2R_COMMIT_TEMP_CLEANUP:-}"',
  ];

  test("Z0-1 (wired control): the four variables are declared and read, the helpers are DEFINED, and the serve tail dispatches on the publisher verdict", () => {
    for (const name of ["V2R_SERVE_STARTED", "V2R_WARMUP_PROVEN", "V2R_COMMIT_TEMP_PENDING", "V2R_COMMIT_RECOVERY_PENDING"]) {
      expect(text).toMatch(new RegExp(`^${name}=`, "m"));
      expect((text.match(new RegExp(`\\$\\{?${name}\\b`, "g")) ?? []).length).toBeGreaterThan(0); // 3b-1 reads every one
    }
    for (const name of ["v2r_remove_commit_temp", "v2r_complete_warmup", "v2r_clear_staged_record", "v2r_readiness_recover"]) {
      expect(text.match(new RegExp(`^${name}\\(\\) \\{`, "gm")) ?? []).toHaveLength(1);
    }
    // No caller for the new helpers anywhere in the shipped launcher; the old serve tail is byte-identical.
    expect(text.match(/v2r_complete_warmup/g) ?? []).toHaveLength(2); // definition + the wired success call
    expect(text.match(/v2r_clear_staged_record/g) ?? []).toHaveLength(3); // definition + success terminal + refusal terminal
    expect(text.match(/v2r_publication_child_decision\(\) \{/g) ?? []).toHaveLength(1); // ONE shared status rule
    expect(text.match(/v2r_publish_temp_disposition\(\) \{/g) ?? []).toHaveLength(1); // ONE publisher-side disposition
    // F1: the completion body is the D2 sequence, NOT a delegate to the refusal terminal.
    const complete = fn("v2r_complete_warmup");
    expect(complete).toContain("v2r_clear_staged_record");
    expect(complete).not.toContain("v2r_finish_warmup");
    expect(complete).not.toMatch(/^\s*stop_server\b/m);
    expect(complete).not.toMatch(/^\s*forward_signal\b/m);
    expect(complete).toContain("reap_server");
    expect(complete).toContain("v2r_publication_child_decision");
    expect(complete).toContain("trap - TERM INT");
    expect(complete).toContain('exit "${V2R_PUBLICATION_DECIDED:-0}"');
    expect(complete).not.toMatch(/refuse\s+8/);
    // D2 decision pin: ONE shared rule holds the status decision, BEFORE disarm, with the sticky flag read after reap.
    const decision = fn("v2r_publication_child_decision");
    expect(decision).toContain("V2R_STOP_FORWARDED");
    expect(decision).toContain("V2R_SERVER_STATUS");
    expect(decision).toContain('refusing: the reviewer server exited unexpectedly after publication: status ${V2R_SERVER_STATUS:-unknown}');
    orderOf(complete, decision); // B4: reap < rule < trap disarm < lock close, with the sticky read in the SHARED rule
    // The success terminal emits the buffered exit-9 line AFTER the lock is free.
    expect(complete.lastIndexOf("V2R_PUBLICATION_EXIT9_REASON")).toBeGreaterThan(complete.indexOf("exec {V2R_LOCK_FD}>&-"));
    const tail = text.slice(text.indexOf("if ! v2r_warmup_driver"));
    expect(tail).toContain("v2r_discard_warmup_secret"); // credential boundary before publisher
    expect(tail).toContain('V2R_COMMIT_AT=$((SECONDS + V2R_READINESS_COMMIT_DEADLINE_SECONDS))');
    const publishAt = tail.indexOf("v2r_publish_readiness_record \"$CONFIG_RUNTIME\"");
    expect(publishAt).toBeGreaterThan(-1);
    expect(tail.indexOf("v2r_discard_warmup_secret")).toBeLessThan(publishAt);
    expect(tail.indexOf("V2R_COMMIT_AT=")).toBeLessThan(publishAt);
    expect(tail.slice(publishAt)).toContain('"$V2R_LOCK_FD" "$V2R_APPLY_LOCK" 1'); // lock descriptor, then canonical path
    expect(tail).toContain("case \"$V2R_COMMIT_RC\" in");
    expect(tail).toContain('0) v2r_complete_warmup "$V2R_WARMUP_START" ;;');
    expect(tail).toContain('*) v2r_finish_warmup "${V2R_COMMIT_ERROR:-$V2R_READINESS_REFUSAL}" ;;');
    expect(tail).not.toContain('v2r_finish_warmup "$V2R_READINESS_REFUSAL"\n');
    expect(confText).toContain('V2R_READINESS_COMMIT_DEADLINE_SECONDS="15"');
    expect(confText).toContain("The admission budget is for bounded work");
    expect(confText).toContain('V2R_COMMIT_DEFER_TEMP_CLEANUP="0"');
    expect(confText).toContain("the readiness commit temp cleanup did not run");
    expect(confText).toContain("the readiness commit temp cleanup was deferred and is pending");
    expect(confText).toContain('V2R_READINESS_REFUSAL="reviewer unavailable: no S2a readiness record is published (S2 dispatches nothing)"');
  });

  test("Z0-2 (RED, method: delete the confirmed-absence branch and leave return 0): an unsearchable directory reports cleanup not run and keeps the exact temp", () => {
    const s = mk();
    const temp = join(s.commit, ".ready.json.tmp.probe");
    writeFileSync(temp, "exact temp bytes");
    chmodSync(temp, 0o600);
    chmodSync(s.commit, 0o000); // the lookup is indeterminate: both leaf tests fail without proving absence
    const r = shell("absence-probe", [
      "RC=0; v2r_remove_commit_temp " + shq(temp) + " " + shq(s.commit) + " || RC=$?",
      'printf "RC=%s\\nCLEANUP=%s\\nPENDING=%s\\n" "$RC" "${V2R_COMMIT_TEMP_CLEANUP:-}" "${V2R_COMMIT_TEMP_PENDING:-}"',
      `chmod 700 ${shq(s.commit)}`,
    ]);
    expect(field(r.out, "RC")).toBe("1");
    expect(field(r.out, "CLEANUP")).toContain("the readiness commit temp cleanup did not run");
    expect(field(r.out, "CLEANUP")).toContain("absence could not be confirmed");
    expect(field(r.out, "PENDING")).toBe("");
    expect(readdirSync(s.commit)).toEqual([".ready.json.tmp.probe"]); // the named assertion: the temp SURVIVES
    expect(readFileSync(temp, "utf8")).toBe("exact temp bytes");
  });

  test("Z0-3 (control + deferral): a confirmed absence keeps the old success, and the deferral flag records the validated path without unlinking", () => {
    const absent = mk();
    const r1 = shell("absence-control", [
      `RC=0; v2r_remove_commit_temp ${shq(join(absent.commit, ".ready.json.tmp.none"))} ${shq(absent.commit)} || RC=$?`,
      'printf "RC=%s\\nCLEANUP=%s\\n" "$RC" "${V2R_COMMIT_TEMP_CLEANUP:-}"',
    ]);
    expect(field(r1.out, "RC")).toBe("0");
    expect(field(r1.out, "CLEANUP")).toBe("");
    const s = mk();
    const temp = join(s.commit, ".ready.json.tmp.defer");
    writeFileSync(temp, "deferred bytes");
    chmodSync(temp, 0o600);
    const r = shell("defer", [
      "V2R_COMMIT_DEFER_TEMP_CLEANUP=1",
      `RC=0; v2r_remove_commit_temp ${shq(temp)} ${shq(s.commit)} || RC=$?`,
      'printf "RC=%s\\nCLEANUP=%s\\nPENDING=%s\\n" "$RC" "${V2R_COMMIT_TEMP_CLEANUP:-}" "${V2R_COMMIT_TEMP_PENDING:-}"',
    ], { V2R_COMMIT_DEFER_TEMP_CLEANUP: "1" });
    expect(field(r.out, "RC")).toBe("0");
    expect(field(r.out, "CLEANUP")).toBe("");
    expect(field(r.out, "PENDING")).toBe(temp);
    expect(readdirSync(s.commit)).toEqual([".ready.json.tmp.defer"]);
    expect(readFileSync(temp, "utf8")).toBe("deferred bytes");
  });

  test("Z0-4 (control): v2r_clear_staged_record removes ONLY this generation's exact staged path and refuses a bad ID or a symlink", () => {
    const s = mk();
    planted(s);
    const cleared = shell("clear-record", [
      `V2R_READINESS_DIR=${shq(s.ready)}`, `V2R_READINESS_STAGING_DIR=${shq(s.staging)}`, `V2R_READINESS_COMMIT_DIR=${shq(s.commit)}`,
      `ROOT_CANON=$(realpath -m ${shq(s.root)}); SYMLINK_COMPONENT=""`, PRELUDE,
      `RC=0; v2r_clear_staged_record ${START} || RC=$?`,
      'printf "RC=%s\\nERROR=%s\\n" "$RC" "${V2R_CLEAR_STAGED_ERROR:-}"',
    ]);
    expect(field(cleared.out, "RC")).toBe("0");
    expect(field(cleared.out, "ERROR")).toBe("");
    expect(readdirSync(s.staging)).toEqual([]);
    const bad = mk();
    planted(bad);
    writeFileSync(join(bad.staging, `${"z".repeat(32)}.json`), "foreign");
    const refused = shell("clear-bad-id", [
      `V2R_READINESS_DIR=${shq(bad.ready)}`, `V2R_READINESS_STAGING_DIR=${shq(bad.staging)}`, `V2R_READINESS_COMMIT_DIR=${shq(bad.commit)}`,
      `ROOT_CANON=$(realpath -m ${shq(bad.root)}); SYMLINK_COMPONENT=""`, PRELUDE,
      `RC=0; v2r_clear_staged_record ${"z".repeat(32)} || RC=$?`,
      'printf "RC=%s\\nERROR=%s\\n" "$RC" "${V2R_CLEAR_STAGED_ERROR:-}"',
    ]);
    expect(field(refused.out, "RC")).toBe("1");
    expect(field(refused.out, "ERROR")).toContain("32-hex start ID");
    expect(readdirSync(bad.staging).sort()).toEqual([`${START}.json`, `${"z".repeat(32)}.json`]); // no glob sweep
    const link = mk();
    symlinkSync(link.root, join(link.staging, `${START}.json`));
    const sym = shell("clear-symlink", [
      `V2R_READINESS_DIR=${shq(link.ready)}`, `V2R_READINESS_STAGING_DIR=${shq(link.staging)}`, `V2R_READINESS_COMMIT_DIR=${shq(link.commit)}`,
      `ROOT_CANON=$(realpath -m ${shq(link.root)}); SYMLINK_COMPONENT=""`, PRELUDE,
      `RC=0; v2r_clear_staged_record ${START} || RC=$?`,
      'printf "RC=%s\\nERROR=%s\\n" "$RC" "${V2R_CLEAR_STAGED_ERROR:-}"',
    ]);
    expect(field(sym.out, "RC")).toBe("1");
    expect(lstatSync(join(link.staging, `${START}.json`)).isSymbolicLink()).toBe(true);
  });

  test("Z0-5 (RED, method: remove the result-only guard): the additive mode decides (b) identically but performs no unlink and appends no cleanup text", () => {
    const verify = `process.stdout.write('Q178-READINESS-ABSENT\\n'); process.exit(3)`;
    const runs: Array<[string, string, boolean]> = [["normal", "0", false], ["result-only", "1", true]];
    for (const [label, mode, keep] of runs) {
      const s = mk();
      const temp = join(s.commit, ".ready.json.tmp.recover");
      writeFileSync(temp, s.record);
      chmodSync(temp, 0o600);
      const r = shell(`recover-${label}`, [
        `V2R_READINESS_DIR=${shq(s.ready)}`, `ROOT_CANON=$(realpath -m ${shq(s.root)}); SYMLINK_COMPONENT=""`, PRELUDE,
        `Q178_READINESS_VERIFY=${shq(verify)}`,
        `RC=0; v2r_readiness_recover ${shq(BIN)} ${shq(temp)} ${shq(s.ready)} ${shq(s.digest)} 65536 ${shq(s.commit)} ${mode} || RC=$?`,
        'printf "RC=%s\\nERROR=%s\\nCLEANUP=%s\\n" "$RC" "${V2R_COMMIT_ERROR:-}" "${V2R_COMMIT_TEMP_CLEANUP:-}"',
      ]);
      expect(`${label}:${field(r.out, "RC")}`).toBe(`${label}:1`);
      expect(field(r.out, "ERROR")).toBe("the readiness commit produced no verdict and the slot is confirmed absent, so nothing was published");
      expect(field(r.out, "CLEANUP")).toBe("");
      expect(`${label}:${existsSync(temp)}`).toBe(`${label}:${keep}`);
      expect(`${label}:${existsSync(join(s.ready, "ready.json"))}`).toBe(`${label}:false`);
    }
  });

  test("A3x (RED, method: original callback — the base reports a FALSE SUCCESS with no cleanup clause): chmod 000 at the source seam keeps the exact temp and reports cleanup not run", () => {
    const s = mk();
    planted(s);
    const marker = join(s.home, "commit-seam-ran.txt");
    const prologue = [`printf 'ran\\n' > ${shq(marker)}`, `chmod 000 ${shq(s.commit)}`];
    const r = seam(s, "a3x", publish(s, commitSeam(s, prologue)));
    chmodSync(s.commit, 0o700); // restore the mode before ANY check, including a failing one
    expect(field(r.out, "RC")).toBe("1");
    expect(readFileSync(marker, "utf8")).toBe("ran\n"); // the COMMIT seam really ran
    // The NAMED commit refusal still DECIDES the result; the cleanup sentence is a SEPARATE clause.
    const error = field(r.out, "ERROR");
    expect(error).toContain(`the readiness commit refused: the reviewer readiness commit directory is not exactly mode 0700 at the readiness commit (found 00): ${s.commit}`);
    expect(error).toContain("; and the readiness commit temp cleanup did not run");
    expect(field(r.out, "CLEANUP")).toContain("the readiness commit temp cleanup did not run");
    const temps = readdirSync(s.commit);
    expect(temps).toHaveLength(1);
    expect(temps[0]!.startsWith(".ready.json.tmp.")).toBe(true);
    expect(readFileSync(join(s.commit, temps[0]!), "utf8")).toBe(s.record);
    expect(readdirSync(s.ready)).toEqual([]);
    expect(readdirSync(s.staging)).toEqual([`${START}.json`]);
  });

  test("C1 (RED, method: named mutation — delete the confirmed-absence branch leaving return 0): both runs keep the SAME primary COMMIT refusal and differ only in the cleanup result", () => {
    // The mutation is applied to a disposable launcher copy; BOTH runs go through the real COMMIT seam and PREPARE.
    const branch = [
      '  if [[ -e "$temp" || -L "$temp" ]]; then', '    :', '  elif [[ -r "$approved" && -x "$approved" ]]; then', '    return 0', '  else',
      `    V2R_COMMIT_TEMP_CLEANUP="\${V2R_COMMIT_TEMP_CLEANUP_NOT_RUN} (the temp's absence could not be confirmed): $temp"`,
      '    return 1', '  fi',
    ].join("\n") + "\n";
    expect(text).toContain(branch);
    const mutant = join(scratch, `c1-mutant-${++seq}`);
    writeFileSync(mutant, text.replace(branch, "  return 0\n")); // the named mutation claims cleanup on an unsearchable directory
    const primary = `the readiness commit refused: the reviewer readiness commit directory is not exactly mode 0700 at the readiness commit (found 00):`;
    for (const [label, launcher] of [["control", LAUNCHER], ["mutation", mutant]] as const) {
      const s = mk();
      planted(s);
      const marker = join(s.home, "commit-seam-ran.txt");
      const prologue = [`printf 'ran\\n' > ${shq(marker)}`, `chmod 000 ${shq(s.commit)}`];
      const r = seam(s, `c1-${label}`, publish(s, commitSeam(s, prologue)), launcher);
      chmodSync(s.commit, 0o700); // restore before ANY check
      expect(`${label}:${field(r.out, "RC")}`).toBe(`${label}:1`);
      expect(`${label}:${existsSync(marker)}`).toBe(`${label}:true`); // the COMMIT seam ran
      const error = field(r.out, "ERROR");
      expect(`${label}:${error.includes(primary)}`).toBe(`${label}:true`); // the primary refusal is UNCHANGED
      const clause = "; and the readiness commit temp cleanup did not run";
      expect(`${label}:${error.includes(clause)}`).toBe(`${label}:${label === "control"}`); // control reports it; mutation does not
      expect(`${label}:${field(r.out, "CLEANUP").includes("did not run")}`).toBe(`${label}:${label === "control"}`);
      expect(`${label}:${readdirSync(s.commit).length}`).toBe(`${label}:1`); // the exact temp survives either way
    }
  });

  test("Z0-6 (control): the stub renderer, bounded publication snapshot and SIGTERM listing all come from the fixtures and not from a post-run guess", async () => {
    const home = join(scratch, `z0-term-${++seq}`);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const gate = join(home, "gate");
    const termGate = join(home, "term-gate");
    const stub = writeServeStub(home, { termGate, startID: START });
    const raw = stub.args.map((value) => JSON.parse(value) as string); // argv values are shell-quoted for serveStubTail; unquote for a direct spawn
    const [renderer, anchor, staging, commit, readiness] = raw as [string, string, string, string, string];
    for (const dir of [readiness, staging, commit, dirname(anchor)]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
    // B3: a REAL anchor shape, so the ONE renderer derives every bound field from it (a `{}` fixture cannot).
    writeFileSync(anchor, JSON.stringify({ binary: { version: "2.3.2" }, configSha256: "1".repeat(64), plugins: {}, agents: {}, deniedBuiltins: [] }) + "\n");
    const expected = renderedRecord(home, anchor, START);
    const aside = join(home, "commit-aside");
    const child = Bun.spawn([PYTHON, stub.script, stub.log, "stay-published", gate, ...raw], { cwd: home, stdout: "ignore", stderr: "pipe" });
    const until = Date.now() + 10000;
    try {
      while (!existsSync(`${stub.log}.ready`) && Date.now() < until) await Bun.sleep(20);
      expect(existsSync(`${stub.log}.ready`)).toBe(true);
      // F2: the stub itself never publishes. With the slot empty after startup, no ready.json may exist.
      expect(existsSync(join(readiness, "ready.json"))).toBe(false);
      // FIXTURE INPUT: the TEST writes this file so the bounded watcher has something to snapshot. It is NOT evidence
      // of launcher publication; the stub never writes readiness/ready.json in any mode.
      writeFileSync(join(readiness, "ready.json"), expected, { mode: 0o600 });
      chmodSync(join(readiness, "ready.json"), 0o600);
      while (!existsSync(`${stub.log}.published`) && Date.now() < until) await Bun.sleep(20);
      const snapshot = readFileSync(`${stub.log}.published`, "utf8");
      expect(snapshot).toContain("lstat:regular\n");
      expect(snapshot).toContain("nlink:1\n");
      expect(snapshot).toContain("bytes:match\n");
      expect(snapshot).toContain(`sha256:${createHash("sha256").update(expected).digest("hex")}`);
      // The commit directory is made UNREADABLE, and the handler names it rather than failing.
      renameSync(commit, aside);
      // B6: ONE deterministic SIGTERM by handle; every wait is a bounded poll. SIGKILL is only the explicit
      // failure path when the marker never appears — it can never be the path that lets this row proceed.
      child.kill(); // SIGTERM by handle, never by a saved PID
      const heldBy = Date.now() + 5000;
      while (!existsSync(`${stub.log}.term-held`) && Date.now() < heldBy) await Bun.sleep(20);
      if (!existsSync(`${stub.log}.term-held`)) {
        child.kill("SIGKILL"); // the bound decides WHEN to kill; exit is still awaited before any restore
        await child.exited; // resolves even when Bun reports a signal and leaves exitCode null
        throw new Error("Z0-6: .term-held was not written after SIGTERM by handle");
      }
      expect(existsSync(`${stub.log}.term-held`)).toBe(true);
      const held = readFileSync(`${stub.log}.term-held`, "utf8");
      expect(held).toContain("readiness-commit:unreadable");
      expect(held).toContain("readiness-staging:");
      expect(existsSync(`${stub.log}.term-exit`)).toBe(false); // the handler is WAITING at the bound gate
      writeFileSync(termGate, "release\n");
      const exitBy = Date.now() + 5000;
      while (!existsSync(`${stub.log}.term-exit`) && Date.now() < exitBy) await Bun.sleep(20);
      expect(readFileSync(`${stub.log}.term-exit`, "utf8")).toBe(held); // the SAME listing at both checkpoints
      // Gap 3: the normal exit is awaited under a bound; the fixture restore in finally still awaits the handle.
      const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
      expect(exited).toBe(true);
      expect(child.exitCode).toBe(0);
    } finally {
      await settleChild(child); // exits by signal or code, always awaited before any restore
      // B6: the source pin fails if the finalizer again races exit against a timer and restores too early.
      const rowSource = readFileSync(join(import.meta.dir, "v2-reviewer-server.test.ts"), "utf8");
      const from = rowSource.indexOf("    } finally {\n      await settleChild(child);");
      const finalizer = rowSource.slice(from, rowSource.indexOf("\n  }, 30000); // this row starts a listener", from));
      // ORDER, not presence: exit must be awaited BEFORE any fixture-state write or directory restore.
      // Needles are ASSEMBLED: the pin's own source cannot supply a false first match.
      const awaitNeedle = "await settle" + "Child(child)";
      const gateNeedle = "writeFileSync(" + "gate";
      const termNeedle = "writeFileSync(" + "termGate";
      const renameNeedle = "renameSync(" + "aside, commit)";
      const anchors: Array<[string, string]> = [["await-exit", awaitNeedle], ["gate-write", gateNeedle],
        ["termGate-write", termNeedle], ["restore-rename", renameNeedle]];
      const positions = anchors.map(([name, needle]) => {
        const at = finalizer.indexOf(needle);
        expect(at, `Z0-6 finalizer anchor missing: ${name}`).toBeGreaterThan(-1); // two -1s must never compare as ordered
        return at;
      });
      expect(positions[0]!).toBeLessThan(positions[1]!);
      expect(positions[0]!).toBeLessThan(positions[2]!);
      expect(positions[0]!).toBeLessThan(positions[3]!);
      expect(finalizer).not.toContain("Promise" + ".race"); // assembled: the pin text itself cannot match
      writeFileSync(gate, "release\n");
      writeFileSync(termGate, "release\n");
      if (!existsSync(commit) && existsSync(aside)) renameSync(aside, commit);
    }
  }, 30000); // this row starts a listener; the 5 s default is not a safe bound

  test("Z0-7 (control): the real bootstrap's recorder passes the ADOPTED start ID and a real request gate to the one renderer", () => {
    const gate = join(scratch, `z0-request-gate-${++seq}`);
    writeFileSync(gate, "open\n"); // pre-opened: the recorder must pass this REAL path, not an empty placeholder
    const f = fixture("z0-adopted", { passThroughNono: true, serveRecorder: true, serveStubMode: "stage-adopted", serveStubGate: gate });
    expectPublished(launch(f));
    expect(existsSync(`${gate}.entered`)).toBe(true); // the held absence gate was really consulted on this route
    const requests = readFileSync(join(f.home, "serve-stub.log"), "utf8").split("\n").map((line) => line.split("|").slice(0, 2).join(" "));
    expect(requests.join(" ; ")).toMatch(/\/api\/info.*\/api\/session.*\/prompt.*\/message.*DELETE.*\/api\/session/);
    const adopted = dumpedEnv(f.serverLog).get("OPENCODE_V2_REVIEWER_START_ID")!;
    expect(adopted).toMatch(/^[0-9a-f]{32}$/);
    expect(adopted).not.toBe(STUB_START);
    const marker = join(f.home, "serve-stub.log.staged-adopted");
    expect(readFileSync(marker, "utf8")).toBe(`${adopted}\n`);
    // The success terminal owns the staged record and clears it; the PUBLISHED record is the durable copy.
    const stagedPath = join(f.root, "readiness", "ready.json");
    expect(readFileSync(stagedPath, "utf8")).toBe(renderedRecord(f.home, fixtureAnchorPath(f.home), adopted));
    expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
    // B3: the bound fields are the ANCHOR's, never repeated literals, and the mode is forced on the descriptor.
    const anchor = JSON.parse(readFileSync(fixtureAnchorPath(f.home), "utf8"));
    const stagedRecord = JSON.parse(readFileSync(stagedPath, "utf8"));
    expect(stagedRecord.configSha256).toBe(anchor.configSha256);
    expect(stagedRecord.configSha256).not.toBe("1".repeat(64)); // positive control: the fixture anchor is not the placeholder
    expect(stagedRecord.opencodeVersion).toBe(anchor.binary.version);
    expect(stagedRecord.plugins).toEqual(anchor.plugins);
    expect(stagedRecord.agents).toEqual(anchor.agents);
    expect(stagedRecord.deniedBuiltins).toEqual(anchor.deniedBuiltins.slice().sort());
    expect(lstatSync(stagedPath).mode & 0o7777).toBe(0o600);
  }, 30000); // this row starts a listener; the 5 s default is not a safe bound

  test("Z0-8 (F3 pin, RED method: change either literal): the two conf status sentences are byte-equal to the launcher literals", () => {
    for (const name of ["V2R_COMMIT_TEMP_CLEANUP_NOT_RUN", "V2R_COMMIT_TEMP_PENDING_SENTENCE"]) {
      const launcherLiteral = literalOf(text, name);
      const confLiteral = literalOf(confText, name);
      expect(`${name}:${launcherLiteral}`).toBe(`${name}:${confLiteral}`);
    }
    // Positive control: both authorities are NON-EMPTY and distinct from each other, so an empty extraction cannot pass.
    const cleanup = literalOf(text, "V2R_COMMIT_TEMP_CLEANUP_NOT_RUN");
    const pending = literalOf(text, "V2R_COMMIT_TEMP_PENDING_SENTENCE");
    expect(cleanup).toBe("the readiness commit temp cleanup did not run");
    expect(pending).toBe("the readiness commit temp cleanup was deferred and is pending");
    expect(cleanup).not.toBe(pending);
  });

  test("Z0-9 (B2): stay sends the measured absence response before an INDEPENDENT normal release, with no TERM markers", async () => {
    const home = join(scratch, `z0-normal-${++seq}`);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const gate = join(home, "request-gate");
    const normalGate = join(home, "normal-gate");
    writeFileSync(gate, "open\n"); // pre-opened: the request may proceed, but normal release stays pending
    const stub = writeServeStub(home, { termGate: join(home, "term-gate"), normalGate, startID: START });
    const raw = stub.args.map((value) => JSON.parse(value) as string);
    const child = Bun.spawn([PYTHON, stub.script, stub.log, "stay", gate, ...raw], { cwd: home, stdout: "ignore", stderr: "pipe" });
    void new Response(child.stderr as ReadableStream).text(); // drain: an undrained pipe is a candidate reset cause
    const by = Date.now() + 10000;
    // The double speaks HTTP/1.0 and closes each connection. Force a fresh connection per request; Bun's pooled
    // reuse of an already-closed socket is what produced intermittent ECONNRESET on a later POST.
    const headers = { Authorization: `Basic ${Buffer.from(`opencode:${STUB_PASSWORD}`).toString("base64")}`, "Content-Type": "application/json", Connection: "close" };
    const base = "http://127.0.0.1:4198";
    try {
      while (!existsSync(`${stub.log}.ready`) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(`${stub.log}.ready`)).toBe(true);
      const steps: Array<[string, string, string | undefined]> = [
        ["GET", "/api/info", undefined], ["POST", "/api/session", '{"agent":"asi-review-risk"}'],
        ["GET", "/api/session/ses_warmup-1", undefined], ["POST", "/api/session/ses_warmup-1/prompt", '{"text":"q178-reviewer-warm-up/v1"}'],
        ["GET", "/api/session/ses_warmup-1/message?limit=3", undefined], ["DELETE", "/api/session/ses_warmup-1", undefined],
        ["GET", "/api/session/ses_warmup-1", undefined],
      ];
      const responses: Array<{ status: number; body: string }> = [];
      for (const [method, path, body] of steps) {
        // Gap 1: bound EACH fetch and its body read well below the 30 s row bound, so an early-release
        // mutation fails at the named absence-response assertion, never at the Bun row timeout.
        const response = await fetch(base + path, { method, headers, body, signal: AbortSignal.timeout(3000) });
        responses.push({ status: response.status, body: await response.text() }); // consume the REAL body
        expect(response.status).toBeGreaterThan(0);
      }
      // The response, not a pre-send file, is the proof of status and body.
      expect(responses[6]!.status).toBe(404);
      expect(responses[6]!.body).toBe('{"_tag":"SessionNotFoundError","sessionID":"ses_warmup-1","message":"Session not found: ses_warmup-1"}');
      const requests = readFileSync(`${stub.log}.requests`, "utf8").trim().split("\n");
      expect(requests.length).toBeGreaterThanOrEqual(steps.length); // one diagnostic line per request
      const connIds = requests.slice(0, steps.length).map((line) => line.split("|")[2]);
      expect(new Set(connIds).size).toBe(steps.length); // option (a): one fresh connection per request, no reuse
      const absencePath = `${stub.log}.absence`;
      while (!existsSync(absencePath) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(absencePath)).toBe(true);
      const recorded = readFileSync(absencePath, "utf8");
      expect(recorded.split("\n")[0]).toBe("404"); // recorded status
      expect(recorded).toContain('{"_tag":"SessionNotFoundError","sessionID":"ses_warmup-1","message":"Session not found: ses_warmup-1"}');
      expect(existsSync(`${stub.log}.normal-exit`)).toBe(false); // still waiting on its OWN gate
      expect(existsSync(`${stub.log}.normal-missing`)).toBe(false); // no timeout counted as release
      writeFileSync(normalGate, "release\n");
      while (!existsSync(`${stub.log}.normal-exit`) && Date.now() < by) await Bun.sleep(20);
      expect(readFileSync(`${stub.log}.normal-exit`, "utf8")).toBe("released\n");
      expect(existsSync(`${stub.log}.term-exit`)).toBe(false); // no TERM on the correct path
      // Gap 3: bound the NORMAL-path wait and OBSERVE the status; a stuck child fails this named assertion.
      const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
      expect(exited).toBe(true);
      expect(child.exitCode).toBe(0);
    } finally {
      writeFileSync(gate, "release\n");
      writeFileSync(normalGate, "release\n");
      await settleChild(child); // all paths await the handle before the finally releases fixture state
    }
  }, 30000); // this row starts a listener; the 5 s default is not a safe bound
});

describe("Z1. S2A-4b-2b-3b-1 wired publication (publication flip)", () => {
  const text = readFileSync(LAUNCHER, "utf8");
  const confText = readFileSync(CONF, "utf8");
  const BIN = Bun.which("bun") ?? Bun.which("node") ?? "bun";
  const shq = (value: string) => `'${value.split("'").join(`'\\''`)}'`;
  let seq = 0;
  const nm = (name: string) => `z1-${name}-${++seq}`;
  const SUCCESS = "the reviewer readiness record was published";

  type Serve = { child: ReturnType<typeof Bun.spawn>; outP: Promise<string>; errP: Promise<string> };
  /** Async launcher: the success terminal reaps the child, so a held fixture must be released from the test. */
  async function startServe(f: Fixture, extra: Record<string, string> = {}, launcher: string = defaultLauncher()): Promise<Serve> {
    const child = Bun.spawn(["bash", launcher], {
      cwd: f.cwd,
      env: { PATH: `${stubBin}:${process.env.PATH ?? ""}`, HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile, ...extra },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    return { child, outP: new Response(child.stdout as ReadableStream).text(), errP: new Response(child.stderr as ReadableStream).text() };
  }
  /** ONE bounded wait, then ALWAYS await the handle — including a signal exit — before any fixture restore. */
  async function finish(s: Serve, boundMs = 10000) {
    const by = Date.now() + boundMs;
    while (s.child.exitCode === null && s.child.signalCode === null && Date.now() < by) await Bun.sleep(20);
    if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill("SIGKILL");
    await s.child.exited; // resolves for a signal termination even when exitCode stays null
    // A grandchild can keep the pipe open after the launcher exits; never block the row on that.
    const out = await Promise.race([s.outP, Bun.sleep(1000).then(() => "")]);
    const err = await Promise.race([s.errP, Bun.sleep(1000).then(() => "")]);
    return { code: s.child.exitCode, out, err };
  }
  function fn(name: string, source: string = text) {
    const from = source.indexOf(`\n${name}() {`);
    if (from < 0) throw new Error(`the launcher does not define ${name}`);
    return source.slice(from + 1, source.indexOf("\n}\n", from) + 2);
  }
  /** RED evidence: execute the named mutation's assertion, record its verbatim Bun message, require failure. */
  function red(label: string, assertion: () => void) {
    let caught: unknown;
    try { assertion(); } catch (error) { caught = error; }
    expect(caught, `${label}: the one-factor mutation MUST fail its named assertion`).toBeDefined();
    console.error(`RED ${label}: ${(caught as Error).message}`);
  }
  async function redAsync(label: string, assertion: () => Promise<void>) {
    let caught: unknown;
    try { await assertion(); } catch (error) { caught = error; }
    expect(caught, `${label}: the one-factor mutation MUST fail its named assertion`).toBeDefined();
    console.error(`RED ${label}: ${(caught as Error).message}`);
  }
  /** Stop by exact argv, never by a saved PID; a PID is read only to assert absence. */
  function stubPids(script: string) {
    return readdirSync("/proc").filter((d) => /^[0-9]+$/.test(d)).filter((d) => {
      try { return readFileSync(`/proc/${d}/cmdline`, "utf8").includes(script); } catch { return false; }
    });
  }
  async function stopStub(script: string) {
    for (const pid of stubPids(script)) { try { process.kill(Number(pid), "SIGKILL"); } catch {} }
    const by = Date.now() + 3000;
    while (stubPids(script).length > 0 && Date.now() < by) await Bun.sleep(20);
    expect(stubPids(script)).toEqual([]); // no listener remains after the bound and its control
  }
  function mutant(name: string, from: string, to: string) {
    expect(text).toContain(from);
    return repoCopyWith(nm(name), text.replace(from, to), confText, readFileSync(PROFILE, "utf8")).launcher;
  }
  function bound(copy: string) {
    const digest = createHash("sha256").update(readFileSync(copy)).digest("hex");
    return { copy, digest, override: (m: any) => { m.launchPolicy.launcherSha256 = digest; return m; } };
  }

  test("S1: the serve tail passes the launcher's lock descriptor and canonical path, once, after the lock open", () => {
    const from = text.indexOf("open_reviewer_operation_lock\n");
    expect(from).toBeGreaterThan(0);
    const call = text.indexOf('v2r_publish_readiness_record "$CONFIG_RUNTIME"', from);
    expect(call).toBeGreaterThan(from);
    const site = text.slice(call, text.indexOf(" || V2R_COMMIT_RC=$?", call));
    expect(site).toContain('"$V2R_LOCK_FD" "$V2R_APPLY_LOCK" 1'); // descriptor, then canonical path, in that order
    expect((text.match(/v2r_publish_readiness_record "\$CONFIG_RUNTIME"/g) ?? []).length).toBe(1); // no second call site
    // The ordered serve seam: driver -> flags -> credential discard -> commit deadline -> publisher -> verdict case.
    const tail = text.slice(text.indexOf("if ! v2r_warmup_driver"));
    const marks = ["if ! v2r_warmup_driver", "V2R_WARMUP_PROVEN=1", "v2r_discard_warmup_secret",
      "V2R_COMMIT_AT=$((SECONDS + V2R_READINESS_COMMIT_DEADLINE_SECONDS))", "v2r_publish_readiness_record",
      'case "$V2R_COMMIT_RC" in', "v2r_complete_warmup", "v2r_finish_warmup"];
    let at = -1;
    for (const mark of marks) {
      const next = tail.indexOf(mark, at + 1);
      expect(next, `S1 order: ${mark}`).toBeGreaterThan(at);
      at = next;
    }
    expect(text).toContain("v2r_complete_warmup");
    expect(text).toContain("v2r_finish_warmup");
    // The full ordered D2 check is pinned in Z0-1 / CARRY A8 by d2Order on the shared decision rule.
    expect((text.match(/v2r_publication_child_decision/g) ?? []).length).toBe(3); // definition + two terminals
    expect(confText).toContain('V2R_READINESS_COMMIT_DEADLINE_SECONDS="15"');
    expect(confText).toContain('V2R_COMMIT_DEFER_TEMP_CLEANUP="0"');
    expect(text).toContain("V2R_COMMIT_TEMP_CLEANUP_NOT_RUN=\"the readiness commit temp cleanup did not run\"");
    expect(text).toContain("V2R_COMMIT_TEMP_PENDING_SENTENCE=\"the readiness commit temp cleanup was deferred and is pending\"");
  });

  test("H1s: fixed-handoff serve publishes, reaps normally, and sends NO TERM to the child", async () => {
    const gate = join(scratch, `${nm("h1s")}-absence-gate`);
    writeFileSync(gate, "open\n"); // pre-opened: the absence reply proceeds, normal release stays pending
    const termGate = `${gate}-term-gate`;
    const normalGate = `${termGate}-normal`;
    const f = fixture(nm("h1s"), { serveStubMode: "stay-published", serveStubGate: gate, serveStubTermGate: termGate, serveStubNormalGate: normalGate, serveStubStartID: STUB_START });
    const s = await startServe(f);
    try {
      const by = Date.now() + 10000;
      while (!existsSync(`${f.home}/serve-stub.log.published`) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(`${f.home}/serve-stub.log.published`)).toBe(true); // bounded snapshot ran
      const snapshot = readFileSync(`${f.home}/serve-stub.log.published`, "utf8");
      expect(snapshot).toContain("lstat:regular\n");
      expect(snapshot).toContain("nlink:1\n");
      expect(snapshot).toContain("bytes:match\n");
      while (!existsSync(join(f.root, "readiness", "ready.json")) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(join(f.root, "readiness", "ready.json"))).toBe(true);
      expect(existsSync(`${f.home}/serve-stub.log.term-held`)).toBe(false);
      expect(existsSync(`${f.home}/serve-stub.log.term-exit`)).toBe(false);
      expect(existsSync(normalGate)).toBe(false); // still serving: the stub is released only after the assertion
      expect(existsSync(`${f.home}/serve-stub.log.normal-exit`)).toBe(false);
      writeFileSync(normalGate, "release\n"); // the bound, not a fixed sleep
      const r = await finish(s);
      expectPublished(r);
      expect((r.out.match(new RegExp(SUCCESS, "g")) ?? []).length).toBe(1); // ONE success line
      expect(readFileSync(join(f.root, "readiness/ready.json"), "utf8")).toBe(renderedRecord(f.home, fixtureAnchorPath(f.home), STUB_START));
      expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
      expect(readdirSync(join(f.root, "control/warmup"))).toEqual([`${STUB_START}.binding.json`]); // current binding only
      expect(existsSync(`${f.home}/serve-stub.log.normal-exit`)).toBe(true);
      expect(existsSync(`${f.home}/serve-stub.log.term-held`)).toBe(false);
      expect(existsSync(`${f.home}/serve-stub.log.term-exit`)).toBe(false);
    } finally {
      writeFileSync(normalGate, "release\n");
      await finish(s); // the handle is awaited before any fixture restore
      await stopStub(join(f.home, "serve-stub.py")); // exact argv, never a saved PID
    }
  }, 30000); // this row starts a listener; a 5 s default is not a safe bound

  test("H1r: real-bootstrap serve publishes with the ADOPTED id and a byte-equal staged copy", async () => {
    const gate = join(scratch, `${nm("h1r")}-gate`);
    writeFileSync(gate, "open\n");
    const f = fixture(nm("h1r"), { passThroughNono: true, serveRecorder: true, serveStubMode: "stage-adopted", serveStubGate: gate });
    const r = launch(f);
    expectPublished(r);
    const adopted = dumpedEnv(f.serverLog).get("OPENCODE_V2_REVIEWER_START_ID")!;
    expect(adopted).toMatch(/^[0-9a-f]{32}$/);
    expect(adopted).not.toBe(STUB_START); // the test never guesses the real-bootstrap id
    expect(readFileSync(join(f.home, "serve-stub.log.staged-adopted"), "utf8")).toBe(`${adopted}\n`);
    const record = readFileSync(join(f.root, "readiness", "ready.json"), "utf8");
    expect(record).toBe(renderedRecord(f.home, fixtureAnchorPath(f.home), adopted));
    const anchor = JSON.parse(readFileSync(fixtureAnchorPath(f.home), "utf8"));
    const parsed = JSON.parse(record);
    expect(parsed.startID).toBe(adopted);
    expect(parsed.configSha256).toBe(anchor.configSha256); // structural checks against the anchor
    expect(parsed.opencodeVersion).toBe(anchor.binary.version);
    expect(parsed.plugins).toEqual(anchor.plugins);
    expect(parsed.agents).toEqual(anchor.agents);
    expect(parsed.deniedBuiltins).toEqual(anchor.deniedBuiltins.slice().sort());
    expect(lstatSync(join(f.root, "readiness", "ready.json")).mode & 0o7777).toBe(0o600);
    expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
  }, 30000);

  test("B2p: a failed absence proof publishes nothing and keeps the staged entry until after reap", async () => {
    const termGate = join(scratch, `${nm("b2p")}-term-gate`);
    const f = fixture(nm("b2p"), { serveStubMode: "absence-wrong-tag", serveStubTermGate: termGate });
    const s = await startServe(f);
    try {
      const by = Date.now() + 10000;
      while (!existsSync(`${f.home}/serve-stub.log.term-held`) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(`${f.home}/serve-stub.log.term-held`)).toBe(true);
      const held = readFileSync(`${f.home}/serve-stub.log.term-held`, "utf8");
      expect(held).toContain("readiness-staging:");
      expect(held).toMatch(new RegExp(`${STUB_START}\\.json`)); // staged record still present with child alive
      expect(existsSync(`${f.home}/serve-stub.log.term-exit`)).toBe(false);
      expect(existsSync(join(f.root, "readiness", "ready.json"))).toBe(false);
      writeFileSync(termGate, "release\n");
      const r = await finish(s);
      expect(r.code).toBe(8);
      expect(r.err).toContain("the warm-up absence"); // the driver's own absence sentence
      expect(existsSync(join(f.root, "readiness", "ready.json"))).toBe(false);
      expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]); // cleared only after reap
      expect(readFileSync(`${f.home}/serve-stub.log.term-exit`, "utf8")).toContain(`${STUB_START}.json`); // listing at both checkpoints
    } finally {
      writeFileSync(termGate, "release\n");
      await finish(s);
      await stopStub(join(f.home, "serve-stub.py"));
    }
  }, 30000);

  test("B2q: a refused DELETE publishes nothing and keeps the staged entry until after reap", async () => {
    const termGate = join(scratch, `${nm("b2q")}-term-gate`);
    const f = fixture(nm("b2q"), { serveStubMode: "delete-500", serveStubTermGate: termGate });
    const s = await startServe(f);
    try {
      const by = Date.now() + 10000;
      while (!existsSync(`${f.home}/serve-stub.log.term-held`) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(`${f.home}/serve-stub.log.term-held`)).toBe(true);
      expect(readFileSync(`${f.home}/serve-stub.log.term-held`, "utf8")).toMatch(new RegExp(`${STUB_START}\\.json`));
      expect(readFileSync(`${f.home}/serve-stub.log.delete`, "utf8")).toContain("500|MATCH");
      expect(existsSync(`${f.home}/serve-stub.log.absence`)).toBe(false); // no second session GET
      writeFileSync(termGate, "release\n");
      const r = await finish(s);
      expect(r.code).toBe(8);
      expect(r.err).toContain("the warm-up cleanup response is not the recorded 204 with zero body bytes");
      expect(existsSync(join(f.root, "readiness", "ready.json"))).toBe(false);
      expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
      expect(readFileSync(`${f.home}/serve-stub.log.term-exit`, "utf8")).toContain(`${STUB_START}.json`);
    } finally {
      writeFileSync(termGate, "release\n");
      await finish(s);
      await stopStub(join(f.home, "serve-stub.py"));
    }
  }, 30000);

  test("M-B4 RED: routing rc 0 through stop_server sends TERM and fails H1s's no-TERM assertion", async () => {
    const original = "  0) v2r_complete_warmup \"$V2R_WARMUP_START\" ;;";
    const m = mutant("b4", original, "  0) v2r_finish_warmup \"$V2R_COMMIT_ERROR\" ;;");
    const b = bound(m);
    const gate = join(scratch, `${nm("b4")}-absence-gate`);
    writeFileSync(gate, "open\n");
    const termGate = `${gate}-term-gate`;
    const normalGate = `${termGate}-normal`;
    const f = fixture(nm("b4"), { serveStubMode: "stay-published", serveStubGate: gate, serveStubTermGate: termGate, serveStubNormalGate: normalGate, serveStubStartID: STUB_START, manifestOverride: b.override });
    await redAsync("M-B4", async () => {
      const s = await startServe(f, {}, b.copy);
      try {
        writeFileSync(normalGate, "release\n");
        writeFileSync(termGate, "release\n"); // let a mutant that forwarded TERM complete its child
        const r = await finish(s);
        expect(r.code).toBe(0); // named assertion: an accepted COMMIT completes; routing it through stop_server refuses
      } finally { writeFileSync(normalGate, "release\n"); writeFileSync(termGate, "release\n"); await finish(s); await stopStub(join(f.home, "serve-stub.py")); }
    });
  }, 30000);

  test("M-A5a RED: replacing the sticky forwarded-143 branch with a pre-stop copy turns an orderly stop into exit 9", () => {
    const from = '  elif [[ "${V2R_STOP_FORWARDED:-0}" != 0 && "${V2R_SERVER_STATUS:-}" == 143 ]]; then';
    const to = '  elif [[ "${V2R_STOP_COPY:-0}" != 0 && "${V2R_SERVER_STATUS:-}" == 143 ]]; then';
    expect(text).toContain(from);
    const m = mutant("a5a", from, to);
    const body = [
      "set -euo pipefail", `source ${shq(m)}`,
      "V2R_SERVER_STATUS=143", "V2R_STOP_FORWARDED=1", "V2R_STOP_COPY=0", // the pre-stop copy is stale
      "v2r_publication_child_decision",
      'printf "DECIDED=%s\\nREASON=%s\\n" "$V2R_PUBLICATION_DECIDED" "$V2R_PUBLICATION_EXIT9_REASON"',
    ].join("\n");
    const seam = (launcher: string) => {
      const script = join(scratch, `${nm("a5a-seam")}.sh`);
      writeFileSync(script, body.replace(shq(m), shq(launcher)));
      return run(["bash", script], { env: { HOME: join(scratch, "z1-a5a-home") } });
    };
    const control = seam(LAUNCHER);
    expect(control.out).toContain("DECIDED=0");
    expect(control.out).not.toContain("exited unexpectedly after publication");
    red("M-A5a", () => {
      const r = seam(m); // the mutation makes the stale copy decide
      expect(r.out).toContain("DECIDED=0"); // named assertion: sticky flag still decides 0
    });
  });

  /** A5r: retarget the publisher's runtime to a wrapper that emits ONE well-formed REFUSE before the real COMMIT. */
  function refuseRuntime(name: string) {
    const home = join(scratch, nm(name));
    mkdirSync(home, { recursive: true });
    const wrapper = join(home, "commit-wrapper.sh");
    const log = join(home, "commit-programs.log");
    writeFileSync(wrapper, [
      "#!/usr/bin/env bash",
      `printf 'PROGRAM|%s\\n' "$2" >> ${shq(log)}`,
      'case "$2" in',
      '  *Q178-READINESS-REFUSE*) printf "Q178-READINESS-REFUSE x\\n"; exit 1 ;;',
      `  *) exec ${shq(BIN)} "$@" ;;`,
      "esac",
      "",
    ].join("\n"));
    chmodSync(wrapper, 0o755);
    const copy = mutant(name, 'v2r_publish_readiness_record "$CONFIG_RUNTIME" v2r_commit_preflight',
      'v2r_publish_readiness_record "${Q178_COMMIT_WRAPPER:-$CONFIG_RUNTIME}" v2r_commit_preflight');
    return { copy, wrapper, log, b: bound(copy) };
  }

  test("A5r: a well-formed REFUSE defers temp and staged cleanup past the verdict and reap", async () => {
    const rt = refuseRuntime("a5r");
    const gate = join(scratch, `${nm("a5r")}-gate`);
    writeFileSync(gate, "open\n");
    const termGate = `${gate}-term-gate`;
    const f = fixture(nm("a5r"), { serveStubMode: "stage-adopted", serveStubGate: gate, serveStubTermGate: termGate, manifestOverride: rt.b.override });
    const s = await startServe(f, { Q178_COMMIT_WRAPPER: rt.wrapper }, rt.copy);
    try {
      const by = Date.now() + 10000;
      while (!existsSync(`${f.home}/serve-stub.log.term-held`) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(`${f.home}/serve-stub.log.term-held`)).toBe(true);
      const held = readFileSync(`${f.home}/serve-stub.log.term-held`, "utf8");
      expect(held).toMatch(new RegExp(`${STUB_START}\\.json`)); // staged record still present after verdict
      expect(readdirSync(join(f.root, "readiness-commit")).some((n) => n.startsWith(".ready.json.tmp."))).toBe(true); // temp retained
      expect(readFileSync(rt.log, "utf8")).not.toContain("Q178-READINESS-VERIFY"); // no verify call on a REFUSE
      writeFileSync(termGate, "release\n");
      const r = await finish(s);
      expect(r.code).toBe(8);
      expect(r.err).toContain("the readiness commit refused: x");
      expect(existsSync(join(f.root, "readiness/ready.json"))).toBe(false);
      expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
      expect(readdirSync(join(f.root, "readiness-commit"))).toEqual([]);
      expect(readFileSync(rt.log, "utf8")).not.toContain("Q178-READINESS-VERIFY"); // still none
    } finally {
      writeFileSync(termGate, "release\n");
      await finish(s);
      await stopStub(join(f.home, "serve-stub.py"));
    }
  }, 30000);

  test("M-A5r RED: restoring the inline unlink at the publisher REFUSE path loses the deferred temp", async () => {
    const rt = refuseRuntime("a5r");
    const inlineCopy = mutant("a5r-inline",
      '    if ! v2r_publish_temp_disposition "$temp" "$commit_dir" "$wired"; then V2R_COMMIT_ERROR="$V2R_COMMIT_ERROR; and $V2R_COMMIT_TEMP_CLEANUP"; fi\n    return 1',
      '    rm -f -- "$temp"\n    return 1');
    const b = bound(inlineCopy);
    const gate = join(scratch, `${nm("a5r-inline")}-gate`);
    writeFileSync(gate, "open\n");
    const termGate = `${gate}-term-gate`;
    const f = fixture(nm("a5r-inline"), { serveStubMode: "stage-adopted", serveStubGate: gate, serveStubTermGate: termGate, manifestOverride: b.override });
    await redAsync("M-A5r", async () => {
      const s = await startServe(f, { Q178_COMMIT_WRAPPER: rt.wrapper }, inlineCopy);
      try {
        const by = Date.now() + 10000;
        while (!existsSync(`${f.home}/serve-stub.log.term-held`) && Date.now() < by) await Bun.sleep(20);
        expect(readdirSync(join(f.root, "readiness-commit")).some((n) => n.startsWith(".ready.json.tmp."))).toBe(true); // named assertion: deferred temp still present
      } finally { writeFileSync(termGate, "release\n"); await finish(s); await stopStub(join(f.home, "serve-stub.py")); }
    });
  }, 30000);

  test("M-B2 RED: clearing the staged record above stop_server makes the held-child checkpoint lose it", async () => {
    const earlyClear = '  if [[ ${#V2R_WARMUP_START} -eq 32 ]]; then v2r_clear_staged_record "$V2R_WARMUP_START" || true; fi\n  stop_server\n';
    const from = "  stop_server\n  # 3. The confined bootstrap's own exit 6";
    expect(text).toContain(from);
    const m = mutant("b2", from, earlyClear + "  # 3. The confined bootstrap's own exit 6");
    const b = bound(m);
    const termGate = join(scratch, `${nm("b2")}-term-gate`);
    const f = fixture(nm("b2"), { serveStubMode: "absence-wrong-tag", serveStubTermGate: termGate, manifestOverride: b.override });
    await redAsync("M-B2", async () => {
      const s = await startServe(f, {}, m);
      try {
        const by = Date.now() + 10000;
        while (!existsSync(`${f.home}/serve-stub.log.term-held`) && Date.now() < by) await Bun.sleep(20);
        const held = readFileSync(`${f.home}/serve-stub.log.term-held`, "utf8");
        expect(held).toMatch(new RegExp(`${STUB_START}\\.json`)); // named assertion: staged entry still present at the held checkpoint
      } finally { writeFileSync(termGate, "release\n"); await finish(s); await stopStub(join(f.home, "serve-stub.py")); }
    });
  }, 30000);

  /** A5a: the real COMMIT publishes, but its verdict line is swallowed: no verdict reaches the publisher. */
  function silentRuntime(name: string) {
    const home = join(scratch, nm(name));
    mkdirSync(home, { recursive: true });
    const wrapper = join(home, "silent-wrapper.sh");
    const log = join(home, "silent-programs.log");
    writeFileSync(wrapper, [
      "#!/usr/bin/env bash",
      `printf 'PROGRAM|%s\\n' "$2" >> ${shq(log)}`,
      'case "$2" in',
      '  *Q178-READINESS-COMMIT*)',
      `    out=$(${shq(BIN)} "$@" 2>&1)`,
      `    printf 'OUT|%s\\n' "$out" >> ${shq(log)}`,
      "    exit 0 ;;",
      `  *) exec ${shq(BIN)} "$@" ;;`,
      "esac",
      "",
    ].join("\n"));
    chmodSync(wrapper, 0o755);
    const copy = mutant(name, 'v2r_publish_readiness_record "$CONFIG_RUNTIME" v2r_commit_preflight',
      'v2r_publish_readiness_record "${Q178_COMMIT_WRAPPER:-$CONFIG_RUNTIME}" v2r_commit_preflight');
    return { copy, wrapper, log, b: bound(copy) };
  }

  test("A5a: recovered publication after a forwarded 143 is an orderly exit 0 with the durability warning", async () => {
    const rt = silentRuntime("a5a");
    const gate = join(scratch, `${nm("a5a")}-gate`);
    writeFileSync(gate, "open\n");
    const termGate = `${gate}-term-gate`;
    const f = fixture(nm("a5a"), { serveStubMode: "stop-on-term-143", serveStubGate: gate, serveStubTermGate: termGate, manifestOverride: rt.b.override });
    const s = await startServe(f, { Q178_COMMIT_WRAPPER: rt.wrapper }, rt.copy);
    try {
      const by = Date.now() + 10000;
      while (!existsSync(`${f.home}/serve-stub.log.term-held`) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(`${f.home}/serve-stub.log.term-held`)).toBe(true); // TERM came from stop_server
      writeFileSync(termGate, "release\n");
      const r = await finish(s);
      expect(r.code).toBe(0); // sticky forwarded 143 is an orderly completion, classified AFTER reap
      expect(r.out).toContain(SUCCESS);
      expect(r.out).toContain("its durability is not confirmed"); // recovered publication's DISTINCT warning
      expect(readFileSync(join(f.root, "readiness/ready.json"), "utf8")).toBe(renderedRecord(f.home, fixtureAnchorPath(f.home), STUB_START));
      expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([`${STUB_START}.json`]); // result (a) owns no cleanup
      expect(readFileSync(rt.log, "utf8")).toContain("Q178-READINESS-COMMIT"); // the real commit ran
    } finally { writeFileSync(termGate, "release\n"); await finish(s); await stopStub(join(f.home, "serve-stub.py")); }
  }, 30000);

  test("B3x: an after-listen child exit 6 keeps the driver's reason and exits 8", async () => {
    const f = fixture(nm("b3x"), { serveStubMode: "bind-refused-exit-6" });
    const r = launch(f);
    expect(r.code).toBe(8);
    expect(r.err).toContain("does not carry the exact recorded pre-prompt key set"); // driver's own reason
    expect(r.err).not.toMatch(/refusing: the reviewer warm-up failed: the reviewer warm-up session bind/);
    expect(existsSync(join(f.root, "readiness/ready.json"))).toBe(false);
    expect(readFileSync(`${f.home}/serve-stub.log.exit6`, "utf8")).toBe("after-listen\n"); // status 6 OBSERVED after listen
    await stopStub(join(f.home, "serve-stub.py"));
  }, 30000);

  test("M-B3x RED: removing the after-listen guard lets the child's exit 6 override the driver reason", async () => {
    const from = 'if [[ "${V2R_SERVER_STATUS:-}" == "6" && "${V2R_SERVE_STARTED:-0}" == 0 && "${V2R_WARMUP_PROVEN:-0}" == 0 ]]; then';
    const to = 'if [[ "${V2R_SERVER_STATUS:-}" == "6" ]]; then';
    expect(text).toContain(from);
    const m = mutant("b3x", from, to);
    const b = bound(m);
    const f = fixture(nm("b3x-mut"), { serveStubMode: "bind-refused-exit-6", manifestOverride: b.override });
    red("M-B3x", () => {
      const r = launch(f, {}, [], m);
      expect(r.code).toBe(8); // named assertion: the driver reason still decides after listen
    });
    await stopStub(join(f.home, "serve-stub.py"));
  }, 30000);

  test("control B2: the shipped launcher keeps the staged record through the same held-child checkpoint", async () => {
    const termGate = join(scratch, `${nm("b2-control")}-term-gate`);
    const f = fixture(nm("b2-control"), { serveStubMode: "absence-wrong-tag", serveStubTermGate: termGate });
    const s = await startServe(f);
    try {
      const by = Date.now() + 10000;
      while (!existsSync(`${f.home}/serve-stub.log.term-held`) && Date.now() < by) await Bun.sleep(20);
      expect(readFileSync(`${f.home}/serve-stub.log.term-held`, "utf8")).toMatch(new RegExp(`${STUB_START}\\.json`));
      writeFileSync(termGate, "release\n");
      const r = await finish(s);
      expect(r.code).toBe(8);
      expect(r.err).toContain("the warm-up absence");
    } finally { writeFileSync(termGate, "release\n"); await finish(s); await stopStub(join(f.home, "serve-stub.py")); }
  }, 30000);

  test("B1inv: every converted positive site publishes, the negative set still refuses, and an always-refuse mutant is RED", async () => {
    const source = readFileSync(join(import.meta.dir, "v2-reviewer-server.test.ts"), "utf8");
    expect((source.match(/expectPublished\(/g) ?? []).length).toBeGreaterThan(10); // the single success oracle
    expect(source).toContain("function expectRefused"); // negative helper is distinct from the positive one
    // Direct positives, each with its own record/slot evidence.
    const h1s = fixture(nm("b1inv-ok"));
    const ok = launch(h1s);
    expectPublished(ok);
    expect(readFileSync(join(h1s.root, "readiness/ready.json"), "utf8")).toBe(renderedRecord(h1s.home, fixtureAnchorPath(h1s.home), STUB_START));
    expect(readdirSync(join(h1s.root, "readiness-staging"))).toEqual([]);
    const neg = fixture(nm("b1inv-neg"), { serveStubMode: "bind-refused" });
    const refused = launch(neg);
    expect(refused.code).toBe(8);
    expect(refused.err).toContain("does not carry the exact recorded pre-prompt key set");
    expect(existsSync(join(neg.root, "readiness/ready.json"))).toBe(false);
    // Base conversion: an always-refuse tail fails the SAME positive assertion.
    const alwaysRefuse = mutant("b1inv", '  0) v2r_complete_warmup "$V2R_WARMUP_START" ;;',
      '  0) v2r_finish_warmup "$V2R_READINESS_REFUSAL" ;;');
    const b = bound(alwaysRefuse);
    const f = fixture(nm("b1inv-mut"), { manifestOverride: b.override });
    red("B1inv", () => { expectPublished(launch(f, {}, [], alwaysRefuse)); });
  }, 30000);

  test("B2: publication waits for the absence reply, then publishes the FIRST verified record", async () => {
    const gate = join(scratch, `${nm("b2-wait")}-gate`);
    const f = fixture(nm("b2-wait"), { serveStubMode: "stage-adopted", serveStubGate: gate });
    const s = await startServe(f);
    try {
      const by = Date.now() + 10000;
      while (!existsSync(`${gate}.entered`) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(`${gate}.entered`)).toBe(true); // held at the separate absence GET
      expect(existsSync(join(f.root, "readiness/ready.json"))).toBe(false);
      expect(existsSync(join(f.root, "readiness-staging", `${STUB_START}.json`))).toBe(true);
      expect(readFileSync(`${f.home}/serve-stub.log.delete`, "utf8")).toContain("204|MATCH");
      writeFileSync(gate, "release\n");
      const r = await finish(s);
      expectPublished(r);
      const record = join(f.root, "readiness", "ready.json");
      expect(readFileSync(record, "utf8")).toBe(renderedRecord(f.home, fixtureAnchorPath(f.home), STUB_START));
      expect(lstatSync(record).mode & 0o7777).toBe(0o600);
      expect(lstatSync(record).nlink).toBe(1);
      const wire = readFileSync(`${f.home}/serve-stub.log`, "utf8").trim().split("\n")
        .map((line) => line.split("|").slice(0, 2).join(" ")).filter((line) => /^(GET|POST|DELETE) /.test(line));
      expect(wire[wire.length - 1]).toBe("GET /api/session/ses_warmup-1"); // last REQUEST is the absence GET
    } finally { writeFileSync(gate, "release\n"); await finish(s); await stopStub(join(f.home, "serve-stub.py")); }
  }, 30000);

  test("B2r: an indeterminate staged cleanup is reported on its own line beside the unchanged refusal", async () => {
    const from = "stop_server() { # stop and reap the sandboxed server under the lock, on EVERY outcome\n";
    expect(text).toContain(from);
    const fault = from + '  if [[ -n "${V2R_B2R_STAGING:-}" ]]; then chmod 000 "${V2R_B2R_STAGING:?}"; fi\n';
    const m = mutant("b2r", from, fault);
    const b = bound(m);
    const termGate = join(scratch, `${nm("b2r")}-term`);
    const f = fixture(nm("b2r"), { serveStubMode: "absence-wrong-tag", serveStubTermGate: termGate, manifestOverride: b.override });
    const staged = join(f.root, "readiness-staging");
    try {
      const s = await startServe(f, { V2R_B2R_STAGING: staged }, m);
      const by = Date.now() + 10000;
      while (!existsSync(`${f.home}/serve-stub.log.term-held`) && Date.now() < by) await Bun.sleep(20);
      expect(existsSync(`${f.home}/serve-stub.log.term-held`)).toBe(true);
      writeFileSync(termGate, "release\n");
      const r = await finish(s);
      chmodSync(staged, 0o700); // restore before ANY check: a 000 directory makes existsSync report false
      expect(r.code).toBe(8);
      expect(r.err).toContain("the warm-up absence"); // primary refusal UNCHANGED
      expect(r.err).toMatch(/^the staged record cleanup did not run:/m); // separate line
      expect(existsSync(join(staged, `${STUB_START}.json`))).toBe(true); // entry untouched
      expect(existsSync(join(f.root, "readiness/ready.json"))).toBe(false);
      await stopStub(join(f.home, "serve-stub.py"));
    } finally { chmodSync(staged, 0o700); writeFileSync(termGate, "release\n"); }
  }, 30000);

  test("P1: PREPARE is reached only after a clean preflight, and a foreign staged entry is never deleted", async () => {
    const needle = 'prepared="$("$runtime" -e "$Q178_READINESS_PREPARE"';
    expect(text).toContain(needle);
    const m = mutant("p1", needle, ': > "${V2R_P1_MARKER:?}"\n  prepared="$("$runtime" -e "$Q178_READINESS_PREPARE"');
    const b = bound(m);
    const marker = join(scratch, `${nm("p1")}-marker`);
    const prelude = ["refuse", "has_symlink_component", "check_readiness_dir", "check_readiness_devices", "check_warmup_dir",
      "check_readiness_slot", "inspect_readiness_slot", "clear_readiness_slot", "inspect_launcher_residue", "clear_launcher_residue"].map((n) => fn(n)).join("\n");
    const seam = (label: string, foreign: boolean) => {
      const home = join(scratch, nm(`p1-${label}`));
      const root = join(home, "reviewer");
      const d = { ready: join(root, "readiness"), staging: join(root, "readiness-staging"), commit: join(root, "readiness-commit"), warmup: join(root, "control/warmup") };
      for (const dir of [root, join(root, "control"), ...Object.values(d)]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
      const anchor = join(home, "anchor.json");
      writeFileSync(anchor, JSON.stringify({ schemaVersion: 1, binary: { version: "2.3.2" }, configSha256: "1".repeat(64), plugins: {}, agents: {}, deniedBuiltins: [] }) + "\n");
      const lock = join(home, "lock");
      writeFileSync(lock, "");
      if (foreign) writeFileSync(join(d.ready, "ready.json"), "foreign\n");
      else writeFileSync(join(d.staging, `${STUB_START}.json`), renderedRecord(home, anchor, STUB_START), { mode: 0o600 });
      const marker = join(home, "prepared.marker");
      const script = join(home, "seam.sh");
      writeFileSync(script, [
        "set -euo pipefail", `source ${shq(m)}`, prelude,
        ...([["READINESS", d.ready], ["READINESS_STAGING", d.staging], ["READINESS_COMMIT", d.commit], ["WARMUP", d.warmup]] as const)
          .map(([k, v]) => `V2R_${k}_DIR=${shq(v)}`),
        `ROOT_CANON=$(realpath -m ${shq(root)})`, 'SYMLINK_COMPONENT=""', "V2R_STALE=()", "V2R_RESIDUE=()",
        `exec 7>>${shq(lock)}`, "flock -n 7",
        `v2r_publish_readiness_record ${shq(BIN)} v2r_commit_preflight ${shq(d.ready)} ${shq(d.staging)} ${shq(d.commit)} ${shq(anchor)} ${sha256(readFileSync(anchor, "utf8"))} ${STUB_START} ".ready.json.tmp." 65536 7 ${shq(lock)} 1 || printf 'RC=%s\\n' "$?"`,
        'printf "ERROR=%s\\n" "${V2R_COMMIT_ERROR:-}"',
        'printf "MARKER=%s\\n" "$([ -e "$V2R_P1_MARKER" ] && echo yes || echo no)"',
      ].join("\n"));
      const r = run(["timeout", "60", "bash", script], { env: { HOME: home, V2R_P1_MARKER: marker } });
      expect(r.code).not.toBe(124);
      return { home, d, marker, r };
    };
    const foreign = seam("foreign", true);
    expect(foreign.r.out).toContain("the reviewer readiness slot is not empty before the publication commit");
    expect(foreign.r.out).toContain("MARKER=no"); // PREPARE never ran
    expect(readFileSync(join(foreign.d.ready, "ready.json"), "utf8")).toBe("foreign\n"); // never deleted
    const clean = seam("clean", false);
    expect(clean.r.out).toContain("MARKER=yes");
    expect(readFileSync(join(clean.d.ready, "ready.json"), "utf8")).toBe(renderedRecord(clean.home, join(clean.home, "anchor.json"), STUB_START));
  }, 30000);

  test("A5w: one reap, no second stop, and recovery entered only after the reap-completed marker", async () => {
    const rt = silentRuntime("a5w");
    const source = readFileSync(rt.copy, "utf8");
    const stopNeedle = "  forward_signal TERM\n  reap_server\n}";
    const recoverNeedle = "v2r_readiness_recover() { # runtime temp readinessDir expectedSha cap approvedCommitDir [resultOnly] -> 0 published | 1 refused (V2R_COMMIT_ERROR)";
    expect(source).toContain(stopNeedle);
    expect(source).toContain(recoverNeedle);
    const instrumented = source
      .replace(stopNeedle, '  forward_signal TERM\n  reap_server\n  printf "reap\\n" >> "${Q178_A5W_MARKER:?}"\n}')
      .replace(recoverNeedle, recoverNeedle + '\n  printf "recover-entry reap=%s stop=%s\\n" "$([ -f "${Q178_A5W_MARKER:-}" ] && grep -c reap "${Q178_A5W_MARKER}" || echo 0)" "$([ -f "${Q178_A5W_MARKER:-}" ] && grep -c stop "${Q178_A5W_MARKER}" || echo 0)" >> "${Q178_A5W_MARKER:?}"');
    const m = repoCopyWith(nm("a5w"), instrumented, confText, readFileSync(PROFILE, "utf8")).launcher;
    const b = bound(m);
    const marker = join(scratch, `${nm("a5w")}-marker`);
    const gate = join(scratch, `${nm("a5w")}-gate`);
    writeFileSync(gate, "open\n");
    const termGate = join(scratch, `${nm("a5w")}-term`);
    const f = fixture(nm("a5w"), { serveStubMode: "stop-on-term-143", serveStubGate: gate, serveStubTermGate: termGate, manifestOverride: b.override });
    const s = await startServe(f, { Q178_COMMIT_WRAPPER: rt.wrapper, Q178_A5W_MARKER: marker }, m);
    try {
      const by = Date.now() + 10000;
      while (!existsSync(marker) && Date.now() < by) await Bun.sleep(20);
      writeFileSync(termGate, "release\n");
      const r = await finish(s);
      expect(r.code).toBe(0); // recovery result (a), classified after the single reap
      const lines = readFileSync(marker, "utf8").trim().split("\n");
      expect(lines.filter((line) => line === "reap")).toHaveLength(1); // exactly one real reap
      expect(lines.filter((line) => line.startsWith("recover-entry"))).toHaveLength(1); // exactly one recovery attempt
      expect(lines.filter((line) => line.startsWith("recover-entry"))[0]).toContain("reap=1 stop=0"); // marker present at entry, no second reap
      expect(r.out).toContain(SUCCESS);
      expect(r.out).toContain("its durability is not confirmed");
    } finally { writeFileSync(termGate, "release\n"); await finish(s); await stopStub(join(f.home, "serve-stub.py")); }
  }, 30000);

  test("A11w: an auto-exiting success fixture publishes, and the held lock fixture releases after its snapshot", async () => {
    const autoGate = join(scratch, `${nm("a11w-auto")}-gate`);
    writeFileSync(autoGate, "open\n");
    const auto = fixture(nm("a11w-auto"), { serveStubMode: "stage-adopted", serveStubGate: autoGate });
    const r = launch(auto); // no gates: the double exits normally, the success terminal reaps it
    expectPublished(r);
    expect(existsSync(`${auto.home}/serve-stub.log.normal-exit`)).toBe(true);
    expect(readdirSync(join(auto.root, "readiness-staging"))).toEqual([]);
    await stopStub(join(auto.home, "serve-stub.py"));
    // The lock-lifetime variant holds normal release until the snapshot is asserted.
    const gate = join(scratch, `${nm("a11w-lock")}-gate`);
    writeFileSync(gate, "open\n");
    const normalGate = `${gate}-normal`;
    const held = fixture(nm("a11w-lock"), { serveStubMode: "stay-published", serveStubGate: gate, serveStubNormalGate: normalGate });
    const s = await startServe(held);
    try {
      const by = Date.now() + 10000;
      while (!existsSync(`${held.home}/serve-stub.log.published`) && Date.now() < by) await Bun.sleep(20);
      expect(readFileSync(`${held.home}/serve-stub.log.published`, "utf8")).toContain("bytes:match\n");
      expect(existsSync(normalGate)).toBe(false);
      writeFileSync(normalGate, "release\n"); // bounded release, then await the launcher
      const done = await finish(s);
      expectPublished(done);
      expect(existsSync(`${held.home}/serve-stub.log.term-held`)).toBe(false);
      const reacquire = run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", join(held.home, ".local/state/opencode-sandbox/q178-reviewer-apply.lock")], { env: {} });
      expect(reacquire.code).toBe(0); // the trusted descriptor is closed; the lock is reacquirable
    } finally { writeFileSync(normalGate, "release\n"); await finish(s); await stopStub(join(held.home, "serve-stub.py")); }
  }, 30000);

  test("H2/H2q: after a proven stop the slot holds only ready.json, with stale entries cleared first", async () => {
    const gate = join(scratch, `${nm("h2")}-gate`);
    writeFileSync(gate, "open\n");
    const f = fixture(nm("h2"), {
      serveStubMode: "stay-published", serveStubGate: gate,
      stagingEntries: { "stale.json": "file" },
    });
    const inodes = ["readiness", "readiness-staging"].map((d) => statSync(join(f.root, d)).ino);
    const normalGate = join(scratch, `${gate}-normal`);
    // stay-published auto-exits when no normal gate is supplied, so the success terminal can reap directly.
    const r = launch(f);
    expectPublished(r);
    expect(readdirSync(join(f.root, "readiness"))).toEqual(["ready.json"]);
    expect(readdirSync(join(f.root, "readiness-staging"))).toEqual([]);
    expect(readdirSync(join(f.root, "control/warmup"))).toEqual([`${STUB_START}.binding.json`]); // current binding only
    expect(["readiness", "readiness-staging"].map((d) => statSync(join(f.root, d)).ino)).toEqual(inodes); // Q3 inodes unchanged
    expect(existsSync(`${f.home}/serve-stub.log.term-held`)).toBe(false); // proven normal stop
    expect(existsSync(normalGate)).toBe(false);
    await stopStub(join(f.home, "serve-stub.py"));
  }, 30000);

  /** B9 seam: drive the refusal terminal under a held lock with an undrained, filled stderr pipe. */
  async function backpressureSeam(label: string, launcher: string, brokenStaging: boolean) {
    const name = nm(label);
    const home = join(scratch, name);
    const root = join(home, "reviewer");
    const d = { ready: join(root, "readiness"), staging: join(root, "readiness-staging"), commit: join(root, "readiness-commit"), warmup: join(root, "control/warmup") };
    for (const dir of [root, join(root, "control"), ...Object.values(d)]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
    if (brokenStaging) {
      writeFileSync(join(d.staging, `${STUB_START}.json`), "staged\n");
      chmodSync(d.staging, 0o000); // indeterminate cleanup, set BEFORE the terminal runs
    }
    const lock = join(home, "lock");
    writeFileSync(lock, "");
    // A bounded 200 KiB diagnostic guarantees ANY early stderr write blocks; a backpressured pipe cannot
    // absorb it. The shipped terminal writes only AFTER the lock is free, so the lock stays re-acquirable.
    const padFile = join(home, "diag-pad");
    writeFileSync(padFile, "x".repeat(200000));
    const source = readFileSync(launcher, "utf8").replace('final_diag=""', `final_diag="$(cat ${shq(padFile)})"`);
    const prelude = ["refuse", "has_symlink_component", "check_readiness_dir", "check_readiness_devices", "check_warmup_dir",
      "check_readiness_slot", "inspect_readiness_slot", "clear_readiness_slot", "inspect_launcher_residue", "clear_launcher_residue"].map((n) => fn(n, source)).join("\n");
    const script = join(home, "seam.sh");
    writeFileSync(script, [
      "set -euo pipefail", `source ${shq(launcher)}`, prelude,
      ...["v2r_discard_warmup_secret", "forward_signal", "reap_server", "stop_server", "v2r_finish_warmup"].map((n) => fn(n, source)),
      'V2R_CHILD_PID=""', 'V2R_SERVER_STATUS=""', "V2R_STOP_FORWARDED=0", "V2R_WARMUP_INTERRUPTED=0", "V2R_SIGNALLED=0",
      ...([["READINESS", d.ready], ["READINESS_STAGING", d.staging], ["READINESS_COMMIT", d.commit], ["WARMUP", d.warmup]] as const)
        .map(([k, v]) => `V2R_${k}_DIR=${shq(v)}`),
      `ROOT_CANON=$(realpath -m ${shq(root)})`, 'SYMLINK_COMPONENT=""', "V2R_STALE=()", "V2R_RESIDUE=()",
      `exec 7>>${shq(lock)}`, "flock -n 7", "V2R_LOCK_FD=7",
      `V2R_WARMUP_START=${STUB_START}`, "V2R_COMMIT_TEMP_PENDING=", "V2R_WARMUP_DIAG=",
      "V2R_FINAL_DIAG_TEST=1", `: > ${shq(join(home, "entered.marker"))}`, "v2r_finish_warmup 'the readiness commit refused: x'",
    ].join("\n"));
    const fifo = join(home, "diag.fifo");
    const drained = join(home, "diag.out");
    run(["mkfifo", fifo]);
    let holder: ReturnType<typeof Bun.spawn> | null = null;
    let filler: ReturnType<typeof Bun.spawn> | null = null;
    let drainer: ReturnType<typeof Bun.spawn> | null = null;
    let child: ReturnType<typeof Bun.spawn> | null = null;
    try {
      holder = Bun.spawn(["bash", "-c", `exec 3<${shq(fifo)}; sleep 60`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      filler = Bun.spawn(["bash", "-c", `head -c 4194304 /dev/zero > ${shq(fifo)}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      await Bun.sleep(300); // fill the pipe; its only reader never reads
      child = Bun.spawn(["bash", "-c", `exec 2>${shq(fifo)}\nexec bash ${shq(script)}`], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const entered = join(home, "entered.marker");
      const waitBy = Date.now() + 5000;
      while (!existsSync(entered) && Date.now() < waitBy) await Bun.sleep(20); // the terminal has started
      await Bun.sleep(300); // let a blocked write reach the full pipe
      const by = Date.now() + 5000; // lock bound stays BELOW the row's 30000 ms timeout
      let lockOk = false;
      while (Date.now() < by) {
        lockOk = run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", lock], { env: {} }).code === 0;
        if (lockOk) break;
        await Bun.sleep(50);
      }
      const diagAbsent = !existsSync(drained);
      drainer = Bun.spawn(["bash", "-c", `cat ${shq(fifo)} > ${shq(drained)}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const exitBy = Date.now() + 5000;
      while (child.exitCode === null && child.signalCode === null && Date.now() < exitBy) await Bun.sleep(50);
      return { lockOk, diagAbsent, code: child.exitCode, diag: existsSync(drained) ? readFileSync(drained, "utf8") : "" };
    } finally {
      if (child) { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await child.exited; }
      for (const p of [drainer, filler, holder]) if (p) { try { p.kill(); await p.exited; } catch {} }
      chmodSync(d.staging, 0o700);
    }
  }

  test("B9: the wired refusal frees the lock before any stderr write under backpressure", async () => {
    const control = await backpressureSeam("b9-control", LAUNCHER, false);
    expect(control.lockOk).toBe(true);
    expect(control.diagAbsent).toBe(true); // no drain at the lock check
    expect(control.code).toBe(8);
    const r = await backpressureSeam("b9", LAUNCHER, true); // fault: indeterminate staged cleanup
    expect(r.lockOk).toBe(true); // flock -n within 5 s, pipe still full
    expect(r.diagAbsent).toBe(true);
    expect(r.code).toBe(8);
    expect(r.diag).toContain("the readiness commit refused: x"); // primary refusal
    expect(r.diag).toMatch(/the staged record cleanup did not run/m); // SEPARATE cleanup line
  }, 30000);

  test("M-B9 RED: moving only the final-diagnostic printf above the lock close blocks the lock", async () => {
    const shifted = text
      .replace("  # 8. Release the LAUNCHER'S OWN lock descriptor now, after reap/cleanup and before any diagnostic write.\n",
        "  if [[ -n \"$final_diag\" ]]; then printf '%s' \"$final_diag\" >&2; fi\n")
      .replace("  if [[ -n \"$final_diag\" ]]; then printf '%s' \"$final_diag\" >&2; fi\n  refuse 8 \"$reason\"",
        "  refuse 8 \"$reason\"");
    const moved = repoCopyWith(nm("b9-moved"), shifted, confText, readFileSync(PROFILE, "utf8")).launcher;
    expect(readFileSync(moved, "utf8")).not.toBe(text);
    const r = await backpressureSeam("b9-mut", moved, true);
    red("M-B9", () => {
      expect(r.lockOk).toBe(true); // named assertion: lock free within 5 s before any drain
    });
  }, 30000);
});

describe("Z2. fix cycle 1 blockers B1-B8", () => {
  const text = readFileSync(LAUNCHER, "utf8");
  let seq = 0;
  const nm = (s: string) => `z2-${s.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 40)}-${++seq}`;
  function red(label: string, check: () => void) {
    let caught: unknown;
    try { check(); } catch (error) { caught = error; }
    expect(caught, `${label}: the one-factor mutation MUST fail its named assertion`).toBeDefined();
    console.error(`RED ${label}: ${(caught as Error).message}`);
  }
  function pin(label: string, from: string, to: string, needle: string) {
    test(label, () => {
      expect(text).toContain(needle); // control: the shipped launcher carries the fix
      expect(text).toContain(from); // the pre-fix form is the single mutation target
      const copyPath = join(scratch, nm(label));
      writeFileSync(copyPath, text.replace(from, to));
      const mutated = readFileSync(copyPath, "utf8");
      red(label, () => { expect(mutated.includes(needle)).toBe(true); });
    });
  }

  pin("B1: recovery (b)/(c)/(d) reports the CURRENT recovery reason, not the saved provisional reason",
    '    report="$V2R_COMMIT_ERROR"\n', '    report="$reason"\n', 'report="$V2R_COMMIT_ERROR"');

  pin("B2: incomplete recovery inputs are result (d) and own no cleanup",
    '    V2R_COMMIT_ERROR="the readiness recovery inputs are incomplete; publication state unknown"\n    V2R_RECOVERY_RESULT="d" # B2: indeterminate, so the caller must perform NO cleanup\n    return 1',
    '    V2R_COMMIT_ERROR="the readiness recovery inputs are incomplete; publication state unknown"\n    return 1',
    'V2R_RECOVERY_RESULT="d" # B2: indeterminate');

  test("B2: a readiness-directory fault is also result (d)", () => {
    const needle = 'V2R_RECOVERY_RESULT="d" # B2: a directory fault is indeterminate, never absence';
    expect(text).toContain(needle);
    const from = '    V2R_COMMIT_ERROR="the readiness commit produced no verdict and the reviewer readiness directory cannot be verified; publication state unknown"\n    V2R_RECOVERY_RESULT="d" # B2: a directory fault is indeterminate, never absence\n    return 1';
    expect(text).toContain(from);
    const copyPath = join(scratch, nm("b2-dir"));
    writeFileSync(copyPath, text.replace(from, from.replace(needle + "\n", "")));
    red("B2-directory", () => { expect(readFileSync(copyPath, "utf8").includes(needle)).toBe(true); });
  });

  pin("B3: staged cleanup validates readiness and staging, not the unrelated commit directory",
    '  if ! ( check_readiness_dir "$V2R_READINESS_DIR" && check_readiness_dir "$V2R_READINESS_STAGING_DIR" ) >/dev/null 2>&1; then',
    '  if ! ( check_readiness_dir "$V2R_READINESS_DIR" && check_readiness_dir "$V2R_READINESS_STAGING_DIR" && check_readiness_dir "$V2R_READINESS_COMMIT_DIR" ) >/dev/null 2>&1; then',
    'V2R_READINESS_STAGING_DIR" ) >/dev/null 2>&1; then');

  pin("B4: an unlink failure is captured, never written raw to stderr",
    '  rm_out="$(rm -f -- "$temp" 2>&1)" ||', '  rm -f -- "$temp" ||',
    'rm_out="$(rm -f -- "$temp" 2>&1)"');

  pin("B5: the early success notification cannot abort before reap and classification",
    '  printf \'%s\\n\' "the reviewer readiness record was published" || true\n  if [[ -n "${V2R_COMMIT_DURABILITY_WARNING:-}" ]]',
    '  printf \'%s\\n\' "the reviewer readiness record was published"\n  if [[ -n "${V2R_COMMIT_DURABILITY_WARNING:-}" ]]',
    '  printf \'%s\\n\' "the reviewer readiness record was published" || true\n  if [[ -n "${V2R_COMMIT_DURABILITY_WARNING:-}" ]]');

  pin("B6: the start-ID slot exists before the first terminal call",
    'unset V2R_WARMUP_START V2R_WARMUP_MANIFEST 2>/dev/null || true\n# B6: define the slot BEFORE the first terminal call',
    'unset V2R_WARMUP_START V2R_WARMUP_MANIFEST 2>/dev/null || true\n# no early slot',
    '# B6: define the slot BEFORE the first terminal call');

  test("B7: PREPARE receives the trusted manifest anchor; the positional argument is named anchor", () => {
    expect(text).toContain('local anchor="${6:-}"'); // the signature name, reported to the owner
    const from = '  "$V2R_MANIFEST_ANCHOR" "$V2R_MANIFEST_SHA256" "$V2R_WARMUP_START" "$V2R_COMMIT_TEMP_PREFIX" \\';
    expect(text).toContain(from);
    const copyPath = join(scratch, nm("b7"));
    writeFileSync(copyPath, text.replace(from, from.replace("V2R_MANIFEST_ANCHOR", "V2R_MANIFEST_PATH")));
    const mutated = readFileSync(copyPath, "utf8");
    red("B7", () => { expect(mutated.includes('"$V2R_MANIFEST_ANCHOR" "$V2R_MANIFEST_SHA256"')).toBe(true); });
  });

  pin("B8: a staged record with extra hard links is refused before the first byte",
    '  const bytes = readBounded(stagingPath, "staged readiness record", true, true);',
    '  const bytes = readBounded(stagingPath, "staged readiness record", true);',
    'readBounded(stagingPath, "staged readiness record", true, true)');

  test("B5b: a closed stdout cannot replace the recovered-publication decided exit", async () => {
    const runtimeBin = Bun.which("bun") ?? "bun";
    const shq = (v: string) => `'${v.split("'").join(`'\\''`)}'`;
    const from = 'v2r_publish_readiness_record "$CONFIG_RUNTIME" v2r_commit_preflight';
    const to = 'v2r_publish_readiness_record "${Q178_COMMIT_WRAPPER:-$CONFIG_RUNTIME}" v2r_commit_preflight';
    expect(text).toContain(from);
    const runtimeDir = join(scratch, nm("b5b-runtime"));
    mkdirSync(runtimeDir, { recursive: true });
    const wrapper = join(runtimeDir, "silent.sh");
    writeFileSync(wrapper, [
      "#!/bin/sh", 'case "$2" in',
      `  *Q178-READINESS-COMMIT*) exec ${shq(runtimeBin)} "$@" >/dev/null 2>&1 ;;`,
      `  *) exec ${shq(runtimeBin)} "$@" ;;`, "esac", "",
    ].join("\n"));
    chmodSync(wrapper, 0o755);
    const make = (label: string, src: string) => {
      // Instrument ONLY the private copy: redirect stdout to /dev/full at the recovered-publication branch, so
      // startup output still works and only the four guarded writes can fail.
      const full = src.replace('      printf \'%s\\n\' "the reviewer readiness record was published"',
        '      exec 1>/dev/full\n      printf \'%s\\n\' "the reviewer readiness record was published"');
      expect(full).not.toBe(src);
      const repo = repoCopyWith(nm(label), full, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8"));
      const digest = sha256(full);
      return { path: repo.launcher, override: (m: any) => { m.launchPolicy.launcherSha256 = digest; return m; } };
    };
    const runIt = async (label: string, made: ReturnType<typeof make>) => {
      const gate = join(scratch, `${nm(label)}-gate`);
      writeFileSync(gate, "open\n");
      const termGate = `${gate}-term`;
      const f = fixture(nm(label), { serveStubMode: "stop-on-term-143", serveStubGate: gate, serveStubTermGate: termGate, manifestOverride: made.override });
      const child = Bun.spawn(["bash", made.path], {
        cwd: f.cwd, stdin: "ignore", stderr: "ignore",
        env: { PATH: `${stubBin}:${process.env.PATH ?? ""}`, HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile, Q178_COMMIT_WRAPPER: wrapper },
      });
      const by = Date.now() + 10000;
      while (!existsSync(`${f.home}/serve-stub.log.term-held`) && Date.now() < by) await Bun.sleep(20);
      writeFileSync(termGate, "release\n");
      while (child.exitCode === null && child.signalCode === null && Date.now() < by) await Bun.sleep(20);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
      for (const pid of readdirSync("/proc").filter((d) => /^[0-9]+$/.test(d))) {
        let cmd = ""; try { cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { continue; }
        if (cmd.includes(join(f.home, "serve-stub.py"))) { try { process.kill(Number(pid), "SIGKILL"); } catch {} }
      }
      return child.exitCode;
    };
    const control = await runIt("b5b-control", make("b5b-control", text.replace(from, to)));
    expect(control).toBe(0); // unmutated: decided exit survives a full stdout
    const successLine = '      printf \'%s\\n\' "the reviewer readiness record was published" || true\n';
    expect(text).toContain(successLine);
    const mutatedSrc = text.replace(from, to).replace(successLine, '      printf \'%s\\n\' "the reviewer readiness record was published"\n');
    expect(mutatedSrc).not.toBe(text.replace(from, to));
    let caught: unknown;
    try { expect(await runIt("b5b-mut", make("b5b-mut", mutatedSrc))).toBe(0); } catch (error) { caught = error; }
    expect(caught, "B5b: the one-factor mutation MUST fail").toBeDefined();
    console.error(`RED B5b: ${(caught as Error).message}`);
  }, 30000);

  test("B5c: a closed stdout pipe cannot replace the decided exit with SIGPIPE", async () => {
    const shq = (v: string) => `'${v.split("'").join(`'\\''`)}'`;
    const runCase = async (label: string, launcherPath: string, digest: string, healthy = true) => {
      const gate = join(scratch, `${nm(label)}-gate`);
      writeFileSync(gate, "open\n");
      const normalGate = `${gate}-normal`;
      const f = fixture(nm(label), {
        serveStubMode: "stay-published", serveStubGate: gate, serveStubNormalGate: normalGate,
        manifestOverride: (m: any) => { m.launchPolicy.launcherSha256 = digest; return m; },
      });
      const fifo = join(f.home, "out.fifo");
      run(["mkfifo", fifo]);
      const reader = Bun.spawn(["bash", "-c", `exec cat ${shq(fifo)} >/dev/null`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const child = Bun.spawn(["bash", "-c", `exec 1>${shq(fifo)}\nexec bash "$1"`, "bash", launcherPath], {
        cwd: f.cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe",
        env: { PATH: `${stubBin}:${process.env.PATH ?? ""}`, HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile },
      });
      const errText = new Response(child.stderr as ReadableStream).text();
      const by = Date.now() + 10000;
      try {
        while (!existsSync(`${f.home}/serve-stub.log.ready`) && Date.now() < by) await Bun.sleep(20);
        expect(existsSync(`${f.home}/serve-stub.log.ready`)).toBe(true); // server really listening; child exists
        // Close the only READ end of the launcher's stdout pipe; later writes get EPIPE/SIGPIPE.
        reader.kill();
        await reader.exited;
        while (!existsSync(`${f.home}/serve-stub.log.published`) && Date.now() < by) await Bun.sleep(20);
        expect(existsSync(`${f.home}/serve-stub.log.published`)).toBe(true); // publication happened before release
        const lock = join(f.home, ".local/state/opencode-sandbox/q178-reviewer-apply.lock");
        const lockProbe = () => run(["bash", "-c", 'exec 9>>"$1" || exit 97; flock -n 9 || exit 98', "bash", lock], { env: {} }).code;
        if (healthy) expect(lockProbe()).toBe(98); // lock still held while the stub is alive
        writeFileSync(normalGate, "release\n");
        const exitBy = Date.now() + 5000;
        while (child.exitCode === null && child.signalCode === null && Date.now() < exitBy) await Bun.sleep(20);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await child.exited; // every process awaited before fixture restore
        const pid = readFileSync(`${f.home}/serve-stub.log.pid`, "utf8").trim();
        expect(pid).toMatch(/^[0-9]+$/);
        // Base bytes: a SIGPIPE death can leave the stub alive (the B5 defect), so reap and lock are asserted only on
        // the fixed launcher; the finally block kills any stub that is left.
        if (healthy) {
          expect(existsSync(`/proc/${pid}`)).toBe(false); // stub reaped
          expect(lockProbe()).toBe(0); // lock free only after the launcher exited
        }
        void errText; // drain stderr so a full pipe cannot block the child
        return child.exitCode;
      } finally {
        writeFileSync(normalGate, "release\n");
        if (reader.exitCode === null && reader.signalCode === null) { try { reader.kill(); } catch {} }
        try { await reader.exited; } catch {}
        await child.exited;
        for (const d of readdirSync("/proc").filter((x) => /^[0-9]+$/.test(x))) {
          let cmd = ""; try { cmd = readFileSync(`/proc/${d}/cmdline`, "utf8"); } catch { continue; }
          if (cmd.includes(join(f.home, "serve-stub.py"))) { try { process.kill(Number(d), "SIGKILL"); } catch {} }
        }
      }
    };
    // Run a private copy: the worktree file mode follows the checkout umask, and the launcher refuses 0775.
    const controlRepo = repoCopyWith(nm("b5c-control"), text, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8"));
    const control = await runCase("b5c-control", controlRepo.launcher, sha256(text));
    expect(control).toBe(0); // accepted COMMIT: decided status survives a closed stdout pipe
    const baseResult = run(["git", "show", "cabeb7a9:scripts/start-secure-opencode-v2-reviewer"], { cwd: ROOT });
    expect(baseResult.code).toBe(0);
    expect(baseResult.out).not.toBe(text);
    const baseRepo = repoCopyWith(nm("b5c-base"), baseResult.out, readFileSync(CONF, "utf8"), readFileSync(PROFILE, "utf8"));
    const base = await runCase("b5c-base", baseRepo.launcher, sha256(baseResult.out), false);
    red("B5c-base", () => { expect(base).toBe(0); }); // base loses the decided status to SIGPIPE
  }, 30000);
});
