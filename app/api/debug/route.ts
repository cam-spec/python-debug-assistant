import { NextResponse } from "next/server";
import { spawn } from "child_process";
import { writeFile, unlink } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";

const TIMEOUT_MS = 8000;

/** In-memory sliding window: at most 10 requests per IP per rolling minute. */
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_WINDOW = 10;
const RATE_LIMIT_ERROR =
  "You have sent several requests close together. Give it a short pause, then try again.";

const rateLimitHitsByIp = new Map<string, number[]>();

function getClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip");
  if (realIp?.trim()) return realIp.trim();
  return "unknown";
}

/**
 * Records this request and returns true if the client is over the limit.
 * Uses a rolling window of the last 60 seconds per IP.
 */
function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  let hits = rateLimitHitsByIp.get(ip) ?? [];
  hits = hits.filter((t) => t > cutoff);
  if (hits.length >= RATE_MAX_PER_WINDOW) {
    rateLimitHitsByIp.set(ip, hits);
    return true;
  }
  hits.push(now);
  rateLimitHitsByIp.set(ip, hits);
  return false;
}

/** Included on every successful validation JSON response for the frontend. */
const VALIDATION_META = {
  validator: "python" as const,
  validationMode: "code" as const,
};

// --- Types -----------------------------------------------------------------

type ParsedError = {
  errorType: string;
  line: number | null;
  message: string;
  rawTraceback: string;
};

type RunOutcome = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
};

/** Outcome of interpreting a completed Python run (before AI enrichment). */
type ValidationInterpretation =
  | { outcome: "valid" }
  | { outcome: "invalid"; parsed: ParsedError };

type AiExplanationFields = {
  /** Short, beginner-friendly summary — replace via AI later. */
  simpleExplanation: string | null;
  /** Deeper context for developers — replace via AI later. */
  technicalExplanation: string | null;
  /** Legacy combined hint; prefer fixAdvice + fixedCode. */
  suggestedFix: string | null;
};

type FixConfidence = "high" | "medium" | "low";

/**
 * Structured fix output: fixedCode is ONLY Python source, or null.
 * fixAdvice is plain English when a safe rewrite is not provided.
 */
type StructuredFix = {
  fixedCode: string | null;
  fixAdvice: string | null;
  /** Base confidence before second-run verification. */
  fixConfidenceBase: FixConfidence;
  fixWarning: string | null;
  /** Runnable candidate for verify step; mirrors fixedCode when present. */
  fixedCandidate: string | null;
};

/** Internal shape after verification; `fixedCandidate` is not passed to the client. */
type StructuredFixForErrorResponse = Omit<StructuredFix, "fixedCandidate">;

// --- Python stderr parsing -------------------------------------------------

function parsePythonStderr(stderr: string): ParsedError {
  const rawTraceback = stderr.trim();
  if (!rawTraceback) {
    return {
      errorType: "Unknown",
      line: null,
      message: "No error details in stderr.",
      rawTraceback: "",
    };
  }

  let line: number | null = null;
  const fileLineRegex = /File "[^"]+", line (\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = fileLineRegex.exec(stderr)) !== null) {
    line = parseInt(match[1], 10);
  }

  const lines = stderr.split(/\r?\n/).filter((l) => l.length > 0);
  const lastLine = lines[lines.length - 1] ?? "";

  const known = lastLine.match(
    /^([\w.]+(?:Error|Exception|Exit|Interrupt))(?::\s*(.*))?$/
  );
  let errorType = "Error";
  let message = lastLine;

  if (known) {
    errorType = known[1];
    message = known[2] ?? lastLine;
  } else if (lastLine.includes(":")) {
    const idx = lastLine.indexOf(":");
    errorType = lastLine.slice(0, idx).trim() || "Error";
    message = lastLine.slice(idx + 1).trim();
  }

  return { errorType, line, message, rawTraceback };
}

function stderrHasPythonTraceback(stderr: string): boolean {
  return /Traceback \(most recent call last\):/m.test(stderr);
}

// --- Child process: run Python ---------------------------------------------

