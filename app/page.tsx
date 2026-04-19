"use client";

import { useState } from "react";

const EXAMPLES = [
  {
    label: "Missing Bracket",
    value: 'print("Hello"',
  },
  {
    label: "Indentation Problem",
    value: `if True:
print("Hello")`,
  },
  {
    label: "Name Error",
    value: "print(user_name)",
  },
  {
    label: "Valid Code",
    value: `def greet():
    print("Hello")

greet()`,
  },
] as const;

/** One-line sample shown by the “Try Example Error” action (NameError-style). */
const TRY_EXAMPLE_ERROR_SNIPPET = "print(user_name)";

/** Secondary / outline — sample chips, toolbar actions */
const BTN_SECONDARY =
  "rounded-lg border border-zinc-700/90 bg-zinc-900/90 px-4 py-2.5 text-sm font-medium text-zinc-200 transition-colors hover:border-zinc-500 hover:bg-zinc-800/90 disabled:cursor-not-allowed disabled:opacity-45";

/** Primary CTA */
const BTN_PRIMARY =
  "inline-flex items-center justify-center gap-2.5 min-h-[2.75rem] min-w-[11rem] rounded-lg bg-white px-10 py-3 text-base font-semibold text-black transition-colors hover:bg-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:bg-white";

/** Segmented control (tabs) — inactive */
const TAB_INACTIVE = "text-zinc-500 hover:text-zinc-300";
/** Segmented control — active */
const TAB_ACTIVE = "bg-zinc-800 text-white shadow-sm";

const SAMPLE_CHIP_CLASS = `${BTN_SECONDARY} text-sm sm:text-[15px]`;

type FixConfidenceLevel = "high" | "medium" | "low";

/** Matches `/api/debug` JSON (subset used by the UI). */
type ApiDebugResponse = {
  isValid: boolean;
  errorType?: string | null;
  line?: number | null;
  message?: string;
  rawTraceback?: string;
  suggestedFix?: string | null;
  fixedCode?: string | null;
  fixAdvice?: string | null;
  fixConfidence?: FixConfidenceLevel | null;
  /** Backend name; `warning` accepted as alias. */
  fixWarning?: string | null;
  warning?: string | null;
  isFixed?: boolean;
  simpleExplanation?: string | null;
  technicalExplanation?: string | null;
  result?: string;
  /** Optional beginner-oriented code example (e.g. assign + print, stub def). */
  suggestedSnippet?: string | null;
  /** Backend pipeline id, e.g. `static-analysis`. */
  validator?: string | null;
};

type ValidationPayload = {
  isValid: boolean;
  errorType?: string | null;
  line?: number | null;
  message: string;
  rawTraceback?: string;
  suggestedFix?: string | null;
  fixedCode?: string | null;
  fixAdvice?: string | null;
  fixConfidence?: FixConfidenceLevel | null;
  /** Normalized warning text (`fixWarning` or `warning` from API). */
  warning?: string | null;
  isFixed?: boolean;
  simpleExplanation?: string | null;
  technicalExplanation?: string | null;
  /** Beginner copy-paste example from the API (separate from fixedCode). */
  suggestedSnippet?: string | null;
  /** Backend pipeline id, e.g. `static-analysis`. */
  validator?: string | null;
};

type ViewMode = "simple" | "technical";

type InputMode = "code" | "traceback" | "error";

const INPUT_TABS: { id: InputMode; label: string; disabled: boolean }[] = [
  { id: "code", label: "Code", disabled: false },
  { id: "traceback", label: "Traceback", disabled: true },
  { id: "error", label: "Error message", disabled: true },
];

/** Client-side ceiling; server may finish sooner. */
const FETCH_TIMEOUT_MS = 45_000;

type FetchErrorKind =
  | "rate_limit"
  | "timeout"
  | "server"
  | "network"
  | "restricted"
  | "input_policy"
  | "generic";

const FETCH_ERROR_COPY: Record<
  FetchErrorKind,
  { title: string; border: string; bg: string; titleColor: string; textColor: string }
> = {
  rate_limit: {
    title: "Rate limited",
    border: "border-amber-800/60",
    bg: "bg-amber-950/25",
    titleColor: "text-amber-200/95",
    textColor: "text-amber-100/85",
  },
  timeout: {
    title: "Request timed out",
    border: "border-sky-900/50",
    bg: "bg-sky-950/20",
    titleColor: "text-sky-200/95",
    textColor: "text-sky-100/85",
  },
  server: {
    title: "Server error",
    border: "border-red-900/45",
    bg: "bg-red-950/20",
    titleColor: "text-red-200/95",
    textColor: "text-red-100/85",
  },
  network: {
    title: "Connection problem",
    border: "border-zinc-700",
    bg: "bg-zinc-900/40",
    titleColor: "text-zinc-200",
    textColor: "text-zinc-300",
  },
  restricted: {
    title: "Restricted operations",
    border: "border-violet-900/50",
    bg: "bg-violet-950/20",
    titleColor: "text-violet-200/95",
    textColor: "text-violet-100/90",
  },
  input_policy: {
    title: "Input too large",
    border: "border-amber-900/55",
    bg: "bg-amber-950/20",
    titleColor: "text-amber-200/95",
    textColor: "text-amber-100/88",
  },
  generic: {
    title: "Request failed",
    border: "border-red-900/45",
    bg: "bg-red-950/20",
    titleColor: "text-red-200/95",
    textColor: "text-red-100/85",
  },
};

