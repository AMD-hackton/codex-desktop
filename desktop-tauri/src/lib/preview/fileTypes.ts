export type FilePreviewKind =
  | "docx"
  | "pdf"
  | "pptx"
  | "xlsx"
  | "markdown"
  | "image"
  | "code"
  | "binary";

export type FileClassification = {
  kind: FilePreviewKind;
  badge: string;
  language: string | null;
  isHtml: boolean;
  isDelimitedTable: boolean;
  delimiter: "," | "\t" | null;
  mimeType: string;
};

const BINARY_SAMPLE_BYTES = 8192;

const EXTENSION_MAP: Record<string, FileClassification> = {
  docx: {
    kind: "docx",
    badge: "DOCX",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  pdf: {
    kind: "pdf",
    badge: "PDF",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/pdf",
  },
  pptx: {
    kind: "pptx",
    badge: "PPTX",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
  xlsx: {
    kind: "xlsx",
    badge: "XLSX",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  csv: {
    kind: "xlsx",
    badge: "CSV",
    language: null,
    isHtml: false,
    isDelimitedTable: true,
    delimiter: ",",
    mimeType: "text/csv",
  },
  tsv: {
    kind: "xlsx",
    badge: "TSV",
    language: null,
    isHtml: false,
    isDelimitedTable: true,
    delimiter: "\t",
    mimeType: "text/tab-separated-values",
  },
  md: {
    kind: "markdown",
    badge: "MD",
    language: "markdown",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/markdown",
  },
  markdown: {
    kind: "markdown",
    badge: "MD",
    language: "markdown",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/markdown",
  },
  mdx: {
    kind: "markdown",
    badge: "MDX",
    language: "markdown",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/mdx",
  },
  png: {
    kind: "image",
    badge: "PNG",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "image/png",
  },
  jpg: {
    kind: "image",
    badge: "JPG",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "image/jpeg",
  },
  jpeg: {
    kind: "image",
    badge: "JPEG",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "image/jpeg",
  },
  gif: {
    kind: "image",
    badge: "GIF",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "image/gif",
  },
  webp: {
    kind: "image",
    badge: "WEBP",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "image/webp",
  },
  bmp: {
    kind: "image",
    badge: "BMP",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "image/bmp",
  },
  ico: {
    kind: "image",
    badge: "ICO",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "image/x-icon",
  },
  html: {
    kind: "code",
    badge: "HTML",
    language: "xml",
    isHtml: true,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/html",
  },
  htm: {
    kind: "code",
    badge: "HTML",
    language: "xml",
    isHtml: true,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/html",
  },
  ts: {
    kind: "code",
    badge: "TS",
    language: "typescript",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/typescript",
  },
  tsx: {
    kind: "code",
    badge: "TSX",
    language: "typescript",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/tsx",
  },
  js: {
    kind: "code",
    badge: "JS",
    language: "javascript",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/javascript",
  },
  jsx: {
    kind: "code",
    badge: "JSX",
    language: "javascript",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/jsx",
  },
  py: {
    kind: "code",
    badge: "PY",
    language: "python",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-python",
  },
  rs: {
    kind: "code",
    badge: "RS",
    language: "rust",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/rust",
  },
  go: {
    kind: "code",
    badge: "GO",
    language: "go",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-go",
  },
  java: {
    kind: "code",
    badge: "JAVA",
    language: "java",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-java-source",
  },
  c: {
    kind: "code",
    badge: "C",
    language: "c",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-c",
  },
  h: {
    kind: "code",
    badge: "H",
    language: "c",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-c",
  },
  cpp: {
    kind: "code",
    badge: "CPP",
    language: "cpp",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-c++",
  },
  hpp: {
    kind: "code",
    badge: "HPP",
    language: "cpp",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-c++",
  },
  cs: {
    kind: "code",
    badge: "CS",
    language: "csharp",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-csharp",
  },
  json: {
    kind: "code",
    badge: "JSON",
    language: "json",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/json",
  },
  jsonl: {
    kind: "code",
    badge: "JSONL",
    language: "json",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/x-ndjson",
  },
  yaml: {
    kind: "code",
    badge: "YAML",
    language: "yaml",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/yaml",
  },
  yml: {
    kind: "code",
    badge: "YML",
    language: "yaml",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/yaml",
  },
  toml: {
    kind: "code",
    badge: "TOML",
    language: "ini",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/toml",
  },
  ini: {
    kind: "code",
    badge: "INI",
    language: "ini",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/plain",
  },
  xml: {
    kind: "code",
    badge: "XML",
    language: "xml",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/xml",
  },
  svg: {
    kind: "code",
    badge: "SVG",
    language: "xml",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "image/svg+xml",
  },
  css: {
    kind: "code",
    badge: "CSS",
    language: "css",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/css",
  },
  scss: {
    kind: "code",
    badge: "SCSS",
    language: "css",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-scss",
  },
  sh: {
    kind: "code",
    badge: "SH",
    language: "bash",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/x-sh",
  },
  bash: {
    kind: "code",
    badge: "BASH",
    language: "bash",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/x-sh",
  },
  zsh: {
    kind: "code",
    badge: "ZSH",
    language: "bash",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/x-sh",
  },
  ps1: {
    kind: "code",
    badge: "PS1",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/plain",
  },
  sql: {
    kind: "code",
    badge: "SQL",
    language: "sql",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "application/sql",
  },
  diff: {
    kind: "code",
    badge: "DIFF",
    language: "diff",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-diff",
  },
  patch: {
    kind: "code",
    badge: "PATCH",
    language: "diff",
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/x-diff",
  },
  txt: {
    kind: "code",
    badge: "TXT",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/plain",
  },
  log: {
    kind: "code",
    badge: "LOG",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/plain",
  },
};

function hasNulByte(sampleBytes?: Uint8Array): boolean {
  if (!sampleBytes || sampleBytes.length === 0) return false;
  const limit = Math.min(sampleBytes.length, BINARY_SAMPLE_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (sampleBytes[i] === 0) return true;
  }
  return false;
}

/**
 * Classify a workspace file path (and optional leading byte sample) into a preview mode.
 */
export function classifyPreviewFile(
  path: string,
  sampleBytes?: Uint8Array,
): FileClassification {
  const baseName = path.split(/[\\/]/).pop() ?? "";
  const lowerName = baseName.toLowerCase();

  if (lowerName === "dockerfile" || lowerName.startsWith("dockerfile.")) {
    return {
      kind: "code",
      badge: "DOCKER",
      language: "bash",
      isHtml: false,
      isDelimitedTable: false,
      delimiter: null,
      mimeType: "text/plain",
    };
  }

  if (lowerName === "makefile" || lowerName === "gnumakefile") {
    return {
      kind: "code",
      badge: "MAKE",
      language: "bash",
      isHtml: false,
      isDelimitedTable: false,
      delimiter: null,
      mimeType: "text/plain",
    };
  }

  const dotIndex = lowerName.lastIndexOf(".");
  const ext = dotIndex > 0 && dotIndex < lowerName.length - 1
    ? lowerName.slice(dotIndex + 1)
    : "";

  if (ext && Object.prototype.hasOwnProperty.call(EXTENSION_MAP, ext)) {
    return EXTENSION_MAP[ext];
  }

  if (hasNulByte(sampleBytes)) {
    return {
      kind: "binary",
      badge: ext ? ext.toUpperCase() : "BIN",
      language: null,
      isHtml: false,
      isDelimitedTable: false,
      delimiter: null,
      mimeType: "application/octet-stream",
    };
  }

  return {
    kind: "code",
    badge: ext ? ext.toUpperCase() : "TEXT",
    language: null,
    isHtml: false,
    isDelimitedTable: false,
    delimiter: null,
    mimeType: "text/plain",
  };
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/**
 * Format a byte count into a compact human-readable size string (e.g. `1.5 KB`).
 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;

  let unitIndex = 0;
  let value = bytes;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  const formatted =
    value >= 100
      ? Math.round(value).toString()
      : value.toFixed(1).replace(/\.0$/, "");
  return `${formatted} ${BYTE_UNITS[unitIndex]}`;
}
