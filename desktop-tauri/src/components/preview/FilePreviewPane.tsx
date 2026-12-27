import {
  Suspense,
  lazy,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactElement } from "react";

import {
  base64ToBytes,
  getMetadata,
  readFile,
  revealPath,
  unwatchPath,
  watchPath,
  writeTextFile,
} from "../../lib/api/files";
import { getAppearanceSnapshot, subscribeAppearance } from "../../lib/appearance";
import { baseName } from "../../lib/format/paths";
import {
  classifyPreviewFile,
  formatByteSize,
} from "../../lib/preview/fileTypes";
import type { FsGetMetadataResponse } from "../../lib/protocol/v2/FsGetMetadataResponse";
import { Icon } from "../icons";
import { CodeEditor } from "./CodeEditor";
import "./preview.css";

const CodePreview = lazy(() =>
  import("./CodePreview").then((m) => ({ default: m.CodePreview })),
);
const MarkdownPreview = lazy(() =>
  import("./MarkdownPreview").then((m) => ({ default: m.MarkdownPreview })),
);
const DocxPreview = lazy(() =>
  import("./DocxPreview").then((m) => ({ default: m.DocxPreview })),
);
const PdfPreview = lazy(() =>
  import("./PdfPreview").then((m) => ({ default: m.PdfPreview })),
);
const PptxPreview = lazy(() =>
  import("./PptxPreview").then((m) => ({ default: m.PptxPreview })),
);
const XlsxPreview = lazy(() =>
  import("./XlsxPreview").then((m) => ({ default: m.XlsxPreview })),
);

export type FilePreviewPaneProps = {
  path: string;
  cwd: string;
  initialEditMode?: boolean;
  editRequestNonce?: number;
  connected?: boolean;
  onDirtyChange?(dirty: boolean): void;
  onSaved?(path: string): void;
  onOpenExternal?(path: string): void;
  onOpenInBrowser?(info: { title: string; htmlPath: string }): void;
};

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "too_large"; fileSizeBytes: number; reason: string }
  | { status: "ready"; bytes: Uint8Array; nonUtf8?: boolean };

type PendingDirtyAction = "exit-edit" | "reload";

type FsChangedEventDetail = {
  changedPaths?: unknown;
};

type PathRenamedEventDetail = {
  oldPath?: unknown;
  newPath?: unknown;
};

const MAX_BINARY_PREVIEW_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
const SAVED_NOTICE_MS = 2_200;
const BLOCKED_OPEN_EXTENSIONS = new Set([
  "action",
  "app",
  "appimage",
  "applescript",
  "application",
  "appx",
  "appxbundle",
  "bash",
  "bat",
  "bin",
  "cab",
  "chm",
  "cmd",
  "com",
  "command",
  "cpl",
  "csh",
  "deb",
  "desktop",
  "diagcab",
  "dmg",
  "docm",
  "elf",
  "exe",
  "fish",
  "gadget",
  "hta",
  "htm",
  "html",
  "img",
  "inetloc",
  "inf",
  "iso",
  "jar",
  "js",
  "jse",
  "ksh",
  "library-ms",
  "lnk",
  "mpkg",
  "msc",
  "msi",
  "msix",
  "msixbundle",
  "msp",
  "php",
  "pif",
  "pkg",
  "pl",
  "pptm",
  "ps1",
  "ps1xml",
  "psd1",
  "psm1",
  "py",
  "pyw",
  "rb",
  "reg",
  "rpm",
  "run",
  "scf",
  "scpt",
  "scptd",
  "scr",
  "searchconnector-ms",
  "settingcontent-ms",
  "sh",
  "svg",
  "terminal",
  "tool",
  "url",
  "vbe",
  "vbs",
  "vhd",
  "vhdx",
  "vsto",
  "webloc",
  "workflow",
  "wsf",
  "wsh",
  "xlsm",
  "zsh",
]);

function isBlockedExternalOpen(filePath: string): boolean {
  const name = baseName(filePath).toLowerCase();
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex >= name.length - 1) return false;
  return BLOCKED_OPEN_EXTENSIONS.has(name.slice(dotIndex + 1));
}

function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function normalizeWatchedPath(value: string): string {
  const norm = toForwardSlashes(value.trim());
  if (/^[A-Za-z]:\//.test(norm)) {
    return `${norm.charAt(0).toLowerCase()}${norm.slice(1)}`;
  }
  return norm;
}

function isSameWatchedPath(a: string, b: string): boolean {
  return normalizeWatchedPath(a) === normalizeWatchedPath(b);
}

