"use client";

import { memo } from "react";

type Props = {
  encChar: string; // single uppercase A-Z
  guess: string | undefined; // uppercase A-Z or undefined
  // Shares its cipher letter with the tile under the cursor — highlighted so
  // you can see every place that letter appears.
  selected: boolean;
  // Is the cursor itself. Exactly one tile at a time, and the only one the
  // view scrolls to, so it gets the stronger treatment of the two.
  cursor: boolean;
  onSelect: () => void;
  index: number;
};

function TileImpl({ encChar, guess, selected, cursor, onSelect, index }: Props) {
  const showLetter = guess ?? "";

  // Intentionally no correct-vs-wrong visual differentiation on the guess
  // letter: revealing it would let players brute-force the puzzle by typing
  // every letter into a tile and watching for the color change.
  return (
    <button
      type="button"
      onClick={onSelect}
      data-tile-index={index}
      data-cursor={cursor || undefined}
      aria-current={cursor || undefined}
      aria-label={`Cipher letter ${encChar}, current guess ${showLetter || "empty"}`}
      // Size comes from --tile-*, which shrinks with the viewport so long
      // words wrap instead of pushing the page sideways. See globals.css.
      className={`relative flex h-[var(--tile-h)] w-[var(--tile-w)] flex-col
                  items-center justify-between rounded-md border-2
                  px-0.5 pb-0.5 pt-1 sm:px-1 sm:pb-1 sm:pt-2
                  font-serif transition-shadow select-none
                  bg-[color:var(--tile-face)]
                  ${
                    cursor
                      ? "border-[color:var(--tile-border-active)] shadow-md ring-2 ring-[color:var(--accent-ring)]"
                      : selected
                        ? "border-[color:var(--tile-border-active)]"
                        : "border-[color:var(--tile-border)]"
                  }`}
      style={{
        boxShadow: cursor
          ? "0 2px 0 var(--tile-shadow), 0 4px 8px rgba(0,0,0,0.18)"
          : "0 2px 0 var(--tile-edge)",
      }}
    >
      <span
        className="text-[length:var(--tile-font)] font-semibold leading-none text-[color:var(--tile-text)]"
        key={`${encChar}-${showLetter}`}
      >
        {showLetter || " "}
      </span>
      <span className="text-[length:var(--tile-label-font)] uppercase leading-none tracking-wider text-[color:var(--tile-label)]">
        {encChar}
      </span>
    </button>
  );
}

export default memo(TileImpl);
