/**
 * Lightweight Web Speech API controller for reading assistant messages aloud.
 *
 * All access to `window.speechSynthesis` is defensive so environments without
 * speech synthesis (e.g. headless test runners or restricted webviews) degrade
 * cleanly without throwing.
 */

const MAX_SPEECH_CHARS = 12_000;
const INLINE_CODE_BLOCK_MAX_CHARS = 220;
const INLINE_CODE_BLOCK_MAX_LINES = 4;

type WindowWithSpeech = Window & {
  SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
};

type TtsListener = () => void;

export type TtsError = {
  id: string;
  message: string;
};

const listeners = new Set<TtsListener>();
let activeId: string | null = null;
let activeThreadId: string | null | undefined = undefined;
let currentUtterance: SpeechSynthesisUtterance | null = null;
let lastError: TtsError | null = null;
let lastErrorThreadId: string | null | undefined = undefined;

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function getUtteranceConstructor(): typeof SpeechSynthesisUtterance | null {
  if (typeof window === "undefined") return null;
  const win = window as WindowWithSpeech;
  if (typeof win.SpeechSynthesisUtterance === "function") {
    return win.SpeechSynthesisUtterance;
  }
  return null;
}

function formatTtsError(event: unknown): string {
  const code =
    typeof event === "object" &&
    event !== null &&
    "error" in event &&
    typeof (event as { error?: unknown }).error === "string"
      ? (event as { error: string }).error
      : "";

  switch (code) {
    case "not-allowed":
      return "Speech playback was blocked.";
    case "audio-busy":
      return "Audio output is busy.";
    case "audio-hardware":
      return "No audio output device is available.";
    case "network":
      return "Network error while generating speech.";
    case "synthesis-unavailable":
      return "Speech synthesis is unavailable on this system.";
    case "synthesis-failed":
      return "Speech synthesis failed.";
    case "language-unavailable":
    case "voice-unavailable":
      return "No speech voice is available.";
    case "text-too-long":
      return "This message is too long to read aloud.";
    case "canceled":
    case "interrupted":
      return "Speech playback was interrupted.";
    default:
      return "Unable to read message aloud.";
  }
}

function matchClosingParen(input: string, openIndex: number): number {
  if (input[openIndex] !== "(") return -1;
  let depth = 0;
  for (let i = openIndex; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "\n" && input[i + 1] === "\n") {
      return -1;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripInlineLinksAndImages(input: string, imagesOnly: boolean): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const isImage = input[i] === "!" && input[i + 1] === "[";
    const isLink = !imagesOnly && input[i] === "[";
    if (!isImage && !isLink) {
      out += input[i];
      i += 1;
      continue;
    }

    const bracketOpen = isImage ? i + 1 : i;
    const bracketClose = input.indexOf("]", bracketOpen + 1);
    if (bracketClose !== -1 && input[bracketClose + 1] === "(") {
      const label = input.slice(bracketOpen + 1, bracketClose);
      if (!label.includes("\n\n")) {
        const urlEnd = matchClosingParen(input, bracketClose + 1);
        if (urlEnd !== -1) {
          out += label;
          i = urlEnd + 1;
          continue;
        }
      }
    }

    out += input[i];
    i += 1;
  }
  return out;
}

export function isTtsSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    Boolean(window.speechSynthesis) &&
    typeof window.speechSynthesis.speak === "function" &&
    typeof window.speechSynthesis.cancel === "function" &&
    getUtteranceConstructor() !== null
  );
}

