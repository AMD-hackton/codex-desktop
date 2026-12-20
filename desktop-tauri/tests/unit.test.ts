import test from "node:test";
import assert from "node:assert/strict";

import {
  activeContextTokens,
  autoCompactTokensForWindow,
  isContextOverflowErrorText,
  resolveContextWindow,
} from "../src/lib/format/tokens";
import {
  redactJsonSecrets,
  redactText,
  safeJsonStringify,
} from "../src/lib/security/redaction";
import * as appearanceModule from "../src/lib/appearance";
import {
  FALLBACK_DESKTOP_VERSION,
  formatDesktopAppVersion,
  normalizeDesktopVersion,
} from "../src/lib/api/updater";
import {
  formatPythonRuntimeSummary,
  type PythonRuntimeStatus,
} from "../src/lib/api/pythonRuntime";
import {
  buildSkillMarkdown,
  formatPythonHelperInvocation,
  type ComputerUseSkillKind,
} from "../src/lib/computerUseRuntimeAssets";
import {
  buildWebFetchSkillMd,
  buildWebSearchSkillMd,
} from "../src/lib/webToolsAssets";
import type { ThreadTokenUsage } from "../src/lib/protocol/v2/ThreadTokenUsage";
import type { TokenUsageBreakdown } from "../src/lib/protocol/v2/TokenUsageBreakdown";

function makeBreakdown(overrides: Partial<TokenUsageBreakdown> = {}): TokenUsageBreakdown {
  return {
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    ...overrides,
  };
}

function makeUsage(overrides: {
  total?: Partial<TokenUsageBreakdown>;
  last?: Partial<TokenUsageBreakdown> | null;
  modelContextWindow?: number | null;
} = {}): ThreadTokenUsage {
  return {
    total: makeBreakdown(overrides.total),
    last:
      overrides.last === null
        ? (null as unknown as TokenUsageBreakdown)
        : makeBreakdown(overrides.last),
    modelContextWindow: overrides.modelContextWindow ?? null,
  };
}

// ---------------------------------------------------------------------------
// tokens.ts
// ---------------------------------------------------------------------------

test("activeContextTokens uses positive last.totalTokens when present", () => {
  const usage = makeUsage({
    total: { totalTokens: 90_000, inputTokens: 80_000, outputTokens: 10_000 },
    last: { totalTokens: 12_500, inputTokens: 12_000, outputTokens: 500 },
  });
  assert.equal(activeContextTokens(usage), 12_500);
});

test("activeContextTokens handles last.totalTokens === 0 without falling back to cumulative total", () => {
  const withInOut = makeUsage({
    total: { totalTokens: 50_000, inputTokens: 45_000, outputTokens: 5_000 },
    last: { totalTokens: 0, inputTokens: 1_200, outputTokens: 350 },
  });
  assert.equal(activeContextTokens(withInOut), 1_550);

  const allZeroLast = makeUsage({
    total: { totalTokens: 50_000, inputTokens: 45_000, outputTokens: 5_000 },
    last: { totalTokens: 0, inputTokens: 0, outputTokens: 0 },
  });
  assert.equal(activeContextTokens(allZeroLast), 0);
});

test("activeContextTokens clamps negative and non-finite inputs", () => {
  const negativeLast = makeUsage({
    total: { totalTokens: 10_000 },
    last: { totalTokens: -100, inputTokens: -20, outputTokens: 45 },
  });
  assert.equal(activeContextTokens(negativeLast), 45);

  const allNegativeLast = makeUsage({
    total: { totalTokens: 10_000 },
    last: { totalTokens: -100, inputTokens: -20, outputTokens: -5 },
  });
  assert.equal(activeContextTokens(allNegativeLast), 0);

  const nanLast = makeUsage({
    total: { totalTokens: 10_000 },
    last: { totalTokens: Number.NaN, inputTokens: Number.POSITIVE_INFINITY, outputTokens: 15 },
  });
  assert.equal(activeContextTokens(nanLast), 15);
});

