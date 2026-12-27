import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { zipSync } from "fflate";

import {
  computeWindowSizeForSegment,
  countSubstringOccurrences,
  extractItemSearchText,
  findTranscriptMatches,
  type SearchableTranscriptSegment,
} from "../src/components/transcript/transcriptSearch";
import { shouldShowPendingActivity } from "../src/components/transcript/pendingActivity";
import {
  formatApprovalNotification,
  formatTurnCompletedNotification,
  sendDesktopNotification,
} from "../src/lib/api/notifications";
import {
  DEFAULT_APPEARANCE,
  getAppearance,
  resetAppearance,
  updateAppearance,
} from "../src/lib/appearance";
import {
  formatPythonRuntimeSummary,
  type PythonRuntimeStatus,
} from "../src/lib/api/pythonRuntime";
import {
  WORK_MODE_DEVELOPER_INSTRUCTIONS,
  buildRetryCollaborationMode,
} from "../src/lib/app/workMode";
import {
  isSameOrSubpath,
  outputsOf,
  rebaseFilePath,
  sourcesOf,
} from "../src/lib/app/appHelpers";
import {
  clearStoppedTurnsForThread,
  firstLine,
  stopKey,
  threadOptionLabel,
} from "../src/components/preview/sideChatHelpers";
import { sameWorkspace, workspaceKey } from "../src/lib/workspaces";
import { classifyPreviewFile } from "../src/lib/preview/fileTypes";
import { parseUnifiedDiff } from "../src/lib/preview/diffParser";
import { parseDocx } from "../src/lib/preview/docxParser";
import { parseXlsx } from "../src/lib/preview/xlsxParser";
import { parsePptx } from "../src/lib/preview/pptxParser";
import {
  TURN_QUEUE_STORAGE_KEY,
  loadTurnQueue,
  saveTurnQueue,
  shiftQueuedForThread,
  type QueuedTurnMessage,
} from "../src/lib/turnQueue";
import {
  loadScheduledTasks,
  persistScheduledTasksToConfig,
  syncScheduledTasksFromConfig,
} from "../src/lib/scheduledTasks";
import { formatDurationAlways } from "../src/lib/format/duration";
import type { Thread } from "../src/lib/protocol/v2/Thread";
import type { UiItem } from "../src/store/appStore";

function saveGlobalDescriptor(key: PropertyKey): PropertyDescriptor | undefined {
  return Object.getOwnPropertyDescriptor(globalThis, key);
}

function restoreGlobalDescriptor(
  key: PropertyKey,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor === undefined) {
    Reflect.deleteProperty(globalThis, key);
  } else {
    Object.defineProperty(globalThis, key, descriptor);
  }
}

function setGlobalValue(key: PropertyKey, value: unknown): void {
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
}

function makeUiItem(overrides: Partial<UiItem> & Pick<UiItem, "id" | "type">): UiItem {
  return {
    raw: { id: overrides.id, type: overrides.type },
    agentText: "",
    reasoningText: "",
    outputText: "",
    planText: "",
    completed: true,
    turnId: "turn-1",
    ...overrides,
  };
}

