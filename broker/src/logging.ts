/**
 * JSONL structured logging (SYSTEM_PROMPT.md §26).
 *
 * Every broker operation logs: timestamp, sessionID, agent, projectID,
 * workerID, operation, result, duration, resource usage.
 *
 * NEVER logged: OAuth tokens, API keys, credential-shaped env vars, secret
 * file contents, or argv VALUES. Exec payloads are represented by their
 * argument COUNT only.
 */
import { createWriteStream, type WriteStream } from "node:fs";

export interface LogEntry {
  ts: string;
  sessionID?: string;
  agent?: string;
  projectID?: string;
  workerID?: string;
  operation: string;
  result: string;
  action?: string;
  durationMs?: number;
  resources?: { cpu?: number; memBytes?: number };
  error?: string;
  detail?: string;
  argsCount?: number;
}

const SECRET_VALUE_RE =
  /(token|secret|password|credential|api[_-]?key|authorization)(\s*)([=:])(\s*)(["']?)(?:(?:bearer|basic|token)\s+)?[^\s"'&]+(\5)?/gi;

/**
 * A bearer value without an assignment (a shell snippet or a tool answer). The
 * scheme word and its spacing are re-emitted, the token is replaced: feeding the
 * result back through `redact` leaves it unchanged.
 */
const LONE_BEARER_RE = /(\bBearer)(\s+)[^\s"']+/gi;

/**
 * Redact inline secret assignments from any free text we do log. Key, spacing,
 * separator and the optional opening quote come from their own capture groups,
 * so a value that contains `=` can never keep part of a colon assignment. An
 * optional auth scheme is consumed with the value, so `authorization: Bearer
 * xyz` leaves no token. This is the SHARED redactor: the orca answer path leaks
 * identically, and one rule cannot drift into a second implementation.
 */
export function redact(text: string): string {
  const assigned = text.replace(
    SECRET_VALUE_RE,
    (_match: string, key: string, ws1: string, sep: string, ws2: string, quote: string): string =>
      `${key}${ws1}${sep}${ws2}${quote}REDACTED${quote}`,
  );
  return assigned.replace(
    LONE_BEARER_RE,
    (_match: string, word: string, ws: string): string => `${word}${ws}REDACTED`,
  );
}

/**
 * A secret key with a quoted value: `"apiKey": "a b"`, `password='a b'`. `redact` does not see a
 * quoted key, and it stops at the first space of a value. No end quote: the rest of the line goes.
 */
const QUOTED_SECRET_RE = /((?:token|secret|password|credential|api[_-]?key|authorization)["']?\s*[=:]\s*)(["'])(?:\\.|(?!\2)[^\\\n])*(\2|\\?(?=\n|$))/gi;
/** The same inside a JSON string, where each quote has one or more backslashes. */
const ESCAPED_QUOTED_SECRET_RE = /((?:token|secret|password|credential|api[_-]?key|authorization)(?:\\*["'])?\s*[=:]\s*)(\\+["'])[^\n]*?((?<!\\)\2|(?=\n|$))/gi;

/** Redact program output that a tool returns to a model: `redact` plus complete quoted values. */
export function redactOutput(text: string): string {
  return redact(text.replace(ESCAPED_QUOTED_SECRET_RE, "$1$2REDACTED$3").replace(QUOTED_SECRET_RE, "$1$2REDACTED$3"));
}

export class Logger {
  private static readonly stdoutLoggers = new Set<Logger>();
  private static readonly handleStdoutError = (): void => {
    for (const logger of Logger.stdoutLoggers) logger.handleStdoutError();
  };

  private readonly file: string | undefined;
  private readonly stream: WriteStream;
  private readonly toConsole: boolean;
  // Reopening a dead sink requires a broker restart; no retry path is implemented.
  private streamDead = false;
  private stdoutDead = false;
  private fallbackWritten = false;
  private droppedLogLineCount = 0;
  private droppedReaperTelemetryEventsCount = 0;
  private readonly handleStreamError = (): void => {
    if (this.streamDead) return;
    this.streamDead = true;
    this.markDropped();
  };
  private readonly handleStdoutError = (): void => {
    if (this.stdoutDead) return;
    this.stdoutDead = true;
    this.markDropped();
  };

  constructor(opts: { file?: string; toConsole?: boolean } = {}) {
    this.file = opts.file;
    this.toConsole = opts.toConsole ?? true;
    this.stream = this.file ? createWriteStream(this.file, { flags: "a", mode: 0o600 }) : null as unknown as WriteStream;
    if (this.stream) this.stream.on("error", this.handleStreamError);
    if (this.toConsole) {
      Logger.stdoutLoggers.add(this);
      if (Logger.stdoutLoggers.size === 1) process.stdout.on("error", Logger.handleStdoutError);
    }
  }

  get droppedLogLines(): number {
    return this.droppedLogLineCount;
  }

  get droppedReaperTelemetryEvents(): number {
    return this.droppedReaperTelemetryEventsCount;
  }

  noteReaperTelemetryDrop(): void {
    this.droppedReaperTelemetryEventsCount += 1;
  }

  log(entry: Omit<LogEntry, "ts">): void {
    let dropped = false;
    const markLineDropped = (): void => {
      if (dropped) return;
      dropped = true;
      try {
        this.markDropped();
      } catch {
        // A failure in telemetry accounting must not escape Logger.log.
      }
    };

    try {
      const line = JSON.stringify({
        ...entry,
        error: entry.error ? redact(entry.error) : undefined,
        ts: new Date().toISOString(),
      });

      if (this.stream) {
        if (this.streamDead) markLineDropped();
        else {
          try {
            this.stream.write(`${line}\n`);
          } catch {
            this.streamDead = true;
            markLineDropped();
          }
        }
      }

      if (this.toConsole) {
        if (this.stdoutDead) markLineDropped();
        else {
          try {
            process.stdout.write(`${line}\n`);
          } catch {
            this.stdoutDead = true;
            markLineDropped();
          }
        }
      }
    } catch {
      markLineDropped();
    }
  }

  private markDropped(): void {
    this.droppedLogLineCount += 1;
    this.writeFallback();
  }

  private writeFallback(): void {
    if (this.fallbackWritten) return;
    this.fallbackWritten = true;
    try {
      const encode = (value: string): string => {
        try {
          return JSON.stringify(redact(value)) ?? '"[unavailable]"';
        } catch {
          return '"[unavailable]"';
        }
      };
      const record = `{${`"event":${encode("logger_sink_failure")}`},${`"error":${encode("logging sink failed")}`}}`;
      process.stderr.write(`${record}\n`);
    } catch {
      // The emergency path must never throw or recurse into logging.
    }
  }

  close(): void {
    if (this.toConsole) {
      Logger.stdoutLoggers.delete(this);
      if (Logger.stdoutLoggers.size === 0) process.stdout.off("error", Logger.handleStdoutError);
    }
    if (this.stream) {
      this.stream.once("close", () => this.stream.off("error", this.handleStreamError));
      this.stream.end();
    }
  }
}

export function durationMs(start: bigint): number {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

export function startTimer(): bigint {
  return process.hrtime.bigint();
}
