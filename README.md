# Python Debug Assistant

A web-based tool that validates and debugs Python code using a real execution backend. It detects syntax and runtime errors, extracts structured error details, and provides fix suggestions with confidence-aware guidance.

Live Demo: [Add your Vercel link here]

---

## Overview

The Python Debug Assistant allows users to paste Python code and receive:

* Real validation using a Python interpreter (not simulated)
* Structured error detection (Syntax, Indentation, Name, Type, Runtime)
* Clear explanations of what went wrong
* Suggested fixes with confidence indicators
* Separation between fix advice and validated fixed code

This ensures users can trust the output rather than relying on guess-based suggestions.

---

## Features

* Real Python execution via backend API
* Detects:

  * Syntax Errors
  * Indentation Errors
  * Name Errors
  * Type Errors
  * Infinite loops (timeout protection)
* Line-level error detection
* Fix suggestions with confidence levels
* Simple and Technical explanation modes
* Warning system for uncertain fixes
* Quick test buttons for common error scenarios
* Fully deployed web application

---

## How It Works

1. User inputs Python code in the frontend (Next.js)
2. Code is sent to a backend API
3. Backend runs the code safely in a controlled Python process
4. Errors are captured and parsed into structured output
5. The UI displays:

   * Error type
   * Line number
   * Explanation
   * Suggested fix or advice
   * Confidence level

---

## Tech Stack

Frontend:

* Next.js
* React
* Tailwind CSS

Backend:

* Python (subprocess execution)
* API route handling (Node.js / Next.js API)

Deployment:

* Vercel

---

## Example Errors Detected

* SyntaxError (missing brackets)
* IndentationError (incorrect spacing)
* NameError (undefined variables)
* TypeError (incorrect arguments)
* TimeoutError (infinite loops)

---

## Current Limitations

* Does not yet support full traceback visualization
* Fix suggestions are rule-based (AI enhancement planned)
* Limited handling of complex multi-file scripts

---

## Future Improvements

* AI-powered explanations and smarter fixes
* Full traceback mode
* Code history or session tracking
* Multi-language support (JavaScript, Java)
* Authentication and saved sessions

---

## Local Setup

git clone https://github.com/YOUR_USERNAME/YOUR_REPO
cd YOUR_REPO
npm install
npm run dev

---

## Why This Project Matters

Most beginner debugging tools rely on static analysis or AI guesses. This project ensures real correctness by executing code and validating errors directly, making it more reliable and practical for learning and development.

---

## License

MIT License
