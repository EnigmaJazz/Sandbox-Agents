import { GUEST_QUIESCE_SCRIPT } from "../../src/msb.ts";
import { UNEXPORTED_FINGERPRINT_SCRIPT, UNEXPORTED_INDEX_SCRIPT, UNEXPORTED_REMAINING_SCRIPT } from "../../src/service.ts";

/**
 * The answer of an emulated VM to the commands around a guest stop: stop every process, count the rest, and
 * fingerprint /work (here always the same, so a test of a late write must answer that one itself).
 * An adapter that runs guest commands on the host MUST return this answer first: on the host, the stop command
 * would address every process of the user. Undefined: the command is a different one.
 */
export function guestProcessReply(argv: readonly string[]) {
  const reply = (stdout: string) => ({ status: 0, stdout, stderr: "", timedOut: false });
  if (argv.some((arg) => arg === GUEST_QUIESCE_SCRIPT || arg.includes("kill -KILL -1"))) return reply("");
  if (argv.includes(UNEXPORTED_REMAINING_SCRIPT)) return reply("remaining 0\n");
  if (argv.includes(UNEXPORTED_FINGERPRINT_SCRIPT)) return reply(`meta ${"0".repeat(64)}\ncontent ${"0".repeat(64)}\nfiles 0\n`);
  if (argv.includes(UNEXPORTED_INDEX_SCRIPT)) return reply(`${"0".repeat(64)}  -\n`);
  return undefined;
}
