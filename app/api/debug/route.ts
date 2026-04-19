import { NextResponse } from "next/server";

const MAX_CODE_CHARS = 5000;
const MAX_CODE_LINES = 150;

const ERROR_INPUT_TOO_MANY_CHARS =
  "Input is too large. Please keep code snippets under 5000 characters.";
const ERROR_INPUT_TOO_MANY_LINES =
  "Input is too large. Please keep code snippets under 150 lines.";
const ERROR_RESTRICTED_CODE =
  "This code uses restricted operations and cannot be analyzed in this environment.";

const SUCCESS_MESSAGE =
  "No obvious issues detected. Your code looks valid for basic static checks.";

/** Substring checks (no execution; blocks risky patterns in pasted code). */
const RESTRICTED_PATTERNS: readonly string[] = [
  "import os",
  "from os",
  "import sys",
  "from sys",
  "import subprocess",
  "from subprocess",
  "import shutil",
  "from shutil",
  "open(",
  "exec(",
  "eval(",
  "__import__",
  "socket",
  "pathlib",
  "threading",
  "multiprocessing",
];

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_WINDOW = 10;
const RATE_LIMIT_ERROR =
  "You have sent several requests close together. Give it a short pause, then try again.";

const rateLimitHitsByIp = new Map<string, number[]>();

const VALIDATION_META = {
  validator: "static-analysis" as const,
  validationMode: "code" as const,
};

// --- Types -----------------------------------------------------------------

type ParsedError = {
  errorType: string;
  line: number | null;
  message: string;
  rawTraceback: string;
};

type FixConfidence = "high" | "medium" | "low";

type AnalysisIssue = {
  errorType: "SyntaxError" | "IndentationError" | "NameError" | "TypeError";
  line: number;
  message: string;
  explanation: string;
  suggestedFix: string;
  fixedCode: string | null;
};

