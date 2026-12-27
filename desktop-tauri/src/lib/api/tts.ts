/**
 * Lightweight Web Speech API controller for reading assistant messages aloud.
 *
 * All access to `window.speechSynthesis` is defensive so environments without
 * speech synthesis (e.g. headless test runners or restricted webviews) degrade
 * cleanly without throwing.
 */

const MAX_SPEECH_CHARS = 12_000;
const MAX_UTTERANCE_CHARS = 2_500;
const VOICES_TIMEOUT_MS = 400;
const CANCEL_TO_SPEAK_DELAY_MS = 30;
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
let activeToken = 0;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let voicesLoaded = false;
let voicesAvailable: boolean | null = null;
let voicesProbePromise: Promise<boolean> | null = null;

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function clearPendingTimer(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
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

function hasSpeechApi(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    Boolean(window.speechSynthesis) &&
    typeof window.speechSynthesis.speak === "function" &&
    typeof window.speechSynthesis.cancel === "function" &&
    getUtteranceConstructor() !== null
  );
}

function safeGetVoices(synth: SpeechSynthesis): SpeechSynthesisVoice[] {
  if (typeof synth.getVoices !== "function") return [];
  try {
    const voices = synth.getVoices();
    return Array.isArray(voices) ? voices : [];
  } catch {
    return [];
  }
}

function probeVoicesOnce(synth: SpeechSynthesis): Promise<boolean> {
  if (safeGetVoices(synth).length > 0) {
    voicesLoaded = true;
    voicesAvailable = true;
    return Promise.resolve(true);
  }
  if (voicesLoaded) {
    return Promise.resolve(voicesAvailable === true);
  }
  if (voicesProbePromise) {
    return voicesProbePromise;
  }

  voicesProbePromise = new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof synth.removeEventListener === "function") {
        try {
          synth.removeEventListener("voiceschanged", handleVoicesChanged);
        } catch {
          // Ignore listener removal errors on partial mocks.
        }
      }
    };

    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      voicesLoaded = true;
      voicesAvailable = available;
      voicesProbePromise = null;
      notify();
      resolve(available);
    };

    const handleVoicesChanged = () => {
      if (safeGetVoices(synth).length > 0) {
        finish(true);
      }
    };

    if (typeof synth.addEventListener === "function") {
      try {
        synth.addEventListener("voiceschanged", handleVoicesChanged);
      } catch {
        // Fall back to the timeout check alone.
      }
    }

    timer = setTimeout(() => {
      finish(safeGetVoices(synth).length > 0);
    }, VOICES_TIMEOUT_MS);
  });

  return voicesProbePromise;
}

function findLastRegexCut(
  text: string,
  regex: RegExp,
  minCut: number,
  fullText?: string,
): number {
  let best = -1;
  regex.lastIndex = 0;
  let match = regex.exec(text);
  while (match !== null) {
    const end = match.index + match[0].length;
    const atValidBoundary =
      !fullText || end < text.length || fullText[end] === undefined || /\s/.test(fullText[end]);
    if (end >= minCut && end <= text.length && atValidBoundary) {
      best = end;
    }
    if (match[0].length === 0) {
      regex.lastIndex += 1;
    }
    match = regex.exec(text);
  }
  return best;
}