/** Map known `/api/debug` 400 messages to clearer result panels. */
function fetchErrorKindForBadRequest(errText: string | null): FetchErrorKind {
  if (!errText) return "generic";
  const t = errText.trim();
  if (
    t.includes("restricted operations") &&
    (t.includes("cannot be executed") || t.includes("cannot be analyzed"))
  ) {
    return "restricted";
  }
  if (
    t.includes("under 5000 characters") ||
    t.includes("under 150 lines")
  ) {
    return "input_policy";
  }
  return "generic";
}

const DEFAULT_RATE_LIMIT_MESSAGE =
  "You're sending requests too quickly. Please wait a minute, then try again.";
const DEFAULT_TIMEOUT_MESSAGE =
  "Validation took longer than expected and was cancelled. Check your network and try again.";
const DEFAULT_SERVER_MESSAGE =
  "The server could not complete validation. Please try again in a moment.";
const DEFAULT_NETWORK_MESSAGE =
  "Could not reach the server. Check your connection and try again.";

function normalizeConfidence(
  v: unknown
): FixConfidenceLevel | null {
  if (v === "high" || v === "medium" || v === "low") return v;
  return null;
}

/** 1-based line index into current source. */
function getLineFromInput(
  source: string,
  lineNum: number | null
): string | null {
  if (lineNum == null || lineNum < 1) return null;
  const lines = source.split(/\r?\n/);
  if (lineNum > lines.length) return null;
  return lines[lineNum - 1] ?? null;
}

function buildCopyText(
  validation: ValidationPayload | null,
  fetchError: string | null
): string {
  if (fetchError) return fetchError;
  if (!validation) return "";
  if (validation.isValid) {
    return `Status: Valid\n${validation.message}`;
  }
  const parts = [
    "Status: Error found",
    validation.errorType
      ? `Error type: ${validation.errorType}`
      : null,
    validation.line != null ? `Line: ${validation.line}` : null,
    `Message: ${validation.message}`,
    validation.rawTraceback
      ? `\nRaw traceback:\n${validation.rawTraceback}`
      : null,
    validation.fixConfidence
      ? `\nFix confidence: ${validation.fixConfidence}`
      : null,
    validation.warning?.trim()
      ? `\nWarning: ${validation.warning.trim()}`
      : null,
    validation.fixedCode?.trim()
      ? `\nFixed code:\n${validation.fixedCode.trim()}`
      : null,
    validation.fixAdvice?.trim() && !validation.fixedCode?.trim()
      ? `\nFix advice:\n${validation.fixAdvice.trim()}`
      : null,
    validation.suggestedFix?.trim() &&
    !validation.fixedCode?.trim() &&
    !validation.fixAdvice?.trim()
      ? `\nSuggested fix:\n${validation.suggestedFix}`
      : null,
  ];
  return parts.filter((p) => p != null && p !== "").join("\n");
}

/** Prefer API fixed source; else extract fenced code from markdown suggestion. */
function getFixDisplayCode(v: ValidationPayload): string {
  const fc = v.fixedCode?.trim();
  if (fc) return fc;
  const sf = v.suggestedFix?.trim();
  if (!sf) return "";
  const fence = sf.match(/```(?:python)?\s*([\s\S]*?)```/);
  return fence ? fence[1].trim() : sf;
}

/** Text used for Copy / Replace: runnable source first, else full suggestion. */
function getFixActionText(v: ValidationPayload): string {
  const fc = v.fixedCode?.trim();
  if (fc) return v.fixedCode as string;
  const sf = v.suggestedFix?.trim();
  return sf ? (v.suggestedFix as string) : "";
}

function shouldShowFixedCodeSection(v: ValidationPayload): boolean {
  return !!v.fixedCode?.trim() && !v.isValid;
}

function shouldShowFixAdviceSection(v: ValidationPayload): boolean {
  return (
    !!v.fixAdvice?.trim() &&
    !v.fixedCode?.trim() &&
    !v.isValid
  );
}

/** Legacy combined fix UI when structured fields are absent. */
function shouldShowLegacySuggestedFixSection(v: ValidationPayload): boolean {
  if (v.isValid) return false;
  if (v.fixedCode?.trim() || v.fixAdvice?.trim()) return false;
  return !!v.suggestedFix?.trim();
}

/** Show suggested-snippet card when API sent an example and it isn’t the same as fixed code. */
function shouldShowSuggestedExample(v: ValidationPayload): boolean {
  const s = v.suggestedSnippet?.trim();
  if (!s) return false;
  const fc = v.fixedCode?.trim();
  if (fc && fc === s) return false;
  return true;
}