function makePythonRuntimeStatus(
  overrides: Partial<PythonRuntimeStatus> = {},
): PythonRuntimeStatus {
  return {
    ready: false,
    state: "unavailable",
    uvBin: null,
    uvVersion: null,
    uvBundled: false,
    pythonBin: null,
    pythonVersion: null,
    pythonBundled: false,
    venvDir: null,
    docPackagesReady: false,
    docPackages: [],
    message: null,
    ...overrides,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thr-1",
    sessionId: "sess-1",
    forkedFromId: null,
    parentThreadId: null,
    preview: "",
    ephemeral: false,
    modelProvider: "openai",
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    recencyAt: null,
    status: { type: "idle" },
    path: null,
    cwd: "/workspace",
    cliVersion: "0.0.0",
    source: "appServer",
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// transcriptSearch.ts
// ---------------------------------------------------------------------------

test("transcriptSearch matches user, agent, activity, collabAgentToolCall, subAgentActivity, commandExecution, and fileChange fields", () => {
  const userItem = makeUiItem({
    id: "u1",
    type: "userMessage",
    raw: {
      id: "u1",
      type: "userMessage",
      content: [{ type: "text", text: "Check AlphaWidget in [a-z](foo)+" }],
    },
  });
  const agentItem = makeUiItem({
    id: "a1",
    type: "agentMessage",
    agentText: "Found alphawidget usage and [a-z](foo)+ pattern.",
    raw: { id: "a1", type: "agentMessage", text: "short" },
  });
  const cmdItem = makeUiItem({
    id: "c1",
    type: "commandExecution",
    outputText: "longer outputToken from stream",
    raw: {
      id: "c1",
      type: "commandExecution",
      command: ["pnpm", "test"],
      cwd: "/repo/desktop-tauri",
      aggregatedOutput: "short",
    },
  });
  const fileChangeItem = makeUiItem({
    id: "f1",
    type: "fileChange",
    raw: {
      id: "f1",
      type: "fileChange",
      changes: [
        {
          path: "src/old.ts",
          kind: { type: "update", move_path: "src/renamedTarget.ts" },
          diff: "+export const diffNeedle = true;",
        },
      ],
    },
  });
  const collabItem = makeUiItem({
    id: "co1",
    type: "collabAgentToolCall",
    raw: {
      id: "co1",
      type: "collabAgentToolCall",
      tool: "spawnAgent",
      receiverThreadIds: ["child-thread-9"],
      prompt: "Audit search indexing",
      model: "gpt-5.3-codex",
      agentsStates: {
        a: { status: "completed", message: "collabStateSummary" },
      },
    },
  });
  const subAgentItem = makeUiItem({
    id: "sa1",
    type: "subAgentActivity",
    raw: {
      id: "sa1",
      type: "subAgentActivity",
      kind: "subAgentCompleted",
      agentThreadId: "worker-thr-42",
      agentPath: "/root/reviewer",
    },
  });

  const segments: SearchableTranscriptSegment[] = [
    { kind: "item", key: "seg-u", item: userItem },
    { kind: "item", key: "seg-a", item: agentItem },
    {
      kind: "activity",
      key: "seg-act",
      turnId: "turn-1",
      items: [cmdItem, fileChangeItem, collabItem, subAgentItem],
    },
  ];

  // Case-insensitive vs case-sensitive.
  assert.deepEqual(findTranscriptMatches(segments, "AlphaWidget"), {
    matches: [
      { segmentIndex: 0, segmentKey: "seg-u", matchCount: 1 },
      { segmentIndex: 1, segmentKey: "seg-a", matchCount: 1 },
    ],
    totalOccurrences: 2,
  });
  assert.deepEqual(
    findTranscriptMatches(segments, "AlphaWidget", { caseSensitive: true }),
    {
      matches: [{ segmentIndex: 0, segmentKey: "seg-u", matchCount: 1 }],
      totalOccurrences: 1,
    },
  );

  // Regex metacharacters must be searched literally.
  assert.deepEqual(findTranscriptMatches(segments, "[a-z](foo)+"), {
    matches: [
      { segmentIndex: 0, segmentKey: "seg-u", matchCount: 1 },
      { segmentIndex: 1, segmentKey: "seg-a", matchCount: 1 },
    ],
    totalOccurrences: 2,
  });
  assert.equal(countSubstringOccurrences("bfoo", "[a-z](foo)+"), 0);

  // Activity item field coverage.
  assert.equal(findTranscriptMatches(segments, "/repo/desktop-tauri").totalOccurrences, 1);
  assert.equal(findTranscriptMatches(segments, "outputToken").totalOccurrences, 1);
  assert.equal(findTranscriptMatches(segments, "src/renamedTarget.ts").totalOccurrences, 1);
  assert.equal(findTranscriptMatches(segments, "diffNeedle").totalOccurrences, 1);
  assert.equal(findTranscriptMatches(segments, "spawnAgent").totalOccurrences, 1);
  assert.equal(findTranscriptMatches(segments, "collabStateSummary").totalOccurrences, 1);
  assert.equal(findTranscriptMatches(segments, "subAgentCompleted").totalOccurrences, 1);
  assert.equal(findTranscriptMatches(segments, "worker-thr-42").totalOccurrences, 1);
  assert.equal(findTranscriptMatches(segments, "/root/reviewer").totalOccurrences, 1);

  // Verify subAgentActivity extracted text includes kind, agentThreadId, and agentPath.
  assert.equal(
    extractItemSearchText(subAgentItem),
    "subAgentCompleted\nworker-thr-42\n/root/reviewer",
  );

  // Zero matches and whitespace query.
  assert.deepEqual(findTranscriptMatches(segments, "does-not-exist"), {
    matches: [],
    totalOccurrences: 0,
  });
  assert.deepEqual(findTranscriptMatches(segments, "   "), {
    matches: [],
    totalOccurrences: 0,
  });
});

test("computeWindowSizeForSegment handles padding, bounds, All-messages sentinel, and empty transcripts", () => {
  assert.equal(computeWindowSizeForSegment(100, 10, 40, 4), 94);
  assert.equal(computeWindowSizeForSegment(100, 95, 40, 4), 40);
  assert.equal(computeWindowSizeForSegment(100, 0, 40, 10), 100);
  // windowLimit === 0 sentinel means "All messages" (unwindowed).
  assert.equal(computeWindowSizeForSegment(100, 5, 0, 4), 0);
  // Empty / negative totalSegments returns 0.
  assert.equal(computeWindowSizeForSegment(0, 0, 40, 4), 0);
  assert.equal(computeWindowSizeForSegment(-5, 0, 40, 4), 0);
});

// ---------------------------------------------------------------------------
// notifications.ts
// ---------------------------------------------------------------------------

test("formatTurnCompletedNotification and formatApprovalNotification sanitize multiline, control, and bidi chars", () => {
  const completed = formatTurnCompletedNotification({
    status: "completed",
    threadTitle: "Quarterly\n\tReport\u001b[31m\u202e",
    summary: "Generated\r\nPDF\u007f output\u2066",
  });
  assert.deepEqual(completed, {
    title: "Task finished",
    body: "Quarterly Report[31m — Generated PDF output",
    tag: "codex-turn-completed",
  });

  const failed = formatTurnCompletedNotification({
    status: " failed ",
    threadTitle: "Data import",
    summary: "   \n  ",
  });
  assert.deepEqual(failed, {
    title: "Task failed",
    body: "Data import encountered an error.",
    tag: "codex-turn-failed",
  });

  const bareFailed = formatTurnCompletedNotification({ status: "failed" });
  assert.deepEqual(bareFailed, {
    title: "Task failed",
    body: "A Codex task failed.",
    tag: "codex-turn-failed",
  });

  const approval = formatApprovalNotification({
    method: "item/commandExecution/requestApproval",
    detail: "rm -rf\nbuild\u202e",
  });
  assert.deepEqual(approval, {
    title: "Approval needed",
    body: "Command execution requires approval: rm -rf build",
    tag: "codex-approval-item-commandExecution-requestApproval",
  });

  const unknownApproval = formatApprovalNotification({ method: "custom/method" });
  assert.deepEqual(unknownApproval, {
    title: "Approval needed",
    body: "Action requires your approval.",
    tag: "codex-approval-custom-method",
  });
});

test("sendDesktopNotification respects appearance toggle, window focus, and web Notification fallback guards", async () => {
  const prevWindow = saveGlobalDescriptor("window");
  const prevDocument = saveGlobalDescriptor("document");
  const prevNotification = saveGlobalDescriptor("Notification");
  const prevLocalStorage = saveGlobalDescriptor("localStorage");

  const storageMap = new Map<string, string>();
  const mockLocalStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    clear: () => {
      storageMap.clear();
    },
  };

  const created: Array<{ title: string; options?: NotificationOptions }> = [];
  class MockNotification {
    static permission: NotificationPermission = "granted";
    constructor(title: string, options?: NotificationOptions) {
      created.push({ title, options });
    }
  }

  let focused = true;
  let visibilityState: DocumentVisibilityState = "visible";

  setGlobalValue("localStorage", mockLocalStorage);
  setGlobalValue("window", { localStorage: mockLocalStorage });
  setGlobalValue("document", {
    get visibilityState() {
      return visibilityState;
    },
    hasFocus: () => focused,
    documentElement: {
      setAttribute: () => {},
      getAttribute: () => null,
    },
  });
  setGlobalValue("Notification", MockNotification);

  try {
    // 1. Disabled via appearance setting.
    updateAppearance({ desktopNotifications: false }, { persistRemote: false, localOverride: false });
    const disabledRes = await sendDesktopNotification({ title: "Hi", body: "Done" });
    assert.deepEqual(disabledRes, {
      delivered: false,
      skippedReason: "disabled",
      backend: "none",
    });
    assert.equal(created.length, 0);

    // 2. Enabled but window is visible and focused.
    updateAppearance({ desktopNotifications: true }, { persistRemote: false, localOverride: false });
    focused = true;
    visibilityState = "visible";
    const focusedRes = await sendDesktopNotification({ title: "Hi", body: "Done" });
    assert.deepEqual(focusedRes, {
      delivered: false,
      skippedReason: "window_focused",
      backend: "none",
    });
    assert.equal(created.length, 0);

    // 3. Unfocused -> web Notification fallback strips control/bidi chars.
    focused = false;
    const deliveredRes = await sendDesktopNotification({
      title: "Done\u0007\u202e",
      body: "Line 1\nLine 2\u007f\u2066",
      tag: "tag\u202e-1",
    });
    assert.deepEqual(deliveredRes, {
      delivered: true,
      skippedReason: null,
      backend: "web",
    });
    assert.deepEqual(created[0], {
      title: "Done",
      options: { body: "Line 1 Line 2", tag: "tag-1" },
    });

    // 4. Empty title + body after sanitization is skipped.
    const emptyRes = await sendDesktopNotification({
      title: "  \u0007\u202e ",
      body: "\n\t\u007f",
    });
    assert.deepEqual(emptyRes, {
      delivered: false,
      skippedReason: "empty",
      backend: "none",
    });
    assert.equal(created.length, 1);

    // 5. Missing title uses default title when body is present.
    const defaultTitleRes = await sendDesktopNotification({
      title: "   ",
      body: "Finished compiling",
    });
    assert.deepEqual(defaultTitleRes, {
      delivered: true,
      skippedReason: null,
      backend: "web",
    });
    assert.deepEqual(created[1], {
      title: "Codex Desktop",
      options: { body: "Finished compiling", tag: undefined },
    });
  } finally {
    resetAppearance({ persistRemote: false });
    restoreGlobalDescriptor("window", prevWindow);
    restoreGlobalDescriptor("document", prevDocument);
    restoreGlobalDescriptor("Notification", prevNotification);
    restoreGlobalDescriptor("localStorage", prevLocalStorage);
  }
});

// ---------------------------------------------------------------------------
// appearance.ts (desktopNotifications)
// ---------------------------------------------------------------------------

test("appearance desktopNotifications defaults to true, toggles, sanitizes invalid values, and resets", () => {
  const prevWindow = saveGlobalDescriptor("window");
  const prevDocument = saveGlobalDescriptor("document");
  const prevLocalStorage = saveGlobalDescriptor("localStorage");
  const storageMap = new Map<string, string>();
  const mockLocalStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
  };
  setGlobalValue("localStorage", mockLocalStorage);
  setGlobalValue("window", { localStorage: mockLocalStorage });
  setGlobalValue("document", {
    documentElement: {
      setAttribute: () => {},
      getAttribute: () => null,
    },
  });

  try {
    assert.equal(DEFAULT_APPEARANCE.desktopNotifications, true);
    resetAppearance({ persistRemote: false });
    assert.equal(getAppearance().desktopNotifications, true);

    const invalidWhileTrue = updateAppearance(
      { desktopNotifications: "yes" as unknown as boolean },
      { persistRemote: false, localOverride: false },
    );
    assert.equal(invalidWhileTrue.desktopNotifications, true);

    const toggledOff = updateAppearance(
      { desktopNotifications: false },
      { persistRemote: false, localOverride: false },
    );
    assert.equal(toggledOff.desktopNotifications, false);

    const invalidWhileFalse = updateAppearance(
      { desktopNotifications: 1 as unknown as boolean },
      { persistRemote: false, localOverride: false },
    );
    assert.equal(invalidWhileFalse.desktopNotifications, false);

    const reset = resetAppearance({ persistRemote: false });
    assert.equal(reset.desktopNotifications, true);
  } finally {
    resetAppearance({ persistRemote: false });
    restoreGlobalDescriptor("window", prevWindow);
    restoreGlobalDescriptor("document", prevDocument);
    restoreGlobalDescriptor("localStorage", prevLocalStorage);
  }
});

