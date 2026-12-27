import test from "node:test";
import assert from "node:assert/strict";

import { store } from "../src/store/appStore";
import { SideChatRegistry } from "../src/store/sideChatStore";
import type { JsonRpcMessage } from "../src/lib/rpc";
import type { Thread } from "../src/lib/protocol/v2/Thread";

type RafCallback = (timestamp: number) => void;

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

function withMockRaf<T>(
  fn: (raf: { flush: () => number; pendingCount: () => number }) => T,
): T {
  const prevRaf = saveGlobalDescriptor("requestAnimationFrame");
  const prevCaf = saveGlobalDescriptor("cancelAnimationFrame");
  let nextId = 1;
  const queue = new Map<number, RafCallback>();

  setGlobalValue("requestAnimationFrame", (cb: RafCallback): number => {
    const id = nextId;
    nextId += 1;
    queue.set(id, cb);
    return id;
  });
  setGlobalValue("cancelAnimationFrame", (id: number): void => {
    queue.delete(id);
  });

  const flush = (): number => {
    let executed = 0;
    for (let round = 0; round < 20 && queue.size > 0; round += 1) {
      const batch = [...queue.values()];
      queue.clear();
      for (const cb of batch) {
        executed += 1;
        cb(executed * 16);
      }
    }
    return executed;
  };

  try {
    return fn({
      flush,
      pendingCount: () => queue.size,
    });
  } finally {
    // Drain any notifications queued by the test so store.notifyScheduled resets cleanly.
    flush();
    restoreGlobalDescriptor("requestAnimationFrame", prevRaf);
    restoreGlobalDescriptor("cancelAnimationFrame", prevCaf);
  }
}

function withMockWindow<T>(mockWindow: unknown, fn: () => T): T {
  const prevWindow = saveGlobalDescriptor("window");
  setGlobalValue("window", mockWindow);
  try {
    return fn();
  } finally {
    restoreGlobalDescriptor("window", prevWindow);
  }
}

function rpc(method: string, params: Record<string, unknown>): JsonRpcMessage {
  return { jsonrpc: "2.0", method, params };
}

function makeThread(id: string): Thread {
  return {
    id,
    sessionId: `sess-${id}`,
    forkedFromId: null,
    parentThreadId: null,
    preview: `Thread ${id}`,
    ephemeral: false,
    modelProvider: "openai",
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    recencyAt: null,
    status: { type: "idle" },
    path: null,
    cwd: "/workspace/project",
    cliVersion: "0.0.0",
    source: "appServer",
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: `Test ${id}`,
    turns: [],
  };
}

function resetStoreToThread(threadId: string, flush: () => void): void {
  store.markStarting();
  store.attachThread(makeThread(threadId), "/workspace/project");
  flush();
}

// ---------------------------------------------------------------------------
// AppStore
// ---------------------------------------------------------------------------

test("AppStore RAF batching coalesces hot item/agentMessage/delta updates without waking subscribeShell", () => {
  withMockRaf(({ flush, pendingCount }) => {
    resetStoreToThread("thr-raf-1", flush);

    // Seed the item first so subsequent deltas take the hot in-place path.
    store.handleMessage(
      rpc("item/started", {
        threadId: "thr-raf-1",
        turnId: "turn-raf-1",
        item: {
          id: "agent-1",
          type: "agentMessage",
          text: "",
          phase: null,
          memoryCitation: null,
        },
      }),
    );
    flush();

    let itemNotifications = 0;
    let shellNotifications = 0;
    const unsubItems = store.subscribe(() => {
      itemNotifications += 1;
    });
    const unsubShell = store.subscribeShell(() => {
      shellNotifications += 1;
    });

    try {
      store.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "thr-raf-1",
          turnId: "turn-raf-1",
          itemId: "agent-1",
          delta: "Hel",
        }),
      );
      store.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "thr-raf-1",
          turnId: "turn-raf-1",
          itemId: "agent-1",
          delta: "lo, ",
        }),
      );
      store.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "thr-raf-1",
          turnId: "turn-raf-1",
          itemId: "agent-1",
          delta: "world!",
        }),
      );

      assert.equal(pendingCount(), 1);
      assert.equal(itemNotifications, 0);
      assert.equal(shellNotifications, 0);

      flush();
      assert.equal(itemNotifications, 1);
      assert.equal(shellNotifications, 0);

      const msg = store.items.find((entry) => entry.id === "agent-1");
      if (!msg) throw new Error("Expected agent-1 item to exist");
      assert.equal(msg.agentText, "Hello, world!");
      assert.equal(msg.raw.text, "Hello, world!");

      // A delta for a brand-new item (before item/started) creates it and wakes the shell once.
      store.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "thr-raf-1",
          turnId: "turn-raf-1",
          itemId: "agent-2",
          delta: "First",
        }),
      );
      flush();
      assert.equal(itemNotifications, 2);
      assert.equal(shellNotifications, 1);
      assert.equal(store.items.find((entry) => entry.id === "agent-2")?.agentText, "First");
    } finally {
      unsubItems();
      unsubShell();
    }
  });
});