function runPythonFile(scriptPath: string, timeoutMs: number): Promise<RunOutcome> {
  return new Promise((resolve) => {
    const child = spawn("python", [scriptPath], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (outcome: RunOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 500);
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut: true,
        spawnError: null,
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut: false,
        spawnError: err.code === "ENOENT"
          ? "Python is not available on the server as `python`. Install it or adjust PATH, then retry."
          : err.message,
      });
    });

    child.on("close", (code, signal) => {
      const timedOut = signal === "SIGTERM" || signal === "SIGKILL";
      finish({
        exitCode: timedOut ? null : code,
        stdout,
        stderr,
        timedOut,
        spawnError: null,
      });
    });
  });
}

// --- Validation: map raw run → logical result ----------------------------

function parsedErrorFromEnvironment(spawnError: string): ParsedError {
  return {
    errorType: "EnvironmentError",
    line: null,
    message: spawnError,
    rawTraceback: "",
  };
}

function parsedErrorFromTimeout(stderr: string, timeoutMs: number): ParsedError {
  const sec = timeoutMs / 1000;
  return {
    errorType: "TimeoutError",
    line: null,
    message: `The run ended after ${sec} seconds because it hit the per-run time limit.`,
    rawTraceback: stderr.trim(),
  };
}

/**
 * Core validation step: given a completed subprocess run, decide valid vs invalid
 * and extract structured error data when Python failed.
 */
function interpretPythonRun(
  run: RunOutcome,
  timeoutMs: number
): ValidationInterpretation {
  if (run.spawnError) {
    return {
      outcome: "invalid",
      parsed: parsedErrorFromEnvironment(run.spawnError),
    };
  }

  if (run.timedOut) {
    return {
      outcome: "invalid",
      parsed: parsedErrorFromTimeout(run.stderr, timeoutMs),
    };
  }

  const failed =
    run.exitCode !== 0 || stderrHasPythonTraceback(run.stderr);

  if (!failed) {
    return { outcome: "valid" };
  }

  return {
    outcome: "invalid",
    parsed: parsePythonStderr(run.stderr),
  };
}

// --- Suggested fixes (heuristics; swap for LLM later) ------------------------

function tryFixSyntax(code: string, message: string): string {
  let s = code.trimEnd();
  const ml = message.toLowerCase();

  let dq = 0;
  for (const ch of s) {
    if (ch === '"') dq ^= 1;
  }
  let sq = 0;
  for (const ch of s) {
    if (ch === "'") sq ^= 1;
  }

  const openP = (s.match(/\(/g) || []).length;
  const closeP = (s.match(/\)/g) || []).length;

  if (openP > closeP && dq === 1) {
    s += '")';
  } else if (openP > closeP) {
    s += ")".repeat(openP - closeP);
  } else if (dq === 1) {
    s += '"';
  }

  sq = 0;
  for (const ch of s) {
    if (ch === "'") sq ^= 1;
  }
  if (sq === 1 && ml.includes("string")) s += "'";

  const openB = (s.match(/\[/g) || []).length;
  const closeB = (s.match(/\]/g) || []).length;
  if (openB > closeB) s += "]".repeat(openB - closeB);
  const openC = (s.match(/\{/g) || []).length;
  const closeC = (s.match(/\}/g) || []).length;
  if (openC > closeC) s += "}".repeat(openC - closeC);

  return s;
}

function tryFixIndent(code: string): string {
  const lines = code.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const next = lines[i + 1];
    out.push(line);
    if (
      next !== undefined &&
      /:\s*$/.test(line.trimEnd()) &&
      next.trim() !== "" &&
      !/^\s/.test(next)
    ) {
      out.push("    " + next);
      i += 2;
    } else {
      i += 1;
    }
  }
  return out.join("\n");
}

function extractNameErrorName(parsed: ParsedError): string | null {
  const m =
    parsed.message.match(/name ['"]([^'"]+)['"]/i) ||
    parsed.rawTraceback.match(/NameError:\s*name ['"]([^'"]+)['"]/i);
  return m ? m[1] : null;
}

