"use client";

import { useState } from "react";

const EXAMPLES = [
  {
    label: "Missing Bracket",
    value: 'print("Hello"',
  },
  {
    label: "Indentation Error",
    value: "IndentationError",
  },
  {
    label: "Name Error",
    value: "NameError",
  },
] as const;

export default function Home() {
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleSubmit = async () => {
    if (!input.trim()) return;

    setLoading(true);
    setOutput("");

    try {
      const res = await fetch("/api/debug", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ error: input }),
      });

      const data = await res.json();

      if (data.result) {
        setOutput(data.result);
      } else {
        setOutput(data.error || "Something went wrong.");
      }
    } catch (error) {
      setOutput("Failed to connect to the server.");
    } finally {
      setLoading(false);
    }
  };

  const handleCopyResult = async () => {
    if (!output.trim()) return;
    try {
      await navigator.clipboard.writeText(output);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <main className="min-h-screen bg-black text-white px-6 py-12">
      <div className="max-w-3xl mx-auto">
        <h1 className="text-4xl font-bold mb-4">Python Debug Assistant</h1>
        <p className="text-gray-400 mb-8">
          Paste your Python error below and get a clear explanation, a fix, and
          tips to avoid it next time.
        </p>

        <div className="mb-3 flex flex-wrap gap-2">
          {EXAMPLES.map(({ label, value }) => (
            <button
              key={label}
              type="button"
              onClick={() => setInput(value)}
              disabled={loading}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-sm text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {label}
            </button>
          ))}
        </div>

        <textarea
          className="w-full h-56 p-4 rounded-lg bg-zinc-900 border border-zinc-700 text-white outline-none resize-none"
          placeholder="Paste your Python error here..."
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={loading}
        />

        <button
          onClick={handleSubmit}
          disabled={loading}
          className="mt-4 px-6 py-3 rounded-lg bg-white text-black font-semibold hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading ? "Analyzing error..." : "Fix Error"}
        </button>

        <div className="mt-8">
          <h2 className="text-2xl font-semibold mb-3">Result</h2>
          <div className="p-4 rounded-lg bg-zinc-900 border border-zinc-700 whitespace-pre-wrap text-sm leading-7">
            {output || "Your result will appear here."}
          </div>
          <button
            type="button"
            onClick={handleCopyResult}
            disabled={!output.trim()}
            className="mt-3 rounded-lg border border-zinc-600 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-100 transition hover:border-zinc-500 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {copied ? "Copied!" : "Copy Result"}
          </button>
        </div>
      </div>
    </main>
  );
}