test("activeContextTokens falls back to total.totalTokens when last is null or missing", () => {
  const nullLast = makeUsage({
    total: { totalTokens: 8_400 },
    last: null,
  });
  assert.equal(activeContextTokens(nullLast), 8_400);

  const negativeTotalFallback = makeUsage({
    total: { totalTokens: -250 },
    last: null,
  });
  assert.equal(activeContextTokens(negativeTotalFallback), 0);

  assert.equal(activeContextTokens(null), 0);
  assert.equal(activeContextTokens(undefined), 0);
});

test("autoCompactTokensForWindow computes floored threshold and normalizes percent", () => {
  assert.equal(autoCompactTokensForWindow(200_000), 170_000);
  assert.equal(autoCompactTokensForWindow(200_000, 80), 160_000);
  assert.equal(autoCompactTokensForWindow(200_000, 72), 140_000);
  assert.equal(autoCompactTokensForWindow(200_000, 73), 150_000);
  assert.equal(autoCompactTokensForWindow(200_000, 50), 120_000);
  assert.equal(autoCompactTokensForWindow(200_000, 49), 170_000);
  assert.equal(autoCompactTokensForWindow(200_000, 91), 170_000);
  assert.equal(autoCompactTokensForWindow(1_000_000, 90), 900_000);

  assert.equal(autoCompactTokensForWindow(1, 80), null);
  assert.equal(autoCompactTokensForWindow(0, 80), null);
  assert.equal(autoCompactTokensForWindow(-1_000, 80), null);
  assert.equal(autoCompactTokensForWindow(Number.NaN, 80), null);
});

test("resolveContextWindow prefers providerWindow over engine modelContextWindow", () => {
  const usage = makeUsage({ modelContextWindow: 128_000 });
  assert.deepEqual(
    resolveContextWindow({ providerWindow: 200_000, usage, autoCompactPercent: 80 }),
    {
      tokens: 200_000,
      source: "provider",
      autoCompactPercent: 80,
      autoCompactLimit: 160_000,
    },
  );

  assert.deepEqual(
    resolveContextWindow({ providerWindow: 0, usage, autoCompactPercent: 72 }),
    {
      tokens: 128_000,
      source: "engine",
      autoCompactPercent: 70,
      autoCompactLimit: 89_600,
    },
  );

  assert.equal(
    resolveContextWindow({
      providerWindow: null,
      usage: makeUsage({ modelContextWindow: null }),
    }),
    null,
  );
});

test("isContextOverflowErrorText matches overflow phrases and rejects unrelated text", () => {
  assert.equal(isContextOverflowErrorText("context_length_exceeded"), true);
  assert.equal(
    isContextOverflowErrorText("This model's maximum context length is 128000 tokens"),
    true,
  );
  assert.equal(isContextOverflowErrorText("Input exceeds context window"), true);
  assert.equal(isContextOverflowErrorText("Prompt is too long for this model"), true);
  assert.equal(isContextOverflowErrorText("Input is too long"), true);
  assert.equal(isContextOverflowErrorText("Too Many Tokens in request"), true);

  assert.equal(isContextOverflowErrorText("Rate limit exceeded"), false);
  assert.equal(isContextOverflowErrorText(""), false);
  assert.equal(isContextOverflowErrorText(null), false);
  assert.equal(isContextOverflowErrorText(undefined), false);
});

// ---------------------------------------------------------------------------
// redaction.ts
// ---------------------------------------------------------------------------

const tok = (...parts: string[]): string => parts.join("");

