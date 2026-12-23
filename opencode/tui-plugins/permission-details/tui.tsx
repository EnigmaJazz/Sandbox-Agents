/**
 * TUI plugin for OpenCode V2: shows the metadata of a pending approval directly above the permission prompt.
 *
 * It runs in the TUI client, not in the sandboxed server. The owner enables it with the absolute path of this folder in
 * `plugins` of ~/.config/opencode/cli.json. It only displays: it never answers a request.
 */
import { Plugin } from "@opencode/plugin/tui";
import { useTerminalDimensions } from "@opentui/solid";
import { createMemo, createSignal, ErrorBoundary, For, Show } from "solid-js";
import { clean, detailRows, rowBudget, shownRequests, type PendingRequest } from "./details.ts";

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
  const shown = createMemo<ReturnType<typeof shownRequests>>(
    (previous) => shownRequests(pending(), previous.ids),
    { requests: [], ids: { prompt: undefined, auto: undefined } },
  );
  const panels = createMemo(() => {
    const width = Math.max(16, measured() || Math.min(80, terminal().width - 4));
    const { requests } = shown();
    return requests.flatMap((request) => {
      const rows = detailRows(request, width, rowBudget(terminal().height, requests.length));
      return rows ? [{ action: clean(request.action), rows }] : [];
    });
  });
  return (
    <box flexDirection="column" flexShrink={0} ref={(box: any) => box.on("resize", () => setMeasured(box.width))}>
      <For each={panels()}>
        {(panel) => (
          <>
            <text wrapMode="none" fg={theme.text.feedback.warning.base}>Approval details: {panel.action}</text>
            <For each={panel.rows}>
              {(row) => (
                <box flexDirection="row" height={1}>
                  <Show when={row.label}><text flexShrink={0} fg={theme.text.muted}>{row.label}</text></Show>
                  <text wrapMode="none" fg={theme.text.base}>{row.text}</text>
                </box>
              )}
            </For>
          </>
        )}
      </For>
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
