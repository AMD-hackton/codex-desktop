import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { store } from "../store/appStore";
import type { UiItem } from "../store/appStore";
import { ThreadItemView } from "./items/registry";
import { ActivityGroup } from "./transcript/ActivityGroup";
import { MessageActions } from "./message/MessageActions";
import { CodexMark } from "./icons";

/**
 * Item kinds that belong to the collapsed "Worked for …" block: the tools,
 * reasoning and progress the agent used before it produced an answer.
 */
const ACTIVITY_TYPES = new Set([
  "reasoning",
  "plan",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "subAgentActivity",
  "webSearch",
  "imageView",
  "imageGeneration",
  "sleep",
  "hookPrompt",
  "functionCallOutput",
]);

type Segment =
  | { kind: "item"; key: string; item: UiItem }
  | {
      kind: "activity";
      key: string;
      turnId: string | null;
      items: UiItem[];
    };

/**
 * Turns the flat item stream into the transcript's visual rhythm: messages
 * stand alone, while a run of tool/reasoning items is folded into one
 * activity group per contiguous run.
 */
function segmentItems(items: UiItem[]): Segment[] {
  const segments: Segment[] = [];
  let run: UiItem[] = [];
  let runTurn: string | null = null;

  const flush = () => {
    if (run.length === 0) return;
    segments.push({
      kind: "activity",
      key: `activity:${run[0].id}`,
      turnId: runTurn,
      items: run,
    });
    run = [];
    runTurn = null;
  };

  for (const item of items) {
    // Reasoning/plan rows render nothing when they carry no text, so they must
    // not open a group of their own.
    const empty =
      (item.type === "reasoning" && !item.reasoningText.trim()) ||
      (item.type === "plan" && !item.planText.trim());
    if (ACTIVITY_TYPES.has(item.type) && !empty) {
      if (run.length > 0 && runTurn !== item.turnId) flush();
      if (run.length === 0) runTurn = item.turnId;
      run.push(item);
      continue;
    }
    flush();
    if (!empty) segments.push({ kind: "item", key: item.id, item });
  }
  flush();
  return segments;
}

/**
 * The duration belongs to the last activity group of a turn; earlier groups
 * would otherwise repeat the whole turn's elapsed time verbatim.
 */
function lastActivityKeys(segments: Segment[]): Set<string> {
  const last = new Map<string, string>();
  for (const segment of segments) {
    if (segment.kind !== "activity") continue;
    last.set(segment.turnId ?? "none", segment.key);
  }
  return new Set(last.values());
}

/** The last agent message of a turn is the one that carries message actions. */
function lastAgentMessageIds(items: UiItem[]): Set<string> {
  const lastByTurn = new Map<string, UiItem>();
  for (const item of items) {
    if (item.type !== "agentMessage" || !item.agentText.trim()) continue;
    lastByTurn.set(item.turnId ?? "none", item);
  }
  return new Set([...lastByTurn.values()].map((item) => item.id));
}

export function Transcript({
  workspaceName = null,
}: {
  workspaceName?: string | null;
} = {}) {
  // The revision changes on every streamed chunk, so the layout effect below
  // follows text appended to an existing item, not just new items.
  const revision = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const containerRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const segments = useMemo(() => segmentItems(store.items), [revision]);
  const activityTails = useMemo(() => lastActivityKeys(segments), [segments]);
  const actionTargets = useMemo(() => lastAgentMessageIds(store.items), [revision]);

  // Switching threads must jump to the newest message even if the user had
  // scrolled up in the previous one.
  const previousThread = useRef(store.threadId);
  if (previousThread.current !== store.threadId) {
    previousThread.current = store.threadId;
    stickToBottom.current = true;
  }

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [revision]);

  const running = store.turnStatus === "inProgress";
  const isEmpty = store.items.length === 0 && store.connection === "ready";
  const projectLabel = workspaceName?.trim() || null;

  // The "Worked for …" header counts up while a turn is in flight, but streamed
  // deltas can pause for seconds; a 1s tick keeps the label honest without
  // making the store emit for a purely visual concern.
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => tick((value) => value + 1), 1000);
    return () => window.clearInterval(id);
  }, [running]);

  return (
    <div
      className="transcript-scroll"
      ref={containerRef}
      onScroll={(event) => {
        const el = event.currentTarget;
        stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      <div className={isEmpty ? "transcript transcript--empty" : "transcript"}>
        {isEmpty && (
          <div className="transcript-empty">
            <div className="transcript-empty__mark" aria-hidden="true">
              <CodexMark size={48} />
            </div>
            <h2 className="transcript-empty__heading">
              {projectLabel ? (
                <>
                  What should we work on in{" "}
                  <span className="transcript-empty__project">{projectLabel}</span>?
                </>
              ) : (
                "What should we work on?"
              )}
            </h2>
          </div>
        )}

        {segments.map((segment) => {
          if (segment.kind === "activity") {
            const isTail = activityTails.has(segment.key);
            const duration =
              isTail && segment.turnId !== null
                ? store.turnDurations[segment.turnId]
                : undefined;
            const live =
              isTail &&
              running &&
              segment.turnId !== null &&
              segment.turnId === store.activeTurnId &&
              store.turnStartedAt !== null
                ? Math.max(0, Date.now() - store.turnStartedAt)
                : null;
            return (
              <ActivityGroup
                key={segment.key}
                items={segment.items}
                durationMs={live ?? duration ?? null}
                running={live !== null}
              />
            );
          }

          const { item } = segment;
          // Delta-first items always have a synthetic payload, but never let an
          // unexpected shape take the whole transcript down.
          if (!item.raw || typeof item.raw.type !== "string") return null;
          const isLastAgentMessage = actionTargets.has(item.id);
          return (
            <div className="transcript-entry" key={segment.key} data-item-type={item.type}>
              <ThreadItemView
                item={item.raw}
                streaming={!item.completed && store.turnStatus === "inProgress"}
              />
              {isLastAgentMessage && !running ? (
                <MessageActions text={item.agentText} />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
