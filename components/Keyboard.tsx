"use client";

const ROWS = ["QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"];

type Props = {
  onKey: (k: string) => void;
  // letters that have already been used as a guess somewhere
  usedGuesses: Set<string>;
};

// Fallback keyboard for pointer devices, and for touch devices whenever the
// native on-screen keyboard isn't up. Key sizing is fluid (--key-*) so all ten
// keys of the top row fit across the narrowest phones without overflowing.
export default function Keyboard({ onKey, usedGuesses }: Props) {
  return (
    <div className="mx-auto mt-6 flex w-full max-w-2xl flex-col items-center gap-[var(--key-gap)]">
      {ROWS.map((row, ri) => (
        <div key={ri} className="flex gap-[var(--key-gap)]">
          {row.split("").map((k) => {
            const used = usedGuesses.has(k);
            return (
              <button
                key={k}
                type="button"
                onClick={() => onKey(k)}
                className={`h-[var(--key-h)] w-[var(--key-w)] rounded border text-sm font-semibold
                            border-[color:var(--key-border)]
                            ${
                              used
                                ? "bg-[color:var(--key-used-bg)] text-[color:var(--key-used-text)]"
                                : "bg-[color:var(--key-bg)] text-[color:var(--ink)] hover:bg-[color:var(--key-bg-hover)]"
                            }`}
              >
                {k}
              </button>
            );
          })}
          {ri === 2 && (
            <button
              type="button"
              onClick={() => onKey("BACKSPACE")}
              aria-label="Backspace"
              className="h-[var(--key-h)] rounded border px-2 text-xs font-semibold sm:px-3
                         border-[color:var(--key-border)]
                         bg-[color:var(--key-bg)]
                         text-[color:var(--ink)]
                         hover:bg-[color:var(--key-bg-hover)]"
            >
              ⌫
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