function fixSummaryLine(v: ValidationPayload): string {
  if (v.fixedCode?.trim()) return "Corrected source is shown below.";
  if (v.fixAdvice?.trim()) {
    const one = v.fixAdvice.split(/\n/)[0]?.trim();
    return one.length > 120 ? `${one.slice(0, 117)}…` : one;
  }
  if (v.suggestedFix?.trim()) {
    const one = v.suggestedFix.split(/\n/)[0]?.trim();
    return one.length > 120 ? `${one.slice(0, 117)}…` : one;
  }
  return "";
}

function buildDiagnosticsJson(validation: ValidationPayload): string {
  return JSON.stringify(
    {
      isValid: validation.isValid,
      isFixed: validation.isFixed,
      validator: validation.validator ?? null,
      errorType: validation.errorType ?? null,
      line: validation.line ?? null,
      message: validation.message,
      fixedCodePresent: !!validation.fixedCode?.trim(),
      fixAdvicePresent: !!validation.fixAdvice?.trim(),
      fixConfidence: validation.fixConfidence ?? null,
      warningPresent: !!(validation.warning && validation.warning.trim()),
      suggestedFixPresent: !!validation.suggestedFix?.trim(),
      suggestedSnippetPresent: !!validation.suggestedSnippet?.trim(),
      rawTracebackPresent:
        !!validation.rawTraceback && validation.rawTraceback.trim() !== "",
    },
    null,
    2
  );
}

function parseDebugPayload(data: ApiDebugResponse): ValidationPayload {
  const fixWarning =
    typeof data.fixWarning === "string" ? data.fixWarning : null;
  const warnAlias =
    typeof data.warning === "string" ? data.warning : null;
  const warning = fixWarning?.trim()
    ? fixWarning
    : warnAlias?.trim()
      ? warnAlias
      : null;

  return {
    isValid: data.isValid,
    errorType: data.errorType ?? null,
    line: data.line ?? null,
    message:
      typeof data.message === "string"
        ? data.message
        : "No message returned.",
    rawTraceback:
      typeof data.rawTraceback === "string" ? data.rawTraceback : undefined,
    suggestedFix:
      typeof data.suggestedFix === "string" ? data.suggestedFix : null,
    fixedCode: typeof data.fixedCode === "string" ? data.fixedCode : null,
    fixAdvice: typeof data.fixAdvice === "string" ? data.fixAdvice : null,
    fixConfidence: normalizeConfidence(data.fixConfidence),
    warning,
    isFixed: typeof data.isFixed === "boolean" ? data.isFixed : undefined,
    simpleExplanation:
      typeof data.simpleExplanation === "string"
        ? data.simpleExplanation
        : null,
    technicalExplanation:
      typeof data.technicalExplanation === "string"
        ? data.technicalExplanation
        : null,
    suggestedSnippet:
      typeof data.suggestedSnippet === "string" ? data.suggestedSnippet : null,
    validator:
      typeof data.validator === "string" ? data.validator : null,
  };
}

function FetchErrorPanel({
  kind,
  message,
}: {
  kind: FetchErrorKind;
  message: string;
}) {
  const s = FETCH_ERROR_COPY[kind];
  return (
    <div
      className={`rounded-xl border px-6 py-5 ${s.border} ${s.bg}`}
      role="alert"
    >
      <p
        className={`text-xs font-semibold uppercase tracking-widest mb-2.5 ${s.titleColor}`}
      >
        {s.title}
      </p>
      <p
        className={`text-[15px] sm:text-base leading-relaxed whitespace-pre-wrap ${s.textColor}`}
      >
        {message}
      </p>
    </div>
  );
}

function FixConfidenceBadge({
  level,
}: {
  level: FixConfidenceLevel | null | undefined;
}) {
  if (!level) return null;
  const styles: Record<FixConfidenceLevel, string> = {
    high: "border-emerald-700/85 bg-emerald-950/55 text-emerald-300",
    medium: "border-amber-800/85 bg-amber-950/45 text-amber-200",
    low: "border-zinc-600 bg-zinc-900/70 text-zinc-400",
  };
  const label: Record<FixConfidenceLevel, string> = {
    high: "High confidence",
    medium: "Medium confidence",
    low: "Low confidence",
  };
  return (
    <span
      className={`inline-flex items-center rounded-md border px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide ${styles[level]}`}
    >
      {label[level]}
    </span>
  );
}

