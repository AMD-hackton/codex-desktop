interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
  readonly confidence?: number;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionResultListLike {
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResultLike | undefined;
}

interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike {
  readonly error: string;
  readonly message?: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

export type DictationState = "idle" | "listening" | "error";

export interface DictationCallbacks {
  onInterim(text: string): void;
  onFinal(text: string): void;
  onStateChange(state: DictationState): void;
  onError(message: string): void;
}

export interface DictationController {
  start(): boolean;
  stop(): void;
  abort(): void;
  isListening(): boolean;
}

function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") {
    return null;
  }
  const win = window as unknown as Record<string, unknown>;
  const ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
  if (typeof ctor === "function") {
    return ctor as SpeechRecognitionConstructor;
  }
  return null;
}

export function isDictationSupported(): boolean {
  return getSpeechRecognitionConstructor() !== null;
}

export function mapDictationError(code: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone permission was denied. Allow microphone access to use dictation.";
    case "no-speech":
      return "No speech was detected. Try speaking again.";
    case "audio-capture":
      return "No microphone was found or audio capture failed.";
    case "network":
      return "Speech recognition network error. Check your connection and try again.";
    case "aborted":
      return "Dictation was cancelled.";
    default:
      return code ? `Dictation error: ${code}` : "Dictation failed unexpectedly.";
  }
}

export function createDictationController(
  callbacks: DictationCallbacks,
  lang?: string,
): DictationController {
  let recognition: SpeechRecognitionLike | null = null;
  let state: DictationState = "idle";
  let listening = false;
  let starting = false;
  let intentionalStop = false;

  const setState = (next: DictationState) => {
    if (state !== next) {
      state = next;
      callbacks.onStateChange(next);
    }
  };

  const detachHandlers = (instance: SpeechRecognitionLike | null) => {
    if (!instance) {
      return;
    }
    instance.onstart = null;
    instance.onresult = null;
    instance.onerror = null;
    instance.onend = null;
  };

  return {
    start(): boolean {
      const Ctor = getSpeechRecognitionConstructor();
      if (!Ctor) {
        callbacks.onError("Speech dictation is not supported in this environment.");
        setState("error");
        return false;
      }

      if ((listening || starting) && recognition) {
        return true;
      }

      if (recognition) {
        const previous = recognition;
        recognition = null;
        detachHandlers(previous);
        try {
          previous.abort();
        } catch {
          // Ignore abort errors on stale instances.
        }
      }
      const instance = new Ctor();
      recognition = instance;
      intentionalStop = false;
      starting = true;

      instance.continuous = true;
      instance.interimResults = true;
      instance.lang =
        lang || (typeof navigator !== "undefined" ? navigator.language : "") || "en-US";

      instance.onstart = () => {
        if (recognition !== instance) return;
        starting = false;
        listening = true;
        setState("listening");
      };

      instance.onresult = (event: SpeechRecognitionEventLike) => {
        if (recognition !== instance) return;
        let finalized = "";
        let interim = "";

        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          const alternative = result?.[0];
          const transcript = alternative?.transcript ?? "";
          if (!transcript) {
            continue;
          }
          if (result?.isFinal) {
            finalized += transcript;
          } else {
            interim += transcript;
          }
        }

        if (finalized) {
          callbacks.onFinal(finalized);
        }
        callbacks.onInterim(interim);
      };

      instance.onerror = (event: SpeechRecognitionErrorEventLike) => {
        if (recognition !== instance) return;
        if (event.error === "aborted" && intentionalStop) {
          starting = false;
          return;
        }
        starting = false;
        listening = false;
        callbacks.onInterim("");
        callbacks.onError(mapDictationError(event.error));
        setState("error");
      };

      instance.onend = () => {
        if (recognition !== instance) return;
        starting = false;
        listening = false;
        callbacks.onInterim("");
        detachHandlers(instance);
        recognition = null;
        if (state !== "error") {
          setState("idle");
        }
      };

      try {
        instance.start();
        return true;
      } catch (err) {
        starting = false;
        listening = false;
        detachHandlers(instance);
        recognition = null;
        const message =
          err instanceof Error && err.message
            ? err.message
            : "Failed to start dictation.";
        callbacks.onError(message);
        setState("error");
        return false;
      }
    },

    stop(): void {
      if (!recognition) {
        return;
      }
      intentionalStop = true;
      try {
        recognition.stop();
      } catch {
        starting = false;
        listening = false;
        callbacks.onInterim("");
        setState("idle");
      }
    },

    abort(): void {
      intentionalStop = true;
      const instance = recognition;
      recognition = null;
      detachHandlers(instance);
      starting = false;
      listening = false;
      callbacks.onInterim("");
      if (instance) {
        try {
          instance.abort();
        } catch {
          // Ignore abort errors on already-stopped instances.
        }
      }
      setState("idle");
    },

    isListening(): boolean {
      return listening || starting;
    },
  };
}
