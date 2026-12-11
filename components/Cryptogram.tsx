"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Tile from "./Tile";
import WinModal from "./WinModal";
import Keyboard from "./Keyboard";
import ThemePicker from "./ThemePicker";
import {
  isPuzzleReleased,
  localDateKey,
  msUntilLocalMidnight,
  pickRandomPuzzleNumber,
  puzzleByNumber,
  puzzleNumberForDate,
  todaysPuzzle,
  type Puzzle,
} from "@/lib/daily";
import {
  clearProgress,
  loadCurrentRandom,
  loadProgress,
  pruneStaleProgress,
  saveCurrentRandom,
  saveProgress,
  type SavedProgress,
} from "@/lib/storage";
import {
  effectiveCurrent,
  loadStreak,
  recordSolve,
  type StreakData,
} from "@/lib/streak";
import { track, trackDailyActive, trackSource } from "@/lib/metrics";
import type { Mode } from "@/lib/metrics-schema";

type Props = {
  // When provided, render that archive puzzle instead of today's daily.
  puzzleNumber?: number;
  // Random mode: read the active puzzle number from localStorage (or pick one
  // and store it on first visit). Mutually exclusive with `puzzleNumber`.
  randomMode?: boolean;
};

// Storage dateKey used for the active /random session. A constant — every
// new random pick clobbers the previous random's saved progress, by design.
const RANDOM_DATE_KEY = "random";

// The hidden field that summons the device keyboard always holds this single
// character. Android soft keyboards don't reliably report a backspace against
// an empty field, so we keep something in it and read "the value got shorter"
// as a delete. It is never visible to the player.
const NATIVE_INPUT_SENTINEL = "\u00a0";

type Token =
  | { kind: "letter"; ch: string; index: number } // ch is uppercase encrypted A-Z
  | { kind: "punct"; ch: string }
  | { kind: "space" };

function tokenize(encrypted: string): Token[] {
  const tokens: Token[] = [];
  let letterIndex = 0;
  for (const ch of encrypted) {
    const upper = ch.toUpperCase();
    if (upper >= "A" && upper <= "Z") {
      tokens.push({ kind: "letter", ch: upper, index: letterIndex++ });
    } else if (ch === " ") {
      tokens.push({ kind: "space" });
    } else {
      tokens.push({ kind: "punct", ch });
    }
  }
  return tokens;
}

function groupIntoWords(tokens: Token[]): Token[][] {
  const words: Token[][] = [];
  let current: Token[] = [];
  for (const t of tokens) {
    if (t.kind === "space") {
      if (current.length) words.push(current);
      current = [];
    } else {
      current.push(t);
    }
  }
  if (current.length) words.push(current);
  return words;
}

