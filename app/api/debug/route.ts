import { NextResponse } from "next/server";

const MAX_CODE_CHARS = 5000;
const MAX_CODE_LINES = 150;

const ERROR_INPUT_TOO_MANY_CHARS =
  "Input is too large. Please keep code snippets under 5000 characters.";
const ERROR_INPUT_TOO_MANY_LINES =
  "Input is too large. Please keep code snippets under 150 lines.";
const ERROR_RESTRICTED_CODE =
  "This code contains restricted operations and cannot be analyzed safely.";

const SUCCESS_MESSAGE =
  "No obvious issues detected. Your code looks valid for basic static checks.";

/**
 * Substring scan only (fast). Matched before any static analysis runs.
 * Order: highest-risk / user-requested entries first, then other risky imports & modules.
 */
const RESTRICTED_PATTERNS: readonly string[] = [
  "eval(",
  "exec(",
  "__import__(",
  "open(",
  "subprocess",
  "sys.exit",
  "import os",
  "from os",
  "import sys",
  "from sys",
  "import subprocess",
  "from subprocess",
  "import shutil",
  "from shutil",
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
  /** Why this often happens (beginner-oriented; may be short bullets). */
  possibleCause: string;
  suggestedFix: string;
  fixedCode: string | null;
  /**
   * Optional beginner-friendly mini-snippet (e.g. assign + print, or stub def + call).
   * Distinct from fixedCode (auto-fix); used for “Suggestion” in the UI.
   */
  suggestedSnippet: string | null;
};

/** Joins explanation + possible causes for the simple UI / API field. */
function buildSimpleExplanation(explanation: string, possibleCause: string): string {
  const e = explanation.trim();
  const c = possibleCause.trim();
  if (!c) return e;
  return `${e}\n\nPossible causes:\n${c}`;
}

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

const BUILT_INS = [
  "print",
  "len",
  "range",
  "input",
  "int",
  "str",
  "float",
  "list",
  "dict",
  "set",
  "tuple",
];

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

/**
 * Security gate: linear scan over `code` for blocked substrings.
 * Call only after basic input validation; must run before `analyzeCode`.
 */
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

type NameErrorHint =
  | { line: number; name: string; kind: "print_arg" }
  | { line: number; name: string; kind: "callee" };

/** Beginner-friendly example code for common name issues. */
function buildNameErrorSuggestedSnippet(
  name: string,
  kind: "print_arg" | "callee"
): string {
  if (kind === "print_arg") {
    return `${name} = "Cam"\nprint(${name})`;
  }
  return `def ${name}():\n    pass\n\n${name}()`;
}

