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
  "Too many requests in a short time. Please wait a moment, then try again.";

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
          ? "Python was not found on this server's PATH. Install Python and ensure the `python` command is available, then try again."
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
    message: `Execution reached the ${sec}-second limit and was stopped.`,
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
    return `${f.fixAdvice}\n\nWhen present, the corrected source is provided separately in the fixedCode field—please review it before use.`;
  }
  if (f.fixAdvice?.trim()) return f.fixAdvice;
  if (f.fixedCode?.trim()) {
    return "A candidate correction is available in the fixedCode field. It is offered as a starting point only—review it carefully before relying on it.";
  }
  return null;
}

function suggestStructuredFix(parsed: ParsedError, code: string): StructuredFix {
  const t = parsed.errorType;

  if (t === "TimeoutError") {
    return {
      fixedCode: null,
      fixAdvice:
        "Look for work that never finishes: infinite loops, waiting for input, or very large computations. Try a smaller input, add a stopping condition, or move heavy work out of this quick check.",
      fixConfidenceBase: "low",
      fixWarning:
        "This response is guidance only—execution was stopped by the time limit, not by a static code pattern we can safely rewrite for you.",
      fixedCandidate: null,
    };
  }

  const heuristicWarn =
    "This change was inferred automatically and may not match your intent. Please review the suggested code before you run or share it.";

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
        "Compare parentheses (), brackets [], and braces {} on the line Python highlights, and check that strings are closed. A missing delimiter at the end of the line is a frequent cause of this error.",
      fixConfidenceBase: "low",
      fixWarning:
        "We could not suggest a corrected file automatically with confidence. Use the guidance above to edit your source by hand.",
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
        "Python expects the block after a colon (for example under if, for, def, or class) to be indented—usually with four spaces. The next line should be indented relative to the header line.",
      fixConfidenceBase: "low",
      fixWarning:
        "We could not infer a reliable re-indented version automatically. Apply the steps above manually so structure matches what you intend.",
      fixedCandidate: null,
    };
  }

  if (t === "NameError") {
    const name = extractNameErrorName(parsed);
    const fixAdvice = name
      ? `Before you use ${name}, define it: assign a value, pass it in, or import it from the module where it lives. Match spelling and scope to how Python resolves names at that line.`
      : "Define or import the identifier before you use it—assign a value, pass it in, or add the correct import. Check spelling and scope at the line shown in the traceback.";
    return {
      fixedCode: null,
      fixAdvice,
      fixConfidenceBase: "low",
      fixWarning:
        "Automatic rewrites are not offered for this error type—the suggestions above describe what to check; you will need to edit the code yourself.",
      fixedCandidate: null,
    };
  }

  if (t === "TypeError") {
    return {
      fixedCode: null,
      fixAdvice:
        "A TypeError usually means a value’s type does not match what the operation or function expects. Follow the traceback to the line mentioned, verify argument types and counts, and adjust conversions or signatures as needed.",
      fixConfidenceBase: "low",
      fixWarning:
        "We do not apply automatic edits for this error—the notes above are for your review only.",
      fixedCandidate: null,
    };
  }

  return {
    fixedCode: null,
    fixAdvice:
      "Use the error type and traceback to locate the failing line, then adjust the code so it matches what you intend to run.",
    fixConfidenceBase: "low",
    fixWarning:
      "No automated fix is available for this category of error. Treat the traceback as the source of truth while you edit.",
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
        "Your code completed without reporting a syntax or runtime error in this run.",
      technicalExplanation:
        "Exit code was successful and stderr contained no Python traceback for this execution.",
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
      ? `Your program was still running after ${TIMEOUT_MS / 1000} seconds, so execution was stopped to keep the session responsive. This often indicates an infinite loop, waiting for input, or work that needs to be split into smaller steps.`
      : `${parsed.errorType}${
          parsed.line != null ? ` (line ${parsed.line})` : ""
        }: ${parsed.message}`;

  const technicalExplanation = [
    parsed.errorType === "TimeoutError"
      ? "note: execution hit the configured time limit; partial output may appear below."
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
    message:
      "No syntax or runtime error was reported for this run.",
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
      "A second validation run did not accept this suggestion as written. Treat it as a draft and adjust before you rely on it.";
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
        { error: "Please include Python code in your request (for example in a code or error field)." },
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
          "We could not complete validation right now. Please try again in a moment.",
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
