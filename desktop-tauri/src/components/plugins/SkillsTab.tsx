import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { listSkills, writeSkillConfig } from "../../lib/api/plugins";
import { errorMessage } from "../../lib/plugins";
import type { SkillMetadata } from "../../lib/protocol/v2/SkillMetadata";
import { store } from "../../store/appStore";
import { Icon } from "../icons";

export interface SkillsTabProps {
  query: string;
  cwd: string;
  /** Bumped by the page's Refresh button to force a re-scan from disk. */
  refreshNonce: number;
  onCountChange?: (total: number) => void;
  warmSwitch?: boolean;
  enabled?: boolean;
}

const SCOPE_LABEL: Record<string, string> = {
  user: "User",
  repo: "Project",
  system: "System",
  admin: "Admin",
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

export function SkillsTab({
  query,
  cwd,
  refreshNonce,
  onCountChange,
  warmSwitch = false,
  enabled = true,
}: SkillsTabProps): ReactElement {
  const [skills, setSkills] = useState<SkillMetadata[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const mounted = useRef(true);
  const genRef = useRef(0);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const pendingRef = useRef<Set<string>>(new Set());
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;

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
        const res = await listSkills({ ...(cwd ? { cwds: [cwd] } : {}), forceReload });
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
    [cwd],
  );

  useEffect(() => {
    if (!enabled) {
      genRef.current += 1;
      return;
    }
    void load(refreshNonce > 0);
  }, [enabled, load, refreshNonce]);

  const toggle = async (skill: SkillMetadata) => {
    if (!enabledRef.current || pendingRef.current.has(skill.path)) return;
    pendingRef.current.add(skill.path);
    setPending((current) => new Set(current).add(skill.path));
    try {
      await writeSkillConfig({ path: skill.path, enabled: !skill.enabled });
      await load(true);
    } catch (err) {
      store.pushError(errorMessage(err));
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

  const q = query.trim().toLowerCase();
  const shown = q
    ? skills.filter((skill) =>
        `${skillTitle(skill)}\n${skill.name}\n${skillBlurb(skill)}\n${SCOPE_LABEL[skill.scope] ?? skill.scope}`
          .toLowerCase()
          .includes(q),
      )
    : skills;

  if (!loaded) return <p className="plugins-muted plugins-state">Loading skills…</p>;
  if (error) {
    return (
      <p className="plugins-state plugins-state--error" role="alert">
        {error}
      </p>
    );
  }
  if (shown.length === 0) {
    return (
      <div className="plugins-empty">
        <Icon name="sparkle" size={22} />
        <p className="plugins-empty__title">{q ? "No matching skills" : "No skills found"}</p>
        <p className="plugins-muted">
          {q ? "Try a different search." : "Skills from plugins and your skills folders appear here."}
        </p>
      </div>
    );
  }

  return (
    <ul className="plugins-grid plugins-grid--skills" aria-label="Skills">
      {shown.map((skill) => {
        const title = skillTitle(skill);
        const busy = pending.has(skill.path);
        return (
          <li key={skill.path} className="plugin-row plugin-row--skill">
            <span className="plugin-row__icon plugin-row__icon--skill" aria-hidden="true">
              <Icon name="sparkle" size={18} />
            </span>
            <span className="plugin-row__text">
              <span className="plugin-row__name">
                {title}
                <span className="plugin-row__badge">{SCOPE_LABEL[skill.scope] ?? skill.scope}</span>
              </span>
              <span className="plugin-row__desc">{skillBlurb(skill)}</span>
            </span>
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
          </li>
        );
      })}
    </ul>
  );
}