test("redactText redacts GitHub, Slack, Google, AWS, OpenAI, JWT, Stripe, GitLab, npm, PyPI, HuggingFace, SendGrid, and Azure SAS tokens", () => {
  const ghToken = tok("ghp", "_", "TestToken000000000000000000");
  const ghPat = tok("github_pat", "_", "11AAAAAA00000000000000_abcdefghijklmnopqrstuvwxyz");
  const slackTok = tok("xoxb", "-", "000000000000", "-", "000000000000", "-", "TestSlackToken");
  const googleKey = tok("AIza", "SyDummyGoogleApiKey00000000000000");
  const awsKey = tok("AKIA", "IOSFODNN7EXAMPLE");
  const openaiKey = tok("sk-proj", "-", "TestOpenAiKey00000000000000");
  const jwtTok = tok("eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SignatureToken12345");
  const stripeKey = tok("sk_live", "_", "DummyStripeKey0000000000");
  const stripeWebhook = tok("whsec", "_", "DummyWebhookSecret000000");
  const gitlabPat = tok("glpat", "-", "DummyGitLabPat000000");
  const npmTok = tok("npm", "_", "DummyNpmToken0000000000000");
  const pypiTok = tok("pypi", "-", "DummyPypiToken00000000000000");
  const hfTok = tok("hf", "_", "DummyHuggingFaceToken00000");
  const sendgridKey = tok("SG", ".", "DummySendGridPart1.DummySendGridPart2");
  const sasSig = "AbCdEfGhIjKlMnOpQrStUvWxYz012345%2B%3D";

  const samples: Array<{ input: string; expectedCategory: string; secret: string }> = [
    {
      input: `token=${ghToken}`,
      expectedCategory: "GITHUB_TOKEN",
      secret: ghToken,
    },
    {
      input: ghPat,
      expectedCategory: "GITHUB_TOKEN",
      secret: ghPat,
    },
    {
      input: `SLACK=${slackTok}`,
      expectedCategory: "SLACK_TOKEN",
      secret: slackTok,
    },
    {
      input: googleKey,
      expectedCategory: "GOOGLE_API_KEY",
      secret: googleKey,
    },
    {
      input: `aws_key=${awsKey}`,
      expectedCategory: "AWS_KEY",
      secret: awsKey,
    },
    {
      input: `OPENAI_API_KEY=${openaiKey}`,
      expectedCategory: "API_KEY",
      secret: openaiKey,
    },
    {
      input: `jwt=${jwtTok}`,
      expectedCategory: "JWT",
      secret: jwtTok,
    },
    {
      input: `STRIPE_KEY=${stripeKey}`,
      expectedCategory: "STRIPE_KEY",
      secret: stripeKey,
    },
    {
      input: `STRIPE_WEBHOOK=${stripeWebhook}`,
      expectedCategory: "STRIPE_KEY",
      secret: stripeWebhook,
    },
    {
      input: `GITLAB_TOKEN=${gitlabPat}`,
      expectedCategory: "GITLAB_TOKEN",
      secret: gitlabPat,
    },
    {
      input: `NPM_TOKEN=${npmTok}`,
      expectedCategory: "NPM_TOKEN",
      secret: npmTok,
    },
    {
      input: `PYPI_TOKEN=${pypiTok}`,
      expectedCategory: "PYPI_TOKEN",
      secret: pypiTok,
    },
    {
      input: `HF_TOKEN=${hfTok}`,
      expectedCategory: "HUGGINGFACE_TOKEN",
      secret: hfTok,
    },
    {
      input: `SENDGRID=${sendgridKey}`,
      expectedCategory: "SENDGRID_KEY",
      secret: sendgridKey,
    },
    {
      input: `https://acct.blob.core.windows.net/c/b?sv=2022-11-02&sig=${sasSig}`,
      expectedCategory: "AZURE_SAS",
      secret: sasSig,
    },
  ];

  for (const sample of samples) {
    const res = redactText(sample.input);
    assert.ok(res.count >= 1, `expected redaction for ${sample.expectedCategory}`);
    assert.ok(
      res.categories.includes(sample.expectedCategory),
      `expected category ${sample.expectedCategory}, got ${res.categories.join(",")}`,
    );
    assert.equal(res.text.includes(sample.secret), false);
    assert.ok(res.text.includes(`[REDACTED:${sample.expectedCategory}]`));
  }
});