function findLikelyNameError(code: string): NameErrorHint | null {
  const lines = code.split(/\r?\n/);

  const definedFunctions = new Set<string>();
  const definedVariables = new Set<string>();

  const defCollectRe = /^def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/;
  const asyncDefCollectRe =
    /^async\s+def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/;
  const assignCollectRe = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=(?!=)/;

  // PASS 1 — collect definitions from the whole snippet
  for (const raw of lines) {
    const line = raw.replace(/^\uFEFF/, "").trim();
    if (!line || line.startsWith("#")) continue;

    const asyncM = line.match(asyncDefCollectRe);
    if (asyncM?.[1]) {
      definedFunctions.add(asyncM[1]);
      continue;
    }
    const defM = line.match(defCollectRe);
    if (defM?.[1]) {
      definedFunctions.add(defM[1]);
      continue;
    }
    const assignM = line.match(assignCollectRe);
    if (assignM?.[1]) definedVariables.add(assignM[1]);
  }

  const nameOk = (name: string): boolean => {
    if (PYTHON_KEYWORDS.has(name)) return true;
    if (BUILT_INS.includes(name)) return true;
    if (definedFunctions.has(name)) return true;
    if (definedVariables.has(name)) return true;
    return false;
  };

  const callRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
  const printVarRe = /print\s*\(\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\)/;

  // PASS 2 — print(single_name) first (undefined variable), then call sites (undefined callee)
  for (let i = 0; i < lines.length; i++) {
    const line = stripTrailingComment(lines[i]);

    const printM = line.match(printVarRe);
    if (printM) {
      const name = printM[1];
      if (!nameOk(name)) return { line: i + 1, name, kind: "print_arg" };
    }

    for (const m of line.matchAll(callRe)) {
      const name = m[1];
      if (!nameOk(name)) return { line: i + 1, name, kind: "callee" };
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
        "Python treats Tab and space differently for indentation. Mixing them in one file triggers an IndentationError when you run the code.",
      possibleCause:
        "- Copy-pasting from different websites or editors.\n- Starting with spaces, then pressing Tab (or the other way around) for the same block.",
      suggestedFix:
        "Pick one style (spaces are common in tutorials) and re-indent the file so every level uses only that character.",
      fixedCode: null,
      suggestedSnippet: null,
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
        "`()`, `[]`, and `{}` come in pairs. Each closing symbol must match the most recent opening symbol that is still “open,” like nesting dolls.",
      possibleCause:
        "- A missing `)`, `]`, or `}` at the end of an expression.\n- An extra closing symbol that does not match anything earlier on the line.",
      suggestedFix:
        "Walk through the line from left to right: add missing closers at the end, or delete/move a stray `)`, `]`, or `}`.",
      fixedCode: fixed,
      suggestedSnippet: fixed?.trim() ?? null,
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
        "Lines that start a block—`if`, `for`, `while`, `def`, `class`, `try`, `except`, and similar—must end with `:` before the indented body.",
      possibleCause:
        "- The `:` was forgotten (easy when learning).\n- The line was split or edited and the colon was lost.",
      suggestedFix:
        "Put `:` at the very end of the header line, after the condition or function signature.",
      fixedCode: fixed,
      suggestedSnippet: fixed?.trim() ?? null,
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
        "After a line that ends with `:`, Python expects the next non-blank line to be indented more than that header. That indented part is the “body” of the block.",
      possibleCause:
        "- The body line starts at the same column as the `if`/`def`/etc.\n- The body is missing entirely.",
      suggestedFix:
        "Indent the first line of the block (usually 4 spaces or one Tab) so it sits deeper than the line with `:`.",
      fixedCode: fixed,
      suggestedSnippet:
        fixed?.trim() ??
        `if True:\n    print("indent this line with 4 spaces")`,
    };
  }

  const lenErr = findLenTypeError(code);
  if (lenErr) {
    return {
      errorType: "TypeError",
      line: lenErr.line,
      message: lenErr.message,
      explanation:
        "`len` measures the length of one object (a string, list, tuple, etc.). It is not meant for several separate arguments.",
      possibleCause:
        "- `len()` was called with nothing inside the parentheses.\n- Two or more values were passed, e.g. `len(a, b)`.",
      suggestedFix:
        "Use exactly one argument: `len(my_list)` or `len(\"hello\")`.",
      fixedCode: null,
      suggestedSnippet: null,
    };
  }

  const nameErr = findLikelyNameError(code);
  if (nameErr) {
    const n = nameErr.name;
    const snippet = buildNameErrorSuggestedSnippet(n, nameErr.kind);
    return {
      errorType: "NameError",
      line: nameErr.line,
      message: `'${n}' is used but never defined.`,
      explanation:
        `Before you can use a variable name, Python needs to know what it is—usually from an assignment (\`${n} = ...\`) or a \`def\` that defines a function. This check did not find a definition for \`${n}\` earlier in your snippet.`,
      possibleCause:
        `- You never assigned \`${n}\` in this code.\n- The name might be misspelled.\n- A definition might appear later in the file; this tool only uses a simple top-to-bottom scan.`,
      suggestedFix: [
        "Possible fixes:",
        "- Define it before use:",
        `  ${n} = 'value'`,
        "- Check for typos (did you mean 'username' or another name you already defined?)",
      ].join("\n"),
      fixedCode: null,
      suggestedSnippet: snippet,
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
    suggestedSnippet: null,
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
  const simpleExplanation = buildSimpleExplanation(
    issue.explanation,
    issue.possibleCause
  );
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
    simpleExplanation,
    technicalExplanation: [
      `error_type: ${issue.errorType}`,
      `line: ${issue.line}`,
      `summary: ${issue.message}`,
      "",
      "explanation:",
      issue.explanation,
      "",
      "possible_cause:",
      issue.possibleCause,
      "",
      "suggested_fix:",
      issue.suggestedFix,
      "",
      "suggested_snippet:",
      issue.suggestedSnippet ?? "",
    ].join("\n"),
    suggestedFix: issue.suggestedFix,
    suggestedSnippet: issue.suggestedSnippet,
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