test("AppStore reconciles optimistic user messages with item/started and prunes unmatched ones on turn/completed", () => {
  withMockRaf(({ flush }) => {
    resetStoreToThread("thr-opt-1", flush);

    const optId = store.addOptimisticUserMessage({
      threadId: "thr-opt-1",
      clientId: "cid-1",
      content: [{ type: "text", text: "Explain the build", text_elements: [] }],
    });
    assert.equal(optId, "optimistic:cid-1");
    assert.equal(store.items.length, 1);
    assert.equal(store.items[0].optimistic, true);
    assert.equal(store.items[0].renderKey, "optimistic:cid-1");

    // Server confirms with matching clientId; renderKey must remain stable.
    store.handleMessage(
      rpc("item/started", {
        threadId: "thr-opt-1",
        turnId: "turn-opt-1",
        item: {
          id: "srv-user-1",
          type: "userMessage",
          clientId: "cid-1",
          content: [{ type: "text", text: "Explain the build", text_elements: [] }],
        },
      }),
    );
    flush();

    assert.equal(store.items.length, 1);
    assert.equal(store.items[0].id, "srv-user-1");
    assert.equal(store.items[0].optimistic, false);
    assert.equal(store.items[0].renderKey, "optimistic:cid-1");
    assert.equal(store.items[0].clientId, "cid-1");

    // Explicit removal simulates a rejected RPC before confirmation.
    const rejectedId = store.addOptimisticUserMessage({
      threadId: "thr-opt-1",
      clientId: "cid-reject",
      content: [{ type: "text", text: "Will fail to send", text_elements: [] }],
    });
    assert.equal(rejectedId, "optimistic:cid-reject");
    assert.equal(store.removeOptimisticUserMessage("cid-reject", "thr-opt-1"), true);
    assert.equal(store.removeOptimisticUserMessage("cid-reject", "thr-opt-1"), false);
    assert.equal(store.items.length, 1);

    // Unconfirmed optimistic message belonging to the turn is pruned on turn/completed.
    store.addOptimisticUserMessage({
      threadId: "thr-opt-1",
      clientId: "cid-stale",
      turnId: "turn-opt-1",
      content: [{ type: "text", text: "Never echoed", text_elements: [] }],
    });
    assert.equal(store.items.length, 2);

    store.handleMessage(
      rpc("turn/completed", {
        threadId: "thr-opt-1",
        turn: {
          id: "turn-opt-1",
          status: "completed",
          durationMs: 250,
          items: [],
        },
      }),
    );
    flush();

    assert.equal(store.items.length, 1);
    assert.equal(store.items[0].id, "srv-user-1");
  });
});

