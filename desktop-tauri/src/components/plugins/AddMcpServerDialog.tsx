import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { writeConfigValue } from "../../lib/api/config";
import { reloadMcpServers } from "../../lib/api/plugins";
import { errorMessage, mcpServerKeyPath } from "../../lib/plugins";
import type { JsonValue } from "../../lib/protocol/serde_json/JsonValue";
import { store } from "../../store/appStore";

export interface AddMcpServerDialogProps {
  open: boolean;
  onClose(): void;
  onAdded(): void;
}

type TransportKind = "stdio" | "http";

const SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseShellArgs(input: string): { args: string[]; error?: string } {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\") {
        if (i + 1 >= input.length) {
          return { args: [], error: "Unterminated escape sequence in arguments." };
        }
        const next = input[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
    } else if (ch === '"') {
      inDouble = true;
      hasToken = true;
    } else if (ch === "\\") {
      if (i + 1 >= input.length) {
        return { args: [], error: "Trailing backslash in arguments." };
      }
      current += input[i + 1];
      i += 1;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (inSingle) {
    return { args: [], error: "Unterminated single quote in arguments." };
  }
  if (inDouble) {
    return { args: [], error: "Unterminated double quote in arguments." };
  }
  if (hasToken) {
    args.push(current);
  }
  return { args };
}

function parseEnvLines(input: string): { env: Record<string, string>; error?: string } {
  const env: Record<string, string> = {};
  const lines = input.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i].replace(/\r$/, "");
    if (!rawLine.trim()) continue;
    const eqIdx = rawLine.indexOf("=");
    if (eqIdx <= 0) {
      return {
        env: {},
        error: `Environment variable line ${i + 1} must use KEY=VALUE format.`,
      };
    }
    const key = rawLine.slice(0, eqIdx).trim();
    if (
      !ENV_VAR_NAME_RE.test(key) ||
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype"
    ) {
      return {
        env: {},
        error: `Environment variable line ${i + 1} has an invalid variable name '${key}'.`,
      };
    }
    env[key] = rawLine.slice(eqIdx + 1);
  }
  return { env };
}

function isAllowedMcpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") {
      return parsed.hostname.length > 0;
    }
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    }
    return false;
  } catch {
    return false;
  }
}