export default function Home() {
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedFix, setCopiedFix] = useState(false);
  const [validation, setValidation] = useState<ValidationPayload | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchErrorKind, setFetchErrorKind] = useState<FetchErrorKind | null>(
    null
  );
  const [viewMode, setViewMode] = useState<ViewMode>("simple");
  const [inputMode, setInputMode] = useState<InputMode>("code");

  const copyContent = buildCopyText(validation, fetchError);
  const hasResponse = validation !== null || fetchError !== null;
  const validationComplete = validation !== null && !loading;

  const fixActionText =
    validation && !validation.isValid ? getFixActionText(validation) : "";
  const hasFixActions = !!fixActionText.trim();

  const failingLineContent =
    validation && !validation.isValid && validation.line != null
      ? getLineFromInput(input, validation.line)
      : null;

  const handleSubmit = async () => {
    if (!input.trim()) return;

    setLoading(true);
    setValidation(null);
    setFetchError(null);
    setFetchErrorKind(null);

    const controller = new AbortController();
    const timeoutId = window.setTimeout(
      () => controller.abort(),
      FETCH_TIMEOUT_MS
    );

    try {
      const res = await fetch("/api/debug", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ error: input }),
        signal: controller.signal,
      });

      let data: (ApiDebugResponse & { error?: string }) | null = null;
      try {
        data = (await res.json()) as ApiDebugResponse & { error?: string };
      } catch {
        data = null;
      }

      const errText =
        data && typeof data.error === "string" && data.error.trim()
          ? data.error.trim()
          : null;

      if (res.status === 429) {
        setFetchErrorKind("rate_limit");
        setFetchError(errText ?? DEFAULT_RATE_LIMIT_MESSAGE);
        return;
      }

      if (!res.ok) {
        if (res.status >= 500) {
          setFetchErrorKind("server");
          setFetchError(errText ?? DEFAULT_SERVER_MESSAGE);
          return;
        }
        if (res.status === 400) {
          setFetchErrorKind(fetchErrorKindForBadRequest(errText));
          setFetchError(
            errText ?? "The request could not be completed. Please try again."
          );
          return;
        }
        setFetchErrorKind("generic");
        setFetchError(
          errText ?? "The request could not be completed. Please try again."
        );
        return;
      }

      if (data && typeof data.isValid === "boolean") {
        setValidation(parseDebugPayload(data));
        return;
      }

      if (data && typeof data.result === "string" && data.result) {
        setValidation({
          isValid: true,
          message: data.result,
          suggestedFix: null,
          fixedCode: null,
          fixAdvice: null,
          fixConfidence: normalizeConfidence(data.fixConfidence) ?? "high",
          warning: null,
          validator:
            typeof data.validator === "string" ? data.validator : null,
        });
        return;
      }

      setFetchErrorKind("generic");
      setFetchError(
        errText ?? "Unexpected response from the server. Please try again."
      );
    } catch (e: unknown) {
      const aborted =
        (e instanceof DOMException && e.name === "AbortError") ||
        (e instanceof Error && e.name === "AbortError");
      if (aborted) {
        setFetchErrorKind("timeout");
        setFetchError(DEFAULT_TIMEOUT_MESSAGE);
        return;
      }
      setFetchErrorKind("network");
      setFetchError(DEFAULT_NETWORK_MESSAGE);
    } finally {
      window.clearTimeout(timeoutId);
      setLoading(false);
    }
  };

  const handleCopyResult = async () => {
    if (!copyContent.trim()) return;
    try {
      await navigator.clipboard.writeText(copyContent);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const handleCopyFixedCode = async () => {
    if (!validation || !hasFixActions) return;
    try {
      await navigator.clipboard.writeText(fixActionText);
      setCopiedFix(true);
      window.setTimeout(() => setCopiedFix(false), 2000);
    } catch {
      setCopiedFix(false);
    }
  };

  const handleReplaceInputWithFix = () => {
    if (!validation || !hasFixActions) return;
    setInput(fixActionText);
  };

  return (
    <main className="min-h-screen bg-black text-zinc-100 px-4 sm:px-8 lg:px-12 py-12 sm:py-16 lg:py-20">
      <div className="max-w-6xl xl:max-w-7xl mx-auto w-full">
        <header className="mb-12 lg:mb-14 border-b border-zinc-800/80 pb-10 lg:pb-12">
          <h1 className="text-4xl sm:text-5xl lg:text-[2.75rem] font-semibold tracking-tight text-white mb-4 lg:mb-5">
            Python Debug Assistant
          </h1>
          <p className="text-zinc-400 text-base sm:text-lg leading-relaxed max-w-3xl">
            Paste a Python snippet below to spot common issues such as syntax
            mistakes, indentation problems, and likely name errors. Clear
            feedback appears in the results panel—no Python environment required
            on your machine.
          </p>
        </header>

        <section className="mb-10 lg:mb-12 space-y-1" aria-labelledby="input-heading">
          <h2 id="input-heading" className="sr-only">
            Input
          </h2>
          <p className="text-sm font-semibold uppercase tracking-wider text-zinc-400 mb-4">
            Quick samples
          </p>
          <div className="mb-6 flex flex-wrap items-center gap-2.5">
            {EXAMPLES.map(({ label, value }) => (
              <button
                key={label}
                type="button"
                onClick={() => setInput(value)}
                disabled={loading}
                className={SAMPLE_CHIP_CLASS}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setInput(TRY_EXAMPLE_ERROR_SNIPPET)}
              disabled={loading}
              className={SAMPLE_CHIP_CLASS}
            >
              Try Example Error
            </button>
          </div>

          <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
            <span className="text-sm font-semibold uppercase tracking-wider text-zinc-400">
              Input mode
            </span>
            <span className="text-xs sm:text-sm text-zinc-500">
              Traceback &amp; error-only modes ship later
            </span>
          </div>
          <div
            className="mb-4 inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-1"
            role="tablist"
            aria-label="Input type"
          >
            {INPUT_TABS.map((tab) => {
              const active = inputMode === tab.id && !tab.disabled;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={tab.disabled}
                  title={tab.disabled ? "Coming soon" : undefined}
                  onClick={() => {
                    if (!tab.disabled) setInputMode(tab.id);
                  }}
                  className={`relative rounded-md px-4 py-2.5 text-sm font-medium transition-colors ${
                    tab.disabled
                      ? "cursor-not-allowed text-zinc-600 opacity-70"
                      : active
                        ? TAB_ACTIVE
                        : TAB_INACTIVE
                  }`}
                >
                  {tab.label}
                  {tab.disabled && (
                    <span className="ml-1.5 text-xs font-normal text-zinc-600">
                      soon
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="mb-3 max-w-3xl space-y-2">
            <p className="text-sm leading-relaxed text-zinc-500 border-l-2 border-zinc-700 pl-3">
              Best results: use a complete Python snippet under 150 lines and under
              5000 characters.
            </p>
            <p className="text-sm leading-relaxed text-zinc-500 border-l-2 border-zinc-700 pl-3">
              Restricted operations such as file access, system commands, and
              subprocess usage are blocked.
            </p>
          </div>

          <p className="mb-3 text-sm leading-relaxed text-zinc-400 max-w-3xl">
            This tool performs static analysis and does NOT execute Python code.
          </p>

          <textarea
            className="w-full min-h-[18rem] sm:min-h-[20rem] p-5 sm:p-6 rounded-xl bg-zinc-950/80 border border-zinc-800/90 text-sm sm:text-[15px] text-zinc-100 font-mono leading-[1.65] outline-none resize-y shadow-inner shadow-black/30 transition-shadow focus:border-zinc-600 focus:ring-2 focus:ring-zinc-600/50 focus:ring-offset-0"
            placeholder="Paste your Python code here."
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={loading}
            spellCheck={false}
          />

          <button
            type="button"
            onClick={handleSubmit}
            disabled={loading}
            aria-busy={loading}
            className={`mt-8 w-full sm:w-auto ${BTN_PRIMARY}`}
          >
            {loading && (
              <span
                className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-zinc-700 border-t-transparent"
                aria-hidden
              />
            )}
            {loading ? "Analyzing..." : "Run Analysis"}
          </button>

          <div
            className="mt-10 max-w-3xl rounded-xl border border-zinc-800/80 bg-zinc-950/40 px-5 py-5 sm:px-6"
            aria-labelledby="limitations-heading"
          >
            <h3
              id="limitations-heading"
              className="text-xs font-semibold uppercase tracking-wider text-zinc-500 mb-3"
            >
              Limitations
            </h3>
            <ul className="space-y-2.5 text-sm text-zinc-500 leading-relaxed list-disc list-outside pl-5 marker:text-zinc-600">
              <li>Does not execute Python code.</li>
              <li>
                Focuses on beginner-level syntax and common errors—not every
                edge case.
              </li>
              <li>
                Not a replacement for full IDEs such as VS Code or PyCharm.
              </li>
            </ul>
          </div>
        </section>

        <section
          className="mt-16 lg:mt-20 rounded-2xl border border-zinc-800/80 bg-zinc-950/50 p-6 sm:p-9 lg:p-10 shadow-xl shadow-black/40"
          aria-labelledby="result-heading"
        >
          {validationComplete && (
            <div className="mb-8 flex flex-col gap-4 border-b border-zinc-800/80 pb-8 sm:flex-row sm:flex-wrap sm:items-center">
              <span
                className={`inline-flex w-fit items-center gap-2 rounded-lg border px-4 py-2 text-xs font-semibold uppercase tracking-wide ${
                  validation.isValid
                    ? "border-emerald-600/70 bg-emerald-950/50 text-emerald-300"
                    : "border-rose-600/70 bg-rose-950/40 text-rose-200"
                }`}
              >
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    validation.isValid ? "bg-emerald-400" : "bg-rose-400"
                  }`}
                  aria-hidden
                />
                {validation.isValid
                  ? "Static check passed"
                  : "Issue detected"}
              </span>
              {validation.validator === "static-analysis" && (
                <span className="inline-flex w-fit items-center rounded-lg border border-zinc-700/80 bg-zinc-900/60 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-zinc-400">
                  Static analysis
                </span>
              )}
              {validation.fixConfidence && (
                <FixConfidenceBadge level={validation.fixConfidence} />
              )}
              <span className="text-sm leading-relaxed text-zinc-500 sm:ml-auto sm:max-w-md sm:text-right">
                Results come from rules applied to your text—your code is not
                run as Python on our servers.
              </span>
            </div>
          )}

          {validationComplete &&
            validation.warning?.trim() &&
            !fetchError && (
              <div
                className="mb-8 rounded-xl border border-amber-700/50 bg-amber-950/30 px-5 py-4 leading-relaxed"
                role="status"
              >
                <p className="mb-2 text-xs font-semibold uppercase tracking-widest text-amber-400/95">
                  Warning
                </p>
                <p className="text-[15px] sm:text-base text-amber-50/95 whitespace-pre-wrap leading-relaxed">
                  {validation.warning.trim()}
                </p>
              </div>
            )}

          <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
            <h2
              id="result-heading"
              className="text-2xl sm:text-3xl font-semibold tracking-tight text-white"
            >
              Result
            </h2>
            <div
              className="inline-flex w-fit rounded-lg border border-zinc-800/90 bg-zinc-950/80 p-1"
              role="group"
              aria-label="Result detail level"
            >
              <button
                type="button"
                onClick={() => setViewMode("simple")}
                className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${
                  viewMode === "simple" ? TAB_ACTIVE : TAB_INACTIVE
                }`}
              >
                Simple
              </button>
              <button
                type="button"
                onClick={() => setViewMode("technical")}
                className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${
                  viewMode === "technical" ? TAB_ACTIVE : TAB_INACTIVE
                }`}
              >
                Technical
              </button>
            </div>
          </div>

          <div className="space-y-10 lg:space-y-12">
            {!hasResponse && !loading && (
              <div className="rounded-xl border border-dashed border-zinc-800/80 bg-zinc-900/20 px-6 py-16 text-center text-[15px] leading-relaxed text-zinc-500">
                Check your code to see feedback here.
              </div>
            )}

            {loading && (
              <div
                className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-8 py-10"
                role="status"
                aria-live="polite"
              >
                <p className="mb-2 text-lg font-medium text-zinc-100">
                  Analyzing...
                </p>
                <p className="text-[15px] leading-relaxed text-zinc-500 sm:text-base">
                  Applying static checks to your snippet. Your code is not run.
                </p>
              </div>
            )}

            {fetchError && fetchErrorKind && (
              <FetchErrorPanel kind={fetchErrorKind} message={fetchError} />
            )}

            {validation && validation.isValid && (
              <div className="space-y-8">
                <div className="rounded-xl border border-emerald-800/50 bg-emerald-950/35 px-6 py-7 sm:px-8 sm:py-8">
                  {viewMode === "simple" ? (
                    <p className="text-[15px] leading-relaxed text-emerald-50/95 sm:text-base">
                      {validation.simpleExplanation?.trim() ||
                        validation.message}
                    </p>
                  ) : (
                    <div className="space-y-5">
                      <p className="text-[15px] sm:text-base text-emerald-100/95 leading-relaxed">
                        {validation.message}
                      </p>
                      {validation.technicalExplanation?.trim() && (
                        <div>
                          <h3 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
                            Technical
                          </h3>
                          <p className="text-sm sm:text-[15px] text-zinc-300 whitespace-pre-wrap leading-relaxed font-mono">
                            {validation.technicalExplanation}
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                {viewMode === "technical" && (
                  <div>
                    <h3 className="mb-4 text-xs font-semibold uppercase tracking-widest text-zinc-400">
                      Diagnostics
                    </h3>
                    <pre className="overflow-x-auto rounded-xl border border-zinc-800 bg-black/50 p-5 sm:p-6 text-sm sm:text-[15px] leading-relaxed text-zinc-300 font-mono whitespace-pre-wrap">
                      {buildDiagnosticsJson(validation)}
                    </pre>
                  </div>
                )}
              </div>
            )}

            {validation && !validation.isValid && (
              <div className="space-y-8">
                <div className="rounded-xl border border-rose-900/40 bg-rose-950/20 px-6 py-7 sm:px-8 sm:py-8">
                  <h3 className="mb-5 text-xs font-semibold uppercase tracking-widest text-rose-400/90">
                    {viewMode === "simple" ? "What went wrong" : "Error details"}
                  </h3>
                  {viewMode === "simple" ? (
                    <div className="space-y-5">
                      <p className="text-[15px] leading-relaxed text-zinc-100/95 whitespace-pre-wrap sm:text-base">
                        {validation.simpleExplanation?.trim() ||
                          validation.message}
                      </p>
                      {validation.errorType && (
                        <p className="text-sm text-zinc-400">
                          <span className="text-zinc-600">Type:</span>{" "}
                          <span className="font-mono text-rose-200/90">
                            {validation.errorType}
                          </span>
                          {validation.line != null && (
                            <>
                              {" "}
                              · <span className="text-zinc-600">Line</span>{" "}
                              <span className="font-mono tabular-nums text-zinc-300">
                                {validation.line}
                              </span>
                            </>
                          )}
                        </p>
                      )}
                      {validation.line != null && failingLineContent != null && (
                        <div className="rounded-lg border border-zinc-800/90 bg-black/40 px-4 py-3">
                          <p className="text-xs font-semibold uppercase tracking-wider text-zinc-500 mb-2">
                            Failing line ({validation.line})
                          </p>
                          <pre className="text-sm sm:text-[15px] leading-relaxed text-zinc-100 font-mono whitespace-pre-wrap break-all">
                            {failingLineContent}
                          </pre>
                        </div>
                      )}
                      {validation.line != null && failingLineContent === null && (
                        <p className="text-sm text-zinc-500">
                          Line {validation.line} is outside the current input
                          (input may have changed since this run).
                        </p>
                      )}
                      {shouldShowSuggestedExample(validation) && (
                        <div className="rounded-lg border border-emerald-900/45 bg-emerald-950/15 px-4 py-4">
                          <p className="text-xs font-semibold uppercase tracking-wider text-emerald-500/95 mb-3">
                            Suggested example
                          </p>
                          {failingLineContent != null && (
                            <div className="mb-4">
                              <p className="text-xs text-zinc-500 mb-1.5">Error</p>
                              <pre className="text-sm sm:text-[15px] leading-relaxed text-zinc-200 font-mono whitespace-pre-wrap break-all rounded-md border border-zinc-800/80 bg-black/35 px-3 py-2.5">
                                {failingLineContent}
                              </pre>
                            </div>
                          )}
                          <p className="text-xs text-zinc-500 mb-1.5">Suggestion</p>
                          <pre className="text-sm sm:text-[15px] leading-relaxed text-emerald-100/95 font-mono whitespace-pre-wrap rounded-md border border-emerald-900/35 bg-black/40 px-3 py-2.5">
                            {validation.suggestedSnippet?.trim()}
                          </pre>
                        </div>
                      )}
                      {fixSummaryLine(validation) && (
                        <p className="text-sm text-zinc-400 border-t border-zinc-800/80 pt-5 leading-relaxed">
                          <span className="font-semibold text-zinc-300">
                            Fix summary:
                          </span>{" "}
                          {fixSummaryLine(validation)}
                        </p>
                      )}
                    </div>
                  ) : (
                    <>
                      <dl className="grid gap-8">
                        {validation.errorType != null &&
                          validation.errorType !== "" && (
                            <div className="space-y-2">
                              <dt className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                                Error type
                              </dt>
                              <dd className="text-base font-mono text-zinc-100">
                                {validation.errorType}
                              </dd>
                            </div>
                          )}
                        {validation.line != null && (
                          <div className="space-y-2">
                            <dt className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                              Line number
                            </dt>
                            <dd className="text-base font-mono tabular-nums text-zinc-100">
                              {validation.line}
                            </dd>
                          </div>
                        )}
                        {validation.line != null &&
                          failingLineContent != null && (
                            <div className="space-y-2">
                              <dt className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                                Failing line (current input)
                              </dt>
                              <dd>
                                <pre className="overflow-x-auto rounded-lg border border-zinc-800/90 bg-black/40 px-4 py-3 text-sm sm:text-[15px] leading-relaxed text-zinc-100 font-mono whitespace-pre-wrap break-all">
                                  {failingLineContent}
                                </pre>
                              </dd>
                            </div>
                          )}
                        {validation.line != null &&
                          failingLineContent === null && (
                            <div className="space-y-2">
                              <dt className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                                Failing line
                              </dt>
                              <dd className="text-sm text-zinc-500">
                                Line {validation.line} is outside the current
                                input.
                              </dd>
                            </div>
                          )}
                        {shouldShowSuggestedExample(validation) && (
                          <div className="space-y-2">
                            <dt className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                              Suggested example
                            </dt>
                            <dd>
                              <pre className="overflow-x-auto rounded-lg border border-emerald-900/40 bg-emerald-950/20 px-4 py-3 text-sm sm:text-[15px] leading-relaxed text-emerald-100/95 font-mono whitespace-pre-wrap">
                                {validation.suggestedSnippet?.trim()}
                              </pre>
                            </dd>
                          </div>
                        )}
                        <div className="space-y-2">
                          <dt className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                            Message
                          </dt>
                          <dd className="text-[15px] sm:text-base leading-relaxed text-zinc-100 whitespace-pre-wrap">
                            {validation.message}
                          </dd>
                        </div>
                        {validation.technicalExplanation?.trim() && (
                          <div className="space-y-2">
                            <dt className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                              Technical
                            </dt>
                            <dd className="text-sm sm:text-[15px] leading-relaxed text-zinc-300 whitespace-pre-wrap font-mono">
                              {validation.technicalExplanation}
                            </dd>
                          </div>
                        )}
                      </dl>
                    </>
                  )}
                </div>

                {viewMode === "technical" && (
                  <>
                    {validation.rawTraceback &&
                      validation.rawTraceback.trim() !== "" && (
                        <div>
                          <h3 className="mb-4 text-xs font-semibold uppercase tracking-widest text-zinc-400">
                            Raw traceback
                          </h3>
                          <pre className="overflow-x-auto rounded-xl border border-zinc-800 bg-black/60 p-5 sm:p-6 text-sm sm:text-[15px] leading-relaxed text-zinc-200 font-mono whitespace-pre-wrap">
                            {validation.rawTraceback}
                          </pre>
                        </div>
                      )}
                    <div>
                      <h3 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
                        Diagnostics
                      </h3>
                      <p className="mb-4 text-sm text-zinc-500 leading-relaxed">
                        Structured snapshot for tooling and deeper inspection.
                      </p>
                      <pre className="overflow-x-auto rounded-xl border border-zinc-800 bg-black/50 p-5 sm:p-6 text-sm sm:text-[15px] leading-relaxed text-zinc-300 font-mono whitespace-pre-wrap">
                        {buildDiagnosticsJson(validation)}
                      </pre>
                    </div>
                  </>
                )}

                {shouldShowFixAdviceSection(validation) && (
                  <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
                    <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/80 bg-black/25 px-6 py-4">
                      <h3 className="text-xs font-semibold uppercase tracking-widest text-zinc-300">
                        Fix advice
                      </h3>
                      <FixConfidenceBadge level={validation.fixConfidence} />
                    </div>
                    <div className="px-6 py-6">
                      <p className="text-[15px] sm:text-base text-zinc-100 leading-relaxed whitespace-pre-wrap">
                        {validation.fixAdvice}
                      </p>
                      {viewMode === "technical" &&
                        validation.suggestedFix?.trim() && (
                          <div className="mt-6 pt-6 border-t border-zinc-800/80">
                            <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-500">
                              Legacy suggested fix (full)
                            </p>
                            <pre className="overflow-x-auto rounded-lg border border-zinc-800/90 bg-black/40 p-4 text-sm sm:text-[15px] leading-relaxed text-zinc-400 font-mono whitespace-pre-wrap">
                              {validation.suggestedFix}
                            </pre>
                          </div>
                        )}
                    </div>
                  </div>
                )}

                {shouldShowFixedCodeSection(validation) && (
                  <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
                    <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/80 bg-black/25 px-6 py-4">
                      <h3 className="text-xs font-semibold uppercase tracking-widest text-zinc-300">
                        Fixed code
                      </h3>
                      <FixConfidenceBadge level={validation.fixConfidence} />
                      {validation.isFixed === true ? (
                        <span className="inline-flex items-center rounded-md border border-emerald-700/80 bg-emerald-950/50 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-emerald-300">
                          Fix validated
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-md border border-amber-800/80 bg-amber-950/40 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-amber-200">
                          Fix needs review
                        </span>
                      )}
                    </div>
                    <div className="px-6 py-6 space-y-4">
                      {getFixDisplayCode(validation) && (
                        <div>
                          <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                            Code
                          </p>
                          <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-black/70 p-5 sm:p-6 text-sm sm:text-[15px] leading-relaxed text-emerald-100/95 font-mono whitespace-pre-wrap">
                            {getFixDisplayCode(validation)}
                          </pre>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {shouldShowLegacySuggestedFixSection(validation) && (
                  <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
                    <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/80 bg-black/25 px-6 py-4">
                      <h3 className="text-xs font-semibold uppercase tracking-widest text-zinc-300">
                        Suggested fix
                      </h3>
                      <FixConfidenceBadge level={validation.fixConfidence} />
                    </div>
                    <div className="px-6 py-6 space-y-5">
                      {viewMode === "simple" &&
                        validation.suggestedFix?.trim() && (
                          <p className="text-[15px] sm:text-base text-zinc-400 leading-relaxed">
                            {validation.suggestedFix
                              .replace(/```[\s\S]*?```/g, "")
                              .trim() || "Suggested correction in the block below."}
                          </p>
                        )}
                      {viewMode === "technical" &&
                        validation.suggestedFix?.trim() && (
                          <div>
                            <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-500">
                              Full suggestion
                            </p>
                            <pre className="overflow-x-auto rounded-lg border border-zinc-800/90 bg-black/40 p-4 text-sm sm:text-[15px] leading-relaxed text-zinc-400 font-mono whitespace-pre-wrap">
                              {validation.suggestedFix}
                            </pre>
                          </div>
                        )}
                      {getFixDisplayCode(validation) && (
                        <div>
                          <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                            Code
                          </p>
                          <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-black/70 p-5 sm:p-6 text-sm sm:text-[15px] leading-relaxed text-emerald-100/95 font-mono whitespace-pre-wrap">
                            {getFixDisplayCode(validation)}
                          </pre>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="mt-8 flex flex-col gap-3 border-t border-zinc-800/80 pt-8 sm:flex-row sm:flex-wrap sm:items-center">
              <div className="flex flex-wrap gap-2.5">
                <button
                  type="button"
                  onClick={handleCopyFixedCode}
                  disabled={!hasFixActions}
                  className={`${BTN_SECONDARY} px-5 text-[15px]`}
                >
                  {copiedFix ? "Copied!" : "Copy Fixed Code"}
                </button>
                <button
                  type="button"
                  onClick={handleReplaceInputWithFix}
                  disabled={!hasFixActions}
                  className={`${BTN_SECONDARY} px-5 text-[15px]`}
                >
                  Replace Input With Fix
                </button>
              </div>
              <button
                type="button"
                onClick={handleCopyResult}
                disabled={!copyContent.trim()}
                className={`${BTN_SECONDARY} px-5 text-[15px] sm:ml-auto`}
              >
                {copied ? "Copied!" : "Copy Result"}
              </button>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