test("AppStore turn/completed updates turnStatus, turnDurations, lastCompletedTurn.seq, and surfaces failed error text", () => {
  withMockRaf(({ flush }) => {
    resetStoreToThread("thr-turn-1", flush);

    store.handleMessage(rpc("turn/started", { threadId: "thr-turn-1", turn: { id: "turn-ok" } }));
    flush();
    assert.equal(store.turnStatus, "inProgress");
    assert.equal(store.activeTurnId, "turn-ok");

    store.handleMessage(
      rpc("turn/completed", {
        threadId: "thr-turn-1",
        turn: { id: "turn-ok", status: "completed", durationMs: 1234, items: [] },
      }),
    );
    flush();

    assert.equal(store.turnStatus, "idle");
    assert.equal(store.activeTurnId, null);
    assert.equal(store.turnDurations["turn-ok"], 1234);
    const firstCompleted = store.lastCompletedTurn;
    if (!firstCompleted) throw new Error("Expected lastCompletedTurn to be populated");
    const firstSeq = firstCompleted.seq;
    assert.ok(firstSeq > 0);
    assert.equal(firstCompleted.threadId, "thr-turn-1");
    assert.equal(firstCompleted.turnId, "turn-ok");
    assert.equal(firstCompleted.status, "completed");

    store.handleMessage(rpc("turn/started", { threadId: "thr-turn-1", turn: { id: "turn-fail" } }));
    store.handleMessage(
      rpc("turn/completed", {
        threadId: "thr-turn-1",
        turn: {
          id: "turn-fail",
          status: "failed",
          durationMs: 420,
          error: {
            message: "Quota exceeded.",
            additionalDetails: "Retry after reset.",
          },
          items: [],
        },
      }),
    );
    flush();

    assert.equal(store.turnStatus, "idle");
    assert.equal(store.turnDurations["turn-fail"], 420);
    const failedCompleted = store.lastCompletedTurn;
    if (!failedCompleted) throw new Error("Expected failed lastCompletedTurn to be populated");
    assert.ok(failedCompleted.seq > firstSeq);
    assert.equal(failedCompleted.turnId, "turn-fail");
    assert.equal(failedCompleted.status, "failed");
    assert.equal(store.errorText, "Quota exceeded. Retry after reset.");
    assert.equal(store.quotaExhausted, true);
  });
});

test("AppStore dispatches codex:fs-changed CustomEvent on globalThis.window for fs/changed", () => {
  const dispatched: Event[] = [];
  const mockWindow = {
    dispatchEvent(event: Event): boolean {
      dispatched.push(event);
      return true;
    },
  };

  withMockWindow(mockWindow, () => {
    const payload = { paths: ["/workspace/project/src/main.ts"], kind: "modify" };
    store.handleMessage(rpc("fs/changed", payload));
  });

  assert.equal(dispatched.length, 1);
  assert.ok(dispatched[0] instanceof CustomEvent);
  assert.equal(dispatched[0].type, "codex:fs-changed");
  assert.deepEqual((dispatched[0] as CustomEvent).detail, {
    paths: ["/workspace/project/src/main.ts"],
    kind: "modify",
  });
});

// ---------------------------------------------------------------------------
// SideChatRegistry
// ---------------------------------------------------------------------------

test("SideChatRegistry isolates concurrent sessions, routes deltas independently, and disposes cleanly", () => {
  withMockRaf(({ flush }) => {
    const registry = new SideChatRegistry();
    let notifications = 0;
    const unsub = registry.subscribe(() => {
      notifications += 1;
    });

    try {
      const s1 = registry.ensureSession("sess-a", "/repo/a");
      const s2 = registry.ensureSession("sess-b", "/repo/b");
      s1.threadId = "side-thr-a";
      s2.threadId = "side-thr-b";
      flush();
      notifications = 0;

      registry.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "side-thr-a",
          turnId: "t-a",
          itemId: "m-1",
          delta: "alpha-",
        }),
      );
      registry.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "side-thr-b",
          turnId: "t-b",
          itemId: "m-1",
          delta: "beta-",
        }),
      );
      registry.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "side-thr-a",
          turnId: "t-a",
          itemId: "m-1",
          delta: "one",
        }),
      );
      registry.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "side-thr-b",
          turnId: "t-b",
          itemId: "m-1",
          delta: "two",
        }),
      );
      registry.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "side-thr-unknown",
          turnId: "t-x",
          itemId: "m-x",
          delta: "ignored",
        }),
      );

      assert.equal(notifications, 0);
      flush();
      assert.equal(notifications, 1);

      const sessionA = registry.getSession("sess-a");
      const sessionB = registry.getSession("sess-b");
      if (!sessionA || !sessionB) throw new Error("Expected both side-chat sessions to exist");
      assert.equal(sessionA.items.length, 1);
      assert.equal(sessionB.items.length, 1);
      assert.equal(sessionA.items[0].agentText, "alpha-one");
      assert.equal(sessionA.items[0].raw.text, "alpha-one");
      assert.equal(sessionB.items[0].agentText, "beta-two");
      assert.equal(sessionB.items[0].raw.text, "beta-two");
      assert.deepEqual([...registry.openThreadIds()].sort(), ["side-thr-a", "side-thr-b"]);

      registry.destroySession("sess-a");
      assert.equal(registry.getSession("sess-a"), undefined);
      assert.ok(registry.getSession("sess-b"));
      assert.deepEqual([...registry.openThreadIds()], ["side-thr-b"]);

      // Messages targeting the disposed thread must not recreate the session or bleed into sess-b.
      registry.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "side-thr-a",
          turnId: "t-a",
          itemId: "m-1",
          delta: "-late",
        }),
      );
      flush();
      assert.equal(registry.getSession("sess-a"), undefined);
      assert.equal(registry.getSession("sess-b")?.items[0].agentText, "beta-two");

      registry.resetAll();
      assert.equal(registry.getSession("sess-b"), undefined);
      assert.equal(registry.openThreadIds().size, 0);
    } finally {
      unsub();
      registry.resetAll();
    }
  });
});