/**
 * Converts markdown into plain single-spaced spoken prose suitable for TTS,
 * capped safely at 12,000 characters.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  if (!markdown) return "";

  let text = markdown.replace(/\r\n?/g, "\n");

  // Handle fenced code blocks (``` or ~~~): keep short readable snippets and
  // summarize large blocks so speech stays concise.
  text = text.replace(
    /(^|\n)[ \t]*(```|~~~)([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g,
    (_match, prefix: string, _fence: string, info: string, body: string) => {
      const trimmed = body.trim();
      if (!trimmed) return prefix;
      const lines = trimmed.split("\n");
      if (
        trimmed.length <= INLINE_CODE_BLOCK_MAX_CHARS &&
        lines.length <= INLINE_CODE_BLOCK_MAX_LINES
      ) {
        const compact = trimmed.replace(/\s+/g, " ");
        return `${prefix}${/[.!?;:]$/.test(compact) ? compact : `${compact}.`} `;
      }
      const lang = info.trim().split(/\s+/)[0];
      return `${prefix}${lang ? `${lang} code block omitted.` : "Code block omitted."} `;
    },
  );

  // Strip any unclosed trailing fence marker if streaming or malformed.
  text = text.replace(/^[ \t]*(?:```|~~~)[^\n]*$/gm, "");

  // Reference-style link definitions: [id]: https://...
  text = text.replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm, "");

  // Images ![alt](url) -> alt (must run before links), honoring nested parens in URLs.
  text = stripInlineLinksAndImages(text, true);

  // Links [label](url) and [label][ref] -> label, honoring nested parens in URLs.
  text = stripInlineLinksAndImages(text, false);
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");

  // Autolinks <https://...> -> remove angle brackets.
  text = text.replace(/<(https?:\/\/[^>]+)>/gi, "$1");

  // Headings: strip leading # and optional trailing #.
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.*?)[ \t]*#*$/gm, "$1.");

  // Blockquotes.
  text = text.replace(/^[ \t]{0,3}(?:>[ \t]?)+/gm, "");

  // Horizontal rules.
  text = text.replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, " ");

  // Markdown table separator rows and pipes.
  text = text.replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$/gm, " ");
  text = text.replace(/\|/g, " ");

  // Task list checkboxes and ordered/unordered list markers.
  text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "");

  // Inline code spans (single or multi backtick).
  text = text.replace(/`+([^`\n]+?)`+/g, "$1");
  text = text.replace(/`+/g, "");

  // Strong / strikethrough / emphasis markers without breaking snake_case words.
  text = text.replace(/\*\*\*([\s\S]+?)\*\*\*/g, "$1");
  text = text.replace(/(^|[^\w])___([^\n]+?)___(?=[^\w]|$)/g, "$1$2");
  text = text.replace(/\*\*([\s\S]+?)\*\*/g, "$1");
  text = text.replace(/(^|[^\w])__([^\n]+?)__(?=[^\w]|$)/g, "$1$2");
  text = text.replace(/~~([\s\S]+?)~~/g, "$1");
  text = text.replace(/(^|[\s(["'])\*([^*\n]+?)\*(?=$|[\s.,!?;:)"'])/gm, "$1$2");
  text = text.replace(/(^|[\s(["'])_([^_\n]+?)_(?=$|[\s.,!?;:)"'])/gm, "$1$2");

  // Collapse whitespace into single-spaced prose.
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SPEECH_CHARS) {
    return collapsed;
  }

  let end = MAX_SPEECH_CHARS;
  const lastCode = collapsed.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return collapsed.slice(0, end).trimEnd();
}

export function subscribeTts(listener: TtsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSpeakingId(): string | null {
  return activeId;
}

export function getTtsError(): TtsError | null {
  return lastError;
}

export function clearTtsError(id?: string): void {
  if (!lastError) return;
  if (id !== undefined && lastError.id !== id) return;
  lastError = null;
  lastErrorThreadId = undefined;
  notify();
}

export function speakText(id: string, rawText: string, threadId?: string | null): boolean {
  if (!isTtsSupported()) return false;

  const cleaned = stripMarkdownForSpeech(rawText);
  if (!cleaned) {
    return false;
  }

  const Utterance = getUtteranceConstructor();
  if (!Utterance) return false;

  try {
    // Clear currentUtterance before cancel() so synchronous end/error callbacks
    // for a previous utterance do not overwrite the new utterance state.
    currentUtterance = null;
    activeId = null;
    activeThreadId = undefined;
    lastError = null;
    lastErrorThreadId = undefined;
    window.speechSynthesis.cancel();

    const utterance = new Utterance(cleaned);
    currentUtterance = utterance;
    activeId = id;
    activeThreadId = threadId;
    let failedSynchronously = false;

    utterance.onend = () => {
      if (currentUtterance !== utterance) return;
      currentUtterance = null;
      activeId = null;
      activeThreadId = undefined;
      notify();
    };

    utterance.onerror = (event) => {
      if (currentUtterance !== utterance) return;
      failedSynchronously = true;
      currentUtterance = null;
      activeId = null;
      activeThreadId = undefined;
      lastError = {
        id,
        message: formatTtsError(event),
      };
      lastErrorThreadId = threadId;
      notify();
    };

    notify();
    window.speechSynthesis.speak(utterance);
    return !failedSynchronously;
  } catch (err) {
    currentUtterance = null;
    activeId = null;
    activeThreadId = undefined;
    lastError = {
      id,
      message:
        err instanceof Error && err.message.trim()
          ? err.message
          : "Unable to start speech playback.",
    };
    lastErrorThreadId = threadId;
    notify();
    return false;
  }
}

export function stopSpeaking(id?: string): void {
  const matchesActive = id === undefined || activeId === id;
  const clearsError = lastError !== null && (id === undefined || lastError.id === id);

  if (!matchesActive) {
    if (clearsError) {
      lastError = null;
      lastErrorThreadId = undefined;
      notify();
    }
    return;
  }

  const hadActive = activeId !== null || currentUtterance !== null;
  currentUtterance = null;
  activeId = null;
  activeThreadId = undefined;
  if (clearsError) {
    lastError = null;
    lastErrorThreadId = undefined;
  }

  if (typeof window !== "undefined" && "speechSynthesis" in window && window.speechSynthesis) {
    try {
      if (typeof window.speechSynthesis.cancel === "function") {
        window.speechSynthesis.cancel();
      }
    } catch {
      // Ignore speech synthesis cancel errors in restricted contexts.
    }
  }

  if (hadActive || clearsError) {
    notify();
  }
}

export function stopSpeakingForThread(threadId: string | null | undefined): void {
  if (threadId === undefined) return;

  const matchesActive =
    (activeId !== null || currentUtterance !== null) && activeThreadId === threadId;
  const matchesError = lastError !== null && lastErrorThreadId === threadId;

  if (matchesActive && activeId !== null) {
    stopSpeaking(activeId);
    return;
  }

  if (matchesActive) {
    stopSpeaking();
    return;
  }

  if (matchesError) {
    lastError = null;
    lastErrorThreadId = undefined;
    notify();
  }
}
