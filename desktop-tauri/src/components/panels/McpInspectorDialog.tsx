import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import {
  callMcpServerTool,
  isVisibleMcpServer,
  readMcpResource,
} from "../../lib/api/advanced";
import type { JsonValue } from "../../lib/protocol/serde_json/JsonValue";
import type { McpAuthStatus } from "../../lib/protocol/v2/McpAuthStatus";
import type { McpServerStatus } from "../../lib/protocol/v2/McpServerStatus";
import type { Tool } from "../../lib/protocol/Tool";
import {
  redactJsonSecrets,
  redactText,
  safeJsonStringify,
} from "../../lib/security/redaction";
import { Icon } from "../icons";
import "./advanced-dialogs.css";

export interface McpInspectorDialogProps {
  open: boolean;
  onClose: () => void;
  threadId: string | null;
  servers: McpServerStatus[];
  initialServerName?: string | null;
}

type InspectorTab = "tools" | "resources";

type InspectorOutput = {
  kind: "tool" | "resource";
  label: string;
  isError?: boolean;
  data: unknown;
};

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err);
}

function mcpAuthMeta(status: McpAuthStatus): {
  label: string;
  tone: "success" | "warning" | "neutral";
} {
  switch (status) {
    case "notLoggedIn":
      return { label: "Sign-in required", tone: "warning" };
    case "oAuth":
      return { label: "Signed in (OAuth)", tone: "success" };
    case "bearerToken":
      return { label: "Bearer token", tone: "success" };
    case "unsupported":
      return { label: "Ready", tone: "success" };
  }
}

function safeWebsiteUrl(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function toolEntriesForServer(server: McpServerStatus | null): Array<{ key: string; tool: Tool }> {
  if (!server?.tools) return [];
  const entries: Array<{ key: string; tool: Tool }> = [];
  for (const [key, tool] of Object.entries(server.tools)) {
    if (tool) {
      entries.push({ key, tool });
    }
  }
  return entries;
}

function defaultUriForServer(server: McpServerStatus | null): string {
  if (!server) return "";
  if (Array.isArray(server.resources) && server.resources.length > 0 && server.resources[0]?.uri) {
    return server.resources[0].uri;
  }
  if (
    Array.isArray(server.resourceTemplates) &&
    server.resourceTemplates.length > 0 &&
    server.resourceTemplates[0]?.uriTemplate
  ) {
    return server.resourceTemplates[0].uriTemplate;
  }
  return "";
}

function sampleValueForSchema(schema: unknown, depth = 0): unknown {
  if (depth > 3 || !schema || typeof schema !== "object") return "";
  const record = schema as Record<string, unknown>;
  if ("default" in record && record.default !== undefined) {
    return record.default;
  }
  if (Array.isArray(record.enum) && record.enum.length > 0) {
    return record.enum[0];
  }
  const type = Array.isArray(record.type) ? record.type[0] : record.type;
  switch (type) {
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object": {
      const props = record.properties;
      if (props && typeof props === "object" && !Array.isArray(props)) {
        const obj: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(props)) {
          obj[k] = sampleValueForSchema(v, depth + 1);
        }
        return obj;
      }
      return {};
    }
    case "null":
      return null;
    case "string":
    default:
      return "";
  }
}

function buildSampleArgsText(inputSchema: JsonValue | undefined): string {
  if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
    return "{}";
  }
  const props = (inputSchema as Record<string, unknown>).properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) {
    return "{}";
  }
  const keys = Object.keys(props);
  if (keys.length === 0) return "{}";
  const sample: Record<string, unknown> = {};
  for (const key of keys) {
    sample[key] = sampleValueForSchema((props as Record<string, unknown>)[key], 1);
  }
  return safeJsonStringify(sample, 2);
}

function walkAndRedactStrings(
  value: unknown,
  seen: WeakSet<object>,
  categories: Set<string>,
): { value: unknown; count: number } {
  if (typeof value === "string") {
    const res = redactText(value);
    for (const category of res.categories) {
      categories.add(category);
    }
    return { value: res.text, count: res.count };
  }
  if (value === null || typeof value !== "object") {
    return { value, count: 0 };
  }
  if (seen.has(value)) {
    return { value: "[Circular]", count: 0 };
  }
  seen.add(value);

  if (Array.isArray(value)) {
    let count = 0;
    const next = value.map((item) => {
      const child = walkAndRedactStrings(item, seen, categories);
      count += child.count;
      return child.value;
    });
    return { value: next, count };
  }

  let count = 0;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const child = walkAndRedactStrings(entry, seen, categories);
    count += child.count;
    out[key] = child.value;
  }
  return { value: out, count };
}