test("AppStore tracks turnDispatchStartedAt, preserves it into turn/started, and clears on cancel/markStarting", () => {
  const prevNow = Date.now;
  let nowMs = 1_000_000;
  Date.now = () => nowMs;
  try {
    withMockRaf(({ flush }) => {
      resetStoreToThread("thr-dispatch", flush);

      assert.equal(store.isTurnDispatchPending("thr-dispatch"), false);
      assert.equal(store.getTurnDispatchStartedAt("thr-dispatch"), null);

      store.setTurnDispatchPending("thr-dispatch", true);
      assert.equal(store.isTurnDispatchPending("thr-dispatch"), true);
      assert.equal(store.getTurnDispatchStartedAt("thr-dispatch"), 1_000_000);

      // Repeated set(true) preserves the original dispatch timestamp.
      nowMs = 1_000_400;
      store.setTurnDispatchPending("thr-dispatch", true);
      assert.equal(store.getTurnDispatchStartedAt("thr-dispatch"), 1_000_000);

      // turn/started reuses recent dispatch timestamp and clears pending state.
      nowMs = 1_001_200;
      store.handleMessage(
        rpc("turn/started", {
          threadId: "thr-dispatch",
          turn: { id: "turn-1" },
        }),
      );
      flush();
      assert.equal(store.isTurnDispatchPending("thr-dispatch"), false);
      assert.equal(store.getTurnDispatchStartedAt("thr-dispatch"), null);
      assert.equal(store.turnStartedAt, 1_000_000);

      // Stale dispatch timestamp (>= 30s) falls back to Date.now().
      nowMs = 2_000_000;
      store.setTurnDispatchPending("thr-dispatch", true);
      nowMs = 2_035_000;
      store.handleMessage(
        rpc("turn/started", {
          threadId: "thr-dispatch",
          turn: { id: "turn-2" },
        }),
      );
      flush();
      assert.equal(store.turnStartedAt, 2_035_000);

      // setTurnDispatchPending(false) clears timestamp cleanly.
      nowMs = 3_000_000;
      store.setTurnDispatchPending("thr-dispatch", true);
      assert.equal(store.getTurnDispatchStartedAt("thr-dispatch"), 3_000_000);
      store.setTurnDispatchPending("thr-dispatch", false);
      assert.equal(store.getTurnDispatchStartedAt("thr-dispatch"), null);

      // markStarting() clears timestamp cleanly.
      nowMs = 4_000_000;
      store.setTurnDispatchPending("thr-dispatch", true);
      assert.equal(store.getTurnDispatchStartedAt("thr-dispatch"), 4_000_000);
      store.markStarting();
      assert.equal(store.isTurnDispatchPending("thr-dispatch"), false);
      assert.equal(store.getTurnDispatchStartedAt("thr-dispatch"), null);
    });
  } finally {
    Date.now = prevNow;
  }
});