// ---------------------------------------------------------------------------
// pythonRuntime.ts (wheelhouseBundled)
// ---------------------------------------------------------------------------

test("formatPythonRuntimeSummary distinguishes offline bundled wheelhouse from standard ready state", () => {
  const baseReady = {
    ready: true,
    state: "ready" as const,
    uvBin: "/mock/uv",
    uvVersion: "0.14.0",
    pythonBin: "/mock/python3",
    pythonVersion: "3.12.16",
    docPackagesReady: true,
    docPackages: ["reportlab", "matplotlib"],
  };

  assert.equal(
    formatPythonRuntimeSummary(makePythonRuntimeStatus({ ...baseReady, wheelhouseBundled: true })),
    "Python 3.12.16 · uv 0.14.0 · Document libraries ready (offline)",
  );
  assert.equal(
    formatPythonRuntimeSummary(makePythonRuntimeStatus({ ...baseReady, wheelhouseBundled: false })),
    "Python 3.12.16 · uv 0.14.0 · Document libraries ready",
  );
  assert.equal(
    formatPythonRuntimeSummary(makePythonRuntimeStatus(baseReady)),
    "Python 3.12.16 · uv 0.14.0 · Document libraries ready",
  );
  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({ ...baseReady, ready: false, wheelhouseBundled: true }),
    ),
    "Python 3.12.16 · uv 0.14.0 · Document libraries ready",
  );
});

// ---------------------------------------------------------------------------
// workMode.ts, appHelpers.ts, sideChatHelpers.ts
// ---------------------------------------------------------------------------

test("workMode exports matplotlib/DejaVu instructions and builds collaboration mode correctly", () => {
  assert.ok(WORK_MODE_DEVELOPER_INSTRUCTIONS.includes("matplotlib"));
  assert.ok(WORK_MODE_DEVELOPER_INSTRUCTIONS.includes("DejaVu"));

  const masks = [
    {
      name: "Default",
      mode: "default" as const,
      model: "mask-default-model",
      reasoning_effort: "medium" as const,
    },
    {
      name: "Plan",
      mode: "plan" as const,
      model: "mask-plan-model",
      reasoning_effort: "high" as const,
    },
  ];

  const workDefault = buildRetryCollaborationMode(
    "default",
    masks,
    null,
    null,
    "fallback-model",
    true,
  );
  assert.deepEqual(workDefault, {
    mode: "default",
    settings: {
      model: "mask-default-model",
      reasoning_effort: "medium",
      developer_instructions: WORK_MODE_DEVELOPER_INSTRUCTIONS,
    },
  });

  const workPlan = buildRetryCollaborationMode("plan", masks, "custom-model", "low", null, true);
  assert.deepEqual(workPlan, {
    mode: "plan",
    settings: {
      model: "custom-model",
      reasoning_effort: "low",
      developer_instructions: null,
    },
  });

  const codeDefault = buildRetryCollaborationMode("default", [], null, null, null, false);
  assert.deepEqual(codeDefault, {
    mode: "default",
    settings: {
      model: "gpt-5.3-codex",
      reasoning_effort: null,
      developer_instructions: null,
    },
  });
});