function redactResultForDisplay(data: unknown): {
  text: string;
  count: number;
  categories: string[];
} {
  const jsonResult = redactJsonSecrets(data);
  const categories = new Set<string>(jsonResult.categories);
  const walked = walkAndRedactStrings(jsonResult.value, new WeakSet<object>(), categories);
  const totalCount = jsonResult.count + walked.count;
  return {
    text: safeJsonStringify(walked.value, 2),
    count: totalCount,
    categories: Array.from(categories),
  };
}

export function McpInspectorDialog({
  open,
  onClose,
  threadId,
  servers,
  initialServerName = null,
}: McpInspectorDialogProps): ReactElement | null {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const sessionRef = useRef(0);
  const callSeqRef = useRef(0);
  const appliedInitialServerRef = useRef<string | null>(null);
  const prevInitialServerNameRef = useRef<string | null>(null);
  const userSelectedServerRef = useRef(false);
  const uriTouchedRef = useRef(false);
  const uriInputRef = useRef("");
  const pointerDownOnBackdropRef = useRef(false);
  const escapeClosingRef = useRef(false);
  const programmaticCloseRef = useRef(false);
  const escapeResetTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const visibleServers = useMemo(() => servers.filter(isVisibleMcpServer), [servers]);
  const activeThreadId =
    typeof threadId === "string" && threadId.trim() ? threadId.trim() : null;

  const [selectedServerName, setSelectedServerName] = useState<string>("");
  const [activeTab, setActiveTab] = useState<InspectorTab>("tools");
  const [selectedToolKey, setSelectedToolKey] = useState<string>("");
  const [argsText, setArgsText] = useState<string>("{}");
  const [argsError, setArgsError] = useState<string | null>(null);
  const [uriInput, setUriInput] = useState<string>("");
  const [uriError, setUriError] = useState<string | null>(null);

  const [running, setRunning] = useState(false);
  const [execError, setExecError] = useState<string | null>(null);
  const [output, setOutput] = useState<InspectorOutput | null>(null);
  const [redactOutput, setRedactOutput] = useState(true);
  const [copiedOutput, setCopiedOutput] = useState(false);

  uriInputRef.current = uriInput;

  const titleId = useId();
  const serverSelectId = useId();
  const toolSelectId = useId();
  const argsTextareaId = useId();
  const uriInputId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionRef.current += 1;
      callSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (escapeResetTimerRef.current !== null) {
        window.clearTimeout(escapeResetTimerRef.current);
        escapeResetTimerRef.current = null;
      }
    };
  }, []);

  // Manage <dialog> modal state and reset transient inspector state on open/close.
  useEffect(() => {
    sessionRef.current += 1;
    callSeqRef.current += 1;
    pointerDownOnBackdropRef.current = false;
    escapeClosingRef.current = false;

    const dialog = dialogRef.current;

    if (!open) {
      appliedInitialServerRef.current = null;
      prevInitialServerNameRef.current = null;
      userSelectedServerRef.current = false;
      uriTouchedRef.current = false;
      uriInputRef.current = "";
      setSelectedServerName("");
      setSelectedToolKey("");
      setUriInput("");
      if (dialog) {
        if (typeof dialog.close === "function") {
          if (dialog.open) {
            programmaticCloseRef.current = true;
            dialog.close();
          }
        } else {
          dialog.removeAttribute("open");
        }
      }
      return () => {
        sessionRef.current += 1;
      };
    }

    if (dialog) {
      programmaticCloseRef.current = false;
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
    }

    appliedInitialServerRef.current = null;
    prevInitialServerNameRef.current = null;
    userSelectedServerRef.current = false;
    uriTouchedRef.current = false;

    setActiveTab("tools");
    setArgsText("{}");
    setArgsError(null);
    setUriError(null);
    setRunning(false);
    setExecError(null);
    setOutput(null);
    setRedactOutput(true);
    setCopiedOutput(false);

    closeButtonRef.current?.focus();

    return () => {
      sessionRef.current += 1;
      callSeqRef.current += 1;
      if (dialog) {
        if (typeof dialog.close === "function") {
          if (dialog.open) {
            programmaticCloseRef.current = true;
            dialog.close();
          }
        } else {
          dialog.removeAttribute("open");
        }
      }
    };
  }, [open]);

  const activeServer = useMemo(
    () =>
      visibleServers.find((s) => s.name === selectedServerName) ??
      visibleServers[0] ??
      null,
    [visibleServers, selectedServerName],
  );

  const toolsList = useMemo(() => toolEntriesForServer(activeServer), [activeServer]);

  const activeTool = useMemo(
    () =>
      toolsList.find((entry) => entry.key === selectedToolKey) ??
      toolsList[0] ??
      null,
    [toolsList, selectedToolKey],
  );

  // Sync initialServerName (including async servers arrival) and active server/tool/URI defaults.
  useEffect(() => {
    if (!open) return;

    const normalizedInitial = initialServerName?.trim() || null;
    if (prevInitialServerNameRef.current !== normalizedInitial) {
      prevInitialServerNameRef.current = normalizedInitial;
      appliedInitialServerRef.current = null;
      userSelectedServerRef.current = false;
    }

    if (
      normalizedInitial &&
      appliedInitialServerRef.current !== normalizedInitial &&
      !userSelectedServerRef.current
    ) {
      const match = visibleServers.find((s) => s.name === normalizedInitial);
      if (match) {
        const tools = toolEntriesForServer(match);
        const nextUri = defaultUriForServer(match);
        appliedInitialServerRef.current = match.name;
        callSeqRef.current += 1;
        uriTouchedRef.current = false;
        uriInputRef.current = nextUri;
        setSelectedServerName(match.name);
        setSelectedToolKey(tools[0]?.key ?? "");
        setArgsText("{}");
        setArgsError(null);
        setUriInput(nextUri);
        setUriError(null);
        setRunning(false);
        setExecError(null);
        setOutput(null);
        return;
      }
    }

    if (!activeServer) {
      if (selectedServerName !== "") {
        setSelectedServerName("");
      }
      if (selectedToolKey !== "") {
        setSelectedToolKey("");
      }
      if (!uriTouchedRef.current && uriInputRef.current !== "") {
        uriInputRef.current = "";
        setUriInput("");
      }
      return;
    }

    if (activeServer.name !== selectedServerName) {
      const tools = toolEntriesForServer(activeServer);
      const nextUri = defaultUriForServer(activeServer);
      uriTouchedRef.current = false;
      uriInputRef.current = nextUri;
      setSelectedServerName(activeServer.name);
      setSelectedToolKey(tools[0]?.key ?? "");
      setUriInput(nextUri);
      return;
    }

    if (activeTool && activeTool.key !== selectedToolKey) {
      setSelectedToolKey(activeTool.key);
    } else if (!activeTool && selectedToolKey !== "") {
      setSelectedToolKey("");
    }

    if (!uriTouchedRef.current && uriInputRef.current === "") {
      const nextUri = defaultUriForServer(activeServer);
      if (nextUri) {
        uriInputRef.current = nextUri;
        setUriInput(nextUri);
      }
    }
  }, [
    open,
    initialServerName,
    visibleServers,
    activeServer,
    activeTool,
    selectedServerName,
    selectedToolKey,
  ]);

  // Reliable Escape handling across both native <dialog> browsers and jsdom.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      escapeClosingRef.current = true;
      if (escapeResetTimerRef.current !== null) {
        window.clearTimeout(escapeResetTimerRef.current);
      }
      escapeResetTimerRef.current = window.setTimeout(() => {
        escapeClosingRef.current = false;
        escapeResetTimerRef.current = null;
      }, 50);
      onCloseRef.current();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  const redactedDisplay = useMemo(() => {
    if (!output) return { text: "", count: 0, categories: [] as string[] };
    return redactResultForDisplay(output.data);
  }, [output]);

  const rawDisplay = useMemo(() => {
    if (!output) return "";
    return safeJsonStringify(output.data, 2);
  }, [output]);

  const displayedExecError = useMemo(() => {
    if (!execError) return null;
    return redactOutput ? redactText(execError).text : execError;
  }, [execError, redactOutput]);

  if (!open) {
    return null;
  }

  const handleServerChange = (nextName: string) => {
    userSelectedServerRef.current = true;
    const nextServer = visibleServers.find((s) => s.name === nextName) ?? null;
    const tools = toolEntriesForServer(nextServer);
    const nextUri = defaultUriForServer(nextServer);
    callSeqRef.current += 1;
    uriTouchedRef.current = false;
    uriInputRef.current = nextUri;
    setSelectedServerName(nextName);
    setSelectedToolKey(tools[0]?.key ?? "");
    setArgsText("{}");
    setArgsError(null);
    setUriInput(nextUri);
    setUriError(null);
    setRunning(false);
    setExecError(null);
    setOutput(null);
  };

  const handleToolChange = (nextKey: string) => {
    setSelectedToolKey(nextKey);
    setArgsText("{}");
    setArgsError(null);
  };

  const handleTabKeyDown = (index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const order: InspectorTab[] = ["tools", "resources"];
    let nextIndex: number;
    switch (event.key) {
      case "ArrowRight":
        nextIndex = (index + 1) % order.length;
        break;
      case "ArrowLeft":
        nextIndex = (index - 1 + order.length) % order.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = order.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const nextTab = order[nextIndex];
    if (!nextTab) return;
    setActiveTab(nextTab);
    tabRefs.current[nextIndex]?.focus();
  };

  const handleRunTool = async () => {
    if (!activeServer || !activeTool || running || !activeThreadId) return;

    const trimmed = argsText.trim();
    if (!trimmed) {
      setArgsError("Arguments must be a valid JSON object (e.g. {}).");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      setArgsError(`Invalid JSON arguments: ${errorMessage(err)}`);
      return;
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setArgsError("Arguments must be a JSON object (e.g. {}).");
      return;
    }

    const toolName = activeTool.tool.name || activeTool.key;
    const session = sessionRef.current;
    const seq = ++callSeqRef.current;

    setArgsError(null);
    setExecError(null);
    setRunning(true);
    setCopiedOutput(false);

    try {
      const response = await callMcpServerTool({
        threadId: activeThreadId,
        server: activeServer.name,
        tool: toolName,
        arguments: parsed as JsonValue,
      });
      if (!mountedRef.current || session !== sessionRef.current || seq !== callSeqRef.current) {
        return;
      }
      setOutput({
        kind: "tool",
        label: `${activeServer.name}.${toolName}`,
        isError: Boolean(response?.isError),
        data: response,
      });
    } catch (err) {
      if (!mountedRef.current || session !== sessionRef.current || seq !== callSeqRef.current) {
        return;
      }
      setExecError(errorMessage(err) || "Failed to execute MCP tool.");
    } finally {
      if (mountedRef.current && session === sessionRef.current && seq === callSeqRef.current) {
        setRunning(false);
      }
    }
  };

  const handleReadResource = async () => {
    if (!activeServer || running) return;
    const trimmedUri = uriInput.trim();
    if (!trimmedUri) {
      setUriError("Resource URI is required.");
      return;
    }

    const session = sessionRef.current;
    const seq = ++callSeqRef.current;

    setUriError(null);
    setExecError(null);
    setRunning(true);
    setCopiedOutput(false);

    try {
      const response = await readMcpResource({
        threadId: activeThreadId,
        server: activeServer.name,
        uri: trimmedUri,
      });
      if (!mountedRef.current || session !== sessionRef.current || seq !== callSeqRef.current) {
        return;
      }
      setOutput({
        kind: "resource",
        label: trimmedUri,
        data: response,
      });
    } catch (err) {
      if (!mountedRef.current || session !== sessionRef.current || seq !== callSeqRef.current) {
        return;
      }
      setExecError(errorMessage(err) || "Failed to read MCP resource.");
    } finally {
      if (mountedRef.current && session === sessionRef.current && seq === callSeqRef.current) {
        setRunning(false);
      }
    }
  };

  const handleCopyOutput = async () => {
    if (!output) return;
    const text = redactOutput ? redactedDisplay.text : rawDisplay;
    try {
      await navigator.clipboard?.writeText(text);
      if (!mountedRef.current) return;
      setCopiedOutput(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setCopiedOutput(false);
        }
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // Ignore clipboard failures.
    }
  };

  const authMeta = activeServer ? mcpAuthMeta(activeServer.authStatus) : null;
  const resourcesList = activeServer?.resources ?? [];
  const templatesList = activeServer?.resourceTemplates ?? [];
  const websiteUrl = safeWebsiteUrl(activeServer?.serverInfo?.websiteUrl);
  const displayedText = redactOutput ? redactedDisplay.text : rawDisplay;

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="advanced-dialog advanced-dialog--wide"
      onClose={() => {
        if (dialogRef.current?.open) return;
        if (programmaticCloseRef.current) {
          programmaticCloseRef.current = false;
          return;
        }
        if (openRef.current) onCloseRef.current();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (escapeClosingRef.current) {
          escapeClosingRef.current = false;
          return;
        }
        onCloseRef.current();
      }}
      onPointerDown={(event) => {
        pointerDownOnBackdropRef.current =
          event.button === 0 && event.target === dialogRef.current;
      }}
      onPointerCancel={() => {
        pointerDownOnBackdropRef.current = false;
      }}
      onClick={(event) => {
        const startedOnBackdrop = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = false;
        if (startedOnBackdrop && event.target === dialogRef.current) {
          onCloseRef.current();
        }
      }}
    >
      <div className="advanced-dialog__shell">
        <header className="advanced-dialog__header">
          <div className="advanced-dialog__header-main">
            <Icon name="plug" size={16} />
            <h2 id={titleId} className="advanced-dialog__title">
              MCP Inspector
            </h2>
            {activeServer && authMeta && (
              <span
                className={`advanced-dialog__badge advanced-dialog__badge--${authMeta.tone}`}
                data-auth-status={activeServer.authStatus}
              >
                {authMeta.label}
              </span>
            )}
          </div>
          <div className="advanced-dialog__header-actions">
            <button
              ref={closeButtonRef}
              type="button"
              className="advanced-dialog__close"
              onClick={onClose}
              aria-label="Close MCP Inspector"
              title="Close"
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </header>

        <div className="advanced-dialog__body">
          {visibleServers.length === 0 ? (
            <div className="advanced-dialog__empty">
              <Icon name="plug" size={20} />
              <p className="advanced-dialog__empty-title">No MCP servers available</p>
              <p className="advanced-dialog__muted">
                {servers.length > 0
                  ? "Only hidden cloud connectors were reported. Configure a local or HTTP MCP server to inspect its tools and resources."
                  : "No MCP servers are configured or connected right now."}
              </p>
            </div>
          ) : (
            <>
              <div className="advanced-dialog__toolbar">
                <div className="advanced-dialog__field advanced-dialog__toolbar-select">
                  <label htmlFor={serverSelectId} className="advanced-dialog__label">
                    MCP Server
                  </label>
                  <select
                    id={serverSelectId}
                    className="advanced-dialog__select"
                    value={activeServer?.name ?? ""}
                    onChange={(event) => handleServerChange(event.target.value)}
                  >
                    {visibleServers.map((server) => {
                      const title = server.serverInfo?.title?.trim();
                      const label =
                        title && title !== server.name
                          ? `${title} (${server.name})`
                          : server.name;
                      return (
                        <option key={server.name} value={server.name}>
                          {label}
                        </option>
                      );
                    })}
                  </select>
                </div>

                {activeServer && (
                  <div className="advanced-dialog__toolbar-meta">
                    <span className="advanced-dialog__badge advanced-dialog__badge--neutral">
                      Auth: {activeServer.authStatus}
                    </span>
                    {activeServer.serverInfo?.version && (
                      <span className="advanced-dialog__badge advanced-dialog__badge--neutral">
                        v{activeServer.serverInfo.version}
                      </span>
                    )}
                    <span className="advanced-dialog__badge advanced-dialog__badge--neutral">
                      {toolsList.length} {toolsList.length === 1 ? "tool" : "tools"}
                    </span>
                    <span className="advanced-dialog__badge advanced-dialog__badge--neutral">
                      {resourcesList.length + templatesList.length}{" "}
                      {resourcesList.length + templatesList.length === 1
                        ? "resource"
                        : "resources"}
                    </span>
                    {websiteUrl && (
                      <a
                        href={websiteUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="advanced-dialog__badge advanced-dialog__badge--accent"
                      >
                        Docs
                      </a>
                    )}
                  </div>
                )}
              </div>

              {activeServer?.serverInfo?.description && (
                <p className="advanced-dialog__muted">{activeServer.serverInfo.description}</p>
              )}

              <div className="advanced-dialog__tabs" role="tablist" aria-label="Inspector sections">
                <button
                  ref={(node) => {
                    tabRefs.current[0] = node;
                  }}
                  type="button"
                  role="tab"
                  id="mcp-inspector-tab-tools"
                  aria-selected={activeTab === "tools"}
                  aria-controls="mcp-inspector-panel-tools"
                  tabIndex={activeTab === "tools" ? 0 : -1}
                  className={`advanced-dialog__tab${
                    activeTab === "tools" ? " advanced-dialog__tab--active" : ""
                  }`}
                  onClick={() => setActiveTab("tools")}
                  onKeyDown={(event) => handleTabKeyDown(0, event)}
                >
                  <span>Tools</span>
                  <span className="advanced-dialog__tab-count">{toolsList.length}</span>
                </button>
                <button
                  ref={(node) => {
                    tabRefs.current[1] = node;
                  }}
                  type="button"
                  role="tab"
                  id="mcp-inspector-tab-resources"
                  aria-selected={activeTab === "resources"}
                  aria-controls="mcp-inspector-panel-resources"
                  tabIndex={activeTab === "resources" ? 0 : -1}
                  className={`advanced-dialog__tab${
                    activeTab === "resources" ? " advanced-dialog__tab--active" : ""
                  }`}
                  onClick={() => setActiveTab("resources")}
                  onKeyDown={(event) => handleTabKeyDown(1, event)}
                >
                  <span>Resources</span>
                  <span className="advanced-dialog__tab-count">
                    {resourcesList.length + templatesList.length}
                  </span>
                </button>
              </div>

              {activeTab === "tools" && (
                <section
                  id="mcp-inspector-panel-tools"
                  role="tabpanel"
                  aria-labelledby="mcp-inspector-tab-tools"
                  className="advanced-dialog__section"
                >
                  {!activeThreadId && (
                    <div
                      className="advanced-dialog__alert advanced-dialog__alert--warning"
                      role="status"
                    >
                      <Icon name="info" size={14} />
                      <div className="advanced-dialog__alert-content">
                        Open or select an active conversation thread to run MCP tools.
                      </div>
                    </div>
                  )}

                  {toolsList.length === 0 ? (
                    <div className="advanced-dialog__empty">
                      <Icon name="terminal" size={18} />
                      <p className="advanced-dialog__empty-title">No tools exposed</p>
                      <p className="advanced-dialog__muted">
                        This MCP server did not advertise any callable tools.
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="advanced-dialog__field">
                        <label htmlFor={toolSelectId} className="advanced-dialog__label">
                          Tool
                        </label>
                        <select
                          id={toolSelectId}
                          className="advanced-dialog__select"
                          value={activeTool?.key ?? ""}
                          onChange={(event) => handleToolChange(event.target.value)}
                        >
                          {toolsList.map(({ key, tool }) => {
                            const name = tool.name || key;
                            const label =
                              tool.title && tool.title !== name
                                ? `${name} — ${tool.title}`
                                : name;
                            return (
                              <option key={key} value={key}>
                                {label}
                              </option>
                            );
                          })}
                        </select>
                      </div>

                      {activeTool && (
                        <>
                          <div className="advanced-dialog__card">
                            <div className="advanced-dialog__card-header">
                              <h3 className="advanced-dialog__card-title">
                                {activeTool.tool.title?.trim() || activeTool.tool.name || activeTool.key}
                              </h3>
                              <code className="advanced-dialog__code">
                                {activeTool.tool.name || activeTool.key}
                              </code>
                            </div>
                            <p className="advanced-dialog__muted">
                              {activeTool.tool.description?.trim() ||
                                "No description provided for this tool."}
                            </p>
                            <div className="advanced-dialog__field">
                              <span className="advanced-dialog__label">Input Schema</span>
                              <pre className="advanced-dialog__pre">
                                {safeJsonStringify(activeTool.tool.inputSchema, 2)}
                              </pre>
                            </div>
                          </div>

                          <div className="advanced-dialog__field">
                            <div className="advanced-dialog__field-header">
                              <label htmlFor={argsTextareaId} className="advanced-dialog__label">
                                Arguments (JSON)
                              </label>
                              <div className="advanced-dialog__section-actions">
                                <button
                                  type="button"
                                  className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                                  onClick={() => {
                                    setArgsText(buildSampleArgsText(activeTool.tool.inputSchema));
                                    setArgsError(null);
                                  }}
                                >
                                  Fill sample
                                </button>
                                <button
                                  type="button"
                                  className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                                  onClick={() => {
                                    setArgsText("{}");
                                    setArgsError(null);
                                  }}
                                >
                                  Reset
                                </button>
                              </div>
                            </div>
                            <textarea
                              id={argsTextareaId}
                              className="advanced-dialog__textarea advanced-dialog__textarea--mono"
                              value={argsText}
                              onChange={(event) => {
                                setArgsText(event.target.value);
                                if (argsError) setArgsError(null);
                              }}
                              spellCheck={false}
                              placeholder="{}"
                            />
                          </div>

                          {argsError && (
                            <div
                              className="advanced-dialog__alert advanced-dialog__alert--error"
                              role="alert"
                            >
                              <Icon name="alert" size={14} />
                              <div className="advanced-dialog__alert-content">{argsError}</div>
                            </div>
                          )}

                          <div className="advanced-dialog__section-actions">
                            <button
                              type="button"
                              className="advanced-dialog__btn advanced-dialog__btn--primary"
                              disabled={running || !activeThreadId}
                              title={
                                !activeThreadId
                                  ? "Open or select an active conversation thread to run MCP tools."
                                  : undefined
                              }
                              onClick={() => void handleRunTool()}
                            >
                              {running ? "Running tool…" : "Run tool"}
                            </button>
                          </div>
                        </>
                      )}
                    </>
                  )}
                </section>
              )}

              {activeTab === "resources" && (
                <section
                  id="mcp-inspector-panel-resources"
                  role="tabpanel"
                  aria-labelledby="mcp-inspector-tab-resources"
                  className="advanced-dialog__section"
                >
                  {resourcesList.length === 0 && templatesList.length === 0 ? (
                    <p className="advanced-dialog__muted">
                      No pre-listed resources or templates advertised by this server. You can still
                      enter a URI manually below.
                    </p>
                  ) : (
                    <div className="advanced-dialog__resource-groups">
                      <div className="advanced-dialog__resource-box">
                        <span className="advanced-dialog__label">
                          Resources ({resourcesList.length})
                        </span>
                        {resourcesList.length === 0 ? (
                          <p className="advanced-dialog__muted">None advertised.</p>
                        ) : (
                          <ul className="advanced-dialog__resource-list">
                            {resourcesList.map((resource) => {
                              const selected = uriInput === resource.uri;
                              return (
                                <li key={resource.uri}>
                                  <button
                                    type="button"
                                    className={`advanced-dialog__resource-item${
                                      selected ? " advanced-dialog__resource-item--active" : ""
                                    }`}
                                    onClick={() => {
                                      uriTouchedRef.current = true;
                                      uriInputRef.current = resource.uri;
                                      setUriInput(resource.uri);
                                      setUriError(null);
                                    }}
                                  >
                                    <span className="advanced-dialog__resource-title">
                                      {resource.title?.trim() || resource.name}
                                    </span>
                                    <span className="advanced-dialog__resource-uri">
                                      {resource.uri}
                                    </span>
                                    {resource.description && (
                                      <span className="advanced-dialog__resource-desc">
                                        {resource.description}
                                      </span>
                                    )}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>

                      <div className="advanced-dialog__resource-box">
                        <span className="advanced-dialog__label">
                          Resource Templates ({templatesList.length})
                        </span>
                        {templatesList.length === 0 ? (
                          <p className="advanced-dialog__muted">None advertised.</p>
                        ) : (
                          <ul className="advanced-dialog__resource-list">
                            {templatesList.map((template) => {
                              const selected = uriInput === template.uriTemplate;
                              return (
                                <li key={template.uriTemplate}>
                                  <button
                                    type="button"
                                    className={`advanced-dialog__resource-item${
                                      selected ? " advanced-dialog__resource-item--active" : ""
                                    }`}
                                    onClick={() => {
                                      uriTouchedRef.current = true;
                                      uriInputRef.current = template.uriTemplate;
                                      setUriInput(template.uriTemplate);
                                      setUriError(null);
                                    }}
                                  >
                                    <span className="advanced-dialog__resource-title">
                                      {template.title?.trim() || template.name}
                                    </span>
                                    <span className="advanced-dialog__resource-uri">
                                      {template.uriTemplate}
                                    </span>
                                    {template.description && (
                                      <span className="advanced-dialog__resource-desc">
                                        {template.description}
                                      </span>
                                    )}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="advanced-dialog__field">
                    <label htmlFor={uriInputId} className="advanced-dialog__label">
                      Resource URI
                    </label>
                    <div className="advanced-dialog__uri-row">
                      <input
                        id={uriInputId}
                        type="text"
                        className="advanced-dialog__input advanced-dialog__input--mono"
                        value={uriInput}
                        onChange={(event) => {
                          uriTouchedRef.current = true;
                          uriInputRef.current = event.target.value;
                          setUriInput(event.target.value);
                          if (uriError) setUriError(null);
                        }}
                        placeholder="e.g. file:///path/to/resource"
                        spellCheck={false}
                        autoComplete="off"
                      />
                      <button
                        type="button"
                        className="advanced-dialog__btn advanced-dialog__btn--primary"
                        disabled={running}
                        onClick={() => void handleReadResource()}
                      >
                        {running ? "Reading…" : "Read resource"}
                      </button>
                    </div>
                  </div>

                  {uriError && (
                    <div
                      className="advanced-dialog__alert advanced-dialog__alert--error"
                      role="alert"
                    >
                      <Icon name="alert" size={14} />
                      <div className="advanced-dialog__alert-content">{uriError}</div>
                    </div>
                  )}
                </section>
              )}

              {(displayedExecError || output) && (
                <section className="advanced-dialog__section" aria-label="Inspector output">
                  {displayedExecError && (
                    <div
                      className="advanced-dialog__alert advanced-dialog__alert--error"
                      role="alert"
                    >
                      <Icon name="alert" size={14} />
                      <div className="advanced-dialog__alert-content">{displayedExecError}</div>
                    </div>
                  )}

                  {output && (
                    <div className="advanced-dialog__output-panel">
                      <div className="advanced-dialog__output-header">
                        <div className="advanced-dialog__output-title-row">
                          <h3 className="advanced-dialog__section-title">Result</h3>
                          <code className="advanced-dialog__code">{output.label}</code>
                          {output.isError && (
                            <span className="advanced-dialog__badge advanced-dialog__badge--danger">
                              Tool error
                            </span>
                          )}
                          {redactOutput ? (
                            <span
                              className={`advanced-dialog__badge ${
                                redactedDisplay.count > 0
                                  ? "advanced-dialog__badge--warning"
                                  : "advanced-dialog__badge--success"
                              }`}
                              title={
                                redactedDisplay.categories.length > 0
                                  ? `Categories: ${redactedDisplay.categories.join(", ")}`
                                  : undefined
                              }
                            >
                              <Icon name="shield" size={12} />
                              <span>
                                {redactedDisplay.count > 0
                                  ? `Redacted ${redactedDisplay.count} secret(s)`
                                  : "Redacted output"}
                              </span>
                            </span>
                          ) : (
                            <span className="advanced-dialog__badge advanced-dialog__badge--danger">
                              <Icon name="eye" size={12} />
                              <span>Unredacted output</span>
                            </span>
                          )}
                        </div>

                        <div className="advanced-dialog__output-actions">
                          <button
                            type="button"
                            className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                            onClick={() => setRedactOutput((prev) => !prev)}
                          >
                            <Icon name={redactOutput ? "eye" : "shield"} size={12} />
                            <span>
                              {redactOutput ? "Show unredacted output" : "Hide secrets"}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                            aria-label="Copy output"
                            onClick={() => void handleCopyOutput()}
                          >
                            <Icon name={copiedOutput ? "check" : "copy"} size={12} />
                            <span>{copiedOutput ? "Copied" : "Copy"}</span>
                          </button>
                        </div>
                      </div>

                      <pre className="advanced-dialog__output-pre">{displayedText}</pre>
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>

        <footer className="advanced-dialog__footer">
          <button
            type="button"
            className="advanced-dialog__btn advanced-dialog__btn--secondary"
            onClick={onClose}
          >
            Close
          </button>
        </footer>
      </div>
    </dialog>
  );
}
