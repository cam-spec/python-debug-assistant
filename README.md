# Python Debug Assistant

A **static-analysis** tool that detects common Python issues in pasted snippets and returns **structured debugging guidance**. The backend does **not** run your code in a Python interpreter—analysis is implemented in TypeScript on the API route, which suits serverless deployment (for example Vercel).

**Live demo:** [https://python-debug-assistant.vercel.app/]

---

## Overview

Python Debug Assistant is aimed at learners and developers who want fast feedback on likely problems **before or alongside** running code locally. You paste source into a Next.js client; `POST /api/debug` applies lightweight rules and responds with error categories, line hints, human-readable explanations, and suggested fixes when a safe rewrite can be inferred.

The UI and API are explicit about **static analysis**: there is no remote interpreter, and inputs that match **restricted patterns** (such as certain imports or calls tied to the file system or subprocesses) receive a clear rejection instead of analysis.

---

## Features

- **Server-side static checks** — Heuristic detection of issues such as unbalanced `()` / `[]` / `{}`, missing `:` on headers (`if`, `for`, `def`, etc.), indentation problems, simple undefined-name patterns, and basic call-arity hints (e.g. `len()` misuse)
- **Structured responses** — JSON including `isValid`, `errorType`, `line`, `message`, `simpleExplanation`, `technicalExplanation`, `fixAdvice`, optional `fixedCode`, and metadata such as `validator` (`static-analysis`) / `validationMode` (`code`)
- **Product UX** — Simple vs. technical result views, diagnostics JSON, quick sample snippets, copy flows for suggested fixes
- **Safety and limits** — Caps on snippet length and line count; substring blocking for high-risk constructs; per-IP rate limiting
- **Modern stack** — Next.js App Router, React, Tailwind CSS

---

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | Next.js (App Router), React, Tailwind CSS |
| **Backend** | Next.js Route Handlers (`app/api/debug/route.ts`), TypeScript-only analysis |
| **Deployment** | Vercel or any Node.js-compatible host |

No system or container **Python runtime** is required on the server for the analysis described here.

---

## Limitations

- **Not a substitute for CPython** — Rules are approximate; dynamic behavior, imports, and edge cases may be missed or over-reported
- **Single snippet** — Not a project-wide or multi-file analyzer
- **Error-type naming** — Labels such as `SyntaxError` or `NameError` are **pedagogical**; definitive behavior still requires running code in your own environment
- **Conservative blocks** — Safety substrings can exclude some valid educational code
- **UI scope** — Some tabs (e.g. traceback-only input) may be disabled or future work depending on version

---

## Future Improvements

- Richer parsing (e.g. AST or WASM-based tooling) under the same no-execution constraints
- Optional AI-assisted explanations with clear boundaries and disclosures
- First-class workflows for pasted tracebacks or interpreter output
- Accounts, saved snippets, or sharing, if the product evolves beyond a portfolio demo
- Additional languages or notebook-style experiences

---

## Local development

```bash
git clone https://github.com/YOUR_USERNAME/YOUR_REPO
cd YOUR_REPO
npm install
npm run dev
```

Open the URL printed in the terminal (typically `http://localhost:3000`).

---

## Why this project

Demonstrates **full-stack TypeScript**, **structured API design**, **security-aware defaults** (no arbitrary code execution on shared infrastructure), and **clear technical communication**—a practical combination for GitHub reviewers and recruiters.

---

## License

MIT License