test("redactText redacts Authorization, Cookie/Set-Cookie headers, PEM keys, and URL credentials", () => {
  const bearer = redactText("Authorization: Bearer opaque-bearer-secret-token-1234");
  assert.equal(bearer.text.includes("opaque-bearer-secret-token-1234"), false);
  assert.ok(bearer.categories.includes("AUTH_HEADER"));

  const cookieLine = redactText("Cookie: session_id=secretCookieValue123; theme=light");
  assert.equal(cookieLine.text, "Cookie: [REDACTED:COOKIE]");
  assert.equal(cookieLine.count, 1);
  assert.ok(cookieLine.categories.includes("COOKIE"));

  const commaCookieLine = redactText("Cookie: a=1, b=2");
  assert.equal(commaCookieLine.text, "Cookie: [REDACTED:COOKIE]");
  assert.equal(commaCookieLine.count, 1);
  assert.ok(commaCookieLine.categories.includes("COOKIE"));
  const commaCookieSecondPass = redactText(commaCookieLine.text);
  assert.equal(commaCookieSecondPass.text, "Cookie: [REDACTED:COOKIE]");
  assert.equal(commaCookieSecondPass.count, 0);
  assert.deepEqual(commaCookieSecondPass.categories, []);

  const inlineCookieObject = redactText("{Cookie: secret123, other: pub}");
  assert.equal(inlineCookieObject.text, "{Cookie: [REDACTED:COOKIE], other: pub}");
  assert.equal(inlineCookieObject.count, 1);
  assert.ok(inlineCookieObject.categories.includes("COOKIE"));
  assert.equal(redactText(inlineCookieObject.text).count, 0);

  const setCookieLine = redactText("Set-Cookie: sid=secretSetCookieValue456; Path=/; HttpOnly");
  assert.equal(setCookieLine.text, "Set-Cookie: [REDACTED:COOKIE]");
  assert.equal(setCookieLine.count, 1);
  assert.ok(setCookieLine.categories.includes("COOKIE"));

  const setCookieSecureLine = redactText("Set-Cookie: sid=xyz; HttpOnly; Secure");
  assert.equal(setCookieSecureLine.text, "Set-Cookie: [REDACTED:COOKIE]");
  assert.equal(setCookieSecureLine.count, 1);
  assert.ok(setCookieSecureLine.categories.includes("COOKIE"));
  assert.equal(redactText(setCookieSecureLine.text).count, 0);

  const quotedCookieHeader = redactText('header: "Cookie: sid=quotedSecret789"');
  assert.equal(quotedCookieHeader.text, 'header: "Cookie: [REDACTED:COOKIE]"');
  assert.equal(quotedCookieHeader.count, 1);
  assert.ok(quotedCookieHeader.categories.includes("COOKIE"));

  const jsonCookiePair = redactText('"Cookie": "session=abc"');
  assert.equal(jsonCookiePair.text, '"Cookie": "[REDACTED:COOKIE]"');
  assert.equal(jsonCookiePair.count, 1);

  const jsonSetCookiePair = redactText('"Set-Cookie": "id=xyz; Path=/"');
  assert.equal(jsonSetCookiePair.text, '"Set-Cookie": "[REDACTED:COOKIE]"');
  assert.equal(jsonSetCookiePair.count, 1);

  const quotedObjCookie = redactText('{Cookie: "x"}');
  assert.equal(quotedObjCookie.text, '{Cookie: "[REDACTED:COOKIE]"}');
  assert.equal(quotedObjCookie.count, 1);

  const eqCookie = redactText("cookie=abc123");
  assert.equal(eqCookie.text, "cookie=[REDACTED:COOKIE]");
  assert.equal(eqCookie.count, 1);

  const url = redactText("https://alice:s3cr3tpass@example.com/repo.git");
  assert.equal(url.text, "https://[REDACTED]@example.com/repo.git");
  assert.ok(url.categories.includes("URL_CREDENTIALS"));

  const pem = redactText(
    tok("-----BEGIN ", "RSA PRIVATE KEY-----\nMIIBOgIBAAJBALeaks\n-----END ", "RSA PRIVATE KEY-----"),
  );
  assert.equal(pem.text, "[REDACTED:PRIVATE_KEY]");
  assert.ok(pem.categories.includes("PRIVATE_KEY"));
});

