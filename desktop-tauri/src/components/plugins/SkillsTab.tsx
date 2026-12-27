import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { listSkills, writeSkillConfig } from "../../lib/api/plugins";
import {
  CURATED_SKILL_CATEGORIES,
  CURATED_SKILLS_CATALOG,
  type CuratedSkillCatalogEntry,
} from "../../lib/curatedSkillsCatalog";
import {
  installCuratedSkill,
  isRemovableUserSkillPath,
  readCuratedOrInstalledSkillMarkdown,
  uninstallUserSkill,
} from "../../lib/curatedSkills";
import { errorMessage } from "../../lib/plugins";
import type { SkillMetadata } from "../../lib/protocol/v2/SkillMetadata";
import { store } from "../../store/appStore";
import { Icon } from "../icons";
import { InstallSkillDialog } from "./InstallSkillDialog";
import { SkillDetailDialog, type SkillDetailDialogProps } from "./SkillDetailDialog";

export interface SkillsTabProps {
  query: string;
  cwd: string;
  /** Bumped by the page's Refresh button to force a re-scan from disk. */
  refreshNonce: number;
  onCountChange?: (total: number) => void;
  warmSwitch?: boolean;
  enabled?: boolean;
  codexHome?: string | null;
  onTryPrompt?: (prompt: string) => void;
  onOpenInstallDialog?: () => void;
  installOpen?: boolean;
  onInstallOpenChange?: (open: boolean) => void;
}

type SourceFilter = "all" | "installed" | "curated";
type DetailTarget =
  | { kind: "installed"; skillPath: string }
  | { kind: "curated"; curatedId: string }
  | null;

const SCOPE_LABEL: Record<string, string> = {
  user: "User",
  repo: "Project",
  system: "System",
  admin: "Admin",
};

interface SystemSkillUiFallback {
  category: string;
  defaultPrompt: string;
  sourceUrl: string;
}

const SYSTEM_SKILL_UI_FALLBACKS: Readonly<Record<string, SystemSkillUiFallback>> = {
  "skill-creator": {
    category: "Developer & CLI",
    defaultPrompt:
      "Use $skill-creator to create a new Codex skill in $CODEX_HOME/skills with a clear SKILL.md, agents/openai.yaml, and validated structure.",
    sourceUrl: "https://github.com/openai/skills/tree/main/skills/.system/skill-creator",
  },
  "skill-installer": {
    category: "Developer & CLI",
    defaultPrompt:
      "Use $skill-installer to list or install a Codex skill into $CODEX_HOME/skills.",
    sourceUrl: "https://github.com/openai/skills/tree/main/skills/.system/skill-installer",
  },
};

function skillTitle(skill: SkillMetadata): string {
  return skill.interface?.displayName?.trim() || skill.name;
}

function skillBlurb(skill: SkillMetadata): string {
  return (
    skill.interface?.shortDescription?.trim() ||
    skill.shortDescription?.trim() ||
    skill.description.trim()
  );
}

function mcpDepsForSkill(
  skill: SkillMetadata,
  matchedCurated?: CuratedSkillCatalogEntry,
): string[] {
  const fromMetadata = (skill.dependencies?.tools ?? [])
    .filter((tool) => tool.type.trim().toLowerCase() === "mcp" && tool.value.trim())
    .map((tool) => tool.value.trim());
  if (fromMetadata.length > 0) return [...new Set(fromMetadata)];
  return matchedCurated?.mcpDependencies ?? [];
}