const PYTHON_KEYWORDS = new Set([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

const COMMON_BUILTINS = new Set([
  "abs",
  "all",
  "any",
  "bin",
  "bool",
  "bytes",
  "callable",
  "chr",
  "dict",
  "dir",
  "enumerate",
  "filter",
  "float",
  "format",
  "getattr",
  "hasattr",
  "hash",
  "hex",
  "id",
  "input",
  "int",
  "isinstance",
  "issubclass",
  "iter",
  "len",
  "list",
  "map",
  "max",
  "min",
  "next",
  "object",
  "oct",
  "open",
  "ord",
  "pow",
  "print",
  "range",
  "repr",
  "reversed",
  "round",
  "set",
  "slice",
  "sorted",
  "str",
  "sum",
  "super",
  "tuple",
  "type",
  "zip",
]);

const OPEN_TO_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

// --- Request / rate limit --------------------------------------------------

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

function extractCodeFromBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { code?: unknown; error?: unknown };
  if (typeof b.code === "string") return b.code;
  if (typeof b.error === "string") return b.error;
  return null;
}

function countLines(source: string): number {
  if (source.length === 0) return 0;
  return source.split(/\r?\n/).length;
}

function checkRestrictedPatterns(code: string):
  | { blocked: false }
  | { blocked: true; matchedPattern: string } {
  for (const pattern of RESTRICTED_PATTERNS) {
    if (code.includes(pattern)) {
      return { blocked: true, matchedPattern: pattern };
    }
  }
  return { blocked: false };
}

function blockedOperationResponse(matchedPattern: string) {
  return {
    error: ERROR_RESTRICTED_CODE,
    blocked: true as const,
    reason: matchedPattern,
  };
}

// --- Static analysis helpers -----------------------------------------------

function stripTrailingComment(line: string): string {
  const hash = line.indexOf("#");
  if (hash === -1) return line;
  return line.slice(0, hash);
}

function leadingIndentWidth(line: string): number {
  const m = line.match(/^[\t ]+/);
  return m ? m[0].length : 0;
}

/** Advance index past a Python string or bytes prefix starting at i; returns new index. */
function skipStringLiteral(code: string, i: number): number {
  if (i >= code.length) return i;
  const c = code[i];
  if (c !== '"' && c !== "'") return i;

  if (code.slice(i, i + 3) === '"""' || code.slice(i, i + 3) === "'''") {
    const q = code.slice(i, i + 3);
    i += 3;
    while (i < code.length - 2) {
      if (code.slice(i, i + 3) === q) return i + 3;
      i += 1;
    }
    return code.length;
  }

  const quote = c;
  i += 1;
  while (i < code.length) {
    if (code[i] === "\\") {
      i += 2;
      continue;
    }
    if (code[i] === quote) return i + 1;
    if (code[i] === "\n") return i;
    i += 1;
  }
  return code.length;
}

type BracketFrame = { ch: "(" | "[" | "{"; line: number };

type BracketMismatch =
  | {
      kind: "unclosed_eof";
      line: number;
      message: string;
      stack: BracketFrame[];
    }
  | {
      kind: "bad_close";
      line: number;
      message: string;
    };

/**
 * Detect mismatched or unclosed `()`, `[]`, `{}` outside comments and string literals.
 */
function findBracketMismatch(code: string): BracketMismatch | null {
  const stack: BracketFrame[] = [];
  let line = 1;
  let i = 0;

  while (i < code.length) {
    const c = code[i];
    if (c === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (c === "#") {
      while (i < code.length && code[i] !== "\n") i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipStringLiteral(code, i);
      continue;
    }

    if (c === "(" || c === "[" || c === "{") {
      stack.push({ ch: c, line });
      i += 1;
      continue;
    }

    if (c === ")" || c === "]" || c === "}") {
      if (stack.length === 0) {
        return {
          kind: "bad_close",
          line,
          message: `Unexpected closing '${c}' with no matching opening bracket.`,
        };
      }
      const top = stack[stack.length - 1];
      if (OPEN_TO_CLOSE[top.ch] !== c) {
        return {
          kind: "bad_close",
          line,
          message: `Closing '${c}' does not match opening '${top.ch}' from line ${top.line}.`,
        };
      }
      stack.pop();
      i += 1;
      continue;
    }

    i += 1;
  }

  if (stack.length > 0) {
    const top = stack[stack.length - 1];
    return {
      kind: "unclosed_eof",
      line: top.line,
      message: `Unclosed '${top.ch}' — expected '${OPEN_TO_CLOSE[top.ch]}' before end of input.`,
      stack: [...stack],
    };
  }

  return null;
}

function tryAppendMissingClosers(code: string, stack: BracketFrame[]): string | null {
  if (stack.length === 0) return null;
  const suffix = [...stack]
    .reverse()
    .map((f) => OPEN_TO_CLOSE[f.ch])
    .join("");
  return `${code.replace(/\s*$/, "")}${suffix}`;
}

function hasMixedTabSpaceIndent(code: string): { line: number } | null {
  const lines = code.split(/\r?\n/);
  let sawTab = false;
  let sawSpace = false;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^[\t ]+/);
    if (!m) continue;
    const ws = m[0];
    if (/\t/.test(ws)) sawTab = true;
    if (/ /.test(ws)) sawSpace = true;
    if (sawTab && sawSpace) {
      return { line: i + 1 };
    }
  }
  return null;
}

const HEADER_NEED_COLON =
  /^\s*(?:(?:async\s+)?def|if|elif|else|for|while|class|try|except|finally|with)\b/;

function findMissingColon(code: string): { line: number } | null {
  const lines = code.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = stripTrailingComment(raw).trimEnd();
    if (!line) continue;
    if (line.endsWith("\\")) continue;
    if (!HEADER_NEED_COLON.test(line)) continue;
    if (/:\s*$/.test(line)) continue;
    return { line: i + 1 };
  }
  return null;
}

function tryAddColonToLine(code: string, line1: number): string | null {
  const lines = code.split(/\r?\n/);
  const idx = line1 - 1;
  if (idx < 0 || idx >= lines.length) return null;
  const line = lines[idx];
  const stripped = stripTrailingComment(line).trimEnd();
  if (!stripped || stripped.endsWith("\\")) return null;
  if (!HEADER_NEED_COLON.test(stripped)) return null;
  if (/:\s*$/.test(stripped)) return null;
  const newLine = `${stripped}:`;
  const hash = line.indexOf("#");
  lines[idx] = hash >= 0 ? `${newLine} ${line.slice(hash).trimStart()}` : newLine;
  return lines.join("\n");
}