function buildLegacySuggestedFix(f: StructuredFix): string | null {
  if (f.fixedCode?.trim() && f.fixAdvice?.trim()) {
    return `${f.fixAdvice}\n\nSuggested source, when shown, lives in fixedCode—compare it with your file and adjust before you treat it as final.`;
  }
  if (f.fixAdvice?.trim()) return f.fixAdvice;
  if (f.fixedCode?.trim()) {
    return "There is a candidate in fixedCode. It is a starting point, not a guarantee—read it in context before you run or share it.";
  }
  return null;
}

function suggestStructuredFix(parsed: ParsedError, code: string): StructuredFix {
  const t = parsed.errorType;

  if (t === "TimeoutError") {
    return {
      fixedCode: null,
      fixAdvice:
        "Often this comes from a loop that does not exit, code waiting on input, or more work in one run than this check allows. Try less data, fewer iterations, or a clear stopping condition; save heavier jobs for a full environment.",
      fixConfidenceBase: "low",
      fixWarning:
        "The process was stopped at the time limit, so any suggestion here is contextual—not a precise rewrite of your file. Use it to narrow down where time is going.",
      fixedCandidate: null,
    };
  }

  const heuristicWarn =
    "Inferred from simple rules; it can be wrong in edge cases. Skim the diff against what you meant, then edit before you run or share.";

  if (t === "SyntaxError") {
    const fixed = tryFixSyntax(code, parsed.message);
    if (fixed !== code.trimEnd()) {
      return {
        fixedCode: fixed,
        fixAdvice: null,
        fixConfidenceBase: "medium",
        fixWarning: heuristicWarn,
        fixedCandidate: fixed,
      };
    }
    return {
      fixedCode: null,
      fixAdvice:
        "On the line Python highlights, walk through parentheses (), brackets [], braces {}, and string quotes to see that each opener has a match. A stray or missing character at the end of the line is a frequent cause.",
      fixConfidenceBase: "low",
      fixWarning:
        "Nothing here met the bar for an automatic patch—use the points above while you edit by hand.",
      fixedCandidate: null,
    };
  }

  if (t === "IndentationError") {
    const fixed = tryFixIndent(code);
    if (fixed !== code) {
      return {
        fixedCode: fixed,
        fixAdvice: null,
        fixConfidenceBase: "medium",
        fixWarning: heuristicWarn,
        fixedCandidate: fixed,
      };
    }
    return {
      fixedCode: null,
      fixAdvice:
        "After a colon (under if, for, def, class, and similar), the next line that belongs to that block should be indented—four spaces is the usual convention. The body sits one level in from the line that ends with `:`.",
      fixConfidenceBase: "low",
      fixWarning:
        "Automatic re-indentation was not reliable here; align blocks yourself so the structure matches your logic.",
      fixedCandidate: null,
    };
  }

  if (t === "NameError") {
    const name = extractNameErrorName(parsed);
    const fixAdvice = name
      ? `Make sure ${name} exists before this line: assign it, receive it as an argument, or import it from the right module. Spelling and scope (local vs global) matter—compare with how Python resolves names at that point.`
      : "The name is not defined at this point in the program. Define it, pass it in, or import it, and double-check spelling and scope on the line the traceback shows.";
    return {
      fixedCode: null,
      fixAdvice,
      fixConfidenceBase: "low",
      fixWarning:
        "Name errors need edits in your source; the lines above outline what to verify—we do not inject a rewritten file here.",
      fixedCandidate: null,
    };
  }

  if (t === "TypeError") {
    return {
      fixedCode: null,
      fixAdvice:
        "Typically something on that line has the wrong type or arity for what you are calling or combining. Follow the traceback to the line, check argument counts and types, and adjust casts, constructors, or call signatures as needed.",
      fixConfidenceBase: "low",
      fixWarning:
        "These notes are for you to apply manually; we do not auto-edit TypeError cases.",
      fixedCandidate: null,
    };
  }

  return {
    fixedCode: null,
    fixAdvice:
      "Start from the error type and traceback to find the line Python refers to, then change the code so it does what you intend for this run.",
    fixConfidenceBase: "low",
    fixWarning:
      "There is no safe automatic patch for this category here—use the traceback and message as your primary guide while you edit.",
    fixedCandidate: null,
  };
}

