import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactElement,
} from "react";
import { listMcpServerStatus, mcpServerOauthLogin } from "../../lib/api/plugins";
import {
  errorMessage,
  MCP_OAUTH_COMPLETED_EVENT,
  openExternalAuthUrl,
  pluginBlurb,
  pluginCategory,
  pluginTitle,
  safeBrandColor,
  safeExternalUrl,
  type McpOauthCompletedDetail,
  type PluginEntry,
} from "../../lib/plugins";
import type { McpAuthStatus } from "../../lib/protocol/v2/McpAuthStatus";
import type { McpServerStatus } from "../../lib/protocol/v2/McpServerStatus";
import { store } from "../../store/appStore";
import { Icon } from "../icons";
import { PluginLogo } from "./PluginLogo";
import { PluginMenu } from "./PluginMenu";
import type { DetailState, PluginsData } from "./usePlugins";

export interface PluginDetailViewProps {
  entry: PluginEntry;
  data: PluginsData;
  active?: boolean;
  onBack(): void;
  /** Puts a prompt into the chat composer and returns to the chat. */
  onTryPrompt(prompt: string): void;
  onUninstalled?: () => void;
}

const MCP_POLL_MS = 2000;
const MCP_POLL_MAX = 45;

function authLabel(status: McpAuthStatus | undefined): string {
  switch (status) {
    case "notLoggedIn":
      return "Sign-in required";
    case "oAuth":
      return "Signed in";
    case "bearerToken":
      return "Token configured";
    case "unsupported":
      return "Ready";
    default:
      return "Not started";
  }
}

