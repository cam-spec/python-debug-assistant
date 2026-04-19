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
  generic: {
    title: "Request failed",
    border: "border-red-900/45",
    bg: "bg-red-950/20",
    titleColor: "text-red-200/95",
    textColor: "text-red-100/85",
  },
};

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
      errorType: validation.errorType ?? null,
      line: validation.line ?? null,
      message: validation.message,
      fixedCodePresent: !!validation.fixedCode?.trim(),
      fixAdvicePresent: !!validation.fixAdvice?.trim(),
      fixConfidence: validation.fixConfidence ?? null,
      warningPresent: !!(validation.warning && validation.warning.trim()),
      suggestedFixPresent: !!validation.suggestedFix?.trim(),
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
      className={`rounded-xl border px-5 py-4 ${s.border} ${s.bg}`}
      role="alert"
    >
      <p
        className={`text-[11px] font-semibold uppercase tracking-wider mb-2 ${s.titleColor}`}
      >
        {s.title}
      </p>
      <p className={`text-[13px] leading-relaxed whitespace-pre-wrap ${s.textColor}`}>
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
      className={`inline-flex items-center rounded-md border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide ${styles[level]}`}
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
    <main className="min-h-screen bg-black text-zinc-100 px-6 py-10 sm:py-14">
      <div className="max-w-3xl mx-auto">
        <header className="mb-10 border-b border-zinc-800/80 pb-8">
          <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight text-white mb-3">
            Python Debug Assistant
          </h1>
          <p className="text-zinc-400 text-[15px] leading-relaxed max-w-2xl">
            Paste Python code to validate and debug. The backend runs your
            snippet in a real Python process and returns structured errors—so you
            can trust what you see in the workspace below.
          </p>
        </header>

        <section className="mb-6" aria-labelledby="input-heading">
          <h2 id="input-heading" className="sr-only">
            Input
          </h2>
          <p className="text-xs font-medium uppercase tracking-wider text-zinc-500 mb-3">
            Quick samples
          </p>
          <div className="mb-6 flex flex-wrap gap-2">
            {EXAMPLES.map(({ label, value }) => (
              <button
                key={label}
                type="button"
                onClick={() => setInput(value)}
                disabled={loading}
                className="rounded-md border border-zinc-700 bg-zinc-900/80 px-3 py-1.5 text-sm text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {label}
              </button>
            ))}
          </div>

          <div className="mb-2 flex flex-col gap-1.5 sm:flex-row sm:items-end sm:justify-between">
            <span className="text-xs font-medium uppercase tracking-wider text-zinc-500">
              Input mode
            </span>
            <span className="text-[11px] text-zinc-600">
              Traceback &amp; error-only modes ship later
            </span>
          </div>
          <div
            className="mb-3 inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5"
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
                  className={`relative rounded-md px-3 py-2 text-xs font-medium transition ${
                    tab.disabled
                      ? "cursor-not-allowed text-zinc-600 opacity-70"
                      : active
                        ? "bg-zinc-800 text-white shadow-sm"
                        : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  {tab.label}
                  {tab.disabled && (
                    <span className="ml-1.5 text-[10px] font-normal text-zinc-600">
                      soon
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <textarea
            className="w-full min-h-[14rem] p-4 rounded-xl bg-zinc-950 border border-zinc-800 text-[13px] text-zinc-100 font-mono leading-relaxed outline-none resize-y shadow-inner shadow-black/20 focus:border-zinc-600 focus:ring-1 focus:ring-zinc-700"
            placeholder="Paste Python source here. It will be executed locally for validation (syntax and runtime errors)."
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={loading}
            spellCheck={false}
          />

          <button
            onClick={handleSubmit}
            disabled={loading}
            className="mt-4 w-full sm:w-auto px-8 py-3 rounded-lg bg-white text-black text-sm font-semibold hover:bg-zinc-200 transition disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? "Running validation..." : "Run validation"}
          </button>
        </section>

        <section
          className="mt-12 rounded-2xl border border-zinc-800 bg-zinc-950/40 p-6 sm:p-8"
          aria-labelledby="result-heading"
        >
          {validationComplete && (
            <div className="mb-8 flex flex-wrap items-center gap-3 border-b border-zinc-800/90 pb-6">
              <span
                className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold uppercase tracking-wide ${
                  validation.isValid
                    ? "border-emerald-700/90 bg-emerald-950/60 text-emerald-300"
                    : "border-amber-800/90 bg-amber-950/50 text-amber-200"
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    validation.isValid ? "bg-emerald-400" : "bg-amber-400"
                  }`}
                  aria-hidden
                />
                {validation.isValid
                  ? "Validated by Python"
                  : "Python error detected"}
              </span>
              {validation.fixConfidence && (
                <FixConfidenceBadge level={validation.fixConfidence} />
              )}
              <span className="text-xs text-zinc-500">
                Last run uses your local Python interpreter via the API route.
              </span>
            </div>
          )}

          {validationComplete &&
            validation.warning?.trim() &&
            !fetchError && (
              <div
                className="mb-6 rounded-xl border border-amber-900/50 bg-amber-950/20 px-4 py-3 text-[13px] text-amber-100/95 leading-relaxed"
                role="status"
              >
                <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-500/90 mb-1.5">
                  Warning
                </p>
                <p className="text-[13px] text-amber-100/90 whitespace-pre-wrap">
                  {validation.warning.trim()}
                </p>
              </div>
            )}

          <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <h2
              id="result-heading"
              className="text-lg font-semibold text-white tracking-tight"
            >
              Result
            </h2>
            <div
              className="inline-flex w-fit rounded-lg border border-zinc-800 bg-black/40 p-0.5"
              role="group"
              aria-label="Result detail level"
            >
              <button
                type="button"
                onClick={() => setViewMode("simple")}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  viewMode === "simple"
                    ? "bg-zinc-800 text-white shadow-sm"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                Simple
              </button>
              <button
                type="button"
                onClick={() => setViewMode("technical")}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  viewMode === "technical"
                    ? "bg-zinc-800 text-white shadow-sm"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                Technical
              </button>
            </div>
          </div>

          <div className="space-y-8">
            {!hasResponse && !loading && (
              <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-5 py-10 text-center text-sm text-zinc-500">
                Run validation to populate this workspace.
              </div>
            )}

            {loading && (
              <div
                className="rounded-xl border border-zinc-700/80 bg-zinc-900/45 px-6 py-8"
                role="status"
                aria-live="polite"
              >
                <p className="text-sm font-medium text-zinc-100 mb-2">
                  Running Python validation...
                </p>
                <p className="text-[13px] text-zinc-500 leading-relaxed">
                  Checking code, parsing errors, and preparing result...
                </p>
              </div>
            )}

            {fetchError && fetchErrorKind && (
              <FetchErrorPanel kind={fetchErrorKind} message={fetchError} />
            )}

            {validation && validation.isValid && (
              <div className="space-y-6">
                <div className="rounded-xl border border-emerald-900/40 bg-emerald-950/25 px-5 py-5">
                  {viewMode === "simple" ? (
                    <p className="text-[13px] text-emerald-100/95 leading-relaxed">
                      {validation.simpleExplanation?.trim() ||
                        validation.message}
                    </p>
                  ) : (
                    <div className="space-y-3">
                      <p className="text-[13px] text-emerald-100/95 leading-relaxed">
                        {validation.message}
                      </p>
                      {validation.technicalExplanation?.trim() && (
                        <div>
                          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
                            Technical
                          </h3>
                          <p className="text-[12px] text-zinc-400 whitespace-pre-wrap leading-relaxed font-mono">
                            {validation.technicalExplanation}
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                {viewMode === "technical" && (
                  <div>
                    <h3 className="mb-3 text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
                      Diagnostics
                    </h3>
                    <pre className="overflow-x-auto rounded-xl border border-zinc-800 bg-black/50 p-4 text-[12px] leading-relaxed text-zinc-400 font-mono whitespace-pre-wrap">
                      {buildDiagnosticsJson(validation)}
                    </pre>
                  </div>
                )}
              </div>
            )}

            {validation && !validation.isValid && (
              <div className="space-y-8">
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 px-5 py-6">
                  <h3 className="mb-5 text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
                    {viewMode === "simple" ? "What went wrong" : "Error details"}
                  </h3>
                  {viewMode === "simple" ? (
                    <div className="space-y-4">
                      <p className="text-[13px] leading-relaxed text-zinc-200">
                        {validation.simpleExplanation?.trim() ||
                          validation.message}
                      </p>
                      {validation.errorType && (
                        <p className="text-xs text-zinc-500">
                          <span className="text-zinc-600">Type:</span>{" "}
                          <span className="font-mono text-zinc-300">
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
                        <div className="rounded-lg border border-zinc-800/90 bg-black/40 px-3 py-2">
                          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-600 mb-1">
                            Failing line ({validation.line})
                          </p>
                          <pre className="text-[12px] leading-relaxed text-zinc-200 font-mono whitespace-pre-wrap break-all">
                            {failingLineContent}
                          </pre>
                        </div>
                      )}
                      {validation.line != null && failingLineContent === null && (
                        <p className="text-xs text-zinc-600">
                          Line {validation.line} is outside the current input
                          (input may have changed since this run).
                        </p>
                      )}
                      {fixSummaryLine(validation) && (
                        <p className="text-xs text-zinc-500 border-t border-zinc-800/80 pt-4">
                          <span className="font-medium text-zinc-400">
                            Fix summary:
                          </span>{" "}
                          {fixSummaryLine(validation)}
                        </p>
                      )}
                    </div>
                  ) : (
                    <>
                      <dl className="grid gap-6">
                        {validation.errorType != null &&
                          validation.errorType !== "" && (
                            <div className="space-y-1.5">
                              <dt className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                                Error type
                              </dt>
                              <dd className="text-sm font-mono text-zinc-100">
                                {validation.errorType}
                              </dd>
                            </div>
                          )}
                        {validation.line != null && (
                          <div className="space-y-1.5">
                            <dt className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                              Line number
                            </dt>
                            <dd className="text-sm font-mono tabular-nums text-zinc-100">
                              {validation.line}
                            </dd>
                          </div>
                        )}
                        {validation.line != null &&
                          failingLineContent != null && (
                            <div className="space-y-1.5">
                              <dt className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                                Failing line (current input)
                              </dt>
                              <dd>
                                <pre className="overflow-x-auto rounded-lg border border-zinc-800/90 bg-black/40 px-3 py-2 text-[12px] leading-relaxed text-zinc-200 font-mono whitespace-pre-wrap break-all">
                                  {failingLineContent}
                                </pre>
                              </dd>
                            </div>
                          )}
                        {validation.line != null &&
                          failingLineContent === null && (
                            <div className="space-y-1.5">
                              <dt className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                                Failing line
                              </dt>
                              <dd className="text-xs text-zinc-600">
                                Line {validation.line} is outside the current
                                input.
                              </dd>
                            </div>
                          )}
                        <div className="space-y-1.5">
                          <dt className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                            Message
                          </dt>
                          <dd className="text-[13px] leading-relaxed text-zinc-200 whitespace-pre-wrap">
                            {validation.message}
                          </dd>
                        </div>
                        {validation.technicalExplanation?.trim() && (
                          <div className="space-y-1.5">
                            <dt className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                              Technical
                            </dt>
                            <dd className="text-[12px] leading-relaxed text-zinc-400 whitespace-pre-wrap font-mono">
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
                          <h3 className="mb-3 text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
                            Raw traceback
                          </h3>
                          <pre className="overflow-x-auto rounded-xl border border-zinc-800 bg-black/60 p-4 text-[12px] leading-relaxed text-zinc-300 font-mono whitespace-pre-wrap">
                            {validation.rawTraceback}
                          </pre>
                        </div>
                      )}
                    <div>
                      <h3 className="mb-3 text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
                        Diagnostics
                      </h3>
                      <p className="mb-3 text-xs text-zinc-600 leading-relaxed">
                        Structured snapshot for tooling and deeper inspection.
                      </p>
                      <pre className="overflow-x-auto rounded-xl border border-zinc-800 bg-black/50 p-4 text-[12px] leading-relaxed text-zinc-400 font-mono whitespace-pre-wrap">
                        {buildDiagnosticsJson(validation)}
                      </pre>
                    </div>
                  </>
                )}

                {shouldShowFixAdviceSection(validation) && (
                  <div className="rounded-xl border border-zinc-700/80 bg-zinc-900/50 overflow-hidden">
                    <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-5 py-3 bg-black/30">
                      <h3 className="text-[11px] font-semibold uppercase tracking-widest text-zinc-400">
                        Fix advice
                      </h3>
                      <FixConfidenceBadge level={validation.fixConfidence} />
                    </div>
                    <div className="px-5 py-4">
                      <p className="text-[13px] text-zinc-200 leading-relaxed whitespace-pre-wrap">
                        {validation.fixAdvice}
                      </p>
                      {viewMode === "technical" &&
                        validation.suggestedFix?.trim() && (
                          <div className="mt-4 pt-4 border-t border-zinc-800/80">
                            <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-600">
                              Legacy suggested fix (full)
                            </p>
                            <pre className="overflow-x-auto rounded-lg border border-zinc-800/90 bg-black/40 p-3 text-[11px] leading-relaxed text-zinc-500 font-mono whitespace-pre-wrap">
                              {validation.suggestedFix}
                            </pre>
                          </div>
                        )}
                    </div>
                  </div>
                )}

                {shouldShowFixedCodeSection(validation) && (
                  <div className="rounded-xl border border-zinc-700/80 bg-zinc-900/50 overflow-hidden">
                    <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-5 py-3 bg-black/30">
                      <h3 className="text-[11px] font-semibold uppercase tracking-widest text-zinc-400">
                        Fixed code
                      </h3>
                      <FixConfidenceBadge level={validation.fixConfidence} />
                      {validation.isFixed === true ? (
                        <span className="inline-flex items-center rounded-md border border-emerald-700/80 bg-emerald-950/50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-300">
                          Fix validated
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-md border border-amber-800/80 bg-amber-950/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-200">
                          Fix needs review
                        </span>
                      )}
                    </div>
                    <div className="px-5 py-4 space-y-4">
                      {getFixDisplayCode(validation) && (
                        <div>
                          <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                            Code
                          </p>
                          <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-black/70 p-4 text-[12px] leading-relaxed text-emerald-100/90 font-mono whitespace-pre-wrap">
                            {getFixDisplayCode(validation)}
                          </pre>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {shouldShowLegacySuggestedFixSection(validation) && (
                  <div className="rounded-xl border border-zinc-700/80 bg-zinc-900/50 overflow-hidden">
                    <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-5 py-3 bg-black/30">
                      <h3 className="text-[11px] font-semibold uppercase tracking-widest text-zinc-400">
                        Suggested fix
                      </h3>
                      <FixConfidenceBadge level={validation.fixConfidence} />
                    </div>
                    <div className="px-5 py-4 space-y-4">
                      {viewMode === "simple" &&
                        validation.suggestedFix?.trim() && (
                          <p className="text-[12px] text-zinc-500 leading-relaxed">
                            {validation.suggestedFix
                              .replace(/```[\s\S]*?```/g, "")
                              .trim() || "Suggested correction in the block below."}
                          </p>
                        )}
                      {viewMode === "technical" &&
                        validation.suggestedFix?.trim() && (
                          <div>
                            <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-600">
                              Full suggestion
                            </p>
                            <pre className="overflow-x-auto rounded-lg border border-zinc-800/90 bg-black/40 p-3 text-[11px] leading-relaxed text-zinc-500 font-mono whitespace-pre-wrap">
                              {validation.suggestedFix}
                            </pre>
                          </div>
                        )}
                      {getFixDisplayCode(validation) && (
                        <div>
                          <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                            Code
                          </p>
                          <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-black/70 p-4 text-[12px] leading-relaxed text-emerald-100/90 font-mono whitespace-pre-wrap">
                            {getFixDisplayCode(validation)}
                          </pre>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="pt-4 border-t border-zinc-800/90 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleCopyFixedCode}
                  disabled={!hasFixActions}
                  className="rounded-lg border border-zinc-700 bg-zinc-900/80 px-4 py-2 text-sm font-medium text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {copiedFix ? "Copied!" : "Copy Fixed Code"}
                </button>
                <button
                  type="button"
                  onClick={handleReplaceInputWithFix}
                  disabled={!hasFixActions}
                  className="rounded-lg border border-zinc-700 bg-zinc-900/80 px-4 py-2 text-sm font-medium text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Replace Input With Fix
                </button>
              </div>
              <button
                type="button"
                onClick={handleCopyResult}
                disabled={!copyContent.trim()}
                className="rounded-lg border border-zinc-600 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-100 transition hover:border-zinc-500 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 sm:ml-auto"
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
