import { invoke } from "@tauri-apps/api/core";
import type { UserInput } from "../protocol/v2/UserInput";
import { imageUrlInput, localImageInput, mentionInput, skillInput, textInput } from "./turns";

export type FileAttachmentKind = "image" | "pdf" | "doc" | "code" | "other";
export type ComposerAttachmentKind = FileAttachmentKind | "skill";

export type ComposerAttachmentSource =
  | { type: "localImage"; path: string }
  | { type: "image"; url: string }
  | { type: "mention"; name: string; path: string }
  | { type: "skill"; name: string; path: string }
  | { type: "inlineText"; name: string; text: string };

export interface ComposerAttachment {
  id: string;
  name: string;
  kind: ComposerAttachmentKind;
  subtitle?: string;
  previewUrl?: string;
  source: ComposerAttachmentSource;
}

export const MAX_ATTACHMENTS = 12;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_INLINE_TEXT_BYTES = 512 * 1024;

// Strict raster image allowlist; explicitly excludes SVG (`svg` / `image/svg+xml`).
const RASTER_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
const RASTER_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const RASTER_IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,/i;

const CODE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "rs",
  "py",
  "go",
  "java",
  "c",
  "cpp",
  "cc",
  "cxx",
  "h",
  "hpp",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "sh",
  "bash",
  "zsh",
  "sql",
  "xml",
  "rb",
  "php",
  "swift",
  "kt",
  "kts",
  "cs",
  "lua",
  "zig",
  "vue",
  "svelte",
  "ini",
  "conf",
  "cfg",
  "env",
  "tf",
  "hcl",
]);

const DOC_EXTENSIONS = new Set([
  "md",
  "mdx",
  "txt",
  "docx",
  "doc",
  "pptx",
  "ppt",
  "xlsx",
  "xls",
  "csv",
  "tsv",
  "rtf",
]);

const INLINE_TEXT_EXTENSIONS = new Set([
  ...CODE_EXTENSIONS,
  "md",
  "mdx",
  "txt",
  "csv",
  "tsv",
]);

const INLINE_TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/toml",
  "application/yaml",
  "application/x-yaml",
]);

function nextAttachmentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function validateNonEmptyNoNul(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} cannot be empty.`);
  }
  if (trimmed.includes("\0")) {
    throw new Error(`${label} contains an invalid NUL byte.`);
  }
  return trimmed;
}

function extensionOf(name: string): string {
  const base = basenameOf(name);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) {
    return "";
  }
  return base.slice(dot + 1).toLowerCase();
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function relativeSubtitle(path: string, workspaceRoot?: string | null): string | undefined {
  if (!workspaceRoot) {
    return undefined;
  }
  const normalizedPath = path.replace(/\\/g, "/");
  const normalizedRoot = workspaceRoot.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalizedRoot) {
    return undefined;
  }
  if (normalizedPath === normalizedRoot) {
    return undefined;
  }
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) {
    const rel = normalizedPath.slice(normalizedRoot.length + 1);
    return rel || undefined;
  }
  return undefined;
}

function readFileAsDataUrl(file: File, displayName: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => {
      reject(new Error(`Failed to read "${displayName}".`));
    };
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error(`Unexpected data format while reading "${displayName}".`));
      }
    };
    reader.readAsDataURL(file);
  });
}

export function basenameOf(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  if (!trimmed) {
    return path.trim();
  }
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export function isRasterImagePath(path: string): boolean {
  return RASTER_IMAGE_EXTENSIONS.has(extensionOf(path));
}

export function classifyAttachmentKind(name: string): FileAttachmentKind {
  const ext = extensionOf(name);
  if (RASTER_IMAGE_EXTENSIONS.has(ext)) {
    return "image";
  }
  if (ext === "pdf") {
    return "pdf";
  }
  if (CODE_EXTENSIONS.has(ext)) {
    return "code";
  }
  if (DOC_EXTENSIONS.has(ext)) {
    return "doc";
  }
  return "other";
}

export async function pickOsFiles(): Promise<string[] | null> {
  try {
    const picked = await invoke<string[]>("pick_files");
    return Array.isArray(picked) ? picked : [];
  } catch {
    return null;
  }
}

export function attachmentFromPath(
  path: string,
  workspaceRoot?: string | null,
): ComposerAttachment {
  const cleanPath = validateNonEmptyNoNul(path, "Attachment path");
  const name = basenameOf(cleanPath);
  const kind = classifyAttachmentKind(name);
  const subtitle = relativeSubtitle(cleanPath, workspaceRoot);

  if (isRasterImagePath(cleanPath)) {
    return {
      id: nextAttachmentId(),
      name,
      kind: "image",
      subtitle,
      source: { type: "localImage", path: cleanPath },
    };
  }

  return {
    id: nextAttachmentId(),
    name,
    kind,
    subtitle,
    source: { type: "mention", name, path: cleanPath },
  };
}

export function attachmentsFromPaths(
  paths: readonly string[],
  workspaceRoot?: string | null,
): { attachments: ComposerAttachment[]; errors: string[] } {
  const attachments: ComposerAttachment[] = [];
  const errors: string[] = [];
  for (const path of paths) {
    try {
      attachments.push(attachmentFromPath(path, workspaceRoot));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { attachments, errors };
}

export function attachmentFromSkill(
  name: string,
  path: string,
  subtitle?: string,
): ComposerAttachment {
  const cleanName = validateNonEmptyNoNul(name, "Skill name");
  const cleanPath = validateNonEmptyNoNul(path, "Skill path");
  return {
    id: nextAttachmentId(),
    name: cleanName,
    kind: "skill",
    subtitle: subtitle?.trim() || "Skill",
    source: { type: "skill", name: cleanName, path: cleanPath },
  };
}

export async function attachmentFromBrowserFile(file: File): Promise<ComposerAttachment> {
  const mime = (file.type || "").trim().toLowerCase();
  const fallbackExt = RASTER_IMAGE_MIME_TO_EXT[mime];
  const rawName =
    file.name.trim() === "" && fallbackExt ? `pasted-image.${fallbackExt}` : file.name;
  const name = validateNonEmptyNoNul(rawName, "File name");
  const ext = extensionOf(name);

  const isAllowedRasterImage =
    RASTER_IMAGE_MIME_TYPES.has(mime) ||
    (mime === "" && RASTER_IMAGE_EXTENSIONS.has(ext));

  if (isAllowedRasterImage) {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error(
        `Image "${name}" exceeds the ${formatByteSize(MAX_IMAGE_BYTES)} limit.`,
      );
    }
    const dataUrl = await readFileAsDataUrl(file, name);
    if (!SAFE_RASTER_DATA_URL_RE.test(dataUrl)) {
      throw new Error(
        `Unsupported image format for "${name}". Allowed formats: PNG, JPEG, WebP, GIF.`,
      );
    }
    return {
      id: nextAttachmentId(),
      name,
      kind: "image",
      subtitle: formatByteSize(file.size),
      previewUrl: dataUrl,
      source: { type: "image", url: dataUrl },
    };
  }

  const isTextLike =
    mime.startsWith("text/") ||
    INLINE_TEXT_MIME_TYPES.has(mime) ||
    (mime === "" && INLINE_TEXT_EXTENSIONS.has(ext)) ||
    INLINE_TEXT_EXTENSIONS.has(ext);

  if (isTextLike && mime !== "image/svg+xml" && ext !== "svg") {
    if (file.size > MAX_INLINE_TEXT_BYTES) {
      throw new Error(
        `Text file "${name}" exceeds the ${formatByteSize(MAX_INLINE_TEXT_BYTES)} inline limit.`,
      );
    }
    const text = await file.text();
    return {
      id: nextAttachmentId(),
      name,
      kind: classifyAttachmentKind(name),
      subtitle: formatByteSize(file.size),
      source: { type: "inlineText", name, text },
    };
  }

  throw new Error(
    `Cannot attach binary document "${name}" without a local path. Please attach it via the computer or workspace file picker.`,
  );
}

export function buildTurnInputs(
  text: string,
  attachments: readonly ComposerAttachment[],
): UserInput[] {
  const inputs: UserInput[] = [];
  const inlineBlocks: string[] = [];

  for (const attachment of attachments) {
    switch (attachment.source.type) {
      case "localImage":
        inputs.push(localImageInput(attachment.source.path));
        break;
      case "image":
        inputs.push(imageUrlInput(attachment.source.url));
        break;
      case "mention":
        inputs.push(mentionInput(attachment.source.name, attachment.source.path));
        break;
      case "skill":
        inputs.push(skillInput(attachment.source.name, attachment.source.path));
        break;
      case "inlineText":
        inlineBlocks.push(
          `Attached file: ${attachment.source.name}\n\`\`\`\n${attachment.source.text}\n\`\`\``,
        );
        break;
    }
  }

  const textParts: string[] = [];
  const trimmedText = text.trim();
  if (trimmedText) {
    textParts.push(trimmedText);
  }
  if (inlineBlocks.length > 0) {
    textParts.push(...inlineBlocks);
  }

  if (textParts.length > 0) {
    inputs.unshift(textInput(textParts.join("\n\n")));
  }

  return inputs;
}
