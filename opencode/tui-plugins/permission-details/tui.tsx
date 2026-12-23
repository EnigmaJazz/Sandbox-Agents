/**
 * TUI plugin for OpenCode V2: shows the metadata of a pending approval directly above the permission prompt.
 *
 * It runs in the TUI client, not in the sandboxed server. The owner enables it with the absolute path of this folder in
 * `plugins` of ~/.config/opencode/cli.json. It only displays: it never answers a request.
 */
import { Plugin } from "@opencode/plugin/tui";
import { useTerminalDimensions } from "@opentui/solid";
import { createMemo, createSignal, ErrorBoundary, For, Show } from "solid-js";
import { detailRows, rowBudget, trackRequest, type PendingRequest } from "./details.ts";

function Details(props: { context: any; sessionID: string }) {
  const session = props.context.data.session;
  const theme = props.context.theme;
  const terminal = useTerminalDimensions();
  const [measured, setMeasured] = createSignal(0);
  // The same order as the prompt: this session, then its subagents. A subagent view has only its own requests.
  const pending = createMemo<PendingRequest[]>(() => {
    const children = session.get(props.sessionID)?.parentID
      ? []
      : session.family(props.sessionID).filter((id: string) => id !== props.sessionID);
    return [props.sessionID, ...children].flatMap((id) => session.permission.list(id) ?? []);
  });
  const request = createMemo<PendingRequest | undefined>((previous) => trackRequest(pending(), previous?.id));
  const rows = createMemo(() => {
    const current = request();
    const width = measured() || Math.min(80, terminal().width - 4);
    return current && detailRows(current, Math.max(16, width), rowBudget(terminal().height));
  });
  return (
    <box flexDirection="column" flexShrink={0} ref={(box: any) => box.on("resize", () => setMeasured(box.width))}>
      <Show when={rows()}>
        <text fg={theme.text.feedback.warning.base}>Approval details: {request()?.action}</text>
        <For each={rows()}>
          {(row) => (
            <box flexDirection="row" height={1}>
              <Show when={row.label}><text flexShrink={0} fg={theme.text.muted}>{row.label}</text></Show>
              <text wrapMode="none" fg={theme.text.base}>{row.text}</text>
            </box>
          )}
        </For>
      </Show>
    </box>
  );
}

export default Plugin.define({
  id: "sandbox.permission-details",
  setup(context: any) {
    context.ui.slot({
      append: "session.composer.top",
      render: (input: { sessionID: string }) => (
        <ErrorBoundary fallback={<text fg={context.theme.text.feedback.error.base}>Approval details are not available.</text>}>
          <Details context={context} sessionID={input.sessionID} />
        </ErrorBoundary>
      ),
    });
  },
});