function rebaseWatchedPath(
  candidate: string,
  oldPrefix: string,
  newPrefix: string,
): string | null {
  const normCandidate = normalizeWatchedPath(candidate);
  const normOld = normalizeWatchedPath(oldPrefix).replace(/\/+$/, "");
  const cleanNew = newPrefix.trim().replace(/[\\/]+$/, "");
  if (!normCandidate || !normOld || !cleanNew) return null;
  if (normCandidate === normOld) return cleanNew;
  if (normCandidate.startsWith(`${normOld}/`)) {
    const suffix = candidate.trim().slice(oldPrefix.trim().replace(/[\\/]+$/, "").length);
    return `${cleanNew}${suffix}`;
  }
  return null;
}

function relativeToCwd(path: string, cwd: string): string {
  if (!path) return "";
  const normPath = toForwardSlashes(path);
  const rawCwd = typeof cwd === "string" ? cwd.trim() : "";
  if (!rawCwd) return normPath;

  let root = toForwardSlashes(rawCwd);
  while (root.length > 1 && root.endsWith("/")) {
    root = root.slice(0, -1);
  }
  if (!root) return normPath;

  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (normPath.startsWith(prefix)) {
    return normPath.slice(prefix.length) || normPath;
  }
  if (normPath.toLowerCase().startsWith(prefix.toLowerCase())) {
    return normPath.slice(prefix.length) || normPath;
  }
  return normPath;
}

function ImagePreviewSurface({
  bytes,
  mimeType,
  fileName,
}: {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
}): ReactElement {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
    const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
    const url = URL.createObjectURL(blob);
    setObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [bytes, mimeType]);

  return (
    <section className="preview-surface" aria-label="Image preview">
      {imgError || !objectUrl ? (
        <div className="preview-state">
          <div className="preview-state__card" role="alert">
            <span className="preview-state__icon">
              <Icon name="image" size={18} />
            </span>
            <h3 className="preview-state__title">Could not render image</h3>
            <p className="preview-state__meta">{fileName}</p>
          </div>
        </div>
      ) : (
        <div className="preview-image__wrap">
          <img
            className="preview-image__img"
            src={objectUrl}
            alt={fileName}
            onError={() => setImgError(true)}
          />
        </div>
      )}
    </section>
  );
}