function splitTextForSpeech(text: string, maxChunkChars = MAX_UTTERANCE_CHARS): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChunkChars) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;
  const minBreak = Math.floor(maxChunkChars * 0.4);

  while (remaining.length > maxChunkChars) {
    const windowText = remaining.slice(0, maxChunkChars);
    let cut = -1;

    const paraIdx = windowText.lastIndexOf("\n\n");
    if (paraIdx >= minBreak) {
      cut = paraIdx + 2;
    } else {
      const lineIdx = windowText.lastIndexOf("\n");
      if (lineIdx >= minBreak) {
        cut = lineIdx + 1;
      }
    }

    if (cut < 0) {
      cut = findLastRegexCut(windowText, /[.!?]["')\]]*(?:\s+|$)/g, minBreak, remaining);
    }
    if (cut < 0) {
      cut = findLastRegexCut(windowText, /[;:,](?:\s+|$)/g, minBreak, remaining);
    }
    if (cut < 0) {
      cut = findLastRegexCut(windowText, /\s+/g, 1, remaining);
    }
    if (cut <= 0) {
      cut = maxChunkChars;
      const lastCode = remaining.charCodeAt(cut - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) {
        cut -= 1;
      }
    }

    const chunk = remaining.slice(0, cut).trim();
    if (chunk) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(cut).trimStart();
  }

  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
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
  if (!hasSpeechApi()) return false;
  const synth = window.speechSynthesis;
  if (typeof synth.getVoices !== "function") return true;
  const voices = safeGetVoices(synth);
  if (voices.length > 0) {
    voicesLoaded = true;
    voicesAvailable = true;
    return true;
  }
  if (voicesLoaded && voicesAvailable === false) {
    return false;
  }
  void probeVoicesOnce(synth);
  return true;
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
  if (!hasSpeechApi()) return false;

  const cleaned = stripMarkdownForSpeech(rawText);
  if (!cleaned) {
    return false;
  }

  const chunks = splitTextForSpeech(cleaned, MAX_UTTERANCE_CHARS);
  if (chunks.length === 0) {
    return false;
  }

  const Utterance = getUtteranceConstructor();
  if (!Utterance) return false;

  const synth = window.speechSynthesis;
  const needsVoiceProbe = typeof synth.getVoices === "function" && safeGetVoices(synth).length === 0;
  if (needsVoiceProbe && voicesLoaded && voicesAvailable === false) {
    return false;
  }

  const token = ++activeToken;
  let failedSynchronously = false;

  try {
    // Clear pending timers and currentUtterance before cancel() so synchronous
    // end/error callbacks for a previous utterance do not clobber the new state.
    clearPendingTimer();
    const needsCancelDelay = Boolean(synth.speaking || synth.pending);
    currentUtterance = null;
    activeId = id;
    activeThreadId = threadId;
    lastError = null;
    lastErrorThreadId = undefined;
    synth.cancel();
    notify();

    const speakChunk = (chunkIndex: number) => {
      if (token !== activeToken) return;
      if (chunkIndex >= chunks.length) {
        currentUtterance = null;
        activeId = null;
        activeThreadId = undefined;
        notify();
        return;
      }

      try {
        const utterance = new Utterance(chunks[chunkIndex]);
        currentUtterance = utterance;

        utterance.onend = () => {
          if (token !== activeToken || currentUtterance !== utterance) return;
          speakChunk(chunkIndex + 1);
        };

        utterance.onerror = (event) => {
          if (token !== activeToken || currentUtterance !== utterance) return;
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

        synth.speak(utterance);
      } catch (err) {
        if (token !== activeToken) return;
        failedSynchronously = true;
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
      }
    };

    const scheduleStart = () => {
      if (token !== activeToken) return;
      if (needsCancelDelay) {
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          speakChunk(0);
        }, CANCEL_TO_SPEAK_DELAY_MS);
      } else {
        speakChunk(0);
      }
    };

    if (needsVoiceProbe) {
      void probeVoicesOnce(synth).then((hasVoices) => {
        if (token !== activeToken) return;
        if (!hasVoices) {
          currentUtterance = null;
          activeId = null;
          activeThreadId = undefined;
          lastError = {
            id,
            message: "No speech voice is available.",
          };
          lastErrorThreadId = threadId;
          notify();
          return;
        }
        scheduleStart();
      });
      return true;
    }

    scheduleStart();
    return !failedSynchronously;
  } catch (err) {
    if (token !== activeToken) return false;
    clearPendingTimer();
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

  const hadActive = activeId !== null || currentUtterance !== null || pendingTimer !== null;
  activeToken += 1;
  clearPendingTimer();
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
    (activeId !== null || currentUtterance !== null || pendingTimer !== null) &&
    activeThreadId === threadId;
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