function resolveFixConfidence(
  base: FixConfidence,
  hasFixedCode: boolean,
  isFixed: boolean
): FixConfidence {
  if (!hasFixedCode) return base;
  if (isFixed) return "high";
  return "low";
}

// --- AI extension point (non-LLM placeholders today) -----------------------

/**
 * Future: call OpenAI (or another model) using `parsed` + raw run context.
 * Keep this function as the single place to swap in AI-generated copy.
 */
function buildExplanationFields(
  interpretation: ValidationInterpretation,
  _run: RunOutcome,
  submittedCode: string
): AiExplanationFields & StructuredFix {
  if (interpretation.outcome === "valid") {
    return {
      simpleExplanation:
        "This run finished without Python reporting a syntax or runtime error.",
      technicalExplanation:
        "The process exited successfully and stderr had no traceback for this execution.",
      suggestedFix: null,
      fixedCode: null,
      fixAdvice: null,
      fixConfidenceBase: "high",
      fixWarning: null,
      fixedCandidate: null,
    };
  }

  const { parsed } = interpretation;

  const simpleExplanation =
    parsed.errorType === "TimeoutError"
      ? `After ${TIMEOUT_MS / 1000} seconds the run was stopped so the checker stays responsive. That usually points to a long loop, blocking work, or code still waiting on input—try less work per run or a clearer exit.`
      : `${parsed.errorType}${
          parsed.line != null ? ` (line ${parsed.line})` : ""
        }: ${parsed.message}`;

  const technicalExplanation = [
    parsed.errorType === "TimeoutError"
      ? "Note: output below may be partial; the interpreter was stopped at the configured time limit."
      : null,
    `exception: ${parsed.errorType}`,
    parsed.line != null ? `last_frame_line: ${parsed.line}` : null,
    `detail: ${parsed.message}`,
    "",
    "--- raw stderr ---",
    parsed.rawTraceback || "(empty)",
  ]
    .filter((line) => line !== null && line !== "")
    .join("\n");

  const structured = suggestStructuredFix(parsed, submittedCode);
  const suggestedFix = buildLegacySuggestedFix(structured);

  return {
    simpleExplanation,
    technicalExplanation,
    suggestedFix,
    ...structured,
  };
}

// --- Response assembly -----------------------------------------------------

function buildLegacyResultText(
  isValid: boolean,
  parsed: ParsedError,
  extraMessage?: string
): string {
  if (isValid) {
    return "No syntax or runtime error was reported for this run.";
  }
  if (extraMessage) {
    return extraMessage;
  }
  const parts = [
    "Python reported an error.",
    "",
    `Type: ${parsed.errorType}`,
    parsed.line != null ? `Line: ${parsed.line}` : null,
    `Message: ${parsed.message}`,
    "",
    "Traceback:",
    parsed.rawTraceback,
  ];
  return parts.filter((p) => p != null).join("\n");
}

function buildSuccessResponse(
  explanations: AiExplanationFields & StructuredFix,
  submittedCode: string
): Record<string, unknown> {
  return {
    ...VALIDATION_META,
    isValid: true,
    isFixed: true,
    errorType: null,
    line: null,
    message: "No syntax or runtime error was reported for this run.",
    rawTraceback: "",
    fixedCode: submittedCode,
    fixAdvice: null,
    fixConfidence: "high",
    fixWarning: null,
    simpleExplanation: explanations.simpleExplanation,
    technicalExplanation: explanations.technicalExplanation,
    suggestedFix: explanations.suggestedFix,
    result: buildLegacyResultText(true, {
      errorType: "",
      line: null,
      message: "",
      rawTraceback: "",
    }),
  };
}