export function PluginDetailView({
  entry,
  data,
  active = true,
  onBack,
  onTryPrompt,
  onUninstalled,
}: PluginDetailViewProps): ReactElement {
  const rawThreadId = useSyncExternalStore(store.subscribeShell, () => store.threadId);
  const activeThreadId =
    typeof rawThreadId === "string" && rawThreadId.trim() ? rawThreadId.trim() : null;
  const { summary } = entry;
  const title = pluginTitle(summary);
  const ui = summary.interface;
  const busy = data.busy.has(entry.key);
  const installed = summary.installed;

  const [detail, setDetail] = useState<DetailState | null>(data.details.get(entry.key) ?? null);
  const [statuses, setStatuses] = useState<Record<string, McpServerStatus>>({});
  const [loginPending, setLoginPending] = useState<string | null>(null);
  const [loginUrl, setLoginUrl] = useState<{ server: string; url: string } | null>(null);
  const pollRef = useRef(0);
  const mounted = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  const entryKeyRef = useRef(entry.key);
  entryKeyRef.current = entry.key;
  const loginAttemptRef = useRef(0);
  const loginPendingRef = useRef<string | null>(null);
  const loginIdRef = useRef<string | null>(null);
  const loginAwaitingStartRef = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pollRef.current += 1;
      loginAttemptRef.current += 1;
      loginPendingRef.current = null;
      loginIdRef.current = null;
      loginAwaitingStartRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDetail(data.details.get(entry.key) ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.key]);

  useEffect(() => {
    pollRef.current += 1;
    loginAttemptRef.current += 1;
    loginPendingRef.current = null;
    loginIdRef.current = null;
    loginAwaitingStartRef.current = false;
    setLoginPending(null);
    setLoginUrl(null);
    if (!active) return undefined;
    let cancelled = false;
    void data.ensureDetail(entry).then((next) => {
      if (!cancelled && mounted.current) setDetail(next);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, entry.key]);

  const mcpServers = detail && detail !== "failed" ? detail.mcpServers : [];
  const skills = detail && detail !== "failed" ? detail.skills : [];

  const refreshStatuses = useCallback(async (): Promise<Record<string, McpServerStatus>> => {
    if (!activeRef.current) return {};
    const currentThreadId = store.threadId?.trim() || null;
    const res = await listMcpServerStatus({
      detail: "toolsAndAuthOnly",
      threadId: currentThreadId ?? undefined,
    });
    if (!mounted.current || !activeRef.current) return {};
    const map: Record<string, McpServerStatus> = {};
    for (const server of res.data) map[server.name] = server;
    setStatuses(map);
    return map;
  }, []);

  useEffect(() => {
    if (!installed || mcpServers.length === 0) {
      setStatuses({});
      return;
    }
    if (!active) return;
    void refreshStatuses().catch(() => undefined);
  }, [active, activeThreadId, installed, mcpServers.length, refreshStatuses]);

  useEffect(() => {
    const onOauthCompleted = (event: Event) => {
      const detailPayload = (event as CustomEvent<McpOauthCompletedDetail | undefined>).detail;
      if (!detailPayload || typeof detailPayload.name !== "string") return;
      const pendingServer = loginPendingRef.current;
      if (!pendingServer || detailPayload.name !== pendingServer) return;
      if (loginAwaitingStartRef.current && detailPayload.loginId) {
        return;
      }
      if (
        loginIdRef.current &&
        detailPayload.loginId &&
        detailPayload.loginId !== loginIdRef.current
      ) {
        return;
      }
      pollRef.current += 1;
      loginAttemptRef.current += 1;
      loginPendingRef.current = null;
      loginIdRef.current = null;
      loginAwaitingStartRef.current = false;
      if (mounted.current) {
        setLoginPending(null);
        setLoginUrl(null);
      }
      if (detailPayload.success === false || detailPayload.error) {
        const msg =
          typeof detailPayload.error === "string" && detailPayload.error.trim()
            ? detailPayload.error.trim()
            : `Sign-in failed for ${detailPayload.name}.`;
        store.pushError(msg);
      }
      if (mounted.current && activeRef.current) {
        void refreshStatuses().catch(() => undefined);
      }
    };
    window.addEventListener(MCP_OAUTH_COMPLETED_EVENT, onOauthCompleted);
    return () => window.removeEventListener(MCP_OAUTH_COMPLETED_EVENT, onOauthCompleted);
  }, [refreshStatuses]);

  const signIn = async (server: string) => {
    if (loginPendingRef.current !== null || !activeRef.current) return;
    const capturedKey = entryKeyRef.current;
    const loginAttempt = ++loginAttemptRef.current;
    loginPendingRef.current = server;
    loginIdRef.current = null;
    loginAwaitingStartRef.current = true;
    setLoginPending(server);
    setLoginUrl(null);
    try {
      const currentThreadId = store.threadId?.trim() || null;
      const res = await mcpServerOauthLogin({
        name: server,
        threadId: currentThreadId ?? undefined,
      });
      if (
        !mounted.current ||
        !activeRef.current ||
        entryKeyRef.current !== capturedKey ||
        loginAttempt !== loginAttemptRef.current
      ) {
        return;
      }
      loginIdRef.current = typeof res.loginId === "string" && res.loginId ? res.loginId : null;
      loginAwaitingStartRef.current = false;
      const safeAuthUrl = safeExternalUrl(res.authorizationUrl);
      if (!safeAuthUrl) {
        setLoginUrl(null);
        store.pushError(`Invalid sign-in URL returned for ${server}.`);
        return;
      }
      setLoginUrl({ server, url: safeAuthUrl });
      void openExternalAuthUrl(safeAuthUrl);
      const poll = ++pollRef.current;
      for (let attempt = 0; attempt < MCP_POLL_MAX; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, MCP_POLL_MS));
        if (
          !mounted.current ||
          !activeRef.current ||
          poll !== pollRef.current ||
          loginAttempt !== loginAttemptRef.current ||
          entryKeyRef.current !== capturedKey
        ) {
          return;
        }
        const map = await refreshStatuses().catch(() => null);
        if (
          !mounted.current ||
          !activeRef.current ||
          poll !== pollRef.current ||
          loginAttempt !== loginAttemptRef.current ||
          entryKeyRef.current !== capturedKey
        ) {
          return;
        }
        if (map && map[server] && map[server].authStatus !== "notLoggedIn") {
          setLoginUrl(null);
          break;
        }
      }
    } catch (err) {
      if (
        mounted.current &&
        activeRef.current &&
        entryKeyRef.current === capturedKey &&
        loginAttempt === loginAttemptRef.current
      ) {
        store.pushError(errorMessage(err));
      }
    } finally {
      if (loginAttempt === loginAttemptRef.current) {
        loginPendingRef.current = null;
        loginIdRef.current = null;
        loginAwaitingStartRef.current = false;
        if (mounted.current) setLoginPending(null);
      }
    }
  };

  const prompts = (ui?.defaultPrompt ?? []).filter((prompt) => prompt.trim()).slice(0, 3);
  const brand = safeBrandColor(ui?.brandColor);
  const heroStyle = (brand ? { "--plugin-brand": brand } : undefined) as CSSProperties | undefined;
  const long =
    ui?.longDescription?.trim() ||
    (detail && detail !== "failed" ? detail.description?.trim() : "") ||
    "";

  const links: Array<{ label: string; url: string | null }> = [
    { label: "Website", url: safeExternalUrl(ui?.websiteUrl) },
    { label: "Privacy Policy", url: safeExternalUrl(ui?.privacyPolicyUrl) },
    { label: "Terms of Service", url: safeExternalUrl(ui?.termsOfServiceUrl) },
  ];
  const safeLoginHref = loginUrl ? safeExternalUrl(loginUrl.url) : null;

  return (
    <section className="plugin-detail" aria-label={`${title} plugin`}>
      <nav className="plugin-detail__crumbs" aria-label="Breadcrumb">
        <button type="button" className="plugin-detail__crumb" onClick={onBack}>
          Plugins
        </button>
        <Icon name="chevron-right" size={13} />
        <span className="plugin-detail__crumb-current" aria-current="page">
          {title}
        </span>
      </nav>

      <header className="plugin-detail__header">
        <PluginLogo summary={summary} size={56} />
        <div className="plugin-detail__heading">
          <h2 className="plugin-detail__title">{title}</h2>
          <p className="plugin-detail__byline">
            {[ui?.developerName ? `By ${ui.developerName}` : null, pluginBlurb(summary) || null]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <div className="plugin-detail__actions">
          {installed && (
            <>
              <button
                type="button"
                role="switch"
                className="plugins-switch plugins-switch--warm"
                aria-checked={summary.enabled}
                aria-label={`Enable ${title}`}
                disabled={busy}
                onClick={() => void data.setEnabled(entry, !summary.enabled)}
              >
                <span className="plugins-switch__thumb" />
              </button>
              <PluginMenu
                label={`Actions for ${title}`}
                trigger={<Icon name="more" size={16} />}
                items={[
                  {
                    id: "uninstall",
                    label: "Uninstall",
                    danger: true,
                    disabled: busy,
                    onSelect: () => {
                      const targetKey = entry.key;
                      void data.uninstall(entry).then((ok) => {
                        if (ok && mounted.current && entryKeyRef.current === targetKey) {
                          onUninstalled?.();
                        }
                      });
                    },
                  },
                ]}
              />
            </>
          )}
          {installed ? (
            prompts.length > 0 && (
              <button
                type="button"
                className="plugins-button plugins-button--primary"
                onClick={() => onTryPrompt(prompts[0] ?? "")}
              >
                Try now
              </button>
            )
          ) : (
            <button
              type="button"
              className="plugins-button plugins-button--primary"
              disabled={busy || summary.availability !== "AVAILABLE"}
              onClick={() => void data.install(entry)}
            >
              {busy ? "Installing…" : "Install"}
            </button>
          )}
        </div>
      </header>

      {prompts.length > 0 && (
        <div className="plugin-detail__hero" style={heroStyle} aria-label="Example prompts">
          <ul className="plugin-detail__prompts">
            {prompts.map((prompt) => (
              <li key={prompt}>
                <button
                  type="button"
                  className="plugin-detail__prompt"
                  onClick={() => onTryPrompt(prompt)}
                >
                  <Icon name="chat" size={15} />
                  <span>{prompt}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {long && <p className="plugin-detail__long">{long}</p>}

      {detail === null && <p className="plugins-muted">Loading details…</p>}

      {detail === "failed" && (
        <div className="plugins-state plugins-state--error" role="alert">
          <p>Failed to load plugin details. MCP servers and skills could not be read.</p>
          <button
            type="button"
            className="plugins-button"
            onClick={() => {
              const targetKey = entry.key;
              setDetail(null);
              void data.ensureDetail(entry, { force: true }).then((next) => {
                if (mounted.current && entryKeyRef.current === targetKey) {
                  setDetail(next);
                }
              });
            }}
          >
            Retry
          </button>
        </div>
      )}

      {mcpServers.length > 0 && (
        <section className="plugin-detail__section" aria-labelledby="plugin-mcp-heading">
          <h3 id="plugin-mcp-heading" className="plugin-detail__section-title">
            MCP servers
          </h3>
          <ul className="plugin-detail__list">
            {mcpServers.map((server) => {
              const status = statuses[server];
              const needsLogin = installed && status?.authStatus === "notLoggedIn";
              const toolCount = status ? Object.keys(status.tools ?? {}).length : 0;
              return (
                <li key={server} className="plugin-detail__item">
                  <span className="plugin-detail__item-icon" aria-hidden="true">
                    <Icon name="plug" size={16} />
                  </span>
                  <span className="plugin-detail__item-text">
                    <span className="plugin-detail__item-name">{server}</span>
                    <span className="plugin-detail__item-desc">
                      {installed
                        ? `${authLabel(status?.authStatus)}${toolCount > 0 ? ` · ${toolCount} tools` : ""}`
                        : "Available after install"}
                    </span>
                  </span>
                  {needsLogin && (
                    <button
                      type="button"
                      className="plugins-button"
                      disabled={loginPending !== null}
                      aria-label={`Sign in to ${server}`}
                      onClick={() => void signIn(server)}
                    >
                      {loginPending === server ? "Waiting…" : "Sign in"}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {loginUrl && (
            <p className="plugin-detail__login" role="status">
              Finish signing in to {loginUrl.server} in your browser:{" "}
              {safeLoginHref && (
                <a
                  href={safeLoginHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => {
                    event.preventDefault();
                    void openExternalAuthUrl(safeLoginHref);
                  }}
                >
                  Open sign-in page
                </a>
              )}
              <button
                type="button"
                className="plugins-link-button"
                onClick={() => void navigator.clipboard?.writeText(loginUrl.url).catch(() => undefined)}
              >
                Copy link
              </button>
            </p>
          )}
          <p className="plugins-muted plugin-detail__note">
            MCP tool calls depend on the active model and provider, and may be unreliable with some
            custom providers.
          </p>
        </section>
      )}

      {skills.length > 0 && (
        <section className="plugin-detail__section" aria-labelledby="plugin-skills-heading">
          <h3 id="plugin-skills-heading" className="plugin-detail__section-title">
            Skills
          </h3>
          <ul className="plugin-detail__list">
            {skills.map((skill) => (
              <li key={skill.name} className="plugin-detail__item">
                <span className="plugin-detail__item-icon" aria-hidden="true">
                  <Icon name="sparkle" size={16} />
                </span>
                <span className="plugin-detail__item-text">
                  <span className="plugin-detail__item-name">
                    {skill.interface?.displayName || skill.name}
                  </span>
                  <span className="plugin-detail__item-desc">
                    {skill.shortDescription || skill.interface?.shortDescription || skill.description}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="plugin-detail__section" aria-labelledby="plugin-info-heading">
        <h3 id="plugin-info-heading" className="plugin-detail__section-title">
          Information
        </h3>
        <dl className="plugin-detail__info">
          {(ui?.capabilities?.length ?? 0) > 0 && (
            <div className="plugin-detail__info-row">
              <dt>Capabilities</dt>
              <dd>{ui?.capabilities.join(", ")}</dd>
            </div>
          )}
          {ui?.developerName && (
            <div className="plugin-detail__info-row">
              <dt>Developer</dt>
              <dd>{ui.developerName}</dd>
            </div>
          )}
          <div className="plugin-detail__info-row">
            <dt>Category</dt>
            <dd>{pluginCategory(summary)}</dd>
          </div>
          {summary.localVersion && (
            <div className="plugin-detail__info-row">
              <dt>Version</dt>
              <dd>{summary.localVersion}</dd>
            </div>
          )}
          {links.map(
            (link) =>
              link.url && (
                <div className="plugin-detail__info-row" key={link.label}>
                  <dt>{link.label}</dt>
                  <dd>
                    <a
                      className="plugin-detail__ext"
                      href={link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Open ${link.label}`}
                      title={link.url}
                    >
                      <Icon name="external" size={14} />
                    </a>
                  </dd>
                </div>
              ),
          )}
        </dl>
        <p className="plugins-muted plugin-detail__fine">
          Plugins are third-party extensions that can add skills and MCP servers. Review what a
          plugin provides and the developer's policies before installing it.
        </p>
      </section>
    </section>
  );
}