test("redactText preserves safe placeholders and non-secret token counters", () => {
  const safe =
    'API_KEY="<YOUR_KEY>" token=*** enabled=true total_tokens=12345 inputTokens=400 next_page_token=cursor_2\nCookie: ***';
  const res = redactText(safe);
  assert.equal(res.count, 0);
  assert.deepEqual(res.categories, []);
  assert.equal(res.text, safe);
});

test("redactJsonSecrets masks sensitive keys including cookie/setCookie while keeping token counts", () => {
  const circular: Record<string, unknown> = {
    cookie: "session=secret-cookie-value",
    setCookie: "sid=secret-set-cookie; HttpOnly",
    apiKey: tok("sk", "-", "TestSecretValue0000000"),
    totalTokens: 4200,
    inputTokens: 3000,
    cancellationToken: "cancel-1",
    nested: {
      note: 'placeholder api_key="<YOUR_KEY>" mask=***',
    },
  };
  circular.self = circular;

  const redacted = redactJsonSecrets(circular);
  const val = redacted.value as Record<string, unknown>;
  assert.ok(redacted.count >= 3);
  assert.notEqual(val.cookie, "session=secret-cookie-value");
  assert.notEqual(val.setCookie, "sid=secret-set-cookie; HttpOnly");
  assert.equal(val.apiKey, "[REDACTED:API_KEY]");
  assert.equal(val.totalTokens, 4200);
  assert.equal(val.inputTokens, 3000);
  assert.equal(val.cancellationToken, "cancel-1");
  assert.equal(
    (val.nested as Record<string, unknown>).note,
    'placeholder api_key="<YOUR_KEY>" mask=***',
  );
  assert.equal(val.self, "[Circular]");
  assert.ok(safeJsonStringify(val).includes("[Circular]"));
});

// ---------------------------------------------------------------------------
// appearance.ts
// ---------------------------------------------------------------------------