test("AppStore hydrateItems orders newest-first inProgress turn and keeps open items accepting live deltas", () => {
  withMockRaf(({ flush }) => {
    resetStoreToThread("thr-hydrate-1", flush);

    store.hydrateItems([
      {
        id: "turn-live",
        status: "inProgress",
        startedAt: 1_700_000_020,
        items: [
          {
            id: "agent-open",
            type: "agentMessage",
            text: "Start ",
            phase: null,
            memoryCitation: null,
          },
          {
            id: "agent-done",
            type: "agentMessage",
            text: "Done.",
            status: "completed",
            phase: null,
            memoryCitation: null,
          },
        ],
      },
      {
        id: "turn-prev",
        status: "completed",
        items: [
          {
            id: "agent-prev",
            type: "agentMessage",
            text: "Previous",
            phase: null,
            memoryCitation: null,
          },
        ],
      },
    ]);
    flush();

    assert.equal(store.turnStatus, "inProgress");
    assert.equal(store.activeTurnId, "turn-live");
    assert.equal(store.turnStartedAt, 1_700_000_020 * 1000);
    assert.deepEqual(
      store.items.map((entry) => entry.id),
      ["agent-prev", "agent-open", "agent-done"],
    );
    assert.equal(store.items[0].completed, true);
    assert.equal(store.items[1].completed, false);
    assert.equal(store.items[2].completed, true);

    store.handleMessage(
      rpc("item/agentMessage/delta", {
        threadId: "thr-hydrate-1",
        turnId: "turn-live",
        itemId: "agent-open",
        delta: "streamed",
      }),
    );
    // Finished turn item must ignore late deltas.
    store.handleMessage(
      rpc("item/agentMessage/delta", {
        threadId: "thr-hydrate-1",
        turnId: "turn-prev",
        itemId: "agent-prev",
        delta: " ignored",
      }),
    );
    // Prematurely completed item in the active turn reopens for a matching live delta.
    store.handleMessage(
      rpc("item/agentMessage/delta", {
        threadId: "thr-hydrate-1",
        turnId: "turn-live",
        itemId: "agent-done",
        delta: "+",
      }),
    );
    flush();

    assert.equal(store.items.find((entry) => entry.id === "agent-prev")?.agentText, "Previous");
    assert.equal(
      store.items.find((entry) => entry.id === "agent-open")?.agentText,
      "Start streamed",
    );
    assert.equal(
      store.items.find((entry) => entry.id === "agent-open")?.raw.text,
      "Start streamed",
    );
    assert.equal(store.items.find((entry) => entry.id === "agent-done")?.agentText, "Done.+");
    assert.equal(store.items.find((entry) => entry.id === "agent-done")?.completed, false);
  });
});

test("AppStore preserves __engine/degraded state across attachThread", () => {
  withMockRaf(({ flush }) => {
    resetStoreToThread("thr-degraded-1", flush);

    store.handleMessage(
      rpc("__engine/degraded", {
        message: "Sidecar pipe restarted in degraded mode",
      }),
    );
    flush();
    assert.equal(store.connection, "degraded");
    assert.equal(store.degradedReason, "Sidecar pipe restarted in degraded mode");
    assert.equal(store.errorText, "Sidecar pipe restarted in degraded mode");

    store.attachThread(makeThread("thr-degraded-2"), "/workspace/project");
    flush();
    assert.equal(store.connection, "degraded");
    assert.equal(store.degradedReason, "Sidecar pipe restarted in degraded mode");
    assert.equal(store.errorText, "Sidecar pipe restarted in degraded mode");

    // Reset back to clean starting state so subsequent tests are unaffected.
    store.markStarting();
    flush();
    assert.equal(store.connection, "starting");
    assert.equal(store.degradedReason, null);
  });
});

test("AppStore ignores unsupported programmatic server requests such as item/tool/call", () => {
  withMockRaf(({ flush }) => {
    resetStoreToThread("thr-req-1", flush);

    store.handleMessage({
      jsonrpc: "2.0",
      id: "req-tool-1",
      method: "item/tool/call",
      params: { threadId: "thr-req-1", tool: "custom_tool" },
    });
    flush();
    assert.equal(store.serverRequests.length, 0);

    // Interactive approval requests are still queued and cleared on resolution.
    store.handleMessage({
      jsonrpc: "2.0",
      id: "req-approval-1",
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr-req-1", command: "echo hi" },
    });
    flush();
    assert.equal(store.serverRequests.length, 1);
    assert.equal(store.serverRequests[0].id, "req-approval-1");

    store.handleMessage(rpc("serverRequest/resolved", { requestId: "req-approval-1" }));
    flush();
    assert.equal(store.serverRequests.length, 0);
  });
});