export function FilePreviewPane({
  path,
  cwd,
  initialEditMode,
  editRequestNonce,
  connected,
  onDirtyChange,
  onSaved,
  onOpenExternal,
  onOpenInBrowser,
}: FilePreviewPaneProps): ReactElement {
  const watchInstanceId = useId();
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [reloadState, setReloadState] = useState({ tick: 0, silent: false });
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [liveSplit, setLiveSplit] = useState(false);
  const [savedText, setSavedText] = useState("");
  const [draftText, setDraftText] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [externalChangeNotice, setExternalChangeNotice] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingDirtyAction | null>(null);
  const [svgViewMode, setSvgViewMode] = useState<"preview" | "source">("preview");
  const [revealError, setRevealError] = useState<string | null>(null);

  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";

  const seqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const watchSeqRef = useRef(0);
  const aliveRef = useRef(true);
  const eolRef = useRef<"\n" | "\r\n">("\n");
  const pathRef = useRef(path);
  const dirtyRef = useRef(false);
  const editingRef = useRef(false);
  const isWorkModeRef = useRef(isWorkMode);
  const savedTextRef = useRef(savedText);
  const loadedPathRef = useRef<string | null>(loadedPath);
  const loadedIsTextRef = useRef(false);
  const loadStatusRef = useRef<LoadState["status"]>(loadState.status);
  const pendingRenameRef = useRef<{ oldPath: string; newPath: string } | null>(null);
  const prevPathRef = useRef<string | null>(null);
  const prevInitialEditRef = useRef(Boolean(initialEditMode));
  const prevEditRequestNonceRef = useRef(editRequestNonce);
  const pendingInitialEditRef = useRef(Boolean(initialEditMode) && !isWorkMode);
  const savedTimerRef = useRef<number | null>(null);
  const onDirtyChangeRef = useRef(onDirtyChange);
  const onSavedRef = useRef(onSaved);
  const lastReportedDirtyRef = useRef(false);

  pathRef.current = path;
  editingRef.current = editing;
  isWorkModeRef.current = isWorkMode;
  savedTextRef.current = savedText;
  loadedPathRef.current = loadedPath;
  loadStatusRef.current = loadState.status;
  onDirtyChangeRef.current = onDirtyChange;
  onSavedRef.current = onSaved;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      seqRef.current += 1;
      saveSeqRef.current += 1;
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
      }
      if (lastReportedDirtyRef.current) {
        lastReportedDirtyRef.current = false;
        onDirtyChangeRef.current?.(false);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPathRenamed = (event: Event) => {
      const currentPath = pathRef.current;
      if (!currentPath || !currentPath.trim()) return;
      const detail = (event as CustomEvent<PathRenamedEventDetail | undefined>).detail;
      if (!detail || typeof detail !== "object") return;
      if (typeof detail.oldPath !== "string" || typeof detail.newPath !== "string") {
        return;
      }
      const rebased = rebaseWatchedPath(currentPath, detail.oldPath, detail.newPath);
      if (rebased && rebased !== currentPath) {
        pendingRenameRef.current = { oldPath: currentPath, newPath: rebased };
      }
    };

    window.addEventListener("codex:path-renamed", onPathRenamed);
    return () => {
      window.removeEventListener("codex:path-renamed", onPathRenamed);
    };
  }, []);

  useEffect(() => {
    if (!isWorkMode) return;
    pendingInitialEditRef.current = false;
    setEditing(false);
    setLiveSplit(false);
    setPendingAction(null);
    setDraftText(savedTextRef.current);
    setSaveError(null);
  }, [isWorkMode]);

  useEffect(() => {
    const prevPath = prevPathRef.current;
    const pathChanged = prevPath !== path;
    prevPathRef.current = path;

    const pendingRename = pendingRenameRef.current;
    const isRenameRebase =
      pathChanged &&
      pendingRename !== null &&
      prevPath !== null &&
      isSameWatchedPath(pendingRename.oldPath, prevPath) &&
      isSameWatchedPath(pendingRename.newPath, path);
    if (pathChanged && pendingRename !== null) {
      pendingRenameRef.current = null;
    }

    const pathClassification = classifyPreviewFile(path);
    const pathIsText =
      pathClassification.kind === "markdown" ||
      pathClassification.kind === "code" ||
      pathClassification.isDelimitedTable;

    if (isRenameRebase) {
      saveSeqRef.current += 1;
      setSaving(false);
      // Preserve draftText, savedText, editing, liveSplit, and eolRef only when
      // both prior and new extensions are text previews.
      if (
        loadedPathRef.current !== null &&
        loadStatusRef.current === "ready" &&
        loadedIsTextRef.current &&
        pathIsText
      ) {
        setLoadedPath(path);
        return;
      }
    }

    if (pathChanged && !isRenameRebase) {
      saveSeqRef.current += 1;
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
      }
      eolRef.current = "\n";
      pendingInitialEditRef.current = Boolean(initialEditMode) && !isWorkModeRef.current;
      prevInitialEditRef.current = Boolean(initialEditMode);
      prevEditRequestNonceRef.current = editRequestNonce;
      loadedIsTextRef.current = false;
      setLoadedPath(null);
      setEditing(false);
      setLiveSplit(false);
      setSvgViewMode("preview");
      setSavedText("");
      setDraftText("");
      setSaving(false);
      setSaveError(null);
      setRevealError(null);
      setExternalChangeNotice(false);
      setJustSaved(false);
      setPendingAction(null);
    }

    const silentReload = !pathChanged && reloadState.silent;
    const seq = ++seqRef.current;
    if (!silentReload) {
      setLoadState({ status: "loading" });
    }

    const loadFile = async () => {
      try {
        let metaSizeBytes: number | null = null;
        try {
          if (typeof getMetadata === "function") {
            const meta = await getMetadata({ path });
            const rawSize = (meta as FsGetMetadataResponse & { sizeBytes?: unknown })
              ?.sizeBytes;
            if (typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize >= 0) {
              metaSizeBytes = rawSize;
            }
          }
        } catch {
          // Graceful fallback: continue to readFile if metadata is unavailable.
        }
        if (!aliveRef.current || seq !== seqRef.current) return;

        const rejectTooLarge = (fileSizeBytes: number, tooLargeTextLimit: boolean) => {
          if (silentReload && dirtyRef.current) {
            setLoadedPath(null);
            setExternalChangeNotice(true);
            return;
          }
          const reason = `exceeds the ${tooLargeTextLimit ? "2 MB text" : "32 MB binary"} preview limit.`;
          eolRef.current = "\n";
          loadedIsTextRef.current = false;
          setSavedText("");
          setDraftText("");
          setExternalChangeNotice(false);
          pendingInitialEditRef.current = false;
          setEditing(false);
          setLiveSplit(false);
          setLoadedPath(null);
          setLoadState({
            status: "too_large",
            fileSizeBytes,
            reason,
          });
        };

        if (metaSizeBytes !== null) {
          const tooLargeBinaryMeta = metaSizeBytes > MAX_BINARY_PREVIEW_BYTES;
          const tooLargeTextMeta = pathIsText && metaSizeBytes > MAX_TEXT_PREVIEW_BYTES;
          if (tooLargeBinaryMeta || tooLargeTextMeta) {
            rejectTooLarge(metaSizeBytes, tooLargeTextMeta);
            return;
          }
        }

        const res = await readFile({ path });
        if (!aliveRef.current || seq !== seqRef.current) return;
        const rawB64 = typeof res.dataBase64 === "string" ? res.dataBase64 : "";
        const padding = rawB64.endsWith("==") ? 2 : rawB64.endsWith("=") ? 1 : 0;
        const estimatedBytes = Math.max(0, Math.floor((rawB64.length * 3) / 4) - padding);
        if (estimatedBytes > MAX_BINARY_PREVIEW_BYTES || (pathIsText && estimatedBytes > MAX_TEXT_PREVIEW_BYTES)) {
          rejectTooLarge(estimatedBytes, pathIsText && estimatedBytes > MAX_TEXT_PREVIEW_BYTES);
          return;
        }
        const nextBytes = base64ToBytes(rawB64);
        const nextClassification = classifyPreviewFile(path, nextBytes);
        const nextIsText =
          nextClassification.kind === "markdown" ||
          nextClassification.kind === "code" ||
          nextClassification.isDelimitedTable;
        const tooLargeBinary = nextBytes.byteLength > MAX_BINARY_PREVIEW_BYTES;
        const tooLargeText = nextIsText && nextBytes.byteLength > MAX_TEXT_PREVIEW_BYTES;
        const nextTooLarge = tooLargeBinary || tooLargeText;

        if (silentReload && dirtyRef.current) {
          setLoadedPath(nextTooLarge ? null : path);
          setExternalChangeNotice(true);
          return;
        }

        if (nextTooLarge) {
          rejectTooLarge(nextBytes.byteLength, tooLargeText);
          return;
        }

        let isNonUtf8 = false;
        if (nextIsText) {
          let raw: string | null = null;
          try {
            raw = new TextDecoder("utf-8", { fatal: true }).decode(nextBytes);
          } catch {
            raw = null;
          }

          if (raw === null) {
            isNonUtf8 = true;
            loadedIsTextRef.current = false;
            eolRef.current = "\n";
            setSavedText("");
            setDraftText("");
            setSaveError(null);
            setExternalChangeNotice(false);
            pendingInitialEditRef.current = false;
            setEditing(false);
            setLiveSplit(false);
          } else {
            loadedIsTextRef.current = true;
            const detectedEol: "\n" | "\r\n" = raw.includes("\r\n") ? "\r\n" : "\n";
            const normalized = raw.replace(/\r\n/g, "\n");
            eolRef.current = detectedEol;
            setSavedText(normalized);
            setDraftText(normalized);
            setSaveError(null);
            setExternalChangeNotice(false);
            if (pendingInitialEditRef.current && !isWorkModeRef.current) {
              pendingInitialEditRef.current = false;
              setEditing(true);
            } else {
              pendingInitialEditRef.current = false;
            }
          }
        } else {
          loadedIsTextRef.current = false;
          eolRef.current = "\n";
          setSavedText("");
          setDraftText("");
          setExternalChangeNotice(false);
          pendingInitialEditRef.current = false;
          setEditing(false);
          setLiveSplit(false);
        }

        setLoadedPath(path);
        setLoadState({ status: "ready", bytes: nextBytes, nonUtf8: isNonUtf8 });
      } catch (err: unknown) {
        if (!aliveRef.current || seq !== seqRef.current) return;
        if (silentReload && dirtyRef.current) {
          setLoadedPath(null);
          setExternalChangeNotice(true);
          return;
        }
        pendingInitialEditRef.current = false;
        setLoadedPath(null);
        setEditing(false);
        setLiveSplit(false);
        setSavedText("");
        setDraftText("");
        setExternalChangeNotice(false);
        setLoadState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    };

    void loadFile();

    return () => {
      seqRef.current += 1;
    };
  }, [path, reloadState]);

  const fileName = baseName(path) || path || "Untitled";
  const relativePath = relativeToCwd(path, cwd);
  const bytes = loadState.status === "ready" ? loadState.bytes : null;
  const isNonUtf8 = loadState.status === "ready" && Boolean(loadState.nonUtf8);
  const isBlockedExternal = isBlockedExternalOpen(path);

  const classification = useMemo(
    () => classifyPreviewFile(path, bytes ?? undefined),
    [path, bytes],
  );

  const isTextPreview =
    !isNonUtf8 &&
    (classification.kind === "markdown" ||
      classification.kind === "code" ||
      classification.isDelimitedTable);
  const canEdit =
    !isWorkMode &&
    loadState.status === "ready" &&
    isTextPreview;

  useEffect(() => {
    const nextInitial = Boolean(initialEditMode);
    const prevInitial = prevInitialEditRef.current;
    const prevNonce = prevEditRequestNonceRef.current;
    prevInitialEditRef.current = nextInitial;
    prevEditRequestNonceRef.current = editRequestNonce;

    if (!nextInitial || isWorkMode) {
      pendingInitialEditRef.current = false;
      return;
    }

    const shouldEnterEdit = !prevInitial || editRequestNonce !== prevNonce;
    if (!shouldEnterEdit) return;

    if (loadState.status === "ready") {
      if (canEdit) {
        if (!editingRef.current) {
          setPendingAction(null);
          setSaveError(null);
        }
        setEditing(true);
      }
    } else if (loadState.status === "loading") {
      pendingInitialEditRef.current = true;
    }
  }, [initialEditMode, editRequestNonce, loadState.status, canEdit, isWorkMode]);

  const dirty = !isWorkMode && editing && canEdit && draftText !== savedText;
  dirtyRef.current = dirty;

  useEffect(() => {
    if (lastReportedDirtyRef.current !== dirty) {
      lastReportedDirtyRef.current = dirty;
      onDirtyChangeRef.current?.(dirty);
    }
  }, [dirty]);

  useEffect(() => {
    if (connected === false || loadedPath !== path || !path.trim()) {
      return;
    }

    const watchId = `file-preview-${watchInstanceId}-${++watchSeqRef.current}`;
    try {
      if (typeof watchPath === "function") {
        Promise.resolve(watchPath({ watchId, path })).catch(() => {});
      }
    } catch {
      // Best-effort: unit/mock environments without fs/watch must not break preview.
    }

    return () => {
      try {
        if (typeof unwatchPath === "function") {
          Promise.resolve(unwatchPath({ watchId })).catch(() => {});
        }
      } catch {
        // Best-effort cleanup.
      }
    };
  }, [connected, loadedPath, path, watchInstanceId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFsChanged = (event: Event) => {
      const currentPath = pathRef.current;
      if (!currentPath || !currentPath.trim()) return;
      const detail = (event as CustomEvent<FsChangedEventDetail | undefined>).detail;
      if (!detail || typeof detail !== "object") return;

      const candidatePaths: string[] = [];
      if (Array.isArray(detail.changedPaths)) {
        for (const item of detail.changedPaths) {
          if (typeof item === "string" && item.trim().length > 0) {
            candidatePaths.push(item);
          }
        }
      }
      if (candidatePaths.length === 0) return;

      const matchesCurrent = candidatePaths.some((candidate) =>
        isSameWatchedPath(candidate, currentPath),
      );
      if (!matchesCurrent) return;

      if (dirtyRef.current) {
        setExternalChangeNotice(true);
        return;
      }

      setExternalChangeNotice(false);
      setSaveError(null);
      setReloadState((prev) => ({ tick: prev.tick + 1, silent: true }));
    };

    window.addEventListener("codex:fs-changed", onFsChanged);
    return () => {
      window.removeEventListener("codex:fs-changed", onFsChanged);
    };
  }, []);

  const sizeBytes =
    loadState.status === "ready"
      ? loadState.bytes.byteLength
      : loadState.status === "too_large"
        ? loadState.fileSizeBytes
        : null;
  const sizeLabel = sizeBytes !== null ? formatByteSize(sizeBytes) : null;

  const handleRevealInFolder = () => {
    setRevealError(null);
    void revealPath(path, cwd).catch((err: unknown) => {
      if (!aliveRef.current) return;
      setRevealError(err instanceof Error ? err.message : String(err));
    });
  };

  const handleDraftChange = (next: string) => {
    setDraftText(next);
    if (justSaved && next !== savedText) {
      setJustSaved(false);
    }
  };

  const handleSave = async (): Promise<boolean> => {
    if (!canEdit || !dirty || saving) return false;
    const targetPath = path;
    const saveSeq = ++saveSeqRef.current;
    const draftSnapshot = draftText;
    const savePayload =
      eolRef.current === "\r\n" ? draftSnapshot.replace(/\n/g, "\r\n") : draftSnapshot;

    setSaving(true);
    setSaveError(null);
    try {
      await writeTextFile(targetPath, savePayload);
      if (!aliveRef.current || pathRef.current !== targetPath || saveSeq !== saveSeqRef.current) {
        return false;
      }
      const encodedBytes = new TextEncoder().encode(savePayload);
      setSavedText(draftSnapshot);
      setExternalChangeNotice(false);
      setLoadState({ status: "ready", bytes: encodedBytes });
      setJustSaved(true);
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
      savedTimerRef.current = window.setTimeout(() => {
        if (aliveRef.current) {
          setJustSaved(false);
        }
        savedTimerRef.current = null;
      }, SAVED_NOTICE_MS);
      onSavedRef.current?.(targetPath);
      return true;
    } catch (err: unknown) {
      if (!aliveRef.current || pathRef.current !== targetPath || saveSeq !== saveSeqRef.current) {
        return false;
      }
      setSaveError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (aliveRef.current && pathRef.current === targetPath && saveSeq === saveSeqRef.current) {
        setSaving(false);
      }
    }
  };

  const handleToggleEdit = () => {
    if (!canEdit || saving) return;
    if (!editing) {
      setPendingAction(null);
      setSaveError(null);
      setEditing(true);
      return;
    }
    if (dirty) {
      setPendingAction("exit-edit");
      return;
    }
    setPendingAction(null);
    setSaveError(null);
    setEditing(false);
    setLiveSplit(false);
  };

  const handleDiscard = () => {
    if (!dirty || saving) return;
    setPendingAction(null);
    setSaveError(null);
    setDraftText(savedText);
  };

  const handleReload = () => {
    if (saving) return;
    if (editing && dirty) {
      setPendingAction("reload");
      return;
    }
    setPendingAction(null);
    setSaveError(null);
    setExternalChangeNotice(false);
    setReloadState((prev) => ({ tick: prev.tick + 1, silent: false }));
  };

  const handleConfirmSaveAndContinue = async () => {
    const action = pendingAction;
    if (!action) return;
    const savedOk = await handleSave();
    setPendingAction(null);
    if (!savedOk) return;
    if (action === "exit-edit") {
      setEditing(false);
      setLiveSplit(false);
    } else if (action === "reload") {
      setExternalChangeNotice(false);
      setReloadState((prev) => ({ tick: prev.tick + 1, silent: false }));
    }
  };

  const handleConfirmDiscardAndContinue = () => {
    const action = pendingAction;
    if (!action || saving) return;
    setPendingAction(null);
    setSaveError(null);
    setDraftText(savedText);
    if (action === "exit-edit") {
      setEditing(false);
      setLiveSplit(false);
    } else if (action === "reload") {
      setExternalChangeNotice(false);
      setReloadState((prev) => ({ tick: prev.tick + 1, silent: false }));
    }
  };

  return (
    <section className="file-preview" aria-label={`File preview: ${fileName}`}>
      <header className="file-preview__header">
        <div className="file-preview__identity">
          <div className="file-preview__title-row">
            <h2 className="file-preview__title" title={fileName}>
              {fileName}
            </h2>
            <span className="file-preview__badge">{classification.badge}</span>
            {sizeLabel ? <span className="file-preview__size">{sizeLabel}</span> : null}
            {dirty ? (
              <span className="file-preview__status-badge file-preview__status-badge--unsaved">
                Unsaved
              </span>
            ) : justSaved ? (
              <span
                className="file-preview__status-badge file-preview__status-badge--saved"
                role="status"
              >
                Saved
              </span>
            ) : null}
          </div>
          {relativePath ? (
            <div className="file-preview__path" title={path}>
              {relativePath}
            </div>
          ) : null}
        </div>

        <div className="file-preview__actions">
          {classification.isHtml && loadState.status === "ready" && onOpenInBrowser ? (
            <button
              type="button"
              className="file-preview__btn file-preview__btn--primary"
              onClick={() => onOpenInBrowser({ title: fileName, htmlPath: path })}
            >
              <Icon name="globe" size={13} />
              <span>Preview in Browser</span>
            </button>
          ) : null}

          {canEdit ? (
            <>
              <button
                type="button"
                className="file-preview__btn"
                aria-label="Edit file"
                aria-pressed={editing}
                disabled={saving}
                onClick={handleToggleEdit}
              >
                <Icon name="new-chat" size={13} />
                <span>{editing ? "Editing" : "Edit"}</span>
              </button>

              {editing ? (
                <>
                  {classification.kind === "markdown" ? (
                    <button
                      type="button"
                      className="file-preview__btn"
                      aria-pressed={liveSplit}
                      onClick={() => setLiveSplit((current) => !current)}
                    >
                      <Icon name="split" size={13} />
                      <span>Live split</span>
                    </button>
                  ) : null}

                  <button
                    type="button"
                    className="file-preview__btn"
                    aria-label="Discard changes"
                    title="Discard changes"
                    disabled={!dirty || saving}
                    onClick={handleDiscard}
                  >
                    <span>Discard</span>
                  </button>

                  <button
                    type="button"
                    className={
                      dirty
                        ? "file-preview__btn file-preview__btn--primary"
                        : "file-preview__btn"
                    }
                    aria-label="Save file"
                    title="Save file (Ctrl+S / Cmd+S)"
                    disabled={!dirty || saving}
                    onClick={() => void handleSave()}
                  >
                    <Icon name="check" size={13} />
                    <span>{saving ? "Saving…" : "Save"}</span>
                  </button>
                </>
              ) : null}
            </>
          ) : null}

          <button
            type="button"
            className="file-preview__btn file-preview__btn--icon"
            aria-label="Reload preview"
            title="Reload preview"
            disabled={saving}
            onClick={handleReload}
          >
            <Icon name="refresh" size={14} />
          </button>

          <button
            type="button"
            className="file-preview__btn file-preview__btn--icon"
            aria-label="Reveal in folder"
            title="Reveal in folder"
            onClick={handleRevealInFolder}
          >
            <Icon name="folder" size={14} />
          </button>

          {onOpenExternal && !isBlockedExternal ? (
            <button
              type="button"
              className="file-preview__btn file-preview__btn--icon"
              aria-label="Open externally"
              title="Open externally"
              onClick={() => onOpenExternal(path)}
            >
              <Icon name="external" size={14} />
            </button>
          ) : null}
        </div>
      </header>

      {saveError ? (
        <div className="preview-banner preview-banner--error" role="alert">
          <Icon name="alert" size={15} />
          <span className="preview-banner__message">Could not save file: {saveError}</span>
          <button
            type="button"
            className="preview-banner__dismiss"
            aria-label="Dismiss save error"
            onClick={() => setSaveError(null)}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      ) : null}

      {revealError ? (
        <div className="preview-banner preview-banner--error" role="alert">
          <Icon name="alert" size={15} />
          <span className="preview-banner__message">
            Could not reveal in folder: {revealError}
          </span>
          <button
            type="button"
            className="preview-banner__dismiss"
            aria-label="Dismiss reveal error"
            onClick={() => setRevealError(null)}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      ) : null}

      {externalChangeNotice ? (
        <div className="preview-banner preview-banner--warning" role="status">
          <Icon name="alert" size={15} />
          <span className="preview-banner__message">
            File changed on disk. Save overwrites or Reload preview discards local edits.
          </span>
          <button
            type="button"
            className="preview-banner__dismiss"
            aria-label="Dismiss external change notice"
            onClick={() => setExternalChangeNotice(false)}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      ) : null}

      {pendingAction ? (
        <div
          className="preview-banner preview-banner--warning preview-banner--actions"
          role="region"
          aria-label="Unsaved changes"
        >
          <Icon name="alert" size={15} />
          <span className="preview-banner__message">
            You have unsaved changes to {fileName}.
          </span>
          <div className="preview-banner__controls">
            <button
              type="button"
              className="file-preview__btn file-preview__btn--primary"
              disabled={saving}
              onClick={() => void handleConfirmSaveAndContinue()}
            >
              Save &amp; continue
            </button>
            <button
              type="button"
              className="file-preview__btn"
              disabled={saving}
              onClick={handleConfirmDiscardAndContinue}
            >
              Discard
            </button>
            <button
              type="button"
              className="file-preview__btn"
              disabled={saving}
              onClick={() => setPendingAction(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <div className="file-preview__body">
        {loadState.status === "loading" ? (
          <div className="preview-state" role="status">
            <p className="preview-state__meta">Loading file…</p>
          </div>
        ) : loadState.status === "error" ? (
          <div className="preview-state">
            <div className="preview-state__card" role="alert">
              <span className="preview-state__icon">
                <Icon name="alert" size={18} />
              </span>
              <h3 className="preview-state__title">Could not read file</h3>
              <p className="preview-state__meta">{loadState.message}</p>
              <button
                type="button"
                className="file-preview__btn file-preview__btn--primary"
                onClick={handleRevealInFolder}
              >
                <Icon name="folder" size={13} />
                <span>Reveal in folder</span>
              </button>
            </div>
          </div>
        ) : loadState.status === "too_large" ? (
          <div className="preview-state">
            <div className="preview-state__card">
              <span className="preview-state__icon">
                <Icon name="file" size={18} />
              </span>
              <h3 className="preview-state__title">File too large for inline preview</h3>
              <p className="preview-state__meta">
                {fileName} ({formatByteSize(loadState.fileSizeBytes)}) {loadState.reason}
              </p>
              <div className="preview-banner__controls">
                <button
                  type="button"
                  className={
                    onOpenExternal && !isBlockedExternal
                      ? "file-preview__btn"
                      : "file-preview__btn file-preview__btn--primary"
                  }
                  onClick={handleRevealInFolder}
                >
                  <Icon name="folder" size={13} />
                  <span>Reveal in folder</span>
                </button>
                {onOpenExternal && !isBlockedExternal ? (
                  <button
                    type="button"
                    className="file-preview__btn file-preview__btn--primary"
                    onClick={() => onOpenExternal(path)}
                  >
                    <Icon name="external" size={13} />
                    <span>Open externally</span>
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : canEdit && editing ? (
          classification.kind === "markdown" && liveSplit ? (
            <div className="preview-editor__split">
              <div className="preview-editor__split-pane">
                <CodeEditor
                  value={draftText}
                  language={classification.language}
                  fileName={fileName}
                  dirty={dirty}
                  saving={saving}
                  onChange={handleDraftChange}
                  onSave={() => void handleSave()}
                />
              </div>
              <div className="preview-editor__split-pane preview-editor__split-pane--preview">
                <Suspense
                  fallback={
                    <div className="preview-state" role="status">
                      Loading viewer…
                    </div>
                  }
                >
                  <MarkdownPreview text={draftText} fileName={fileName} />
                </Suspense>
              </div>
            </div>
          ) : (
            <CodeEditor
              value={draftText}
              language={classification.language}
              fileName={fileName}
              dirty={dirty}
              saving={saving}
              onChange={handleDraftChange}
              onSave={() => void handleSave()}
            />
          )
        ) : classification.kind === "docx" ||
          classification.kind === "pdf" ||
          classification.kind === "pptx" ||
          (classification.kind === "xlsx" && !isNonUtf8) ? (
          <Suspense
            fallback={
              <div className="preview-state" role="status">
                Loading viewer…
              </div>
            }
          >
            {classification.kind === "docx" ? (
              <DocxPreview bytes={loadState.bytes} fileName={fileName} />
            ) : classification.kind === "pdf" ? (
              <PdfPreview bytes={loadState.bytes} fileName={fileName} />
            ) : classification.kind === "pptx" ? (
              <PptxPreview bytes={loadState.bytes} fileName={fileName} />
            ) : (
              <XlsxPreview
                bytes={loadState.bytes}
                classification={classification}
                fileName={fileName}
              />
            )}
          </Suspense>
        ) : classification.kind === "markdown" && !isNonUtf8 ? (
          <Suspense
            fallback={
              <div className="preview-state" role="status">
                Loading viewer…
              </div>
            }
          >
            <MarkdownPreview text={savedText} fileName={fileName} />
          </Suspense>
        ) : classification.isSvg && !isNonUtf8 ? (
          <section className="preview-surface" aria-label="SVG preview">
            <div className="preview-toolbar">
              <div className="preview-toolbar__group">
                <button
                  type="button"
                  className="preview-toolbar__btn"
                  aria-pressed={svgViewMode === "preview"}
                  onClick={() => setSvgViewMode("preview")}
                >
                  Preview
                </button>
                <button
                  type="button"
                  className="preview-toolbar__btn"
                  aria-pressed={svgViewMode === "source"}
                  onClick={() => setSvgViewMode("source")}
                >
                  <Icon name="code" size={13} />
                  <span>Source</span>
                </button>
              </div>
              <div className="preview-toolbar__group">
                <span className="preview-toolbar__badge">SVG</span>
                <span className="preview-toolbar__meta">image/svg+xml</span>
              </div>
            </div>
            {svgViewMode === "preview" ? (
              <ImagePreviewSurface
                bytes={loadState.bytes}
                mimeType="image/svg+xml"
                fileName={fileName}
              />
            ) : (
              <Suspense
                fallback={
                  <div className="preview-state" role="status">
                    Loading viewer…
                  </div>
                }
              >
                <CodePreview
                  code={savedText}
                  language={classification.language}
                  fileName={fileName}
                />
              </Suspense>
            )}
          </section>
        ) : classification.kind === "code" && !isNonUtf8 ? (
          <Suspense
            fallback={
              <div className="preview-state" role="status">
                Loading viewer…
              </div>
            }
          >
            <CodePreview
              code={savedText}
              language={classification.language}
              fileName={fileName}
            />
          </Suspense>
        ) : classification.kind === "image" ? (
          <ImagePreviewSurface
            bytes={loadState.bytes}
            mimeType={classification.mimeType}
            fileName={fileName}
          />
        ) : (
          <div className="preview-state">
            <div className="preview-state__card">
              <span className="preview-state__icon">
                <Icon name="file" size={18} />
              </span>
              <h3 className="preview-state__title">{fileName}</h3>
              <p className="preview-state__meta">
                {classification.badge} · {formatByteSize(loadState.bytes.byteLength)} —{" "}
                {isNonUtf8
                  ? "Non-UTF-8 file cannot be edited or previewed as text."
                  : "Binary file cannot be previewed inline."}
              </p>
              <div className="preview-banner__controls">
                <button
                  type="button"
                  className={
                    onOpenExternal && !isBlockedExternal
                      ? "file-preview__btn"
                      : "file-preview__btn file-preview__btn--primary"
                  }
                  onClick={handleRevealInFolder}
                >
                  <Icon name="folder" size={13} />
                  <span>Reveal in folder</span>
                </button>
                {onOpenExternal && !isBlockedExternal ? (
                  <button
                    type="button"
                    className="file-preview__btn file-preview__btn--primary"
                    onClick={() => onOpenExternal(path)}
                  >
                    <Icon name="external" size={13} />
                    <span>Open externally</span>
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
