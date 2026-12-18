export interface RedactionReport {
  count: number;
  categories: string[];
}

export interface TextRedactionResult extends RedactionReport {
  text: string;
}

export interface JsonRedactionResult<T = unknown> extends RedactionReport {
  value: T;
}

const ALREADY_REDACTED_VALUE_RE =
  /^(?:(?:Bearer|Basic|Token)\s+)?\[REDACTED(?::[A-Z0-9_-]+)?\]$/i;

const ALREADY_REDACTED_PREFIX_RE =
  /^(?:(?:Bearer|Basic|Token)\s+)?\[REDACTED(?::[A-Z0-9_-]+)?\]?$/i;

const NON_SECRET_LITERALS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "nil",
  "nan",
  "string",
  "number",
  "boolean",
  "unknown",
  "any",
  "void",
  "never",
  "object",
  "redacted",
]);

const AUTH_SCHEME_STOP_WORDS = new Set([
  "auth",
  "authentication",
  "authorization",
  "credential",
  "credentials",
  "example",
  "flow",
  "format",
  "header",
  "headers",
  "mode",
  "scheme",
  "schemes",
  "string",
  "token",
  "tokens",
  "type",
  "usage",
  "value",
]);

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

const URL_CREDENTIALS_RE =
  /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/@?#"'`<>]+)@([^\s/?#"'`<>]+)/gi;

const TOKEN_PATTERNS: ReadonlyArray<{ category: string; regex: RegExp }> = [
  {
    category: "GITHUB_TOKEN",
    regex: /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,})/g,
  },
  {
    category: "SLACK_TOKEN",
    regex: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{6,}/g,
  },
  {
    category: "GOOGLE_API_KEY",
    regex: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z\-_]{20,}/g,
  },
  {
    category: "AWS_KEY",
    regex: /(?<![A-Za-z0-9_-])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  },
  {
    category: "API_KEY",
    regex: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{6,}/g,
  },
  {
    category: "JWT",
    regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  {
    category: "STRIPE_KEY",
    regex: /(?<![A-Za-z0-9_-])(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,})/g,
  },
  {
    category: "GITLAB_TOKEN",
    regex: /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{16,}/g,
  },
  {
    category: "NPM_TOKEN",
    regex: /(?<![A-Za-z0-9_-])npm_[A-Za-z0-9]{20,}/g,
  },
  {
    category: "PYPI_TOKEN",
    regex: /(?<![A-Za-z0-9_-])pypi-[A-Za-z0-9_-]{20,}/g,
  },
  {
    category: "HUGGINGFACE_TOKEN",
    regex: /(?<![A-Za-z0-9_-])hf_[A-Za-z0-9]{20,}/g,
  },
  {
    category: "SENDGRID_KEY",
    regex: /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  },
  {
    category: "AZURE_SAS",
    regex: /(?<=[?&]sig=)[A-Za-z0-9%+/=]{20,}/g,
  },
];

const AUTH_SCHEME_RE =
  /(?<![A-Za-z0-9_-])(Bearer|Basic)\s+([A-Za-z0-9\-._~+/]+=*)/gi;

