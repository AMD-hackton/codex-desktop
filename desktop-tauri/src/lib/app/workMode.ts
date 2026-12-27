import type { CollaborationMode } from "../protocol/CollaborationMode";
import type { ModeKind } from "../protocol/ModeKind";
import type { ReasoningEffort } from "../protocol/ReasoningEffort";
import type { CollaborationModeMask } from "../protocol/v2/CollaborationModeMask";

export const WORK_MODE_DEVELOPER_INSTRUCTIONS =
  "You are operating in Work mode, a general-purpose collaboration workspace for writing, research, analysis, planning, and document tasks. Prefer clear, direct outcomes and plain language over developer jargon unless asked. Portable Python 3.12 ($CODEX_PYTHON_BIN / python3) and uv ($CODEX_UV_BIN / uv run --with <pkg>) with pre-installed reportlab, pypdf, python-docx, openpyxl, python-pptx, pillow, and matplotlib (including bundled Unicode DejaVu TrueType fonts under matplotlib/mpl-data/fonts/ttf/) are bundled—use them directly for PDF, DOCX, XLSX, PPTX, charts, reports, and journals without probing for LibreOffice, Pandoc, LaTeX, or system Python.";

type CollaborationModeMaskWithInstructions = CollaborationModeMask & {
  developer_instructions?: string | null;
};

export function buildRetryCollaborationMode(
  mode: ModeKind,
  modes: readonly CollaborationModeMaskWithInstructions[],
  activeModelId: string | null,
  effort: string | null,
  fallbackModel: string | null = null,
  isWorkMode = false,
): CollaborationMode {
  const mask = modes.find((entry) => entry.mode === mode) ?? null;
  const maskDeveloperInstructions =
    typeof mask?.developer_instructions === "string"
      ? mask.developer_instructions
      : null;
  return {
    mode,
    settings: {
      model: activeModelId || mask?.model || fallbackModel || "gpt-5.3-codex",
      reasoning_effort: (effort as ReasoningEffort | null) ?? mask?.reasoning_effort ?? null,
      developer_instructions:
        mode === "default" && isWorkMode
          ? WORK_MODE_DEVELOPER_INSTRUCTIONS
          : !isWorkMode
            ? maskDeveloperInstructions
            : null,
    },
  };
}