test("appHelpers covers outputsOf, sourcesOf, rebaseFilePath, and isSameOrSubpath", () => {
  const items: UiItem[] = [
    makeUiItem({
      id: "fc-1",
      type: "fileChange",
      raw: {
        id: "fc-1",
        type: "fileChange",
        changes: [
          { path: "/repo/out/summary.md", kind: { type: "add" } },
          {
            path: "/repo/out/old.txt",
            kind: { type: "update", move_path: "/repo/out/new.txt" },
          },
          { path: "/repo/out/deleted.txt", kind: { type: "delete" } },
          { path: "/repo/out/summary.md", kind: { type: "update" } },
        ],
      },
    }),
    makeUiItem({
      id: "am-1",
      type: "agentMessage",
      agentText: "Saved chart report to `/repo/out/report.pdf`.",
      raw: { id: "am-1", type: "agentMessage", text: "" },
    }),
    makeUiItem({
      id: "ws-1",
      type: "webSearch",
      raw: { id: "ws-1", type: "webSearch", query: "React 19 release notes" },
    }),
    makeUiItem({
      id: "ws-2",
      type: "webSearch",
      raw: {
        id: "ws-2",
        type: "webSearch",
        action: { queries: ["  ", "react 19 release notes"] },
      },
    }),
    makeUiItem({
      id: "ws-3",
      type: "webSearch",
      raw: {
        id: "ws-3",
        type: "webSearch",
        action: { queries: ["  ", "Tauri v2 IPC"] },
      },
    }),
  ];

  const outputs = outputsOf(items);
  assert.deepEqual(
    outputs.map((entry) => entry.path),
    ["/repo/out/summary.md", "/repo/out/new.txt", "/repo/out/report.pdf"],
  );

  const sources = sourcesOf(items);
  assert.deepEqual(
    sources.map((entry) => entry.title),
    ["Tauri v2 IPC", "React 19 release notes"],
  );

  assert.equal(isSameOrSubpath("/repo/sub/file.ts", "/repo"), true);
  assert.equal(isSameOrSubpath("/repo", "/repo"), true);
  assert.equal(isSameOrSubpath("/repo-other/file.ts", "/repo"), false);
  assert.equal(isSameOrSubpath(null, "/repo"), false);
  assert.equal(isSameOrSubpath("/repo/a", ""), false);

  assert.equal(rebaseFilePath("/repo", "/repo", "/moved"), "/moved");
  assert.equal(rebaseFilePath("/repo/src/a.ts", "/repo", "/moved"), "/moved/src/a.ts");
  assert.equal(
    rebaseFilePath("C:\\repo\\src\\a.ts", "C:\\repo", "D:\\next"),
    "D:\\next\\src\\a.ts",
  );
  assert.equal(rebaseFilePath("/repo-extra/a.ts", "/repo", "/moved"), null);
});

test("sideChatHelpers covers firstLine, threadOptionLabel, stopKey, and clearStoppedTurnsForThread", () => {
  assert.equal(firstLine(null), "");
  assert.equal(firstLine("  First line\r\nSecond line  "), "First line");
  const longLine = "a".repeat(95);
  assert.equal(firstLine(longLine), `${"a".repeat(80)}…`);

  assert.equal(threadOptionLabel(makeThread({ name: "  Named  ", preview: "Preview" })), "Named");
  assert.equal(
    threadOptionLabel(makeThread({ name: "   ", preview: "First preview\nSecond line" })),
    "First preview",
  );
  assert.equal(threadOptionLabel(makeThread({ name: null, preview: "" }), "Fallback"), "Fallback");

  assert.equal(stopKey("thr-1", "turn-9"), "thr-1:turn-9");

  const stopped = new Set<string>([
    stopKey("thr-1", "turn-a"),
    stopKey("thr-1", "turn-b"),
    stopKey("thr-10", "turn-c"),
    stopKey("thr-2", "turn-d"),
  ]);
  clearStoppedTurnsForThread(stopped, "thr-1");
  assert.deepEqual([...stopped].sort(), ["thr-10:turn-c", "thr-2:turn-d"]);
});

