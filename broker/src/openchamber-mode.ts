/**
 * OpenChamber answers permission requests itself for a session in its "auto" mode, and lets a classifier answer in its
 * "safety" mode. It ignores the `required` mark of the owner consent request, and the plugin cannot distinguish such an
 * answer from the owner. The broker therefore refuses the owner consent path while OpenChamber can answer for the session.
 *
 * The file is `settings.json` of OpenChamber 2.x: `permissionAutoAccept.sessions[<session>]` is a mode (or a boolean from
 * an old version) and `permissionDefaultMode` is the mode that a new session gets. A subagent session takes the mode of its
 * parent, which this file does not show: the V2 adapter refuses the owner consent request there.
 */
import { readFileSync } from "node:fs";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const UNREADABLE = "the OpenChamber permission mode of this session cannot be read";
const CHANGE_MODE = 'the owner must set this session to the "ask" permission mode in OpenChamber, then start the review again';

/** The reason to refuse, or undefined if only the owner can answer. No settings file: OpenChamber is not in use. */
export function openChamberAnswersFor(settingsPath: string, sessionID: string): string | undefined {
  if (settingsPath === "") return undefined;
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return UNREADABLE;
  }
  if (!isRecord(settings)) return UNREADABLE;
  const policy = settings.permissionAutoAccept ?? {};
  if (!isRecord(policy)) return UNREADABLE;
  const sessions = policy.sessions ?? {};
  if (!isRecord(sessions)) return UNREADABLE;
  const own = Object.hasOwn(sessions, sessionID) ? sessions[sessionID] : undefined;
  if (own === "ask" || own === false) return undefined;
  if (own !== undefined && own !== null) {
    return `OpenChamber can answer the owner consent request for this session (permission mode "${own === true ? "auto" : String(own).slice(0, 32)}"); ${CHANGE_MODE}`;
  }
  const byDefault = settings.permissionDefaultMode;
  if (byDefault === undefined || byDefault === null || byDefault === "ask") return undefined;
  return `OpenChamber can answer the owner consent request for this session (default permission mode "${String(byDefault).slice(0, 32)}"); ${CHANGE_MODE}`;
}