const AUTHORIZATION_ASSIGNMENT_RE =
  /(?<![A-Za-z0-9_-])((["']?)Authorization\2\s*[:=]\s*)(?:(["'])([^"'\r\n]+)\3|((?:(?:Bearer|Basic|Token|ApiKey|Digest|AWS4-HMAC-SHA256)\s+[^\s"'`\r\n;,)}\]>]+)|[^\s"'`\r\n;,)}\]>]+))/gi;

const COOKIE_QUOTED_HEADER_RE =
  /(?:"((?:Set-Cookie|Cookie)\s*:\s*)([^"\r\n]+)"|'((?:Set-Cookie|Cookie)\s*:\s*)([^'\r\n]+)')/gi;

const COOKIE_HEADER_LINE_RE =
  /^([ \t]*)((?:Set-Cookie|Cookie)[ \t]*:[ \t]*)([^"'\r\n{\[][^\r\n]*)/gim;

const COOKIE_KV_RE =
  /(?<![A-Za-z0-9_-])((["']?)(?:Set-Cookie|Cookie)\2\s*[:=]\s*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`\r\n;,)}\]>]+)(?=[ \t]*(?:[,}\]\r\n]|$)))/gi;

const KEY_VALUE_SECRET_RE =
  /(?<![A-Za-z0-9_-])((["']?)(?!(?:[A-Za-z0-9_-]*cancellation[-_]?token|next[-_]?token|page[-_]?token|prev[-_]?token|previous[-_]?token|next[-_]?page[-_]?token|prev[-_]?page[-_]?token|total[-_]?tokens|input[-_]?tokens|output[-_]?tokens|cached[-_]?input[-_]?tokens|reasoning[-_]?output[-_]?tokens|token[-_]?usage|token[-_]?count|max[-_]?tokens|tokens)["']?\s*[:=])((?:[A-Za-z0-9_-]*[-_])?(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|client[-_]?secret|app[-_]?secret|signing[-_]?secret|webhook[-_]?secret|auth[-_]?token|bearer[-_]?token|id[-_]?token|session[-_]?token|bot[-_]?token|github[-_]?token|slack[-_]?token|oauth[-_]?token|csrf[-_]?token|api[-_]?token|service[-_]?token|secret[-_]?token|private[-_]?key|secret[-_]?key|token|secret|password|passwd|passphrase))\2\s*[:=]\s*)(?:(["'])([^"'\r\n]+)\4|((?:Bearer|Basic|Token)\s+(?:\[REDACTED(?::[A-Z0-9_-]+)?\]?|[^\s"'`&?#;,)}\]>]+)|[^\s"'`&?#;,)}\]>]+))/gi;

function isAlreadyRedactedValue(value: string, allowUnclosedBracket = false): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return allowUnclosedBracket
    ? ALREADY_REDACTED_PREFIX_RE.test(trimmed)
    : ALREADY_REDACTED_VALUE_RE.test(trimmed);
}

function isPlaceholderOrLiteral(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (NON_SECRET_LITERALS.has(trimmed.toLowerCase())) return true;
  if (/^\*+$/.test(trimmed)) return true;
  if (/^<[^<>\s]+>$/.test(trimmed)) return true;
  return false;
}

function looksLikeCredentialValue(scheme: string, token: string, precededByAuthHeader: boolean): boolean {
  if (!token || isAlreadyRedactedValue(token)) return false;
  if (precededByAuthHeader) return true;
  const lower = token.toLowerCase();
  if (AUTH_SCHEME_STOP_WORDS.has(lower)) return false;
  if (scheme.toLowerCase() === "basic") {
    return (
      token.length >= 8 &&
      (/[0-9+/=_-]/.test(token) || (/[A-Z]/.test(token) && /[a-z]/.test(token)))
    );
  }
  return token.length >= 6;
}

function recordCategory(categories: Set<string>, category: string): void {
  categories.add(category);
}

export function redactText(input: string): TextRedactionResult {
  if (typeof input !== "string" || input.length === 0) {
    return {
      text: typeof input === "string" ? input : "",
      count: 0,
      categories: [],
    };
  }

  let text = input;
  let count = 0;
  const categories = new Set<string>();

  text = text.replace(PEM_PRIVATE_KEY_RE, () => {
    count += 1;
    recordCategory(categories, "PRIVATE_KEY");
    return "[REDACTED:PRIVATE_KEY]";
  });

  text = text.replace(
    URL_CREDENTIALS_RE,
    (match, scheme: string, userInfo: string, host: string) => {
      if (isAlreadyRedactedValue(userInfo)) {
        return match;
      }
      count += 1;
      recordCategory(categories, "URL_CREDENTIALS");
      return `${scheme}[REDACTED]@${host}`;
    },
  );

  for (const { category, regex } of TOKEN_PATTERNS) {
    text = text.replace(regex, (match) => {
      if (isAlreadyRedactedValue(match)) return match;
      count += 1;
      recordCategory(categories, category);
      return `[REDACTED:${category}]`;
    });
  }

  text = text.replace(
    AUTH_SCHEME_RE,
    (match, scheme: string, token: string, offset: number, full: string) => {
      const before = full.slice(Math.max(0, offset - 32), offset);
      const precededByAuthHeader = /authorization["']?\s*[:=]\s*["']?$/i.test(before);
      if (!looksLikeCredentialValue(scheme, token, precededByAuthHeader)) {
        return match;
      }
      count += 1;
      recordCategory(categories, "AUTH_HEADER");
      return `${scheme} [REDACTED:AUTH_HEADER]`;
    },
  );

  text = text.replace(
    AUTHORIZATION_ASSIGNMENT_RE,
    (
      match,
      prefix: string,
      _keyQuote: string,
      valQuote: string | undefined,
      quotedVal: string | undefined,
      unquotedVal: string | undefined,
    ) => {
      const rawVal = quotedVal ?? unquotedVal ?? "";
      if (
        !rawVal ||
        isAlreadyRedactedValue(rawVal, quotedVal === undefined) ||
        isPlaceholderOrLiteral(rawVal)
      ) {
        return match;
      }
      count += 1;
      recordCategory(categories, "AUTH_HEADER");
      if (valQuote) {
        return `${prefix}${valQuote}[REDACTED:AUTH_HEADER]${valQuote}`;
      }
      return `${prefix}[REDACTED:AUTH_HEADER]`;
    },
  );

  text = text.replace(
    COOKIE_QUOTED_HEADER_RE,
    (
      match,
      dqPrefix: string | undefined,
      dqVal: string | undefined,
      sqPrefix: string | undefined,
      sqVal: string | undefined,
    ) => {
      const quote = dqPrefix !== undefined ? '"' : "'";
      const headerPrefix = dqPrefix ?? sqPrefix ?? "";
      const rawVal = dqVal ?? sqVal ?? "";
      if (!rawVal || isAlreadyRedactedValue(rawVal) || isPlaceholderOrLiteral(rawVal)) {
        return match;
      }
      count += 1;
      recordCategory(categories, "COOKIE");
      return `${quote}${headerPrefix}[REDACTED:COOKIE]${quote}`;
    },
  );

  text = text.replace(
    COOKIE_HEADER_LINE_RE,
    (
      match,
      leading: string,
      headerPrefix: string,
      rawVal: string,
    ) => {
      const trimmedVal = rawVal.trim();
      if (
        !trimmedVal ||
        isAlreadyRedactedValue(trimmedVal) ||
        isPlaceholderOrLiteral(trimmedVal)
      ) {
        return match;
      }
      count += 1;
      recordCategory(categories, "COOKIE");
      return `${leading}${headerPrefix}[REDACTED:COOKIE]`;
    },
  );

  text = text.replace(
    COOKIE_KV_RE,
    (
      match,
      prefix: string,
      _keyQuote: string,
      dqVal: string | undefined,
      sqVal: string | undefined,
      unquotedVal: string | undefined,
    ) => {
      const valQuote = dqVal !== undefined ? '"' : sqVal !== undefined ? "'" : undefined;
      const rawVal = dqVal ?? sqVal ?? unquotedVal ?? "";
      if (
        !rawVal ||
        isAlreadyRedactedValue(rawVal, valQuote === undefined) ||
        isPlaceholderOrLiteral(rawVal)
      ) {
        return match;
      }
      count += 1;
      recordCategory(categories, "COOKIE");
      if (valQuote) {
        return `${prefix}${valQuote}[REDACTED:COOKIE]${valQuote}`;
      }
      return `${prefix}[REDACTED:COOKIE]`;
    },
  );

  text = text.replace(
    KEY_VALUE_SECRET_RE,
    (
      match,
      prefix: string,
      _keyQuote: string,
      rawKey: string,
      valQuote: string | undefined,
      quotedVal: string | undefined,
      unquotedVal: string | undefined,
    ) => {
      if (isNonSecretKey(rawKey)) {
        return match;
      }
      const rawVal = quotedVal ?? unquotedVal ?? "";
      if (
        !rawVal ||
        isAlreadyRedactedValue(rawVal, quotedVal === undefined) ||
        isPlaceholderOrLiteral(rawVal)
      ) {
        return match;
      }
      count += 1;
      recordCategory(categories, "CREDENTIAL");
      if (valQuote) {
        return `${prefix}${valQuote}[REDACTED:CREDENTIAL]${valQuote}`;
      }
      return `${prefix}[REDACTED:CREDENTIAL]`;
    },
  );

  return {
    text,
    count,
    categories: Array.from(categories),
  };
}

const SENSITIVE_KEY_EXACT = new Set([
  "apikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "sessiontoken",
  "bottoken",
  "githubtoken",
  "slacktoken",
  "oauthtoken",
  "csrftoken",
  "personalaccesstoken",
  "secret",
  "clientsecret",
  "appsecret",
  "signingsecret",
  "webhooksecret",
  "password",
  "passwd",
  "passphrase",
  "authorization",
  "authheader",
  "xapikey",
  "xauthtoken",
  "privatekey",
  "privatekeypem",
  "sshkey",
  "signingkey",
  "cookie",
  "setcookie",
]);

const SENSITIVE_KEY_SUFFIX_RE =
  /(?:api[-_]?key|(?:access|refresh|auth|bearer|id|bot|github|slack|oauth|session|api|service|client|secret)[-_]?token|(?:client|app|signing|webhook)?[-_]?secret(?:[-_]?key)?|private[-_]?key|password|passwd|passphrase)$/i;

const NON_SENSITIVE_KEY_EXACT = new Set([
  "totaltokens",
  "inputtokens",
  "outputtokens",
  "cachedinputtokens",
  "reasoningoutputtokens",
  "cancellationtoken",
  "pagetoken",
  "nexttoken",
  "prevtoken",
  "previoustoken",
  "nextpagetoken",
  "prevpagetoken",
  "maxtokens",
  "tokenusage",
  "tokencount",
  "tokens",
]);

function isNonSecretKey(key: string): boolean {
  const normalized = key.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (!normalized || NON_SENSITIVE_KEY_EXACT.has(normalized)) {
    return true;
  }
  return /(?:[-_]tokens|Tokens)$/.test(key) || /cancellation[-_]?token$/i.test(key);
}

function isSensitiveObjectKey(key: string): boolean {
  if (isNonSecretKey(key)) {
    return false;
  }
  const normalized = key.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (SENSITIVE_KEY_EXACT.has(normalized)) {
    return true;
  }
  return SENSITIVE_KEY_SUFFIX_RE.test(key);
}

export function redactJsonSecrets<T = unknown>(input: T): JsonRedactionResult<unknown> {
  let count = 0;
  const categories = new Set<string>();
  const ancestors = new Set<object>();

  const visit = (val: unknown, underSensitiveKey: boolean): unknown => {
    if (val === null || val === undefined) {
      return val;
    }

    if (typeof val === "bigint") {
      if (underSensitiveKey) {
        count += 1;
        recordCategory(categories, "SENSITIVE_KEY");
        return "[REDACTED:SENSITIVE_KEY]";
      }
      return val.toString();
    }

    if (typeof val === "string") {
      if (underSensitiveKey) {
        if (val.trim().length === 0) {
          return val;
        }
        if (isAlreadyRedactedValue(val)) {
          return val;
        }
        const textRes = redactText(val);
        if (
          textRes.count > 0 &&
          /^(?:(?:Bearer|Basic|Token)\s+)?\[REDACTED(?::[A-Z0-9_-]+)?\]$/i.test(
            textRes.text.trim(),
          )
        ) {
          count += textRes.count;
          for (const cat of textRes.categories) recordCategory(categories, cat);
          return textRes.text;
        }
        count += 1;
        recordCategory(categories, "SENSITIVE_KEY");
        return "[REDACTED:SENSITIVE_KEY]";
      }

      const res = redactText(val);
      if (res.count > 0) {
        count += res.count;
        for (const cat of res.categories) recordCategory(categories, cat);
      }
      return res.text;
    }

    if (typeof val === "number") {
      if (underSensitiveKey) {
        count += 1;
        recordCategory(categories, "SENSITIVE_KEY");
        return "[REDACTED:SENSITIVE_KEY]";
      }
      return val;
    }

    if (typeof val === "boolean") {
      return val;
    }

    if (typeof val === "function" || typeof val === "symbol") {
      return undefined;
    }

    if (typeof val !== "object") {
      return val;
    }

    if (ancestors.has(val)) {
      return "[Circular]";
    }

    if (val instanceof Date) {
      return Number.isNaN(val.getTime()) ? null : val.toISOString();
    }

    if (val instanceof RegExp) {
      return val.toString();
    }

    ancestors.add(val);
    try {
      if (Array.isArray(val)) {
        return val.map((item) => visit(item, underSensitiveKey));
      }

      if (val instanceof Set) {
        return Array.from(val, (item) => visit(item, underSensitiveKey));
      }

      if (val instanceof Map) {
        const mapped: Record<string, unknown> = {};
        for (const [k, v] of val.entries()) {
          const keyStr = String(k);
          mapped[keyStr] = visit(v, isSensitiveObjectKey(keyStr));
        }
        return mapped;
      }

      if (val instanceof Error) {
        const errOut: Record<string, unknown> = {
          name: val.name,
          message: visit(val.message, false),
        };
        if (typeof val.stack === "string") {
          errOut.stack = visit(val.stack, false);
        }
        for (const key of Object.keys(val)) {
          errOut[key] = visit(
            (val as unknown as Record<string, unknown>)[key],
            isSensitiveObjectKey(key),
          );
        }
        return errOut;
      }

      const objOut: Record<string, unknown> = {};
      for (const key of Object.keys(val)) {
        const propVal = (val as Record<string, unknown>)[key];
        if (propVal === undefined) continue;
        objOut[key] = visit(propVal, isSensitiveObjectKey(key));
      }
      return objOut;
    } finally {
      ancestors.delete(val);
    }
  };

  const value = visit(input, false);
  return {
    value,
    count,
    categories: Array.from(categories),
  };
}

function safeMapKey(key: unknown): string {
  if (typeof key === "string") return key;
  try {
    return String(key);
  } catch {
    return "[unprintable key]";
  }
}

export function safeJsonStringify(value: unknown, space?: number): string {
  const ancestors = new WeakSet<object>();

  const normalize = (current: unknown): unknown => {
    if (current === null || current === undefined) {
      return current;
    }
    if (typeof current === "bigint") {
      return current.toString();
    }
    if (typeof current === "function" || typeof current === "symbol") {
      return undefined;
    }
    if (typeof current !== "object") {
      return current;
    }

    if (ancestors.has(current)) {
      return "[Circular]";
    }

    if (current instanceof Date) {
      return Number.isNaN(current.getTime()) ? null : current.toISOString();
    }

    if (
      current instanceof Number ||
      current instanceof String ||
      current instanceof Boolean
    ) {
      return current.valueOf();
    }

    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        return current.map((item) => normalize(item));
      }

      if (current instanceof Set) {
        return Array.from(current, (item) => normalize(item));
      }

      if (current instanceof Map) {
        const mapped: Record<string, unknown> = {};
        for (const [k, v] of current.entries()) {
          const keyStr = safeMapKey(k);
          const normalizedVal = normalize(v);
          if (normalizedVal === undefined) continue;
          Object.defineProperty(mapped, keyStr, {
            value: normalizedVal,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        return mapped;
      }

      if (current instanceof Error) {
        const errOut: Record<string, unknown> = {
          name: current.name,
          message: current.message,
        };
        if (typeof current.stack === "string") {
          errOut.stack = current.stack;
        }
        for (const key of Object.keys(current)) {
          const propVal = (current as unknown as Record<string, unknown>)[key];
          if (propVal === undefined) continue;
          const normalizedVal = normalize(propVal);
          if (normalizedVal === undefined) continue;
          Object.defineProperty(errOut, key, {
            value: normalizedVal,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        return errOut;
      }

      const toJson = (current as { toJSON?: unknown }).toJSON;
      if (typeof toJson === "function") {
        const replaced = (toJson as (this: unknown) => unknown).call(current);
        return normalize(replaced);
      }

      const objOut: Record<string, unknown> = {};
      for (const key of Object.keys(current)) {
        const propVal = (current as Record<string, unknown>)[key];
        if (propVal === undefined) continue;
        const normalizedVal = normalize(propVal);
        if (normalizedVal === undefined) continue;
        Object.defineProperty(objOut, key, {
          value: normalizedVal,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return objOut;
    } finally {
      ancestors.delete(current);
    }
  };

  try {
    const normalized = normalize(value);
    const result = JSON.stringify(normalized, null, space);
    return typeof result === "string" ? result : "null";
  } catch {
    try {
      return JSON.stringify(String(value));
    } catch {
      return '"[unserializable value]"';
    }
  }
}