test("shouldShowPendingActivity covers idle, dispatch pending, TTFT, streaming, and steer gaps", () => {
  const mkItem = (overrides: Parameters<typeof makeUiItem>[0]) => makeUiItem(overrides);

  // 1. Idle & no dispatch pending -> false
  assert.equal(
    shouldShowPendingActivity({
      segments: [],
      running: false,
      turnDispatchPending: false,
      activeTurnId: null,
    }),
    false,
  );

  // 2. Post-Send dispatch pending before turn/started -> true
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "item",
          key: "opt-1",
          item: mkItem({ id: "opt-1", type: "userMessage", turnId: null, raw: { type: "userMessage", content: [{ type: "text", text: "halo" }] } }),
        },
      ],
      running: false,
      turnDispatchPending: true,
      activeTurnId: null,
    }),
    true,
  );

  // 3. turn/started received, waiting for first token (TTFT) -> true
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "item",
          key: "u-1",
          item: mkItem({ id: "u-1", type: "userMessage", turnId: "t-1", raw: { type: "userMessage", content: [{ type: "text", text: "halo" }] } }),
        },
      ],
      running: true,
      turnDispatchPending: false,
      activeTurnId: "t-1",
    }),
    true,
  );

  // 4. Empty reasoning/plan was filtered out by segmentItems -> still only userMessage -> true
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "item",
          key: "u-2",
          item: mkItem({ id: "u-2", type: "userMessage", turnId: "t-2", raw: { type: "userMessage", content: [{ type: "text", text: "cek" }] } }),
        },
      ],
      running: true,
      turnDispatchPending: false,
      activeTurnId: "t-2",
    }),
    true,
  );

  // 5. Active ActivityGroup at tail for activeTurnId -> false (avoid duplicate row)
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "activity",
          key: "activity:r-1",
          turnId: "t-3",
          items: [mkItem({ id: "r-1", type: "reasoning", turnId: "t-3", reasoningText: "Thinking..." })],
        },
      ],
      running: true,
      turnDispatchPending: false,
      activeTurnId: "t-3",
    }),
    false,
  );

  // 6. Previous turn's ActivityGroup at tail while new turn is starting -> true
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "activity",
          key: "activity:r-old",
          turnId: "t-old",
          items: [mkItem({ id: "r-old", type: "reasoning", turnId: "t-old", reasoningText: "Old" })],
        },
      ],
      running: false,
      turnDispatchPending: true,
      activeTurnId: null,
    }),
    true,
  );
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "activity",
          key: "activity:r-old",
          turnId: "t-old",
          items: [mkItem({ id: "r-old", type: "reasoning", turnId: "t-old", reasoningText: "Old" })],
        },
      ],
      running: true,
      turnDispatchPending: false,
      activeTurnId: "t-new",
    }),
    true,
  );

  // 7. Streaming non-empty agentMessage -> false
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "item",
          key: "a-1",
          item: mkItem({
            id: "a-1",
            type: "agentMessage",
            turnId: "t-4",
            completed: false,
            agentText: "Sedang menulis jawaban",
          }),
        },
      ],
      running: true,
      turnDispatchPending: false,
      activeTurnId: "t-4",
    }),
    false,
  );

  // 8. Empty streaming or completed mid-turn commentary agentMessage while running -> true
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "item",
          key: "a-empty",
          item: mkItem({
            id: "a-empty",
            type: "agentMessage",
            turnId: "t-5",
            completed: false,
            agentText: "   ",
          }),
        },
      ],
      running: true,
      turnDispatchPending: false,
      activeTurnId: "t-5",
    }),
    true,
  );
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "item",
          key: "a-done",
          item: mkItem({
            id: "a-done",
            type: "agentMessage",
            turnId: "t-5",
            completed: true,
            agentText: "Saya akan cek dulu.",
          }),
        },
      ],
      running: true,
      turnDispatchPending: false,
      activeTurnId: "t-5",
    }),
    true,
  );

  // 9. Mid-turn Steer userMessage -> true
  assert.equal(
    shouldShowPendingActivity({
      segments: [
        {
          kind: "item",
          key: "u-steer",
          item: mkItem({
            id: "u-steer",
            type: "userMessage",
            turnId: "t-6",
            raw: { type: "userMessage", content: [{ type: "text", text: "ubah fokus" }] },
          }),
        },
      ],
      running: true,
      turnDispatchPending: false,
      activeTurnId: "t-6",
    }),
    true,
  );
});

test("PdfPreview uses pdfjs-dist legacy build and loads PDFs without native Map.prototype.getOrInsertComputed", async () => {
  const source = fs.readFileSync(
    path.resolve(process.cwd(), "src/components/preview/PdfPreview.tsx"),
    "utf8",
  );
  assert.ok(source.includes("pdfjs-dist/legacy/build/pdf.mjs"));
  assert.ok(source.includes("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"));
  assert.equal(/from\s+["']pdfjs-dist["']/.test(source), false);
  assert.equal(source.includes("pdfjs-dist/build/pdf.worker.min.mjs"), false);

  const workerPath = path.resolve(
    process.cwd(),
    "node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs",
  );
  const workerSource = fs.readFileSync(workerPath, "utf8");
  assert.ok(workerSource.includes("getOrInsertComputed:function"));

  const legacyPdfUrl = pathToFileURL(
    path.resolve(process.cwd(), "node_modules/pdfjs-dist/legacy/build/pdf.mjs"),
  ).href;
  const legacyWorkerUrl = pathToFileURL(workerPath).href;
  const pdfjs = (await import(legacyPdfUrl)) as typeof import("pdfjs-dist/legacy/build/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = legacyWorkerUrl;

  assert.equal(
    typeof (Map.prototype as unknown as Record<string, unknown>).getOrInsertComputed,
    "function",
  );
  assert.equal(
    typeof (WeakMap.prototype as unknown as Record<string, unknown>).getOrInsertComputed,
    "function",
  );

  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "5 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 20 50 Td (Hello PDF) Tj ET\nendstream\nendobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const obj of objs) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  const loadingTask = pdfjs.getDocument({
    data: new TextEncoder().encode(pdf),
    verbosity: 0,
  });
  try {
    const doc = await loadingTask.promise;
    assert.equal(doc.numPages, 1);
    const page = await doc.getPage(1);
    const occ = await doc.getOptionalContentConfig();
    assert.equal(Boolean(occ), true);
    const text = await page.getTextContent();
    const joined = text.items.map((item) => ("str" in item ? item.str : "")).join("");
    assert.ok(joined.includes("Hello PDF"));
    page.cleanup();
  } finally {
    await loadingTask.destroy();
  }
});

// ---------------------------------------------------------------------------
// workspaces.ts
// ---------------------------------------------------------------------------

test("workspaceKey preserves POSIX case sensitivity while lowercasing Windows paths", () => {
  assert.equal(workspaceKey("/home/Alice/Repo/"), "/home/Alice/Repo");
  assert.equal(workspaceKey("/home/alice/repo"), "/home/alice/repo");
  assert.notEqual(workspaceKey("/home/Alice/Repo"), workspaceKey("/home/alice/repo"));
  assert.equal(sameWorkspace("/home/Alice/Repo", "/home/alice/repo"), false);
  assert.equal(sameWorkspace("/home/Alice/Repo/", "/home/Alice/Repo"), true);
  assert.equal(workspaceKey("/"), "/");

  assert.equal(workspaceKey("C:\\Users\\Alice\\Repo\\"), "c:/users/alice/repo");
  assert.equal(sameWorkspace("C:\\Users\\Alice\\Repo", "c:/users/alice/repo/"), true);
  assert.equal(sameWorkspace("\\\\Server\\Share\\Repo\\", "\\\\server\\share\\repo"), true);
  assert.equal(workspaceKey("   "), "");
});

// ---------------------------------------------------------------------------
// fileTypes.ts
// ---------------------------------------------------------------------------

test("classifyPreviewFile handles macro-enabled Office docs, SVG, ZIP, and MP4", () => {
  const docm = classifyPreviewFile("/repo/report.docm");
  assert.equal(docm.kind, "docx");
  assert.equal(docm.badge, "DOCM");
  assert.equal(docm.mimeType, "application/vnd.ms-word.document.macroEnabled.12");

  const xlsm = classifyPreviewFile("/repo/budget.xlsm");
  assert.equal(xlsm.kind, "xlsx");
  assert.equal(xlsm.badge, "XLSM");
  assert.equal(xlsm.mimeType, "application/vnd.ms-excel.sheet.macroEnabled.12");

  const pptm = classifyPreviewFile("/repo/deck.pptm");
  assert.equal(pptm.kind, "pptx");
  assert.equal(pptm.badge, "PPTM");
  assert.equal(pptm.mimeType, "application/vnd.ms-powerpoint.presentation.macroEnabled.12");

  const svg = classifyPreviewFile("/repo/diagram.svg");
  assert.equal(svg.kind, "code");
  assert.equal(svg.badge, "SVG");
  assert.equal(svg.language, "xml");
  assert.equal(svg.isSvg, true);
  assert.equal(svg.mimeType, "image/svg+xml");

  const zip = classifyPreviewFile("/repo/archive.zip");
  assert.equal(zip.kind, "binary");
  assert.equal(zip.badge, "ZIP");
  assert.equal(zip.mimeType, "application/zip");

  const mp4 = classifyPreviewFile("/repo/demo.mp4");
  assert.equal(mp4.kind, "binary");
  assert.equal(mp4.badge, "MP4");
  assert.equal(mp4.mimeType, "video/mp4");
});

// ---------------------------------------------------------------------------
// diffParser.ts (combined conflict hunks)
// ---------------------------------------------------------------------------

test("parseUnifiedDiff parses diff --cc combined conflict hunks", () => {
  const rawDiff = [
    "diff --cc src/conflict.ts",
    "index 1111111,2222222..3333333",
    "--- a/src/conflict.ts",
    "+++ b/src/conflict.ts",
    "@@@ -1,3 -1,3 +1,3 @@@",
    "  const a = 1;",
    "- const b = 2;",
    "++const merged = 2;",
    "  export { a };",
  ].join("\n");

  const parsed = parseUnifiedDiff(rawDiff);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.totalAdditions, 1);
  assert.equal(parsed.totalDeletions, 1);

  const file = parsed.files[0];
  assert.equal(file.newPath, "src/conflict.ts");
  assert.equal(file.additions, 1);
  assert.equal(file.deletions, 1);
  assert.equal(file.hunks.length, 1);
  assert.deepEqual(
    file.hunks[0].lines.map((line) => ({
      kind: line.kind,
      content: line.content,
      oldLine: line.oldLine,
      newLine: line.newLine,
    })),
    [
      { kind: "context", content: "const a = 1;", oldLine: 1, newLine: 1 },
      { kind: "del", content: "const b = 2;", oldLine: 2, newLine: null },
      { kind: "add", content: "const merged = 2;", oldLine: null, newLine: 2 },
      { kind: "context", content: "export { a };", oldLine: 3, newLine: 3 },
    ],
  );
});