export default function Cryptogram({
  puzzleNumber,
  randomMode = false,
}: Props = {}) {
  const isArchive = puzzleNumber !== undefined;
  const isRandom = randomMode;
  const mode: Mode = isArchive ? "archive" : isRandom ? "random" : "daily";
  const [puzzle, setPuzzle] = useState<Puzzle | null>(null);
  const [guess, setGuess] = useState<Record<string, string>>({}); // enc -> guessed plain
  const [hints, setHints] = useState(0);
  const [selectedEnc, setSelectedEnc] = useState<string | null>(null);
  // Position of the most-recently-targeted tile (token index, sequential A-Z order).
  // Used to anchor cursor advancement so typing flows position-by-position rather
  // than jumping to the first occurrence of `selectedEnc` in the puzzle.
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [showWin, setShowWin] = useState(false);
  const [solved, setSolved] = useState(false);
  // Unix-ms of first interaction; null until the user types or hints.
  const [startedAt, setStartedAt] = useState<number | null>(null);
  // Final solve time, frozen at the moment of solve.
  const [durationMs, setDurationMs] = useState<number | null>(null);
  // Transient note shown next to the hint button (e.g. "already correct").
  const [hintNote, setHintNote] = useState<string | null>(null);
  const hintNoteTimerRef = useRef<number | null>(null);
  // Encrypted letters revealed via Hint. These slots are locked: the player
  // can't backspace, overwrite, or have them displaced by typing the same
  // letter elsewhere — once you've paid for a hint, you keep it.
  const [hintedEncs, setHintedEncs] = useState<Set<string>>(new Set());
  const [streak, setStreak] = useState<StreakData>({
    current: 0,
    longest: 0,
    lastSolvedDate: null,
  });
  // Archive lock state: "checking" until we've verified release on the client
  // (the static build can't know the user's local "today"), then "released" or "locked".
  const [archiveStatus, setArchiveStatus] = useState<
    "checking" | "released" | "locked"
  >(isArchive ? "checking" : "released");
  const winShownRef = useRef(false);
  // Whether this puzzle's "start" has already been reported (in this or an
  // earlier session), so a reload mid-solve isn't counted as a new attempt.
  const startTrackedRef = useRef(false);
  // Hidden text field whose only job is to raise the phone's own keyboard:
  // focusing it on a tile tap is what makes the OS keyboard slide up. Every
  // keystroke it receives is intercepted and routed through handleKey.
  const nativeInputRef = useRef<HTMLInputElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  // True when touch is the *primary* pointer — i.e. the device has a real
  // on-screen keyboard worth summoning instead of our painted one. A laptop
  // with a touchscreen reports `fine` and keeps the desktop behaviour.
  const [touchInput, setTouchInput] = useState(false);
  // Focus on the hidden field stands in for "the OS keyboard is up"; while it
  // is, the in-app keyboard is unmounted so the quote gets that space back.
  const [nativeKeyboardOpen, setNativeKeyboardOpen] = useState(false);
  const blurTimerRef = useRef<number | null>(null);
  // Slice of the viewport currently hidden behind the OS keyboard (iOS only —
  // Android gets the same result from `interactive-widget=resizes-content`).
  const [keyboardInset, setKeyboardInset] = useState(0);

  // Load streak on mount and prune unreachable past-daily progress entries.
  useEffect(() => {
    setStreak(loadStreak());
    pruneStaleProgress(localDateKey());
  }, []);

  // Decide once (and on change, e.g. a tablet gaining a trackpad) whether to
  // hand typing over to the device keyboard.
  useEffect(() => {
    const mq = window.matchMedia("(pointer: coarse)");
    const update = () => setTouchInput(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  // Record a solve into the streak when the daily puzzle is solved.
  // Archive puzzles (dateKey starts with "archive-") never affect the streak.
  useEffect(() => {
    if (!puzzle || isArchive || !solved) return;
    if (puzzle.dateKey !== localDateKey()) return;
    const alreadyRecorded = loadStreak().lastSolvedDate === puzzle.dateKey;
    const next = recordSolve(puzzle.dateKey);
    setStreak(next);
    if (!alreadyRecorded) track({ type: "streak", streak: next.current });
  }, [puzzle, isArchive, solved]);

  // On mount (or when puzzleNumber/randomMode changes): load the puzzle and
  // any saved progress.
  useEffect(() => {
    let p: Puzzle | null;
    if (isArchive) {
      if (!isPuzzleReleased(puzzleNumber!)) {
        setArchiveStatus("locked");
        setPuzzle(null);
        return;
      }
      setArchiveStatus("released");
      p = puzzleByNumber(puzzleNumber!);
    } else if (isRandom) {
      // Read the active random pick from localStorage; if none, pick one now
      // and persist it so refreshes stay on the same puzzle.
      let n = loadCurrentRandom();
      if (n === null) {
        n = pickRandomPuzzleNumber();
        if (n === null) return;
        saveCurrentRandom(n);
      }
      const built = puzzleByNumber(n);
      if (!built) return;
      // Override the storage key so all random progress lives under a single
      // localStorage entry that gets clobbered when the user picks again.
      p = { ...built, dateKey: RANDOM_DATE_KEY };
    } else {
      p = todaysPuzzle();
    }
    if (!p) return;
    setPuzzle(p);
    setGuess({});
    setHints(0);
    setSolved(false);
    winShownRef.current = false;
    setShowWin(false);
    setSelectedEnc(null);
    setSelectedIndex(null);
    setStartedAt(null);
    setDurationMs(null);
    setHintedEncs(new Set());
    const saved = loadProgress(p.dateKey, p.encrypted);
    if (saved) {
      setGuess(saved.guess ?? {});
      setHints(saved.hints ?? 0);
      setSolved(saved.solved ?? false);
      setStartedAt(saved.startedAt ?? null);
      setDurationMs(saved.durationMs ?? null);
      setHintedEncs(new Set(saved.hintedEncs ?? []));
      winShownRef.current = saved.solved ?? false;
    }
    startTrackedRef.current =
      !!saved && (saved.startedAt != null || saved.solved === true);
    const viewMode: Mode = isArchive ? "archive" : isRandom ? "random" : "daily";
    trackDailyActive(viewMode);
    trackSource();
    track({ type: "view", mode: viewMode });
  }, [puzzleNumber, isArchive, isRandom]);

  // Roll over to the next day's puzzle automatically at local midnight.
  // Only applies to the daily mode — archive and random puzzles are pinned.
  useEffect(() => {
    if (!puzzle || isArchive || isRandom) return;
    const t = window.setTimeout(() => {
      const next = todaysPuzzle();
      if (next.dateKey !== puzzle.dateKey) {
        setPuzzle(next);
        setGuess({});
        setHints(0);
        setSolved(false);
        winShownRef.current = false;
        setShowWin(false);
        setSelectedEnc(null);
        setSelectedIndex(null);
        setStartedAt(null);
        setDurationMs(null);
        setHintedEncs(new Set());
        const saved = loadProgress(next.dateKey, next.encrypted);
        if (saved) {
          setGuess(saved.guess);
          setHints(saved.hints);
          setSolved(saved.solved);
          setStartedAt(saved.startedAt ?? null);
          setDurationMs(saved.durationMs ?? null);
          setHintedEncs(new Set(saved.hintedEncs ?? []));
          winShownRef.current = saved.solved;
        }
        startTrackedRef.current =
          !!saved && (saved.startedAt != null || saved.solved === true);
      }
    }, msUntilLocalMidnight() + 500);
    return () => window.clearTimeout(t);
  }, [puzzle, isArchive, isRandom]);

  // Persist progress per day.
  useEffect(() => {
    if (!puzzle) return;
    const data: SavedProgress = {
      dateKey: puzzle.dateKey,
      guess,
      hints,
      solved,
      encrypted: puzzle.encrypted,
      startedAt,
      durationMs,
      hintedEncs: Array.from(hintedEncs),
    };
    saveProgress(data);
  }, [puzzle, guess, hints, solved, startedAt, durationMs, hintedEncs]);

  const encLettersInPuzzle = useMemo(() => {
    if (!puzzle) return new Set<string>();
    const set = new Set<string>();
    for (const ch of puzzle.encrypted) {
      const upper = ch.toUpperCase();
      if (upper >= "A" && upper <= "Z") set.add(upper);
    }
    return set;
  }, [puzzle]);

  // Report the first real interaction with a puzzle (typed letter or hint).
  useEffect(() => {
    if (!puzzle || startedAt === null || startTrackedRef.current) return;
    startTrackedRef.current = true;
    track({ type: "start", mode, puzzle: puzzle.number });
  }, [puzzle, startedAt, mode]);

  // Detect win.
  useEffect(() => {
    if (!puzzle) return;
    let allCorrect = encLettersInPuzzle.size > 0;
    for (const enc of encLettersInPuzzle) {
      if (guess[enc] !== puzzle.cipher[enc]) {
        allCorrect = false;
        break;
      }
    }
    if (allCorrect && !winShownRef.current) {
      setSolved(true);
      setShowWin(true);
      winShownRef.current = true;
      // Freeze final solve time. Use the function form so we don't overwrite
      // a duration already loaded from storage (in case of reload-after-solve).
      setDurationMs((prev) => {
        if (prev !== null) return prev;
        if (startedAt === null) return null;
        return Date.now() - startedAt;
      });
      track({
        type: "solve",
        mode,
        puzzle: puzzle.number,
        hints,
        durationMs: startedAt === null ? null : Date.now() - startedAt,
      });
    }
  }, [guess, encLettersInPuzzle, puzzle, startedAt, mode, hints]);

  const tokens = useMemo(() => (puzzle ? tokenize(puzzle.encrypted) : []), [puzzle]);
  const words = useMemo(() => groupIntoWords(tokens), [tokens]);

  const usedGuesses = useMemo(() => {
    const s = new Set<string>();
    for (const v of Object.values(guess)) if (v) s.add(v);
    return s;
  }, [guess]);

  const advanceSelection = useCallback(
    (direction: 1 | -1, skipEnc?: string) => {
      if (!puzzle) return;
      const letterTokens = tokens.filter((t) => t.kind === "letter") as Extract<
        Token,
        { kind: "letter" }
      >[];
      if (!letterTokens.length) return;
      // Anchor on the actual selected position, not the first occurrence of
      // selectedEnc — the same enc letter can appear in many positions.
      const startIdx = selectedIndex ?? -1;
      const first =
        startIdx === -1
          ? direction === 1
            ? 0
            : letterTokens.length - 1
          : startIdx + direction;
      // Every cell ahead of the cursor, in order. Deliberately stops at the end
      // of the quote rather than wrapping to the other side: once the leftover
      // empty cells are behind you, wrapping threw the cursor from the last
      // line back to the first, and on a phone the view has to follow it —
      // which is what made the page leap between top and bottom while typing.
      const ahead: number[] = [];
      for (let i = first; i >= 0 && i < letterTokens.length; i += direction) {
        // Skip tiles sharing the just-typed enc — `guess` here is the stale
        // pre-update value, so those tiles still look empty even though they
        // were just filled by propagation.
        if (skipEnc !== undefined && letterTokens[i].ch === skipEnc) continue;
        ahead.push(i);
      }
      // Prefer the next empty cell so typing a known word flows naturally.
      const nextEmpty = ahead.find((i) => !guess[letterTokens[i].ch]);
      // With nothing empty left ahead: after a keystroke (skipEnc is set) stay
      // put, so the player keeps correcting the cell they chose rather than
      // being marched onto an arbitrary neighbour. For deliberate navigation —
      // an arrow key, or stepping off a locked hint — still move on, otherwise
      // the cursor would have nowhere to go and typing would do nothing.
      const target = nextEmpty ?? (skipEnc === undefined ? ahead[0] : undefined);
      if (target === undefined) return;
      setSelectedEnc(letterTokens[target].ch);
      setSelectedIndex(letterTokens[target].index);
    },
    [tokens, selectedIndex, guess, puzzle]
  );

  const handleKey = useCallback(
    (key: string) => {
      if (!puzzle) return;
      if (key === "BACKSPACE") {
        if (selectedIndex === null) return;
        // Walk backward (including the current position) until we find a tile
        // with a guess that isn't hinted, clear it, and park the cursor there.
        // Hinted slots are locked, so they're skipped during the walk.
        const letterTokens = tokens.filter(
          (t): t is Extract<Token, { kind: "letter" }> => t.kind === "letter"
        );
        if (!letterTokens.length) return;
        let target: { ch: string; index: number } | null = null;
        for (let step = 0; step < letterTokens.length; step++) {
          const i =
            ((selectedIndex - step) % letterTokens.length +
              letterTokens.length) %
            letterTokens.length;
          const candidate = letterTokens[i];
          if (guess[candidate.ch] && !hintedEncs.has(candidate.ch)) {
            target = { ch: candidate.ch, index: candidate.index };
            break;
          }
        }
        if (!target) return;
        const targetCh = target.ch;
        setGuess((prev) => {
          const next = { ...prev };
          delete next[targetCh];
          return next;
        });
        setSelectedEnc(target.ch);
        setSelectedIndex(target.index);
        return;
      }
      const k = key.toUpperCase();
      if (!/^[A-Z]$/.test(k)) return;
      // Start the solve timer on the first real input (after we've established
      // a selection and we're about to commit a letter).
      setStartedAt((prev) => prev ?? Date.now());
      if (!selectedEnc) {
        // Pick the first empty position in puzzle order.
        const firstEmpty = tokens.find(
          (t): t is Extract<Token, { kind: "letter" }> =>
            t.kind === "letter" && !guess[t.ch]
        );
        if (firstEmpty) {
          setSelectedEnc(firstEmpty.ch);
          setSelectedIndex(firstEmpty.index);
        }
        return;
      }
      // Hinted slots can't be overwritten — skip past so typing keeps flowing.
      if (hintedEncs.has(selectedEnc)) {
        advanceSelection(1);
        return;
      }
      setGuess((prev) => {
        // Assigning a letter that's already used elsewhere clears the old slot,
        // except hinted slots — they're immovable, even on letter collision.
        const next: Record<string, string> = {};
        for (const [enc, val] of Object.entries(prev)) {
          if (val !== k || hintedEncs.has(enc)) next[enc] = val;
        }
        next[selectedEnc] = k;
        return next;
      });
      advanceSelection(1, selectedEnc);
    },
    [puzzle, selectedEnc, selectedIndex, guess, tokens, hintedEncs, advanceSelection]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (showWin) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Letters and backspace aimed at the hidden field are handled by its own
      // input listener below; taking them here too would apply them twice
      // (relevant on a tablet with a paired hardware keyboard).
      const fromNativeInput = e.target === nativeInputRef.current;
      if (e.key === "Backspace") {
        if (fromNativeInput) return;
        e.preventDefault();
        handleKey("BACKSPACE");
      } else if (e.key === "ArrowRight" || e.key === "Tab") {
        e.preventDefault();
        advanceSelection(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        advanceSelection(-1);
      } else if (/^[a-zA-Z]$/.test(e.key)) {
        if (fromNativeInput) return;
        e.preventDefault();
        handleKey(e.key);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleKey, advanceSelection, showWin]);

  // Put the hidden field back to just the sentinel, caret at the end, so the
  // next keystroke is measured against a known-length value.
  const resetNativeInput = useCallback(() => {
    const el = nativeInputRef.current;
    if (!el) return;
    el.value = NATIVE_INPUT_SENTINEL;
    try {
      el.setSelectionRange(
        NATIVE_INPUT_SENTINEL.length,
        NATIVE_INPUT_SENTINEL.length
      );
    } catch {
      // Some browsers reject setSelectionRange while the field is detached.
    }
  }, []);

  // Raise the device keyboard. Only on touch-primary devices — on a desktop
  // the global keydown listener above already handles typing, and stealing
  // focus there would just hide the in-app keyboard for no reason.
  const focusNativeInput = useCallback(() => {
    if (!touchInput) return;
    const el = nativeInputRef.current;
    if (!el) return;
    resetNativeInput();
    // preventScroll stops iOS from yanking the page toward the hidden field.
    el.focus({ preventScroll: true });
  }, [touchInput, resetNativeInput]);

  // Drive handleKey from the hidden field's value rather than its key events:
  // soft keyboards are unreliable there (Android reports keyCode 229 for every
  // letter and often no keydown at all for backspace).
  useEffect(() => {
    const el = nativeInputRef.current;
    if (!el) return;
    const onInput = () => {
      const value = el.value;
      if (value.length < NATIVE_INPUT_SENTINEL.length) {
        handleKey("BACKSPACE");
      } else if (value.length > NATIVE_INPUT_SENTINEL.length) {
        // Last letter only: a soft keyboard sends one character per event, and
        // a swipe-typed burst would otherwise all pile into the same tile.
        const ch = value.split(NATIVE_INPUT_SENTINEL).join("").slice(-1);
        if (/^[a-zA-Z]$/.test(ch)) handleKey(ch);
      }
      resetNativeInput();
    };
    el.addEventListener("input", onInput);
    return () => el.removeEventListener("input", onInput);
  }, [handleKey, resetNativeInput]);

  const handleNativeFocus = useCallback(() => {
    if (blurTimerRef.current !== null) {
      window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
    setNativeKeyboardOpen(true);
  }, []);

  // Tapping a different tile blurs and re-focuses the field inside one gesture.
  // Deferring the "closed" state keeps the in-app keyboard from flashing back
  // in (and shoving the quote around) between those two events.
  const handleNativeBlur = useCallback(() => {
    if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
    blurTimerRef.current = window.setTimeout(() => {
      blurTimerRef.current = null;
      setNativeKeyboardOpen(false);
    }, 200);
  }, []);

  // Dismiss the device keyboard on a solve so the win modal gets the screen.
  useEffect(() => {
    if (showWin) nativeInputRef.current?.blur();
  }, [showWin]);

  // Android leaves the field focused when the player swipes the OS keyboard
  // away, which would strand them with no keyboard at all. The layout viewport
  // growing back by a keyboard's worth is the tell (see `interactiveWidget` in
  // layout.tsx); drop focus so the in-app keyboard returns. iOS blurs the field
  // on dismiss by itself, so this never fires there.
  useEffect(() => {
    if (!nativeKeyboardOpen) return;
    let minHeight = window.innerHeight;
    const onResize = () => {
      const h = window.innerHeight;
      if (h < minHeight) {
        minHeight = h;
        return;
      }
      // A collapsing URL bar moves this by ~60px, so stay well clear of that.
      if (h - minHeight > 80) nativeInputRef.current?.blur();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [nativeKeyboardOpen]);

  // Keep the cursor reachable above the OS keyboard. Deliberately a no-op
  // whenever the active tile is already comfortably in view: re-centring on
  // every keystroke is what made typing feel jittery, and it is at its worst
  // when a letter propagates across the quote and the cursor jumps a long way.
  const ensureCursorVisible = useCallback(() => {
    if (!nativeKeyboardOpen || selectedIndex === null) return;
    const el = gridRef.current?.querySelector<HTMLElement>(
      `[data-tile-index="${selectedIndex}"]`
    );
    if (!el) return;
    const rect = el.getBoundingClientRect();
    // The strip left visible by the keyboard, in the same coordinate space as
    // getBoundingClientRect (pinch-zoom aside, offsetTop is 0).
    const vv = window.visualViewport;
    const bandTop = vv ? vv.offsetTop : 0;
    const bandHeight = vv ? vv.height : window.innerHeight;
    // Breathing room at each edge, so a tile that is only just visible still
    // counts as needing a nudge — but never more than a sixth of a short strip.
    const margin = Math.min(rect.height, bandHeight / 6);
    const inView =
      rect.top >= bandTop + margin &&
      rect.bottom <= bandTop + bandHeight - margin;
    if (inView) return;
    // Park it a third of the way down the strip, and do it instantly: a smooth
    // scroll gets cut off by the next keystroke, which is the stutter itself.
    window.scrollBy(0, Math.round(rect.top - (bandTop + bandHeight / 3)));
  }, [nativeKeyboardOpen, selectedIndex]);

  // Held in a ref so the visualViewport listener below can call the current
  // version without re-subscribing on every cursor move.
  const ensureCursorVisibleRef = useRef(ensureCursorVisible);
  useEffect(() => {
    ensureCursorVisibleRef.current = ensureCursorVisible;
  });

  useEffect(() => {
    ensureCursorVisible();
  }, [ensureCursorVisible]);

  // iOS lays the OS keyboard over the page instead of shrinking it, so measure
  // the covered strip and pad the bottom by that much. On Android the layout
  // viewport has already resized and this stays 0.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let lastInset = 0;
    const update = () => {
      const covered = window.innerHeight - vv.height;
      const next = covered > 80 ? Math.round(covered) : 0;
      // Hysteresis. A collapsing URL bar nudges these numbers by a few pixels
      // at a time, and re-padding the page on every one of those is its own
      // kind of jitter — only react to a change the size of a keyboard.
      if (Math.abs(lastInset - next) <= 24) return;
      const opened = lastInset === 0 && next > 0;
      lastInset = next;
      setKeyboardInset(next);
      // Chase the cursor only when the keyboard actually appears and takes the
      // bottom of the screen away. Doing it on every viewport change would let
      // the URL bar sliding in and out drive the scroll position. Wait a frame
      // for the new padding to land first.
      if (opened) {
        window.requestAnimationFrame(() => ensureCursorVisibleRef.current());
      }
    };
    update();
    // `resize` only fires when the keyboard or zoom changes the visible strip;
    // `scroll` fires continuously while the page moves, so it is not used here.
    vv.addEventListener("resize", update);
    return () => vv.removeEventListener("resize", update);
  }, []);

  const flashHintNote = useCallback((msg: string) => {
    setHintNote(msg);
    if (hintNoteTimerRef.current !== null) {
      window.clearTimeout(hintNoteTimerRef.current);
    }
    hintNoteTimerRef.current = window.setTimeout(() => {
      setHintNote(null);
      hintNoteTimerRef.current = null;
    }, 2500);
  }, []);

  // Clean up pending timers on unmount.
  useEffect(
    () => () => {
      if (hintNoteTimerRef.current !== null) {
        window.clearTimeout(hintNoteTimerRef.current);
        hintNoteTimerRef.current = null;
      }
      if (blurTimerRef.current !== null) {
        window.clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
    },
    []
  );

  // Reveal the correct letter for the selected tile (and every tile sharing
  // its encrypted letter). If the user has already guessed it correctly,
  // surface that and don't burn a hint. With no selection, fall back to
  // revealing a random unsolved letter.
  const handleHint = useCallback(() => {
    if (!puzzle) return;
    const revealEnc = (enc: string) => {
      const correct = puzzle.cipher[enc];
      setStartedAt((prev) => prev ?? Date.now());
      setGuess((prev) => {
        const next: Record<string, string> = {};
        for (const [e, val] of Object.entries(prev)) {
          // Same dedup rule as typing: hinted slots are immovable.
          if (val !== correct || hintedEncs.has(e)) next[e] = val;
        }
        next[enc] = correct;
        return next;
      });
      setHints((h) => h + 1);
      track({ type: "hint", mode, puzzle: puzzle.number });
      setHintedEncs((prev) => {
        const next = new Set(prev);
        next.add(enc);
        return next;
      });
    };
    if (selectedEnc !== null) {
      if (guess[selectedEnc] === puzzle.cipher[selectedEnc]) {
        flashHintNote("That letter is already correct.");
        return;
      }
      revealEnc(selectedEnc);
      return;
    }
    const unsolved: string[] = [];
    for (const enc of encLettersInPuzzle) {
      if (guess[enc] !== puzzle.cipher[enc]) unsolved.push(enc);
    }
    if (!unsolved.length) return;
    revealEnc(unsolved[Math.floor(Math.random() * unsolved.length)]);
  }, [puzzle, selectedEnc, guess, encLettersInPuzzle, hintedEncs, flashHintNote, mode]);

  const handleClear = useCallback(() => {
    if (!confirm("Clear all your guesses?")) return;
    track({ type: "clear", mode });
    // Hinted letters were paid for and stay locked — preserve them across
    // a clear. Hint counter is also preserved (we never call setHints here).
    setGuess((prev) => {
      const next: Record<string, string> = {};
      for (const [enc, val] of Object.entries(prev)) {
        if (hintedEncs.has(enc)) next[enc] = val;
      }
      return next;
    });
    setSelectedEnc(null);
    setSelectedIndex(null);
    setStartedAt(null);
    setDurationMs(null);
  }, [hintedEncs, mode]);

  // Jump to a random puzzle through the /random route. Picks any number in
  // the corpus except (a) the next year of upcoming dailies — no spoilers —
  // (b) today's daily, and (c) whatever puzzle the user is already looking at.
  // The pick is stored as the "current random"; previous random progress is
  // wiped so the new puzzle starts fresh, while archive progress is untouched.
  const handleRandom = useCallback(() => {
    const exclude = new Set<number>();
    exclude.add(puzzleNumberForDate()); // never re-skin today's daily
    if (isArchive && puzzleNumber !== undefined) exclude.add(puzzleNumber);
    if (isRandom) {
      const current = loadCurrentRandom();
      if (current !== null) exclude.add(current);
    }
    const pick = pickRandomPuzzleNumber(exclude);
    if (pick === null) return;
    track({ type: "random", mode });
    clearProgress(RANDOM_DATE_KEY);
    saveCurrentRandom(pick);
    if (window.location.pathname === "/random") {
      window.location.reload();
    } else {
      window.location.href = "/random";
    }
  }, [isArchive, isRandom, puzzleNumber, mode]);

  if (isArchive && archiveStatus === "locked") {
    return (
      <div className="mx-auto max-w-xl text-center">
        <h1 className="font-serif text-2xl sm:text-3xl tracking-tight text-[color:var(--accent)]">
          Cryptogram #{puzzleNumber}
        </h1>
        <p className="mt-4 text-[color:var(--ink-muted)]">
          This puzzle hasn&apos;t been released yet — check back on the day it&apos;s scheduled.
        </p>
        <p className="mt-6">
          <a
            href="/"
            className="underline text-[color:var(--accent)] hover:opacity-80"
          >
            ← Back to today&apos;s puzzle
          </a>
        </p>
      </div>
    );
  }

  if (!puzzle) {
    return (
      <div className="mx-auto max-w-3xl text-center text-[color:var(--ink-muted)]">
        Loading…
      </div>
    );
  }

  return (
    <div
      className="mx-auto max-w-4xl"
      // iOS draws its keyboard over the page; pad by the covered height so the
      // bottom of a long quote can still be scrolled into view.
      style={
        nativeKeyboardOpen && keyboardInset > 0
          ? { paddingBottom: keyboardInset }
          : undefined
      }
    >
      <header className="mb-6 text-center">
        <div className="flex justify-end mb-2">
          <ThemePicker />
        </div>
        <h1 className="font-serif text-3xl sm:text-4xl tracking-tight text-[color:var(--accent)]">
          Daily Cryptograms
        </h1>
        <p className="mt-1 text-sm text-[color:var(--ink-muted)]">
          {isArchive
            ? `Cryptogram #${puzzle.number}`
            : isRandom
              ? `Random puzzle #${puzzle.number}`
              : `Today's quote — ${puzzle.dateKey} · #${puzzle.number}`}
        </p>
        {!isArchive && !isRandom && (
          <p className="mt-2 text-xs text-[color:var(--ink-muted)]">
            Streak:{" "}
            <span className="font-semibold">
              {effectiveCurrent(streak, puzzle.dateKey)}
            </span>
            {streak.longest > 0 && (
              <span className="text-[color:var(--ink-soft)]">
                {" "}
                · best {streak.longest}
              </span>
            )}
          </p>
        )}
        {(isArchive || isRandom) && (
          <p className="mt-1 text-xs">
            <a
              href="/"
              className="text-[color:var(--ink-muted)] underline hover:text-[color:var(--accent)]"
            >
              ← Back to today&apos;s puzzle
            </a>
          </p>
        )}
      </header>

      <div className="mb-5 flex flex-wrap items-center justify-center gap-2 text-sm">
        <button
          type="button"
          onClick={handleHint}
          className="rounded border px-3 py-2 font-semibold
                     border-[color:var(--accent-border)]
                     bg-[color:var(--accent-bg)]
                     text-[color:var(--accent)]
                     hover:bg-[color:var(--accent-bg-hover)]"
        >
          Hint
        </button>
        <span className="text-[color:var(--ink-muted)]">
          {hintNote ?? `${hints} ${hints === 1 ? "hint" : "hints"} used`}
        </span>
        <span className="mx-2 text-[color:var(--ink-hint)]">|</span>
        <button
          type="button"
          onClick={handleClear}
          className="rounded border px-3 py-2
                     border-[color:var(--secondary-border)]
                     bg-[color:var(--secondary-bg)]
                     text-[color:var(--ink)]
                     hover:bg-[color:var(--secondary-bg-hover)]"
        >
          Clear
        </button>
        <button
          type="button"
          onClick={handleRandom}
          className="rounded border px-3 py-2
                     border-[color:var(--secondary-border)]
                     bg-[color:var(--secondary-bg)]
                     text-[color:var(--ink)]
                     hover:bg-[color:var(--secondary-bg-hover)]"
        >
          Random puzzle
        </button>
      </div>

      <div
        ref={gridRef}
        className="flex flex-wrap justify-center gap-x-[var(--word-gap)] gap-y-[var(--row-gap)]"
      >
        {words.map((word, wi) => (
          // `flex-wrap` + `max-w-full`: a word wider than the screen (the
          // corpus reaches 16 letters) breaks onto a second row of tiles
          // instead of pushing the page into horizontal scrolling.
          <div
            key={wi}
            className="flex max-w-full flex-wrap justify-center gap-[var(--tile-gap)]"
          >
            {word.map((tok, ti) => {
              if (tok.kind === "punct") {
                return (
                  <div
                    key={ti}
                    className="flex h-[var(--tile-h)] items-end pb-1 font-serif text-[length:var(--punct-font)] leading-none text-[color:var(--punct)] sm:pb-2"
                  >
                    {tok.ch}
                  </div>
                );
              }
              if (tok.kind === "letter") {
                const enc = tok.ch;
                const g = guess[enc];
                return (
                  <Tile
                    key={ti}
                    encChar={enc}
                    guess={g}
                    selected={selectedEnc === enc}
                    cursor={selectedIndex === tok.index}
                    index={tok.index}
                    onSelect={() => {
                      setSelectedEnc(enc);
                      setSelectedIndex(tok.index);
                      focusNativeInput();
                    }}
                  />
                );
              }
              return null;
            })}
          </div>
        ))}
      </div>

      {/* Sits inside the viewport (not off-page) so focusing it can't scroll
          the document, is invisible but still focusable, and carries a 16px
          font because anything smaller makes iOS zoom in on focus. */}
      <input
        ref={nativeInputRef}
        type="text"
        inputMode="text"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="characters"
        spellCheck={false}
        tabIndex={-1}
        aria-label="Type a letter for the selected tile"
        defaultValue={NATIVE_INPUT_SENTINEL}
        onFocus={handleNativeFocus}
        onBlur={handleNativeBlur}
        className="pointer-events-none fixed left-1/2 top-0 h-px w-px border-0 p-0 opacity-0"
        style={{
          fontSize: 16,
          caretColor: "transparent",
          background: "transparent",
        }}
      />

      {/* The painted keyboard steps aside while the device's own is up. */}
      {!nativeKeyboardOpen && (
        <Keyboard onKey={handleKey} usedGuesses={usedGuesses} />
      )}

      <p className="mt-6 text-center text-xs text-[color:var(--ink-soft)]">
        {touchInput ? "Tap" : "Click"} a tile, then type the letter you think
        it stands for. Same letter always maps to the same letter throughout the
        quote.
      </p>

      {showWin && (
        <WinModal
          quote={puzzle.quote}
          hints={hints}
          puzzleNumber={puzzle.number}
          durationMs={durationMs}
          streak={
            isArchive || isRandom
              ? null
              : effectiveCurrent(streak, puzzle.dateKey)
          }
          shareable={!isRandom}
          onNewRandom={isRandom ? handleRandom : undefined}
          onClose={() => setShowWin(false)}
        />
      )}
    </div>
  );
}
