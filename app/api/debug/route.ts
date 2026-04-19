import { NextResponse } from "next/server";

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { error } = body;

    if (!error) {
      return NextResponse.json(
        { error: "No error input provided." },
        { status: 400 }
      );
    }

    let result = "";

    const normalizedError = error.toLowerCase();

    if (normalizedError.includes('print("hello"')) {
      result = `1. Error Explanation
You are missing a closing parenthesis at the end of the print statement.

2. Fixed Code
print("Hello")

3. Why It Happened
In Python, every opening parenthesis "(" must have a matching closing parenthesis ")".

4. How to Avoid It
Check that brackets, parentheses, and quotation marks are always closed before running your code.`;
    } else if (normalizedError.includes("indentationerror")) {
      result = `1. Error Explanation
Your code indentation is incorrect.

2. Fixed Code
if True:
    print("Hello")

3. Why It Happened
Python uses indentation to define blocks of code. If spacing is inconsistent or missing, Python raises an indentation error.

4. How to Avoid It
Use consistent indentation, usually 4 spaces, and avoid mixing tabs with spaces.`;
    } else if (normalizedError.includes("syntaxerror")) {
      result = `1. Error Explanation
There is a syntax issue in your Python code.

2. Fixed Code
Check your line carefully for missing brackets, colons, or quotation marks.

3. Why It Happened
Python could not parse the code because one part of the statement is incomplete or invalid.

4. How to Avoid It
Write code step by step and check punctuation carefully before running it.`;
    } else if (normalizedError.includes("nameerror")) {
      result = `1. Error Explanation
You are trying to use a variable or function name that Python does not recognize.

2. Fixed Code
Make sure the variable is defined before you use it.

Example:
name = "Camron"
print(name)

3. Why It Happened
Python throws a NameError when a variable has not been created yet or the spelling is wrong.

4. How to Avoid It
Double-check variable names and define them before using them.`;
    } else {
      result = `1. Error Explanation
This looks like a Python error, but the current mock version of the app only supports a few example patterns.

2. Fixed Code
Try testing with:
- print("Hello"
- IndentationError
- SyntaxError
- NameError

3. Why It Happened
The backend is currently running in mock-response mode for development.

4. How to Avoid It
Once the live AI version is connected, the app will handle a much wider range of Python errors.`;
    }

    return NextResponse.json({ result });
  } catch (err) {
    return NextResponse.json(
      { error: "Something went wrong while processing the request." },
      { status: 500 }
    );
  }
}