// ---------------------------------------------------------------------------
// docxParser.ts, xlsxParser.ts, pptxParser.ts
// ---------------------------------------------------------------------------

interface MockXmlAttr {
  name: string;
  localName: string;
  value: string;
}

interface MockXmlNode {
  nodeType: number;
  textContent: string;
}

interface MockXmlElement extends MockXmlNode {
  tagName: string;
  localName: string;
  namespaceURI: string;
  attributes: MockXmlAttr[];
  childNodes: MockXmlNode[];
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseMockXmlElement(xml: string): MockXmlElement {
  const root: MockXmlElement = {
    nodeType: 1,
    tagName: "#root",
    localName: "#root",
    namespaceURI: "",
    attributes: [],
    childNodes: [],
    get textContent() {
      return this.childNodes.map((child) => child.textContent).join("");
    },
  };
  const stack: MockXmlElement[] = [root];
  const tokenRe = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<\/[^>]+>|<[^>]+\/>|<[^>]+>|[^<]+/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(xml)) !== null) {
    const token = match[0];
    if (token.startsWith("<?") || token.startsWith("<!--")) {
      continue;
    }
    if (token.startsWith("</")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    if (token.startsWith("<")) {
      const selfClosing = token.endsWith("/>");
      const inner = token.slice(1, selfClosing ? -2 : -1).trim();
      const nameMatch = /^([^\s/>]+)/.exec(inner);
      if (!nameMatch) continue;
      const tagName = nameMatch[1];
      const colonIdx = tagName.indexOf(":");
      const localName = colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName;
      const attrSource = inner.slice(tagName.length);
      const attributes: MockXmlAttr[] = [];
      const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let attrMatch: RegExpExecArray | null;
      while ((attrMatch = attrRe.exec(attrSource)) !== null) {
        const attrName = attrMatch[1];
        const attrColon = attrName.indexOf(":");
        attributes.push({
          name: attrName,
          localName: attrColon >= 0 ? attrName.slice(attrColon + 1) : attrName,
          value: decodeXmlEntities(attrMatch[2] ?? attrMatch[3] ?? ""),
        });
      }
      const el: MockXmlElement = {
        nodeType: 1,
        tagName,
        localName,
        namespaceURI: "",
        attributes,
        childNodes: [],
        get textContent() {
          return this.childNodes.map((child) => child.textContent).join("");
        },
      };
      stack[stack.length - 1].childNodes.push(el);
      if (!selfClosing) {
        stack.push(el);
      }
      continue;
    }
    const text = decodeXmlEntities(token);
    if (text.length > 0) {
      stack[stack.length - 1].childNodes.push({
        nodeType: 3,
        textContent: text,
      });
    }
  }
  const docEl = root.childNodes.find((node): node is MockXmlElement => node.nodeType === 1);
  if (!docEl) {
    return {
      nodeType: 1,
      tagName: "parsererror",
      localName: "parsererror",
      namespaceURI: "",
      attributes: [],
      childNodes: [],
      textContent: "Empty XML document",
    };
  }
  return docEl;
}

function collectElements(
  root: MockXmlElement,
  predicate: (el: MockXmlElement) => boolean,
): MockXmlElement[] {
  const out: MockXmlElement[] = [];
  const visit = (el: MockXmlElement): void => {
    if (predicate(el)) out.push(el);
    for (const child of el.childNodes) {
      if (child.nodeType === 1) {
        visit(child as MockXmlElement);
      }
    }
  };
  visit(root);
  return out;
}