function buildErrorResponse(
  parsed: ParsedError,
  fields: AiExplanationFields & StructuredFixForErrorResponse,
  isFixed: boolean,
  legacyExtra?: string
): Record<string, unknown> {
  const hasFc = !!fields.fixedCode?.trim();
  const fixConfidence = resolveFixConfidence(
    fields.fixConfidenceBase,
    hasFc,
    isFixed
  );

  let fixWarningOut = fields.fixWarning?.trim() ? fields.fixWarning.trim() : null;
  if (hasFc && !isFixed) {
    const verifyNote =
      "A follow-up run did not validate this version unchanged—it may still be a useful draft; review and edit before you depend on it.";
    fixWarningOut = fixWarningOut ? `${fixWarningOut} ${verifyNote}` : verifyNote;
  }

  return {
    ...VALIDATION_META,
    isValid: false,
    isFixed,
    errorType: parsed.errorType,
    line: parsed.line,
    message: parsed.message,
    rawTraceback: parsed.rawTraceback,
    fixedCode: hasFc ? fields.fixedCode : null,
    fixAdvice: fields.fixAdvice?.trim() ? fields.fixAdvice : null,
    fixConfidence,
    fixWarning: fixWarningOut,
    simpleExplanation: fields.simpleExplanation,
    technicalExplanation: fields.technicalExplanation,
    suggestedFix: fields.suggestedFix,
    result: buildLegacyResultText(false, parsed, legacyExtra),
  };
}

// --- Request helpers -------------------------------------------------------

function extractCodeFromBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { code?: unknown; error?: unknown };
  if (typeof b.code === "string") return b.code;
  if (typeof b.error === "string") return b.error;
  return null;
}

// --- Route -----------------------------------------------------------------

async function verifyFixedCandidate(
  fixedCandidate: string
): Promise<boolean> {
  const trimmed = fixedCandidate.trim();
  if (!trimmed) return false;

  const fixPath = join(tmpdir(), `py-debug-fix-${randomUUID()}.py`);
  try {
    await writeFile(fixPath, fixedCandidate, "utf8");
    const reRun = await runPythonFile(fixPath, TIMEOUT_MS);
    const reInterpret = interpretPythonRun(reRun, TIMEOUT_MS);
    return reInterpret.outcome === "valid";
  } finally {
    try {
      await unlink(fixPath);
    } catch {
      /* ignore cleanup errors */
    }
  }
}

export async function POST(req: Request) {
  const clientIp = getClientIp(req);
  if (isRateLimited(clientIp)) {
    return NextResponse.json({ error: RATE_LIMIT_ERROR }, { status: 429 });
  }

  let tempPath: string | null = null;

  try {
    const body = await req.json();
    const code = extractCodeFromBody(body);

    if (code === null || !String(code).trim()) {
      return NextResponse.json(
        {
          error:
            "Add your snippet in the JSON body (for example a `code` or `error` field), then try again.",
        },
        { status: 400 }
      );
    }

    tempPath = join(tmpdir(), `py-debug-${randomUUID()}.py`);
    await writeFile(tempPath, code, "utf8");

    const run = await runPythonFile(tempPath, TIMEOUT_MS);
    const interpretation = interpretPythonRun(run, TIMEOUT_MS);
    const explanations = buildExplanationFields(interpretation, run, code);

    if (interpretation.outcome === "valid") {
      return NextResponse.json(buildSuccessResponse(explanations, code));
    }

    const { parsed } = interpretation;
    const legacyExtra = run.spawnError ?? undefined;

    let isFixed = false;
    if (explanations.fixedCandidate) {
      isFixed = await verifyFixedCandidate(explanations.fixedCandidate);
    }

    const { fixedCandidate: _verifyOnly, ...fieldsForError } = explanations;

    return NextResponse.json(
      buildErrorResponse(parsed, fieldsForError, isFixed, legacyExtra)
    );
  } catch {
    return NextResponse.json(
      {
        error:
          "Validation hit an unexpected issue on the server. Please try again shortly.",
      },
      { status: 500 }
    );
  } finally {
    if (tempPath) {
      try {
        await unlink(tempPath);
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
}