/** Native modal dialog: writes `mcp_servers.<name>` in user config and reloads MCPs. */
export function AddMcpServerDialog({
  open,
  onClose,
  onAdded,
}: AddMcpServerDialogProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const busyRef = useRef(false);
  const attemptRef = useRef(0);

  const [name, setName] = useState("");
  const [transport, setTransport] = useState<TransportKind>("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [envText, setEnvText] = useState("");
  const [url, setUrl] = useState("");
  const [bearerTokenEnvVar, setBearerTokenEnvVar] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const titleId = useId();
  const nameId = useId();
  const transportLegendId = useId();
  const commandId = useId();
  const argsId = useId();
  const envId = useId();
  const urlId = useId();
  const bearerTokenEnvVarId = useId();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      attemptRef.current += 1;
      busyRef.current = false;
      setName("");
      setTransport("stdio");
      setCommand("");
      setArgsText("");
      setEnvText("");
      setUrl("");
      setBearerTokenEnvVar("");
      setError("");
      setBusy(false);
      dialog.showModal();
      requestAnimationFrame(() => nameRef.current?.focus());
    } else if (!open && dialog.open) {
      attemptRef.current += 1;
      busyRef.current = false;
      setBusy(false);
      dialog.close();
    }
  }, [open]);

  const submit = async () => {
    if (busyRef.current) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Server name is required.");
      return;
    }
    if (!SERVER_NAME_RE.test(trimmedName)) {
      setError("Server name may only contain letters, numbers, hyphens, and underscores.");
      return;
    }

    let value: JsonValue;
    if (transport === "stdio") {
      const trimmedCommand = command.trim();
      if (!trimmedCommand) {
        setError("Command is required.");
        return;
      }
      const parsedArgs = parseShellArgs(argsText);
      if (parsedArgs.error) {
        setError(parsedArgs.error);
        return;
      }
      const parsedEnv = parseEnvLines(envText);
      if (parsedEnv.error) {
        setError(parsedEnv.error);
        return;
      }
      const entry: { [key: string]: JsonValue } = { command: trimmedCommand };
      if (parsedArgs.args.length > 0) {
        entry.args = parsedArgs.args;
      }
      if (Object.keys(parsedEnv.env).length > 0) {
        entry.env = parsedEnv.env;
      }
      value = entry;
    } else {
      const trimmedUrl = url.trim();
      if (!trimmedUrl) {
        setError("Server URL is required.");
        return;
      }
      if (!isAllowedMcpUrl(trimmedUrl)) {
        setError(
          "Server URL must use https://, or http:// for localhost, 127.0.0.1, or [::1].",
        );
        return;
      }
      const trimmedTokenVar = bearerTokenEnvVar.trim();
      if (trimmedTokenVar && !ENV_VAR_NAME_RE.test(trimmedTokenVar)) {
        setError(
          "Bearer token env var must be a valid environment variable name (e.g. MCP_API_TOKEN).",
        );
        return;
      }
      value = trimmedTokenVar
        ? { url: trimmedUrl, bearer_token_env_var: trimmedTokenVar }
        : { url: trimmedUrl };
    }

    const attempt = ++attemptRef.current;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await writeConfigValue({
        keyPath: mcpServerKeyPath(trimmedName),
        value,
        mergeStrategy: "replace",
      });
      if (!mounted.current) return;
      await reloadMcpServers();
      if (!mounted.current || attempt !== attemptRef.current || !openRef.current) return;
      setName("");
      setTransport("stdio");
      setCommand("");
      setArgsText("");
      setEnvText("");
      setUrl("");
      setBearerTokenEnvVar("");
      onAdded();
    } catch (err) {
      if (mounted.current && attempt === attemptRef.current && openRef.current) {
        setError(errorMessage(err));
      } else {
        store.pushError(errorMessage(err));
      }
    } finally {
      if (attempt === attemptRef.current) {
        busyRef.current = false;
        if (mounted.current) setBusy(false);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="plugins-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busyRef.current) onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (open && !busyRef.current) onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          event.stopPropagation();
          if (!busyRef.current) onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (busyRef.current) event.preventDefault();
        }
      }}
    >
      <form
        className="plugins-dialog__shell"
        method="dialog"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id={titleId} className="plugins-dialog__title">
          Add MCP server
        </h2>

        <div className="plugins-dialog__field">
          <label htmlFor={nameId} className="plugins-dialog__label">
            Server name
          </label>
          <input
            id={nameId}
            ref={nameRef}
            className="plugins-dialog__input"
            placeholder="e.g. github"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError("");
            }}
            spellCheck={false}
            autoComplete="off"
          />
        </div>

        <fieldset
          className="plugins-dialog__fieldset"
          role="radiogroup"
          aria-labelledby={transportLegendId}
        >
          <legend id={transportLegendId} className="plugins-dialog__label">
            Transport
          </legend>
          <div className="plugins-dialog__radios">
            <label
              className={`plugins-dialog__radio${transport === "stdio" ? " plugins-dialog__radio--active" : ""}`}
            >
              <input
                type="radio"
                name="mcp-transport"
                value="stdio"
                checked={transport === "stdio"}
                onChange={() => {
                  setTransport("stdio");
                  if (error) setError("");
                }}
              />
              <span>Command (stdio)</span>
            </label>
            <label
              className={`plugins-dialog__radio${transport === "http" ? " plugins-dialog__radio--active" : ""}`}
            >
              <input
                type="radio"
                name="mcp-transport"
                value="http"
                checked={transport === "http"}
                onChange={() => {
                  setTransport("http");
                  if (error) setError("");
                }}
              />
              <span>HTTP URL</span>
            </label>
          </div>
        </fieldset>

        {transport === "stdio" ? (
          <>
            <div className="plugins-dialog__field">
              <label htmlFor={commandId} className="plugins-dialog__label">
                Command
              </label>
              <input
                id={commandId}
                className="plugins-dialog__input"
                placeholder="e.g. npx"
                value={command}
                onChange={(event) => {
                  setCommand(event.target.value);
                  if (error) setError("");
                }}
                spellCheck={false}
                autoComplete="off"
              />
            </div>

            <div className="plugins-dialog__field">
              <label htmlFor={argsId} className="plugins-dialog__label">
                Arguments
              </label>
              <input
                id={argsId}
                className="plugins-dialog__input"
                placeholder={'Optional, shell-quoted (e.g. -y @scope/server --dir "/path with spaces")'}
                value={argsText}
                onChange={(event) => {
                  setArgsText(event.target.value);
                  if (error) setError("");
                }}
                spellCheck={false}
                autoComplete="off"
              />
            </div>

            <div className="plugins-dialog__field">
              <label htmlFor={envId} className="plugins-dialog__label">
                Environment variables (optional)
              </label>
              <textarea
                id={envId}
                className="plugins-dialog__textarea"
                placeholder={"KEY=VALUE\nANOTHER_KEY=value (one per line)"}
                value={envText}
                onChange={(event) => {
                  setEnvText(event.target.value);
                  if (error) setError("");
                }}
                spellCheck={false}
                autoComplete="off"
                rows={3}
              />
            </div>
          </>
        ) : (
          <>
            <div className="plugins-dialog__field">
              <label htmlFor={urlId} className="plugins-dialog__label">
                Server URL
              </label>
              <input
                id={urlId}
                className="plugins-dialog__input"
                placeholder="https://example.com/mcp or http://localhost:3000/mcp"
                value={url}
                onChange={(event) => {
                  setUrl(event.target.value);
                  if (error) setError("");
                }}
                spellCheck={false}
                autoComplete="off"
              />
            </div>

            <div className="plugins-dialog__field">
              <label htmlFor={bearerTokenEnvVarId} className="plugins-dialog__label">
                Bearer token env var (optional)
              </label>
              <input
                id={bearerTokenEnvVarId}
                className="plugins-dialog__input"
                placeholder="e.g. MCP_API_TOKEN"
                value={bearerTokenEnvVar}
                onChange={(event) => {
                  setBearerTokenEnvVar(event.target.value);
                  if (error) setError("");
                }}
                spellCheck={false}
                autoComplete="off"
              />
            </div>
          </>
        )}

        {error && (
          <p className="plugins-dialog__error" role="alert">
            {error}
          </p>
        )}

        <div className="plugins-dialog__actions">
          <button
            type="button"
            className="plugins-button"
            disabled={busy}
            onClick={() => {
              if (!busyRef.current) onClose();
            }}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="plugins-button plugins-button--primary"
            disabled={busy}
          >
            {busy ? "Adding…" : "Add server"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