function withMockDomParser<T>(fn: () => T): T {
  const prev = saveGlobalDescriptor("DOMParser");
  class MockDOMParser {
    parseFromString(xml: string): {
      documentElement: MockXmlElement;
      getElementsByTagName: (name: string) => MockXmlElement[];
      getElementsByTagNameNS: (ns: string, name: string) => MockXmlElement[];
    } {
      const documentElement = parseMockXmlElement(xml);
      return {
        documentElement,
        getElementsByTagName: (name: string) =>
          collectElements(documentElement, (el) => name === "*" || el.tagName === name),
        getElementsByTagNameNS: (ns: string, name: string) =>
          collectElements(
            documentElement,
            (el) =>
              (ns === "*" || el.namespaceURI === ns) && (name === "*" || el.localName === name),
          ),
      };
    }
  }
  setGlobalValue("DOMParser", MockDOMParser);
  try {
    return fn();
  } finally {
    restoreGlobalDescriptor("DOMParser", prev);
  }
}

function zipXmlFiles(entries: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const mapped: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(entries)) {
    mapped[name] = enc.encode(content);
  }
  return zipSync(mapped);
}

test("parseDocx, parseXlsx duration [h]:mm:ss, and parsePptx warnings work on OOXML archives", () => {
  withMockDomParser(() => {
    const docxBytes = zipXmlFiles({
      "word/document.xml":
        '<w:document><w:body><w:p><w:r><w:t>Hello DOCX</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl></w:body></w:document>',
      "word/header1.xml": "<w:hdr><w:p><w:r><w:t>Header text</w:t></w:r></w:p></w:hdr>",
      "word/footer1.xml": "<w:ftr><w:p><w:r><w:t>Footer text</w:t></w:r></w:p></w:ftr>",
      "word/footnotes.xml":
        '<w:footnotes><w:footnote w:id="1"><w:p><w:r><w:t>Note 1</w:t></w:r></w:p></w:footnote></w:footnotes>',
    });
    const docx = parseDocx(docxBytes);
    try {
      assert.equal(docx.blocks[0].kind, "paragraph");
      if (docx.blocks[0].kind === "paragraph") {
        assert.equal(docx.blocks[0].runs.map((r) => r.text).join(""), "Hello DOCX");
      }
      assert.equal(docx.blocks[1].kind, "table");
      assert.ok(docx.warnings.some((w) => w.includes("nested table")));
      assert.ok(docx.warnings.some((w) => w.includes("headers")));
      assert.ok(docx.warnings.some((w) => w.includes("footers")));
      assert.ok(docx.warnings.some((w) => w.includes("footnotes")));
    } finally {
      docx.revokeUrls();
    }

    const xlsxBytes = zipXmlFiles({
      "xl/workbook.xml":
        '<workbook><sheets><sheet name="Times" sheetId="1" r:id="rId1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/styles.xml":
        '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="[h]:mm:ss"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>',
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>1.5</v></c></row></sheetData></worksheet>',
    });
    const workbook = parseXlsx(xlsxBytes);
    assert.equal(workbook.sheets.length, 1);
    assert.equal(workbook.sheets[0].name, "Times");
    assert.equal(workbook.sheets[0].rows[0][0].value, "36:00:00");
    assert.equal(workbook.sheets[0].rows[0][0].type, "number");

    const pptxBytes = zipXmlFiles({
      "ppt/presentation.xml":
        '<p:presentation><p:sldSz cx="9144000" cy="5143500"/><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
      "ppt/slides/slide1.xml":
        "<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Title</a:t></a:r></a:p></p:txBody></p:sp><p:graphicFrame><a:graphic><a:graphicData><c:chart/></a:graphicData></a:graphic></p:graphicFrame><p:graphicFrame><a:graphic><a:graphicData><dgm:relIds/></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>",
    });
    const pptx = parsePptx(pptxBytes);
    try {
      assert.equal(pptx.slides.length, 1);
      assert.ok(
        pptx.slides[0].title === "Slide Title" ||
          pptx.slides[0].lines.some((line) => line.text === "Slide Title"),
      );
      assert.ok(pptx.warnings.some((w) => w.includes("Embedded charts")));
      assert.ok(pptx.warnings.some((w) => w.includes("SmartArt")));
    } finally {
      pptx.revokeUrls();
    }
  });
});

// ---------------------------------------------------------------------------
// turnQueue.ts
// ---------------------------------------------------------------------------

function createMockStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

test("turnQueue saveTurnQueue, loadTurnQueue, and shiftQueuedForThread round-trip and sanitize entries", () => {
  const storage = createMockStorage();
  const msg1: QueuedTurnMessage = {
    id: "q-1",
    text: "First follow-up",
    attachments: [],
    createdAt: 1_700_000_001,
  };
  const msg2: QueuedTurnMessage = {
    id: "q-2",
    text: "Second follow-up",
    attachments: [
      {
        id: "att-1",
        name: "notes.txt",
        kind: "doc",
        source: { type: "inlineText", name: "notes.txt", text: "body" },
      },
    ],
    createdAt: 1_700_000_002,
  };

  saveTurnQueue({ "thr-q": [msg1, msg2] }, storage);
  assert.ok(storage.getItem(TURN_QUEUE_STORAGE_KEY));
  const loaded = loadTurnQueue(storage);
  assert.deepEqual(loaded, { "thr-q": [msg1, msg2] });

  const firstShift = shiftQueuedForThread(loaded, "thr-q");
  assert.deepEqual(firstShift.item, msg1);
  assert.deepEqual(firstShift.next, { "thr-q": [msg2] });

  const secondShift = shiftQueuedForThread(firstShift.next, "thr-q");
  assert.deepEqual(secondShift.item, msg2);
  assert.deepEqual(secondShift.next, {});

  saveTurnQueue(secondShift.next, storage);
  assert.equal(storage.getItem(TURN_QUEUE_STORAGE_KEY), null);

  // Malformed entries and unsafe keys are skipped on load.
  storage.setItem(
    TURN_QUEUE_STORAGE_KEY,
    `{"__proto__":${JSON.stringify([msg1])},"thr-clean":${JSON.stringify([
      { id: "bad-empty", text: "   ", attachments: [], createdAt: 1 },
      {
        id: "bad-att",
        text: "has bad att",
        attachments: [{ id: "x", name: "x", kind: "unknown", source: { type: "bogus" } }],
        createdAt: 1,
      },
      msg1,
    ])}}`,
  );
  assert.deepEqual(loadTurnQueue(storage), { "thr-clean": [msg1] });
});

// ---------------------------------------------------------------------------
// scheduledTasks.ts
// ---------------------------------------------------------------------------

