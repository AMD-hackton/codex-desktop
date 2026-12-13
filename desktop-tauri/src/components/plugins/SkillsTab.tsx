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

export function SkillsTab({ query, cwd, refreshNonce }: SkillsTabProps): ReactElement {
  const [skills, setSkills] = useState<SkillMetadata[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (forceReload: boolean) => {
      try {
        const res = await listSkills({ ...(cwd ? { cwds: [cwd] } : {}), forceReload });
        if (!mounted.current) return;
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
        setError("");
      } catch (err) {
        if (mounted.current) setError(errorMessage(err));
      } finally {
        if (mounted.current) setLoaded(true);
      }
    },
    [cwd],
  );

  useEffect(() => {
    void load(refreshNonce > 0);
  }, [load, refreshNonce]);

  const toggle = async (skill: SkillMetadata) => {
    setPending((current) => new Set(current).add(skill.path));
    try {
      await writeSkillConfig({ path: skill.path, enabled: !skill.enabled });
      await load(true);
    } catch (err) {
      store.pushError(errorMessage(err));
    } finally {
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
  if (error) return <p className="plugins-state plugins-state--error">{error}</p>;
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
              className="plugins-switch"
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