export function SkillsTab({
  query,
  cwd,
  refreshNonce,
  onCountChange,
  warmSwitch = false,
  enabled = true,
  codexHome,
  onTryPrompt,
  onOpenInstallDialog,
  installOpen,
  onInstallOpenChange,
}: SkillsTabProps): ReactElement {
  const storeRevision = useSyncExternalStore(store.subscribeShell, store.getShellSnapshot);
  void storeRevision;
  const skillsRevision = store.skillsRevision;

  const rawCodexHome = codexHome !== undefined ? codexHome : (store.engine?.codexHome ?? null);
  const effectiveCodexHome =
    rawCodexHome && rawCodexHome.trim() && rawCodexHome !== "unknown"
      ? rawCodexHome.trim()
      : null;

  const [skills, setSkills] = useState<SkillMetadata[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [actionStatus, setActionStatus] = useState("");
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [curatedPending, setCuratedPending] = useState<ReadonlySet<string>>(new Set());
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [confirmUninstallPath, setConfirmUninstallPath] = useState<string | null>(null);
  const [confirmReplaceCurated, setConfirmReplaceCurated] = useState<{
    entry: CuratedSkillCatalogEntry;
    skillDir: string;
  } | null>(null);
  const [localInstallOpen, setLocalInstallOpen] = useState(false);
  const [detailTarget, setDetailTarget] = useState<DetailTarget>(null);

  const mounted = useRef(true);
  const genRef = useRef(0);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const pendingRef = useRef<Set<string>>(new Set());
  const curatedPendingRef = useRef<Set<string>>(new Set());
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  const onInstallOpenChangeRef = useRef(onInstallOpenChange);
  onInstallOpenChangeRef.current = onInstallOpenChange;

  const isInstallControlled = installOpen !== undefined;
  const effectiveInstallOpen = isInstallControlled ? installOpen : localInstallOpen;

  const setEffectiveInstallOpen = useCallback(
    (next: boolean) => {
      if (next && onOpenInstallDialog && !isInstallControlled && !onInstallOpenChange) {
        onOpenInstallDialog();
        return;
      }
      if (!isInstallControlled) {
        setLocalInstallOpen(next);
      }
      onInstallOpenChange?.(next);
    },
    [isInstallControlled, onInstallOpenChange, onOpenInstallDialog],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      genRef.current += 1;
    };
  }, []);

  const load = useCallback(
    async (forceReload: boolean) => {
      if (!enabledRef.current) return;
      const gen = ++genRef.current;
      try {
        const cwds = [effectiveCodexHome ?? "", cwd].filter((v) => v.length > 0);
        const res = await listSkills({
          ...(cwds.length > 0 ? { cwds } : {}),
          forceReload,
        });
        if (!mounted.current || gen !== genRef.current || !enabledRef.current) return;
        const seen = new Set<string>();
        const flat: SkillMetadata[] = [];
        for (const entry of res.data) {
          for (const skill of entry.skills) {
            if (seen.has(skill.path)) continue;
            seen.add(skill.path);
            flat.push(skill);
          }
        }
        flat.sort((a, b) => skillTitle(a).localeCompare(skillTitle(b)));
        setSkills(flat);
        onCountChangeRef.current?.(flat.length);
        setError("");
      } catch (err) {
        if (!mounted.current || gen !== genRef.current || !enabledRef.current) return;
        setError(errorMessage(err));
      } finally {
        if (mounted.current && gen === genRef.current && enabledRef.current) {
          setLoaded(true);
        }
      }
    },
    [cwd, effectiveCodexHome],
  );

  useEffect(() => {
    if (!enabled) {
      genRef.current += 1;
      setDetailTarget(null);
      setConfirmUninstallPath(null);
      setConfirmReplaceCurated(null);
      setLocalInstallOpen(false);
      onInstallOpenChangeRef.current?.(false);
      return;
    }
    void load(refreshNonce > 0 || skillsRevision > 0);
  }, [enabled, load, refreshNonce, skillsRevision]);

  useEffect(() => {
    if (confirmUninstallPath && !skills.some((s) => s.path === confirmUninstallPath)) {
      setConfirmUninstallPath(null);
    }
    if (
      detailTarget?.kind === "installed" &&
      !skills.some((s) => s.path === detailTarget.skillPath)
    ) {
      setDetailTarget(null);
    }
  }, [confirmUninstallPath, detailTarget, skills]);

  const curatedByName = useMemo(() => {
    const byName = new Map<string, CuratedSkillCatalogEntry>();
    for (const entry of CURATED_SKILLS_CATALOG) {
      byName.set(entry.name.trim().toLowerCase(), entry);
    }
    return byName;
  }, []);

  const { installedByCuratedId, curatedBySkillPath } = useMemo(() => {
    const byCurated = new Map<string, SkillMetadata>();
    const byPath = new Map<string, CuratedSkillCatalogEntry>();
    for (const skill of skills) {
      const normName = skill.name.trim().toLowerCase();
      const match = curatedByName.get(normName);
      if (!match) continue;
      byPath.set(skill.path, match);
      const existing = byCurated.get(match.id);
      if (!existing || (existing.scope !== "user" && skill.scope === "user")) {
        byCurated.set(match.id, skill);
      }
    }
    return { installedByCuratedId: byCurated, curatedBySkillPath: byPath };
  }, [curatedByName, skills]);

  const toggle = async (skill: SkillMetadata) => {
    if (!enabledRef.current || pendingRef.current.has(skill.path)) return;
    pendingRef.current.add(skill.path);
    setPending((current) => new Set(current).add(skill.path));
    setActionError("");
    try {
      await writeSkillConfig({ path: skill.path, enabled: !skill.enabled });
      await load(true);
    } catch (err) {
      const msg = errorMessage(err);
      setActionError(msg);
      store.pushError(msg);
    } finally {
      pendingRef.current.delete(skill.path);
      if (mounted.current) {
        setPending((current) => {
          const next = new Set(current);
          next.delete(skill.path);
          return next;
        });
      }
    }
  };

  const handleInstallCurated = useCallback(
    async (entry: CuratedSkillCatalogEntry, overwrite = false): Promise<void> => {
      if (!enabledRef.current || curatedPendingRef.current.has(entry.id)) return;
      if (!effectiveCodexHome) {
        setActionError("Connect to the engine to resolve CODEX_HOME before installing skills.");
        return;
      }
      curatedPendingRef.current.add(entry.id);
      setCuratedPending((current) => new Set(current).add(entry.id));
      setActionError("");
      setActionStatus("");
      try {
        const res = await installCuratedSkill({
          skillId: entry.id,
          codexHome: effectiveCodexHome,
          ...(cwd ? { cwd } : {}),
          overwrite,
        });
        if (!mounted.current || !enabledRef.current) return;
        if (res.status === "exists") {
          setDetailTarget((current) =>
            current?.kind === "curated" && current.curatedId === entry.id ? null : current,
          );
          setConfirmReplaceCurated({ entry, skillDir: res.skillDir });
          return;
        }
        setConfirmReplaceCurated(null);
        setActionStatus(`Installed ${entry.displayName}.`);
        await load(true);
      } catch (err) {
        const msg = errorMessage(err);
        if (mounted.current) {
          setActionError(msg);
          if (msg.startsWith("Installed '") && enabledRef.current) {
            void load(true);
          }
        }
        store.pushError(msg);
      } finally {
        curatedPendingRef.current.delete(entry.id);
        if (mounted.current) {
          setCuratedPending((current) => {
            const next = new Set(current);
            next.delete(entry.id);
            return next;
          });
        }
      }
    },
    [cwd, effectiveCodexHome, load],
  );

  const handleUninstall = useCallback(
    async (skill: SkillMetadata): Promise<void> => {
      if (!enabledRef.current || pendingRef.current.has(skill.path)) return;
      if (!effectiveCodexHome) {
        setActionError("Connect to the engine to resolve CODEX_HOME before uninstalling skills.");
        return;
      }
      pendingRef.current.add(skill.path);
      setPending((current) => new Set(current).add(skill.path));
      setActionError("");
      setActionStatus("");
      try {
        await uninstallUserSkill({
          skillPath: skill.path,
          codexHome: effectiveCodexHome,
          ...(cwd ? { cwd } : {}),
        });
        if (!mounted.current || !enabledRef.current) return;
        setConfirmUninstallPath(null);
        setDetailTarget((current) =>
          current?.kind === "installed" && current.skillPath === skill.path ? null : current,
        );
        setActionStatus(`Uninstalled ${skillTitle(skill)}.`);
        await load(true);
      } catch (err) {
        const msg = errorMessage(err);
        if (mounted.current) setActionError(msg);
        store.pushError(msg);
      } finally {
        pendingRef.current.delete(skill.path);
        if (mounted.current) {
          setPending((current) => {
            const next = new Set(current);
            next.delete(skill.path);
            return next;
          });
        }
      }
    },
    [cwd, effectiveCodexHome, load],
  );

  const q = query.trim().toLowerCase();

  const shownInstalled = useMemo(() => {
    return skills.filter((skill) => {
      const matchedCurated = curatedBySkillPath.get(skill.path);
      const systemFallback =
        skill.scope === "system"
          ? SYSTEM_SKILL_UI_FALLBACKS[skill.name.trim().toLowerCase()]
          : undefined;
      const category = matchedCurated?.category ?? systemFallback?.category ?? "";
      if (categoryFilter !== "all" && category !== categoryFilter) {
        return false;
      }
      if (!q) return true;
      return `${skillTitle(skill)}\n${skill.name}\n${skillBlurb(skill)}\n${
        SCOPE_LABEL[skill.scope] ?? skill.scope
      }\n${category}`
        .toLowerCase()
        .includes(q);
    });
  }, [categoryFilter, curatedBySkillPath, q, skills]);

  const shownCurated = useMemo(() => {
    return CURATED_SKILLS_CATALOG.filter((entry) => {
      if (categoryFilter !== "all" && entry.category !== categoryFilter) {
        return false;
      }
      if (!q) return true;
      return `${entry.displayName}\n${entry.name}\n${entry.id}\n${entry.shortDescription}\n${entry.description}\n${entry.category}\n${entry.mcpDependencies.join(" ")}`
        .toLowerCase()
        .includes(q);
    });
  }, [categoryFilter, q]);

  const detailProps = useMemo<Omit<SkillDetailDialogProps, "onClose"> | null>(() => {
    if (!enabled || !detailTarget) return null;
    if (detailTarget.kind === "installed") {
      const skill = skills.find((s) => s.path === detailTarget.skillPath);
      if (!skill) return null;
      const matchedCurated = curatedBySkillPath.get(skill.path);
      const systemFallback =
        skill.scope === "system"
          ? SYSTEM_SKILL_UI_FALLBACKS[skill.name.trim().toLowerCase()]
          : undefined;
      const title = skillTitle(skill);
      const removable = effectiveCodexHome
        ? isRemovableUserSkillPath(skill.path, effectiveCodexHome).removable
        : false;
      const defaultPrompt =
        skill.interface?.defaultPrompt?.trim() ||
        matchedCurated?.defaultPrompt ||
        systemFallback?.defaultPrompt ||
        null;
      return {
        open: true,
        title,
        skillName: skill.name,
        description: skill.description.trim() || skillBlurb(skill),
        category: matchedCurated?.category ?? systemFallback?.category ?? null,
        scopeLabel: SCOPE_LABEL[skill.scope] ?? skill.scope,
        sourceUrl: matchedCurated?.sourceUrl ?? systemFallback?.sourceUrl ?? null,
        mcpDependencies: mcpDepsForSkill(skill, matchedCurated),
        defaultPrompt,
        installed: true,
        removable,
        busy: pending.has(skill.path),
        markdownPromise: () =>
          readCuratedOrInstalledSkillMarkdown({
            installedPath: skill.path,
            curatedId: matchedCurated?.id ?? null,
          }),
        onUninstall: removable ? () => void handleUninstall(skill) : undefined,
        onTryPrompt:
          onTryPrompt && skill.enabled
            ? (prompt: string) => {
                setDetailTarget(null);
                onTryPrompt(prompt);
              }
            : undefined,
      };
    }

    const entry = CURATED_SKILLS_CATALOG.find((item) => item.id === detailTarget.curatedId);
    if (!entry) return null;
    const installedSkill = installedByCuratedId.get(entry.id) ?? null;
    const removable =
      installedSkill && effectiveCodexHome
        ? isRemovableUserSkillPath(installedSkill.path, effectiveCodexHome).removable
        : false;
    const defaultPrompt =
      installedSkill?.interface?.defaultPrompt?.trim() || entry.defaultPrompt || null;
    return {
      open: true,
      title: entry.displayName,
      skillName: installedSkill?.name ?? entry.name,
      description: entry.description || entry.shortDescription,
      category: entry.category,
      scopeLabel: installedSkill
        ? (SCOPE_LABEL[installedSkill.scope] ?? installedSkill.scope)
        : (entry.sourceLabel ?? "OpenAI Curated"),
      sourceUrl: entry.sourceUrl,
      mcpDependencies: entry.mcpDependencies,
      defaultPrompt,
      installed: Boolean(installedSkill),
      removable,
      busy:
        curatedPending.has(entry.id) ||
        (installedSkill ? pending.has(installedSkill.path) : false),
      markdownPromise: () =>
        readCuratedOrInstalledSkillMarkdown({
          curatedId: entry.id,
          installedPath: installedSkill?.path ?? null,
        }),
      onInstall:
        !installedSkill && effectiveCodexHome
          ? () => void handleInstallCurated(entry)
          : undefined,
      onUninstall:
        installedSkill && removable
          ? () => void handleUninstall(installedSkill)
          : undefined,
      onTryPrompt:
        installedSkill && installedSkill.enabled && onTryPrompt
          ? (prompt: string) => {
              setDetailTarget(null);
              onTryPrompt(prompt);
            }
          : undefined,
    };
  }, [
    curatedBySkillPath,
    curatedPending,
    detailTarget,
    effectiveCodexHome,
    enabled,
    handleInstallCurated,
    handleUninstall,
    installedByCuratedId,
    onTryPrompt,
    pending,
    skills,
  ]);

  const showInstalledSection = sourceFilter !== "curated";
  const showCuratedSection = sourceFilter !== "installed";
  const hasAnyFilter = q.length > 0 || categoryFilter !== "all";
  const bothEmptyOnAll =
    sourceFilter === "all" && shownInstalled.length === 0 && shownCurated.length === 0;

  return (
    <div className="skills-tab">
      {!loaded ? (
        <p className="plugins-muted plugins-state">Loading skills…</p>
      ) : error ? (
        <p className="plugins-state plugins-state--error" role="alert">
          {error}
        </p>
      ) : (
        <>
          <div className="skills-toolbar">
            <div className="skills-filter-group" role="group" aria-label="Filter skills">
              <button
                type="button"
                className={`skills-filter-pill${sourceFilter === "all" ? " skills-filter-pill--active" : ""}`}
                aria-pressed={sourceFilter === "all"}
                onClick={() => setSourceFilter("all")}
              >
                All
              </button>
              <button
                type="button"
                className={`skills-filter-pill${sourceFilter === "installed" ? " skills-filter-pill--active" : ""}`}
                aria-pressed={sourceFilter === "installed"}
                onClick={() => setSourceFilter("installed")}
              >
                {`Installed (${skills.length})`}
              </button>
              <button
                type="button"
                className={`skills-filter-pill${sourceFilter === "curated" ? " skills-filter-pill--active" : ""}`}
                aria-pressed={sourceFilter === "curated"}
                onClick={() => setSourceFilter("curated")}
              >
                {`Built-in & Curated (${CURATED_SKILLS_CATALOG.length})`}
              </button>
            </div>

            <div className="skills-toolbar__right">
              <select
                className="skills-category-select"
                aria-label="Skill category"
                value={categoryFilter}
                onChange={(event) => setCategoryFilter(event.target.value)}
              >
                <option value="all">All categories</option>
                {CURATED_SKILL_CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {category}
                  </option>
                ))}
              </select>

              <button
                type="button"
                className="plugins-button skills-install-github-btn"
                onClick={() => setEffectiveInstallOpen(true)}
              >
                <Icon name="plus" size={14} />
                <span>Install from GitHub…</span>
              </button>
            </div>
          </div>

          {actionError && (
            <div className="skills-feedback skills-feedback--error" role="alert">
              <span>{actionError}</span>
              <button
                type="button"
                className="plugins-icon-button"
                aria-label="Dismiss skill error"
                onClick={() => setActionError("")}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          )}

          {actionStatus && !actionError && (
            <div className="skills-feedback skills-feedback--status" role="status">
              <span>{actionStatus}</span>
              <button
                type="button"
                className="plugins-icon-button"
                aria-label="Dismiss skill notice"
                onClick={() => setActionStatus("")}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          )}

          {bothEmptyOnAll ? (
            <div className="plugins-empty">
              <Icon name="sparkle" size={22} />
              <p className="plugins-empty__title">No matching skills</p>
              <p className="plugins-muted">Try a different search or category filter.</p>
            </div>
          ) : (
            <>
              {showInstalledSection && (
                <section className="plugins-section skills-installed-section" aria-label="Installed skills">
                  {shownInstalled.length === 0 ? (
                    sourceFilter === "installed" ? (
                      <div className="plugins-empty">
                        <Icon name="sparkle" size={22} />
                        <p className="plugins-empty__title">
                          {hasAnyFilter ? "No matching skills" : "No skills installed"}
                        </p>
                        <p className="plugins-muted">
                          {hasAnyFilter
                            ? "Try a different search or category filter."
                            : "Skills from plugins and your skills folders appear here."}
                        </p>
                      </div>
                    ) : (
                      <p className="plugins-muted skills-installed-empty">
                        {hasAnyFilter
                          ? "No installed skills match the current filter."
                          : "No installed skills yet. Install from Built-in & Curated Skills below or from GitHub."}
                      </p>
                    )
                  ) : (
                    <>
                      <div className="skills-section-header">
                        <h2 className="plugins-section__title">Installed Skills</h2>
                        <span className="plugin-row__badge">{shownInstalled.length}</span>
                      </div>
                      <ul className="plugins-grid plugins-grid--skills" aria-label="Skills">
                        {shownInstalled.map((skill) => {
                          const title = skillTitle(skill);
                          const busy = pending.has(skill.path);
                          const matchedCurated = curatedBySkillPath.get(skill.path);
                          const systemFallback =
                            skill.scope === "system"
                              ? SYSTEM_SKILL_UI_FALLBACKS[skill.name.trim().toLowerCase()]
                              : undefined;
                          const rowCategory =
                            matchedCurated?.category ?? systemFallback?.category ?? null;
                          const removable = effectiveCodexHome
                            ? isRemovableUserSkillPath(skill.path, effectiveCodexHome).removable
                            : false;
                          const confirmingUninstall = confirmUninstallPath === skill.path;
                          const promptText =
                            skill.interface?.defaultPrompt?.trim() ||
                            matchedCurated?.defaultPrompt?.trim() ||
                            systemFallback?.defaultPrompt ||
                            `Use $${skill.name} `;

                          return (
                            <li key={skill.path} className="plugin-row plugin-row--skill">
                              <span
                                className="plugin-row__icon plugin-row__icon--skill"
                                aria-hidden="true"
                              >
                                <Icon name="sparkle" size={18} />
                              </span>
                              <span className="plugin-row__text">
                                <span className="plugin-row__name">
                                  {title}
                                  <span className="plugin-row__badge">
                                    {SCOPE_LABEL[skill.scope] ?? skill.scope}
                                  </span>
                                  {rowCategory && (
                                    <span className="plugin-row__badge skill-badge--category">
                                      {rowCategory}
                                    </span>
                                  )}
                                </span>
                                <span className="plugin-row__desc">{skillBlurb(skill)}</span>
                              </span>
                              <span className="skill-row__actions">
                                <button
                                  type="button"
                                  className="plugins-button plugins-button--sm"
                                  aria-label={`Inspect ${title}`}
                                  disabled={busy}
                                  onClick={() =>
                                    setDetailTarget({ kind: "installed", skillPath: skill.path })
                                  }
                                >
                                  Inspect
                                </button>
                                {onTryPrompt && skill.enabled && (
                                  <button
                                    type="button"
                                    className="plugins-button plugins-button--sm"
                                    aria-label={`Try ${title}`}
                                    disabled={busy}
                                    onClick={() => onTryPrompt(promptText)}
                                  >
                                    Try
                                  </button>
                                )}
                                {removable &&
                                  (confirmingUninstall ? (
                                    <span
                                      className="skill-row__confirm"
                                      role="group"
                                      aria-label={`Confirm uninstall ${title}`}
                                    >
                                      <button
                                        type="button"
                                        className="plugins-button plugins-button--sm"
                                        disabled={busy}
                                        onClick={() => setConfirmUninstallPath(null)}
                                      >
                                        Cancel
                                      </button>
                                      <button
                                        type="button"
                                        className="plugins-button plugins-button--sm plugins-button--danger"
                                        disabled={busy}
                                        onClick={() => void handleUninstall(skill)}
                                      >
                                        {busy ? "Removing…" : "Confirm uninstall"}
                                      </button>
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="plugins-button plugins-button--sm plugins-button--danger"
                                      aria-label={`Uninstall ${title}`}
                                      disabled={busy}
                                      onClick={() => setConfirmUninstallPath(skill.path)}
                                    >
                                      Uninstall
                                    </button>
                                  ))}
                                <button
                                  type="button"
                                  role="switch"
                                  className={`plugins-switch${warmSwitch ? " plugins-switch--warm" : ""}`}
                                  aria-checked={skill.enabled}
                                  aria-label={`Enable ${title}`}
                                  disabled={busy}
                                  onClick={() => void toggle(skill)}
                                >
                                  <span className="plugins-switch__thumb" />
                                </button>
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </>
                  )}
                </section>
              )}

              {showCuratedSection && (
                <section className="plugins-curated-section" aria-label="Built-in and curated skills">
                  <div className="plugins-curated-section__header">
                    <div className="plugins-curated-section__title-row">
                      <h2 className="plugins-section__title">Built-in &amp; Curated Skills</h2>
                      <span className="plugin-row__badge">
                        {shownCurated.length === CURATED_SKILLS_CATALOG.length
                          ? CURATED_SKILLS_CATALOG.length
                          : `${shownCurated.length} / ${CURATED_SKILLS_CATALOG.length}`}
                      </span>
                    </div>
                    <p className="plugins-muted plugins-curated-section__note">
                      {`${CURATED_SKILLS_CATALOG.length} bundled skills (OpenAI & ARS-Codex; compatible without ChatGPT OAuth)`}
                    </p>
                  </div>

                  {!effectiveCodexHome && (
                    <p className="plugins-notice skills-codex-home-notice" role="status">
                      Connect to the engine to resolve CODEX_HOME before installing curated skills.
                    </p>
                  )}

                  {shownCurated.length === 0 ? (
                    <div className="plugins-empty">
                      <Icon name="sparkle" size={22} />
                      <p className="plugins-empty__title">No matching curated skills</p>
                      <p className="plugins-muted">Try a different search or category filter.</p>
                    </div>
                  ) : (
                    <ul
                      className="plugins-grid plugins-grid--curated"
                      aria-label="OpenAI curated skills list"
                    >
                      {shownCurated.map((entry) => {
                        const installedSkill = installedByCuratedId.get(entry.id) ?? null;
                        const busy = curatedPending.has(entry.id);
                        const confirmingReplace = confirmReplaceCurated?.entry.id === entry.id;
                        const promptText =
                          installedSkill?.interface?.defaultPrompt?.trim() ||
                          entry.defaultPrompt?.trim() ||
                          (installedSkill ? `Use $${installedSkill.name} ` : `Use $${entry.name} `);

                        return (
                          <li key={entry.id} className="curated-skill-card">
                            <div className="curated-skill-card__top">
                              <span
                                className="plugin-row__icon plugin-row__icon--skill curated-skill-card__icon"
                                aria-hidden="true"
                              >
                                <Icon name="sparkle" size={16} />
                              </span>
                              <div className="curated-skill-card__head">
                                <button
                                  type="button"
                                  className="curated-skill-card__title"
                                  onClick={() =>
                                    setDetailTarget({ kind: "curated", curatedId: entry.id })
                                  }
                                >
                                  {entry.displayName}
                                </button>
                                <div className="curated-skill-card__badges">
                                  <span className="plugin-row__badge skill-badge--category">
                                    {entry.category}
                                  </span>
                                  {installedSkill && (
                                    <span className="plugin-row__badge skill-badge--installed">
                                      Installed
                                    </span>
                                  )}
                                  {entry.mcpDependencies.map((dep) => (
                                    <span
                                      key={dep}
                                      className="plugin-row__badge skill-badge--mcp"
                                    >
                                      {`MCP: ${dep}`}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            </div>

                            <p className="curated-skill-card__desc">
                              {entry.shortDescription || entry.description}
                            </p>

                            {confirmingReplace && confirmReplaceCurated && (
                              <div
                                className="curated-skill-card__confirm"
                                role="alertdialog"
                                aria-label={`Confirm replace ${entry.displayName}`}
                              >
                                <span className="plugins-muted">
                                  Already exists at <code>{confirmReplaceCurated.skillDir}</code>.
                                </span>
                                <span className="skill-row__confirm">
                                  <button
                                    type="button"
                                    className="plugins-button plugins-button--sm"
                                    disabled={busy}
                                    onClick={() => setConfirmReplaceCurated(null)}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    className="plugins-button plugins-button--sm plugins-button--danger"
                                    disabled={busy}
                                    onClick={() => void handleInstallCurated(entry, true)}
                                  >
                                    {busy ? "Replacing…" : "Confirm replace"}
                                  </button>
                                </span>
                              </div>
                            )}

                            <div className="curated-skill-card__footer">
                              <span className="curated-skill-card__meta">
                                {entry.fileCount === 1 ? "1 file" : `${entry.fileCount} files`}
                              </span>
                              <div className="curated-skill-card__actions">
                                <button
                                  type="button"
                                  className="plugins-button plugins-button--sm"
                                  aria-label={`Inspect ${entry.displayName}`}
                                  onClick={() =>
                                    setDetailTarget({ kind: "curated", curatedId: entry.id })
                                  }
                                >
                                  Inspect
                                </button>
                                {installedSkill ? (
                                  onTryPrompt && (
                                    <button
                                      type="button"
                                      className="plugins-button plugins-button--sm"
                                      aria-label={`Try ${entry.displayName}`}
                                      disabled={
                                        !installedSkill.enabled ||
                                        pending.has(installedSkill.path) ||
                                        busy
                                      }
                                      title={
                                        installedSkill.enabled
                                          ? undefined
                                          : "Enable this skill first to try it in chat"
                                      }
                                      onClick={() => onTryPrompt(promptText)}
                                    >
                                      Try
                                    </button>
                                  )
                                ) : (
                                  <button
                                    type="button"
                                    className="plugins-button plugins-button--sm plugins-button--primary"
                                    aria-label={`Install ${entry.displayName}`}
                                    disabled={!effectiveCodexHome || busy}
                                    title={
                                      !effectiveCodexHome
                                        ? "Connect to the engine to resolve CODEX_HOME before installing skills."
                                        : undefined
                                    }
                                    onClick={() => void handleInstallCurated(entry)}
                                  >
                                    {busy ? (
                                      <>
                                        <span className="plugins-spinner" aria-hidden="true" />
                                        <span>Installing…</span>
                                      </>
                                    ) : (
                                      <>
                                        <Icon name="plus" size={13} />
                                        <span>Install</span>
                                      </>
                                    )}
                                  </button>
                                )}
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              )}
            </>
          )}
        </>
      )}

      <InstallSkillDialog
        open={enabled && effectiveInstallOpen}
        onClose={() => setEffectiveInstallOpen(false)}
        codexHome={effectiveCodexHome}
        cwd={cwd}
        onPartialInstall={() => {
          void load(true);
        }}
        onInstalled={(skillName, result) => {
          setEffectiveInstallOpen(false);
          setActionError("");
          if (result?.source === "snapshot-fallback") {
            const reason = result.fallbackReason ? ` (${result.fallbackReason})` : "";
            setActionStatus(
              `Installed ${skillName} from offline snapshot fallback because live GitHub download failed${reason}.`,
            );
          } else if (result?.source === "github") {
            setActionStatus(`Installed ${skillName} from live GitHub.`);
          } else {
            setActionStatus(`Installed ${skillName}.`);
          }
          void load(true);
        }}
      />

      {detailProps ? (
        <SkillDetailDialog
          open={detailProps.open}
          onClose={() => setDetailTarget(null)}
          title={detailProps.title}
          skillName={detailProps.skillName}
          description={detailProps.description}
          category={detailProps.category}
          scopeLabel={detailProps.scopeLabel}
          sourceUrl={detailProps.sourceUrl}
          mcpDependencies={detailProps.mcpDependencies}
          defaultPrompt={detailProps.defaultPrompt}
          installed={detailProps.installed}
          removable={detailProps.removable}
          busy={detailProps.busy}
          markdownPromise={detailProps.markdownPromise}
          onInstall={detailProps.onInstall}
          onUninstall={detailProps.onUninstall}
          onTryPrompt={detailProps.onTryPrompt}
        />
      ) : (
        <SkillDetailDialog
          open={false}
          onClose={() => setDetailTarget(null)}
          title=""
          skillName=""
          description=""
          installed={false}
          removable={false}
          busy={false}
          markdownPromise={null}
        />
      )}
    </div>
  );
}