test("syncScheduledTasksFromConfig sanitizes tasks and mirrors into localStorage only when empty", () => {
  const prevWindow = saveGlobalDescriptor("window");
  const prevLocalStorage = saveGlobalDescriptor("localStorage");
  const mockLocalStorage = createMockStorage();
  setGlobalValue("localStorage", mockLocalStorage);
  setGlobalValue("window", { localStorage: mockLocalStorage });

  try {
    assert.equal(syncScheduledTasksFromConfig(null), null);
    assert.equal(syncScheduledTasksFromConfig({ desktop: {} }), null);
    assert.equal(syncScheduledTasksFromConfig({ desktop: { automations: "bad" } }), null);

    const synced = syncScheduledTasksFromConfig({
      desktop: {
        automations: [
          {
            id: "task-1",
            name: "Daily summary",
            prompt: "Summarize changes",
            workspace: "  /repo  ",
            schedule: "daily",
            enabled: true,
            createdAt: 1_700_000_000,
            lastRunAt: null,
            nextRunAt: 1_700_086_400,
            lastThreadId: null,
            lastStatus: "running",
            lastError: null,
          },
          // Duplicate id and invalid schedule must be dropped.
          {
            id: "task-1",
            name: "Duplicate",
            prompt: "Ignore",
            schedule: "hourly",
          },
          {
            id: "task-bad",
            name: "Bad schedule",
            prompt: "Ignore",
            schedule: "yearly",
          },
        ],
      },
    });
    assert.ok(synced);
    assert.equal(synced.length, 1);
    assert.equal(synced[0].id, "task-1");
    assert.equal(synced[0].workspace, "/repo");
    assert.equal(synced[0].lastStatus, "idle");
    assert.equal(loadScheduledTasks().length, 1);

    // Existing localStorage state must not be overwritten by a subsequent config sync.
    const second = syncScheduledTasksFromConfig({
      desktop: {
        automations: [
          {
            id: "task-2",
            name: "Hourly check",
            prompt: "Check CI",
            workspace: null,
            schedule: "hourly",
            enabled: false,
            createdAt: 1_700_000_100,
          },
        ],
      },
    });
    assert.ok(second);
    assert.equal(second.length, 1);
    assert.equal(second[0].id, "task-2");
    assert.equal(second[0].nextRunAt, null);
    assert.equal(loadScheduledTasks()[0].id, "task-1");
  } finally {
    restoreGlobalDescriptor("window", prevWindow);
    restoreGlobalDescriptor("localStorage", prevLocalStorage);
  }
});

// ---------------------------------------------------------------------------
// Tauri packaging configs
// ---------------------------------------------------------------------------

test("tauri.conf.json CSP allows 'self' connect-src and tauri.release.conf.json bundles codex-uv and Python archives", () => {
  const tauriConf = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "src-tauri/tauri.conf.json"), "utf8"),
  ) as { app?: { security?: { csp?: string; devCsp?: string } } };
  const csp = tauriConf.app?.security?.csp ?? "";
  const devCsp = tauriConf.app?.security?.devCsp ?? "";
  assert.ok(csp.includes("connect-src 'self'"), `expected connect-src 'self' in csp: ${csp}`);
  assert.ok(
    devCsp.includes("connect-src 'self'"),
    `expected connect-src 'self' in devCsp: ${devCsp}`,
  );

  const releaseConf = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "src-tauri/tauri.release.conf.json"), "utf8"),
  ) as { bundle?: { externalBin?: string[]; resources?: Record<string, string> } };
  const externalBin = releaseConf.bundle?.externalBin ?? [];
  const resources = releaseConf.bundle?.resources ?? {};
  assert.ok(externalBin.includes("binaries/codex"));
  assert.ok(externalBin.includes("binaries/codex-uv"));
  assert.equal(resources["resources/python-runtime.tar.gz"], "python-runtime.tar.gz");
  assert.equal(resources["resources/python-wheels.tar.gz"], "python-wheels.tar.gz");
});

test("Wave 3 regressions: combined diff deletion, duration rounding, TOML null omission, and Windows workspaceKey", async () => {
  // Combined diff deletion with " -deleted" and "-0,0" hunk header.
  const combinedDiff = [
    "diff --cc src/example.ts",
    "@@@ -1,1 -1,2 +1,1 @@@",
    "  keep",
    " -deleted-from-second-parent",
    "--- a/src/zero.ts",
    "+++ b/src/zero.ts",
    "@@ -0,0 +1,1 @@",
    "+added",
  ].join("\n");
  const parsed = parseUnifiedDiff(combinedDiff);
  assert.equal(parsed.files.length, 2);
  const firstLines = parsed.files[0].hunks[0].lines;
  assert.ok(firstLines.some((line) => line.kind === "del" && line.content.includes("deleted-from-second-parent")));

  // Rounding across 1000ms boundary must format via formatElapsed ("1.0s"), not "1000ms".
  assert.equal(formatDurationAlways(999.6), "1.0s");

  // Bare drive root and forward-slash UNC paths must lowercase as Windows paths.
  assert.equal(workspaceKey("C:"), "c:");
  assert.equal(workspaceKey("//Server/Share/Dir/"), "/server/share/dir");

  // persistScheduledTasksToConfig must omit null fields (TOML has no null value).
  const captured: Array<{ cmd: string; args: unknown }> = [];
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: unknown) => {
          captured.push({ cmd, args });
          return { status: "ok", version: "1", filePath: "/tmp/config.toml", overriddenMetadata: null };
        },
      },
    },
  });
  try {
    await persistScheduledTasksToConfig([
      {
        id: "t-null-test",
        name: "Null check",
        prompt: "Ping",
        workspace: null,
        schedule: "manual",
        enabled: true,
        createdAt: 1_700_000_000,
        lastRunAt: null,
        nextRunAt: null,
        lastThreadId: null,
        lastStatus: "idle",
        lastError: null,
      },
    ]);
    assert.equal(captured.length, 1);
    const params = (captured[0].args as { params?: { value?: Array<Record<string, unknown>> } })?.params;
    const entry = params?.value?.[0];
    assert.ok(entry);
    assert.equal("workspace" in entry, false);
    assert.equal("lastRunAt" in entry, false);
    assert.equal("nextRunAt" in entry, false);
    assert.equal("lastThreadId" in entry, false);
    assert.equal("lastError" in entry, false);
  } finally {
    restoreGlobalDescriptor("window", prevWindow);
  }
});
