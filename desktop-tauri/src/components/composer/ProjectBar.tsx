import { useRef, useState } from "react";
import { Icon } from "../icons";
import {
  findUserProjectForWorkspace,
  loadProjects,
  type UserProject,
} from "../../lib/projects";
import { workspaceName } from "../../lib/workspaces";
import { ProjectPicker } from "./ProjectPicker";
import "./project-bar.css";

export interface ProjectBarProps {
  /** Folder new chats run in; the chip shows its name. */
  workspace: string | null;
  /** Folders offered by the picker. */
  workspaces: string[];
  /** Optional user-created projects; falls back to `loadProjects()` when omitted. */
  userProjects?: ReadonlyArray<UserProject>;
  /** Makes a folder the destination for new chats. */
  onActivate(path: string): void;
  /** Drops the project so new chats fall back to the engine folder. */
  onClear(): void;
  /** Opens the native folder dialog. */
  onBrowseFolder(): void;
  /** Opens the "Create project" dialog. */
  onNewProject(): void;
}

/**
 * Context strip above the composer: where the chat runs (this computer) and in
 * which project. The project chip opens the picker; its × stops working in a
 * project, which is the "Don't work in a project" action.
 */
export function ProjectBar({
  workspace,
  workspaces,
  userProjects,
  onActivate,
  onClear,
  onBrowseFolder,
  onNewProject,
}: ProjectBarProps) {
  const [open, setOpen] = useState(false);
  const [triggerEl, setTriggerEl] = useState<HTMLButtonElement | null>(null);
  const mainRef = useRef<HTMLButtonElement | null>(null);
  const resolvedProjects = userProjects ?? loadProjects();
  const folderLabel = workspace ? workspaceName(workspace) || workspace : "";
  const assignedProject = workspace
    ? findUserProjectForWorkspace(workspace, resolvedProjects)
    : null;
  const label = assignedProject?.name || folderLabel;

  /** Only Escape returns focus to the chip; outside dismissals leave focus where it went. */
  const dismiss = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) mainRef.current?.focus();
  };

  return (
    <div className="project-bar">
      <span className="project-bar__computer" title="Chats run on this computer">
        <Icon name="monitor" size={14} />
        <span className="project-bar__computer-label">This computer</span>
      </span>

      <div className="project-bar__chip-wrap">
        <div
          className={["project-bar__chip", workspace ? "" : "is-empty"]
            .filter(Boolean)
            .join(" ")}
        >
          <button
            ref={mainRef}
            type="button"
            className="project-bar__chip-main"
            aria-haspopup="dialog"
            aria-expanded={open}
            title="Choose the project folder for new chats"
            onClick={(event) => {
              setTriggerEl(event.currentTarget);
              setOpen((value) => !value);
            }}
          >
            <Icon name="folder" size={14} />
            <span className="project-bar__chip-name">
              {workspace ? label : "Choose a project"}
            </span>
          </button>

          {workspace && (
            <button
              type="button"
              className="project-bar__chip-remove"
              aria-label={`Stop working in ${label}`}
              title="Don't work in this project"
              onClick={() => {
                setOpen(false);
                onClear();
                mainRef.current?.focus();
              }}
            >
              <Icon name="x" size={11} />
            </button>
          )}
        </div>

        {open && (
          <ProjectPicker
            workspaces={workspaces}
            activePath={workspace}
            userProjects={resolvedProjects}
            trigger={triggerEl}
            onPick={(path) => {
              setOpen(false);
              mainRef.current?.focus();
              onActivate(path);
            }}
            onBrowse={() => {
              setOpen(false);
              mainRef.current?.focus();
              onBrowseFolder();
            }}
            onNewProject={() => {
              setOpen(false);
              mainRef.current?.focus();
              onNewProject();
            }}
            onClear={() => {
              setOpen(false);
              mainRef.current?.focus();
              onClear();
            }}
            onDismiss={dismiss}
          />
        )}
      </div>
    </div>
  );
}