test("appearance defaults, interfaceMode, and autoCompactPercent normalization", () => {
  const {
    DEFAULT_APPEARANCE,
    getAppearance,
    resetAppearance,
    syncAppearanceFromDesktopConfig,
    updateAppearance,
  } = appearanceModule;

  assert.equal(DEFAULT_APPEARANCE.theme, "light");
  assert.equal(DEFAULT_APPEARANCE.fontScale, "md");
  assert.equal(DEFAULT_APPEARANCE.contentWidth, "standard");
  assert.equal(DEFAULT_APPEARANCE.motion, "system");
  assert.equal(DEFAULT_APPEARANCE.transcriptWindowLimit, 80);
  assert.equal(DEFAULT_APPEARANCE.interfaceMode, "code");
  assert.equal(DEFAULT_APPEARANCE.autoCompactPercent, 85);
  assert.equal(DEFAULT_APPEARANCE.keepInMenuBar, true);
  assert.equal(DEFAULT_APPEARANCE.desktopNotifications, true);

  // If sanitizeAppearance is exported, exercise it directly as well.
  const maybeSanitize = Reflect.get(appearanceModule, "sanitizeAppearance");
  if (typeof maybeSanitize === "function") {
    const fn = maybeSanitize as (
      raw: unknown,
      fallback: typeof DEFAULT_APPEARANCE,
    ) => typeof DEFAULT_APPEARANCE;
    assert.deepEqual(fn(null, DEFAULT_APPEARANCE), { ...DEFAULT_APPEARANCE });
    assert.deepEqual(
      fn(
        {
          interfaceMode: "work",
          autoCompactPercent: 72,
          theme: "invalid-theme",
        },
        DEFAULT_APPEARANCE,
      ),
      {
        ...DEFAULT_APPEARANCE,
        interfaceMode: "work",
        autoCompactPercent: 70,
      },
    );
    assert.equal(fn({ interfaceMode: "admin" }, DEFAULT_APPEARANCE).interfaceMode, "code");
    assert.equal(fn({ autoCompactPercent: 49 }, DEFAULT_APPEARANCE).autoCompactPercent, 85);
    assert.equal(fn({ autoCompactPercent: 91 }, DEFAULT_APPEARANCE).autoCompactPercent, 85);
  }

  // Exercise config sync sanitization before setting localOverride.
  syncAppearanceFromDesktopConfig({
    appearance: {
      interfaceMode: "work",
      autoCompactPercent: 73,
      theme: "dark",
      transcriptWindowLimit: 999,
    },
  });
  let current = getAppearance();
  assert.equal(current.interfaceMode, "work");
  assert.equal(current.autoCompactPercent, 75);
  assert.equal(current.theme, "dark");
  assert.equal(current.transcriptWindowLimit, 80);

  // Exercise updateAppearance sanitization for invalid values and boundary percents.
  const updated = updateAppearance(
    {
      interfaceMode: "invalid" as "code",
      autoCompactPercent: 50 as 60,
    },
    { persistRemote: false, localOverride: false },
  );
  assert.equal(updated.interfaceMode, "work");
  assert.equal(updated.autoCompactPercent, 60);

  const outOfRange = updateAppearance(
    {
      interfaceMode: "code",
      autoCompactPercent: 95 as 85,
    },
    { persistRemote: false, localOverride: false },
  );
  assert.equal(outOfRange.interfaceMode, "code");
  assert.equal(outOfRange.autoCompactPercent, 60);

  const reset = resetAppearance({ persistRemote: false });
  assert.deepEqual(reset, { ...DEFAULT_APPEARANCE });
});

// ---------------------------------------------------------------------------
// updater.ts
// ---------------------------------------------------------------------------

test("updater version normalization and formatting", () => {
  assert.equal(FALLBACK_DESKTOP_VERSION, "0.2.10");
  assert.equal(normalizeDesktopVersion("0.2.10"), "0.2.10");
  assert.equal(normalizeDesktopVersion("v0.2.10"), "0.2.10");
  assert.equal(normalizeDesktopVersion("  V1.4.0-rc.2  "), "1.4.0-rc.2");
  assert.equal(normalizeDesktopVersion(""), FALLBACK_DESKTOP_VERSION);
  assert.equal(normalizeDesktopVersion("   "), FALLBACK_DESKTOP_VERSION);
  assert.equal(normalizeDesktopVersion("v"), FALLBACK_DESKTOP_VERSION);
  assert.equal(normalizeDesktopVersion(null), FALLBACK_DESKTOP_VERSION);
  assert.equal(normalizeDesktopVersion(undefined), FALLBACK_DESKTOP_VERSION);

  assert.equal(formatDesktopAppVersion("0.2.10"), "Desktop app v0.2.10");
  assert.equal(formatDesktopAppVersion("v0.3.1"), "Desktop app v0.3.1");
  assert.equal(formatDesktopAppVersion(null), "Desktop app v0.2.10");
});

// ---------------------------------------------------------------------------
// pythonRuntime.ts
// ---------------------------------------------------------------------------

function makePythonRuntimeStatus(
  overrides: Partial<PythonRuntimeStatus> = {},
): PythonRuntimeStatus {
  return {
    ready: false,
    state: "unavailable",
    uvBin: null,
    uvVersion: null,
    uvBundled: false,
    pythonBin: null,
    pythonVersion: null,
    pythonBundled: false,
    venvDir: null,
    docPackagesReady: false,
    docPackages: [],
    message: null,
    ...overrides,
  };
}