test("SideChatRegistry hydrateItems restores inProgress turn state and routes new live deltas, and AppStore migrates backgroundThreadIds on rollback", () => {
  withMockRaf(({ flush }) => {
    const registry = new SideChatRegistry();
    try {
      const session = registry.ensureSession("sess-hydrate", "/repo/side");
      session.threadId = "side-thr-hydrate";

      (
        registry as unknown as {
          hydrateItemsInternal(id: string, target: typeof session, turns: unknown[]): void;
        }
      ).hydrateItemsInternal("sess-hydrate", session, [
        {
          id: "side-turn-live",
          status: "inProgress",
          startedAt: 1_700_000_050,
          items: [
            {
              id: "side-msg-1",
              type: "agentMessage",
              text: "Seeded",
              phase: null,
              memoryCitation: null,
            },
          ],
        },
        {
          id: "side-turn-old",
          status: "completed",
          startedAt: 1_700_000_010,
          items: [
            {
              id: "side-msg-0",
              type: "agentMessage",
              text: "Earlier",
              phase: null,
              memoryCitation: null,
            },
          ],
        },
      ]);
      flush();

      const hydrated = registry.getSession("sess-hydrate");
      if (!hydrated) throw new Error("Expected sess-hydrate to exist");
      assert.equal(hydrated.turnStatus, "inProgress");
      assert.equal(hydrated.activeTurnId, "side-turn-live");
      assert.equal(hydrated.turnStartedAt, 1_700_000_050 * 1000);
      assert.deepEqual(
        hydrated.items.map((entry) => entry.id),
        ["side-msg-0", "side-msg-1"],
      );

      // Live deltas for both pre-hydrated active item and a new item must arrive cleanly.
      registry.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "side-thr-hydrate",
          turnId: "side-turn-live",
          itemId: "side-msg-1",
          delta: " + more",
        }),
      );
      registry.handleMessage(
        rpc("item/agentMessage/delta", {
          threadId: "side-thr-hydrate",
          turnId: "side-turn-live",
          itemId: "side-msg-2",
          delta: "Live chunk",
        }),
      );
      flush();
      assert.equal(
        registry.getSession("sess-hydrate")?.items.find((entry) => entry.id === "side-msg-1")
          ?.agentText,
        "Seeded + more",
      );
      assert.equal(
        registry.getSession("sess-hydrate")?.items.find((entry) => entry.id === "side-msg-2")
          ?.agentText,
        "Live chunk",
      );
    } finally {
      registry.resetAll();
    }

    // Verify rollback migrates backgroundThreadIds so notifications on the replacement thread
    // remain suppressed as background traffic while the replaced id is removed.
    resetStoreToThread("thr-main-bg", flush);
    store.registerBackgroundThread("bg-old-1");
    store.syncThreadAfterRollback(makeThread("bg-new-1"), "bg-old-1");
    flush();

    store.handleMessage(
      rpc("model/rerouted", {
        threadId: "bg-new-1",
        turnId: "t-bg",
        fromModel: "model-a",
        toModel: "model-b",
      }),
    );
    flush();
    assert.equal(
      store.realtimeSignals.some((sig) => sig.threadId === "bg-new-1"),
      false,
    );

    store.handleMessage(
      rpc("model/rerouted", {
        threadId: "bg-old-1",
        turnId: "t-bg",
        fromModel: "model-a",
        toModel: "model-b",
      }),
    );
    flush();
    assert.equal(
      store.realtimeSignals.some((sig) => sig.threadId === "bg-old-1"),
      true,
    );

    store.unregisterBackgroundThread("bg-new-1");
    store.markStarting();
    flush();
  });
});