function findMissingBlockIndent(code: string): { line: number } | null {
  const lines = code.split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    const cur = stripTrailingComment(lines[i]).trimEnd();
    if (!cur || cur.endsWith("\\")) continue;
    if (!cur.endsWith(":")) continue;
    const next = lines[i + 1];
    if (!next.trim()) continue;
    if (next.trim().startsWith("#")) continue;
    const wCur = leadingIndentWidth(lines[i]);
    const wNext = leadingIndentWidth(next);
    if (wNext <= wCur) {
      return { line: i + 2 };
    }
  }
  return null;
}

function tryFixIndentOneLevel(code: string, errorLine1: number): string | null {
  const lines = code.split(/\r?\n/);
  const idx = errorLine1 - 1;
  if (idx < 0 || idx >= lines.length) return null;
  const line = lines[idx];
  if (!line.trim() || line.trim().startsWith("#")) return null;
  const prev = lines[idx - 1];
  if (prev === undefined) return null;
  if (!stripTrailingComment(prev).trimEnd().endsWith(":")) return null;
  const indentPrev = leadingIndentWidth(prev);
  const indentLine = leadingIndentWidth(line);
  if (indentLine > indentPrev) return null;
  const bodyIndent = prev.match(/^[\t ]+/)?.[0] ?? "";
  const unit =
    bodyIndent.includes("\t") ? "\t" : bodyIndent.includes("    ") ? "    " : "  ";
  lines[idx] = `${unit}${line}`;
  return lines.join("\n");
}

function extractDefParams(header: string): string[] {
  const m = header.match(
    /^\s*(?:async\s+)?def\s+\w+\s*\(([^)]*)\)\s*(?:->[^:]+)?:\s*$/
  );
  if (!m) return [];
  const inner = m[1].trim();
  if (!inner) return [];
  const parts = inner.split(",");
  const names: string[] = [];
  for (const p of parts) {
    const seg = p.trim();
    if (!seg) continue;
    const word = seg.match(/^(\*{0,2})(\w+)/);
    if (word?.[2]) names.push(word[2]);
  }
  return names;
}

/** Function name from a def / async def header line (lightweight; not a full parser). */
function extractDefFunctionName(trimmedLine: string): string | null {
  const asyncM = trimmedLine.match(/^async\s+def\s+(\w+)\b/);
  if (asyncM?.[1]) return asyncM[1];
  const defM = trimmedLine.match(/^def\s+(\w+)\b/);
  return defM?.[1] ?? null;
}

/** Top-level `name = ...` / `a, b = ...` targets on one logical line (after trim). */
function extractSimpleAssignmentTargets(trimmedLine: string): string[] {
  const m = trimmedLine.match(
    /^\s*((?:[a-zA-Z_]\w*\s*,\s*)*[a-zA-Z_]\w*)\s*=(?!=)/
  );
  if (!m?.[1]) return [];
  const lhs = m[1].trim();
  if (
    /^(?:return|import|from|def|class|for|if|elif|else|while|with|try|except|raise|assert|del|global|nonlocal)\b/.test(
      lhs
    )
  ) {
    return [];
  }
  const targets: string[] = [];
  for (const part of lhs.split(",")) {
    const seg = part.trim();
    const id = seg.match(/^([a-zA-Z_]\w*)/);
    if (id?.[1]) targets.push(id[1]);
  }
  return targets;
}