test("formatPythonRuntimeSummary formats all runtime states", () => {
  assert.equal(formatPythonRuntimeSummary(null), "Checking runtime…");

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: true,
        state: "ready",
        uvBin: "/mock/uv",
        uvVersion: "0.14.0",
        pythonBin: "/mock/python3",
        pythonVersion: "3.12.16",
        docPackagesReady: true,
        docPackages: ["reportlab", "pypdf"],
      }),
    ),
    "Python 3.12.16 · uv 0.14.0 · Document libraries ready",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: false,
        state: "installing",
        uvBin: "/mock/uv",
        uvVersion: "0.14.0",
      }),
    ),
    "Installing portable Python via uv 0.14.0…",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: false,
        state: "installing",
      }),
    ),
    "Installing portable Python…",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: true,
        state: "installing",
        pythonBin: "/mock/python3",
        pythonVersion: "3.12.16",
      }),
    ),
    "Python 3.12.16 · Installing document libraries…",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: true,
        state: "ready",
        uvBin: "/mock/uv",
        uvVersion: "0.14.0",
        pythonBin: "/mock/python3",
        pythonVersion: "3.12.16",
        docPackagesReady: false,
        message: "Offline mode: PyPI unreachable",
      }),
    ),
    "Python 3.12.16 · uv 0.14.0 · Offline (base runtime ready)",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: true,
        state: "ready",
        uvBin: "/mock/uv",
        uvVersion: "0.14.0",
        pythonBin: "/mock/python3",
        pythonVersion: "3.12.16",
        docPackagesReady: false,
        message: "Portable Python is ready; document packages are not installed yet.",
      }),
    ),
    "Python 3.12.16 · uv 0.14.0 · Base runtime ready · Document libraries pending",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: true,
        state: "ready",
        pythonBin: "/mock/python3",
        uvBin: "/mock/uv",
        docPackagesReady: false,
        message: null,
      }),
    ),
    "Python · uv · Preparing document libraries…",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: false,
        state: "bundled_only",
        uvBin: "/mock/uv",
        uvVersion: "0.14.0",
      }),
    ),
    "uv 0.14.0 · Archive staged (prepare required)",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: false,
        state: "bundled_only",
        uvBin: "/mock/uv",
        uvVersion: "0.14.0",
        message: "Portable Python setup is deferred.",
      }),
    ),
    "uv 0.14.0 · Archive staged (prepare required)",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: false,
        state: "bundled_only",
        uvBin: "/mock/uv",
        uvVersion: "0.14.0",
        message: "Network OFFLINE: archive staged locally",
      }),
    ),
    "uv 0.14.0 · Offline (archive staged · prepare required)",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: false,
        state: "error",
        message: "Checksum verification failed",
      }),
    ),
    "Checksum verification failed",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: false,
        state: "error",
        message: "   ",
      }),
    ),
    "Setup failed",
  );

  assert.equal(
    formatPythonRuntimeSummary(
      makePythonRuntimeStatus({
        ready: false,
        state: "unavailable",
      }),
    ),
    "Unavailable (Python & uv not found)",
  );
});

// ---------------------------------------------------------------------------
// computerUseRuntimeAssets.ts & webToolsAssets.ts
// ---------------------------------------------------------------------------