test("Wave 3 regressions: isConnected, hydrateItems timestamps, empty plan clear, non-active revert, and completion status", () => {
  withMockRaf(({ flush }) => {
    store.markStarting();
    flush();
    assert.equal(store.isConnected, false);

    store.attachThread(makeThread("thr-ready"), "/repo");
    flush();
    assert.equal(store.connection, "ready");
    assert.equal(store.isConnected, true);

    store.handleMessage(rpc("__engine/degraded", { reason: "slow" }));
    flush();
    assert.equal(store.connection, "degraded");
    assert.equal(store.isConnected, true);

    store.handleMessage(rpc("__engine/exited", {}));
    flush();
    assert.equal(store.connection, "dead");
    assert.equal(store.isConnected, false);

    // Hydrate tied descending partial timestamps + non-finite startedAt.
    resetStoreToThread("thr-tied", flush);
    store.hydrateItems([
      {
        id: "turn-live",
        status: "inProgress",
        startedAt: Number.POSITIVE_INFINITY as unknown as number,
        items: [{ id: "u-live", type: "userMessage", content: [{ type: "text", text: "live" }] }],
      },
      {
        id: "turn-old-1",
        status: "completed",
        startedAt: 100,
        items: [{ id: "u-old-1", type: "userMessage", content: [{ type: "text", text: "old-1" }] }],
      },
      {
        id: "turn-old-2",
        status: "completed",
        startedAt: 100,
        items: [{ id: "u-old-2", type: "userMessage", content: [{ type: "text", text: "old-2" }] }],
      },
    ]);
    flush();
    assert.equal(store.items[store.items.length - 1]?.id, "u-live");
    assert.equal(Number.isFinite(store.turnStartedAt ?? Number.NaN), true);

    // Explicit empty plan clears turnPlanByThread and sideChat session turnPlan.
    store.handleMessage(
      rpc("turn/plan/updated", {
        threadId: "thr-tied",
        turnId: "turn-live",
        plan: [{ step: "Step 1", status: "inProgress" }],
      }),
    );
    flush();
    assert.ok(store.turnPlanByThread["thr-tied"]);

    store.handleMessage(
      rpc("turn/plan/updated", {
        threadId: "thr-tied",
        turnId: "turn-live",
        plan: [],
      }),
    );
    flush();
    assert.equal(Object.hasOwn(store.turnPlanByThread, "thr-tied"), false);

    // Non-active thread/reverted clears diff and plan for that thread.
    store.handleMessage(
      rpc("turn/diff/updated", {
        threadId: "thr-other",
        turnId: "t-other",
        diff: "diff --git a/x b/x\n",
      }),
    );
    store.handleMessage(
      rpc("turn/plan/updated", {
        threadId: "thr-other",
        turnId: "t-other",
        plan: [{ step: "Other", status: "pending" }],
      }),
    );
    flush();
    assert.ok(store.lastTurnDiffByThread["thr-other"]);
    assert.ok(store.turnPlanByThread["thr-other"]);

    store.handleMessage(
      rpc("thread/reverted", { threadId: "thr-other" }),
    );
    flush();
    assert.equal(Object.hasOwn(store.lastTurnDiffByThread, "thr-other"), false);
    assert.equal(Object.hasOwn(store.turnPlanByThread, "thr-other"), false);

    // Completion status records failed / interrupted / completed.
    store.handleMessage(
      rpc("turn/completed", {
        threadId: "thr-tied",
        turn: { id: "turn-live", status: "failed", items: [], error: { message: "boom" } },
      }),
    );
    flush();
    assert.equal(store.lastCompletedStatusByThread["thr-tied"], "failed");

    store.handleMessage(
      rpc("turn/completed", {
        threadId: "thr-tied",
        turn: { id: "turn-2", status: "interrupted", items: [] },
      }),
    );
    flush();
    assert.equal(store.lastCompletedStatusByThread["thr-tied"], "interrupted");

    store.handleMessage(
      rpc("turn/completed", {
        threadId: "thr-tied",
        turn: { id: "turn-3", status: "completed", items: [] },
      }),
    );
    flush();
    assert.equal(store.lastCompletedStatusByThread["thr-tied"], "completed");

    // SideChat empty plan clears session.turnPlan.
    const registry = new SideChatRegistry();
    try {
      const sess = registry.ensureSession("sess-plan", "/repo");
      sess.threadId = "side-thr-plan";
      registry.handleMessage(
        rpc("turn/plan/updated", {
          threadId: "side-thr-plan",
          turnId: "t-1",
          plan: [{ step: "Plan A", status: "pending" }],
        }),
      );
      flush();
      assert.ok(registry.getSession("sess-plan")?.turnPlan);
      registry.handleMessage(
        rpc("turn/plan/updated", {
          threadId: "side-thr-plan",
          turnId: "t-1",
          plan: [],
        }),
      );
      flush();
      assert.equal(registry.getSession("sess-plan")?.turnPlan, null);
    } finally {
      registry.resetAll();
    }

    store.markStarting();
    flush();
  });
});