function collectDefinitionsBeforeLine(
  lines: string[],
  endExclusive: number
): Set<string> {
  const defined = new Set<string>();
  for (const name of COMMON_BUILTINS) defined.add(name);
  for (const name of PYTHON_KEYWORDS) defined.add(name);

  for (let i = 0; i < endExclusive; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    const defName = extractDefFunctionName(line);
    if (defName) {
      defined.add(defName);
      const fullHeader = stripTrailingComment(raw).trimEnd();
      for (const p of extractDefParams(
        fullHeader + (fullHeader.endsWith(":") ? "" : ":")
      )) {
        defined.add(p);
      }
    }

    const importM = line.match(/^\s*import\s+([\w.]+)/);
    if (importM) {
      const base = importM[1].split(".")[0];
      if (base) defined.add(base);
    }
    const fromM = line.match(
      /^\s*from\s+[\w.]+\s+import\s+(.+?)(?:\s+#.*)?$/
    );
    if (fromM) {
      const chunk = fromM[1];
      for (const part of chunk.split(",")) {
        const seg = part.trim();
        const im = seg.match(/^(?:\(\s*)?(\w+)/);
        if (im?.[1]) defined.add(im[1]);
      }
    }

    for (const t of extractSimpleAssignmentTargets(line)) {
      defined.add(t);
    }

    const forM = line.match(/^\s*for\s+([a-zA-Z_]\w*)\s+in\b/);
    if (forM) defined.add(forM[1]);
  }

  return defined;
}

/** `len()` with no arguments, or `len(a, b)`-style multiple arguments (heuristic). */
function findLenTypeError(code: string): { line: number; message: string } | null {
  const lines = code.split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const line = stripTrailingComment(lines[li]);
    const noArg = line.match(/\blen\s*\(\s*\)/);
    if (noArg) {
      return {
        line: li + 1,
        message: "`len()` was given no arguments; it requires exactly one sequence or collection.",
      };
    }
    const multiArg = line.match(/\blen\s*\(\s*[^)]*,/);
    if (multiArg) {
      return {
        line: li + 1,
        message:
          "`len()` appears to be called with more than one argument; it accepts only a single object.",
      };
    }
  }
  return null;
}

function findLikelyNameError(code: string): { line: number; name: string } | null {
  const lines = code.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = stripTrailingComment(raw);
    const definedBefore = collectDefinitionsBeforeLine(lines, i);

    const printM = line.match(/print\s*\(\s*([a-zA-Z_]\w*)\s*\)/);
    if (printM) {
      const name = printM[1];
      if (
        !definedBefore.has(name) &&
        !PYTHON_KEYWORDS.has(name) &&
        !COMMON_BUILTINS.has(name)
      ) {
        return { line: i + 1, name };
      }
    }

    const callIter = line.matchAll(/\b([a-zA-Z_]\w*)\s*\(/g);
    for (const m of callIter) {
      const name = m[1];
      if (PYTHON_KEYWORDS.has(name)) continue;
      if (COMMON_BUILTINS.has(name)) continue;
      if (definedBefore.has(name)) continue;
      return { line: i + 1, name };
    }
  }
  return null;
}

function analyzeCode(code: string): AnalysisIssue | null {
  const mix = hasMixedTabSpaceIndent(code);
  if (mix) {
    return {
      errorType: "IndentationError",
      line: mix.line,
      message: "Inconsistent use of tabs and spaces for indentation.",
      explanation:
        "This snippet uses both tab- and space-based indents across lines. Python expects one consistent indentation style throughout the file.",
      suggestedFix:
        "Choose either spaces or tabs for indentation and convert the file so every indent level uses only that character.",
      fixedCode: null,
    };
  }

  const br = findBracketMismatch(code);
  if (br) {
    const fixed =
      br.kind === "unclosed_eof"
        ? tryAppendMissingClosers(code, br.stack)
        : null;
    return {
      errorType: "SyntaxError",
      line: br.line,
      message: br.message,
      explanation:
        "Parentheses `()`, brackets `[]`, and braces `{}` must be balanced. Each closing character must match the nearest unmatched opening character of the same kind.",
      suggestedFix:
        "Count opening and closing delimiters, add any missing closers at the end of the expression or line, and remove or relocate stray closing characters.",
      fixedCode: fixed,
    };
  }

  const missingColon = findMissingColon(code);
  if (missingColon) {
    const fixed = tryAddColonToLine(code, missingColon.line);
    return {
      errorType: "SyntaxError",
      line: missingColon.line,
      message: "Expected ':' at the end of this header line.",
      explanation:
        "Compound statements such as `if`, `for`, `while`, `def`, `class`, `try`, and `except` must end with a colon before the suite.",
      suggestedFix:
        "Add a colon (`:`) at the end of the header line, after the condition or signature.",
      fixedCode: fixed,
    };
  }

  const blockIndent = findMissingBlockIndent(code);
  if (blockIndent) {
    const fixed = tryFixIndentOneLevel(code, blockIndent.line);
    return {
      errorType: "IndentationError",
      line: blockIndent.line,
      message: "Expected an indented block after this line.",
      explanation:
        "The line after a header ending with `:` should be indented further than the header to form the block body.",
      suggestedFix:
        "Indent the next line so it sits one level deeper than the line ending with `:`.",
      fixedCode: fixed,
    };
  }

  const lenErr = findLenTypeError(code);
  if (lenErr) {
    return {
      errorType: "TypeError",
      line: lenErr.line,
      message: lenErr.message,
      explanation:
        "The built-in `len` expects exactly one argument. Passing zero or more than one value typically raises TypeError at runtime.",
      suggestedFix:
        "Call `len` with a single sequence or collection, for example `len(items)`.",
      fixedCode: null,
    };
  }

  const nameErr = findLikelyNameError(code);
  if (nameErr) {
    return {
      errorType: "NameError",
      line: nameErr.line,
      message: `Name '${nameErr.name}' may be used before assignment.`,
      explanation:
        `The name \`${nameErr.name}\` is used here, but no earlier assignment, import, or definition was detected for it in this snippet.`,
      suggestedFix:
        `Define or import \`${nameErr.name}\` before this line, or check the spelling if you meant another name.`,
      fixedCode: null,
    };
  }

  return null;
}

// --- Response assembly -----------------------------------------------------

function buildLegacyResultText(
  isValid: boolean,
  parsed: ParsedError
): string {
  if (isValid) {
    return SUCCESS_MESSAGE;
  }
  const parts = [
    "Static analysis reported an issue.",
    "",
    `Type: ${parsed.errorType}`,
    parsed.line != null ? `Line: ${parsed.line}` : null,
    `Message: ${parsed.message}`,
    "",
    "Note: code was not executed; this is a heuristic check only.",
  ];
  return parts.filter((p) => p != null && p !== "").join("\n");
}

function buildSuccessResponse(): Record<string, unknown> {
  return {
    ...VALIDATION_META,
    isValid: true,
    isFixed: true,
    errorType: null,
    line: null,
    message: SUCCESS_MESSAGE,
    rawTraceback: "",
    fixedCode: null,
    fixAdvice: null,
    fixConfidence: "high",
    fixWarning: null,
    warning: null,
    simpleExplanation: SUCCESS_MESSAGE,
    technicalExplanation:
      "Static analysis only: delimiter balance, header colons, indentation heuristics, arity hints (e.g. len), and simple name resolution. Code is not executed; results may differ from a full Python runtime.",
    suggestedFix: null,
    result: SUCCESS_MESSAGE,
  };
}

function buildAnalysisErrorResponse(issue: AnalysisIssue): Record<string, unknown> {
  const parsed: ParsedError = {
    errorType: issue.errorType,
    line: issue.line,
    message: issue.message,
    rawTraceback: "",
  };

  const hasFc = !!issue.fixedCode?.trim();
  return {
    ...VALIDATION_META,
    isValid: false,
    isFixed: hasFc,
    errorType: issue.errorType,
    line: issue.line,
    message: issue.message,
    rawTraceback: "",
    fixedCode: hasFc ? issue.fixedCode : null,
    fixAdvice: issue.suggestedFix,
    fixConfidence: (hasFc ? "medium" : "low") as FixConfidence,
    fixWarning:
      "Heuristic static analysis only; verify in a full Python environment when possible.",
    warning: null,
    simpleExplanation: issue.explanation,
    technicalExplanation: [
      `error_type: ${issue.errorType}`,
      `line: ${issue.line}`,
      `detail: ${issue.message}`,
      "",
      "suggested_fix:",
      issue.suggestedFix,
    ].join("\n"),
    suggestedFix: issue.suggestedFix,
    result: buildLegacyResultText(false, parsed),
  };
}

// --- Route -----------------------------------------------------------------

export async function POST(req: Request) {
  const clientIp = getClientIp(req);
  if (isRateLimited(clientIp)) {
    return NextResponse.json({ error: RATE_LIMIT_ERROR }, { status: 429 });
  }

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

    if (code.length > MAX_CODE_CHARS) {
      return NextResponse.json(
        { error: ERROR_INPUT_TOO_MANY_CHARS },
        { status: 400 }
      );
    }

    if (countLines(code) > MAX_CODE_LINES) {
      return NextResponse.json(
        { error: ERROR_INPUT_TOO_MANY_LINES },
        { status: 400 }
      );
    }

    const restricted = checkRestrictedPatterns(code);
    if (restricted.blocked) {
      return NextResponse.json(
        blockedOperationResponse(restricted.matchedPattern),
        { status: 400 }
      );
    }

    const issue = analyzeCode(code);
    if (!issue) {
      return NextResponse.json(buildSuccessResponse());
    }

    return NextResponse.json(buildAnalysisErrorResponse(issue));
  } catch {
    return NextResponse.json(
      {
        error:
          "Validation hit an unexpected issue on the server. Please try again shortly.",
      },
      { status: 500 }
    );
  }
}