test("formatPythonHelperInvocation and buildSkillMarkdown emit PowerShell-safe Windows and POSIX commands", () => {
  const winPath = "C:\\Users\\alice\\.codex\\computer-use\\bin\\helper.py";
  const uncPath = "\\\\server\\share\\codex\\helper.py";
  const posixPath = "/Users/alice/.codex/computer-use/bin/helper.py";

  assert.equal(
    formatPythonHelperInvocation(winPath, winPath),
    `& $(if ($env:CODEX_PYTHON_BIN) { $env:CODEX_PYTHON_BIN } else { "python3" }) "${winPath}"`,
  );
  assert.equal(
    formatPythonHelperInvocation(uncPath, uncPath),
    `& $(if ($env:CODEX_PYTHON_BIN) { $env:CODEX_PYTHON_BIN } else { "python3" }) "${uncPath}"`,
  );
  assert.equal(
    formatPythonHelperInvocation(posixPath, posixPath),
    `"\${CODEX_PYTHON_BIN:-python3}" "${posixPath}"`,
  );

  const kinds: ComputerUseSkillKind[] = ["browser", "excel", "word", "computer"];
  for (const kind of kinds) {
    const winMd = buildSkillMarkdown(kind, winPath);
    assert.ok(
      winMd.includes(
        `& $(if ($env:CODEX_PYTHON_BIN) { $env:CODEX_PYTHON_BIN } else { "python3" }) "${winPath}" status`,
      ),
      `expected Windows PowerShell invocation for ${kind}`,
    );
    assert.equal(
      winMd.includes("${CODEX_PYTHON_BIN:-python3}"),
      false,
      `did not expect POSIX expansion in Windows SKILL.md for ${kind}`,
    );

    const posixMd = buildSkillMarkdown(kind, posixPath);
    assert.ok(
      posixMd.includes(`"\${CODEX_PYTHON_BIN:-python3}" "${posixPath}" status`),
      `expected POSIX invocation for ${kind}`,
    );
    assert.equal(
      posixMd.includes("$env:CODEX_PYTHON_BIN"),
      false,
      `did not expect PowerShell env lookup in POSIX SKILL.md for ${kind}`,
    );
  }
});

test("webToolsAssets skill markdown emits PowerShell-safe Python fallback on Windows and POSIX command on Unix", () => {
  const winPy = "C:\\Users\\alice\\.codex\\skills\\web-tools\\web_tools.py";
  const winPs1 = "C:\\Users\\alice\\.codex\\skills\\web-tools\\web_tools.ps1";
  const posixPy = "/home/alice/.codex/skills/web-tools/web_tools.py";

  const winSearchMd = buildWebSearchSkillMd(winPy, winPs1);
  assert.ok(
    winSearchMd.includes(
      `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${winPs1}" search`,
    ),
  );
  assert.ok(
    winSearchMd.includes(
      `& $(if ($env:CODEX_PYTHON_BIN) { $env:CODEX_PYTHON_BIN } else { "python3" }) -B "${winPy}" search --query "..."`,
    ),
  );
  assert.equal(winSearchMd.includes("`& $env:CODEX_PYTHON_BIN -B"), false);

  const winFetchMd = buildWebFetchSkillMd(winPy, winPs1);
  assert.ok(
    winFetchMd.includes(
      `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${winPs1}" fetch`,
    ),
  );
  assert.ok(
    winFetchMd.includes(
      `& $(if ($env:CODEX_PYTHON_BIN) { $env:CODEX_PYTHON_BIN } else { "python3" }) -B "${winPy}" fetch --url "https://example.com"`,
    ),
  );
  assert.equal(winFetchMd.includes("`& $env:CODEX_PYTHON_BIN -B"), false);

  const posixSearchMd = buildWebSearchSkillMd(posixPy);
  assert.ok(posixSearchMd.includes(`"\${CODEX_PYTHON_BIN:-python3}" -B "${posixPy}" search`));
  assert.equal(posixSearchMd.includes("$env:CODEX_PYTHON_BIN"), false);

  const posixFetchMd = buildWebFetchSkillMd(posixPy);
  assert.ok(posixFetchMd.includes(`"\${CODEX_PYTHON_BIN:-python3}" -B "${posixPy}" fetch`));
  assert.equal(posixFetchMd.includes("$env:CODEX_PYTHON_BIN"), false);
});

await import("./store.test");
await import("./features.test");
