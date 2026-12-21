// The daemon's own copy of each PTY's screen, so a late subscriber can be handed the screen itself.
//
// WHY. The runner keeps a capped suffix of output, and a suffix cannot rebuild a positioned screen
// (`screen-baseline.mjs` says why at length). For an agent that has printed more than the cap, a new
// console could only wait for a RIS that Claude never sends. This keeps a headless emulator per PTY,
// fed every chunk and every resize in order, and serializes it for a subscriber that joins: a screen
// that is sound by construction, followed by exactly the live bytes after it.
//
// THE HARD PART IS THE POSITION. xterm's `write` parses later, in timer slices, so at the moment a
// subscriber joins the emulator is some bytes behind the stream. A snapshot taken then describes a
// screen from the past, and the live bytes after it would repeat what it already shows. So every
// operation -- a chunk, a resize, a snapshot -- goes through the same write queue, and xterm calls a
// write's callback synchronously right after that chunk is parsed and before the next one starts
// (WriteBuffer._innerWrite in 5.5.0). A snapshot taken inside its callback is the screen after exactly
// the operations queued before it, and the caller learns that position as `at` and `resizes`.
//
// AND IT MUST BE A CLEAN BOUNDARY. A PTY read can end in the middle of an escape sequence. The
// daemon's parser carries that state into the next chunk; a fresh subscriber's parser does not, and
// would print the rest of the sequence as text. So a snapshot is only taken where the parser is in
// its ground state with no half surrogate pending, and otherwise waits for the next chunk boundary.
// Those two facts are private fields of the pinned 5.5.0 package; if they are not where expected the
// checkpoint declines every snapshot and subscribers get today's replay.
//
// NOT CARRIED by the serializer, and so not reconstructed for a late subscriber: scroll margins
// (DECSTBM), a saved cursor (DECSC), cursor visibility and character sets. Replaying the bytes after a
// snapshot through a screen missing one of those draws a different screen -- measured for margins and
// the line-drawing set. So the two that apps set and then RESET, margins and the active charset, make a
// boundary unclean exactly like a half-parsed sequence: the snapshot waits for them to be put back,
// and gives the replay after the bounded wait. A saved cursor and custom tab stops are NOT declined:
// neither is ever reset, so declining on them would disable checkpoints for the life of the process.
//
// AND A SCREEN SIZE THE DAEMON WILL NOT HOLD. The runner accepts resizes up to 10,000 x 10,000, and an
// emulator that size cost 1.16 GB and a 3.2 s synchronous stall for one snapshot, measured -- every
// agent's output held meanwhile. Past `MAX_CHECKPOINT_CELLS` the checkpoint lets go, for good, and
// subscribers get the replay they had before this file existed.
//
// OPTIONAL, all three packages. With any one missing `loadCheckpointFactory` resolves null and the
// runner behaves exactly as it did before this file existed.

import { loadEmulator, ScreenEmulator } from "./screen-emulator.mjs";

const SERIALIZE_PACKAGE = "@xterm/addon-serialize";

//: How long a snapshot may wait for a clean boundary. A process that stops mid-sequence and goes
//: quiet would otherwise hold a subscriber with no meta and no bytes; after this it gets the replay.
const BOUNDARY_WAIT_MS = 1000;

//: The largest screen a checkpoint holds: 1000 x 250, far past any real console, a few megabytes.
export const MAX_CHECKPOINT_CELLS = 250_000;
const fits = (cols, rows) => cols * rows <= MAX_CHECKPOINT_CELLS;

const ESC = String.fromCharCode(27);
const ENTER_ALTERNATE = `${ESC}[?1049h`;
const CLEAR = `${ESC}[0m${ESC}[H${ESC}[2J`;

/**
 * A serialized screen that paints over whatever the receiving terminal already shows.
 *
 * THE SERIALIZER ASSUMES A BLANK TERMINAL. It skips blank rows and row tails, positions relatively,
 * and enters the alternate screen with `?1049h`, which clears nothing on a terminal already there.
 * A viewer that was not blank -- a reconnect, a second attach in the same herdr pane -- kept every
 * cell the snapshot did not write, and an agent that redraws only what it changed never wrote them
 * again. Measured 2026-09-29 over a screen of X: 323 stale cells survived claude's snapshot and 4,281
 * a hermes one; herdr's own grid showed the claude pane's stale `wo` at column 0.
 *
 * So both screens are cleared: the main one before the snapshot, the alternate one as it is entered.
 * The second is for terminals that do not clear on entering: xterm does, so the test cannot watch
 * it fail, and whether herdr does is not measured. It costs one sequence.
 */
export function selfClearing(serialized) {
  const body = String(serialized).replace(ENTER_ALTERNATE, `${ENTER_ALTERNATE}${CLEAR}`);
  return `${ESC}[?1049l${CLEAR}${body}`;
}

/** `d` under each character of an xterm line drawn dim, a space under any other, aligned with its translateToString. */
function dimMask(line) {
  let mask = "";
  let cell;
  for (let x = 0; x < line.length; x += Math.max(1, cell.getWidth())) {
    cell = line.getCell(x, cell);
    mask += (cell.isDim() ? "d" : " ").repeat(cell.getChars().length || 1);
  }
  return mask.trimEnd();
}

let loading = null;

/**
 * A function building one checkpoint per PTY, or null when any of the three packages is absent.
 *
 * UNICODE 11 IS REQUIRED HERE, where the pane only prefers it. A checkpoint is presented as the
 * truth; built with the wrong character widths it would put every cell after an emoji one column off
 * and still claim to be sound.
 */
export function loadCheckpointFactory() {
  loading ??= (async () => {
    const emulator = await loadEmulator();
    if (!emulator?.Unicode11Addon) return null;
    let SerializeAddon;
    try {
      const addon = await import(SERIALIZE_PACKAGE);
      SerializeAddon = addon?.default?.SerializeAddon ?? addon?.SerializeAddon;
    } catch {
      return null;
    }
    if (typeof SerializeAddon !== "function") return null;
    return (geometry) => (fits(geometry.cols, geometry.rows) ? new ScreenCheckpoint({ ...emulator, SerializeAddon }, geometry) : null);
  })();
  return loading;
}

class ScreenCheckpoint {
  #serializer;
  #fed = 0;
  #parsed = 0;
  #resizes = 0;
  //: Snapshots queued or waiting for a boundary, so disposal can answer every one of them.
  #open = new Set();
  #waiting = [];
  //: The last OSC 0/2 title and OSC 9 payload, taken by the emulator as it parses, so they are in
  //: step with the rows. Sanitised as Herdr does (control characters dropped, 256 characters kept).
  #title = "";
  #progress = "";

  constructor({ Terminal, Unicode11Addon, SerializeAddon }, { cols, rows }) {
    //: The same emulator the pane uses, so widths and cell reading agree by construction.
    //: Scrollback 0: this exists to answer what is on screen now.
    this.screen = new ScreenEmulator({ Terminal, Unicode11Addon }, { cols, rows });
    this.#serializer = new SerializeAddon();
    this.screen.term.loadAddon(this.#serializer);
    const core = this.screen.term._core;
    const handler = core?._inputHandler;
    this.usable = typeof handler?._parser?.currentState === "number"
      && typeof handler?._stringDecoder?._interim === "number"
      && typeof core?.buffer?.scrollTop === "number"
      && typeof core?.buffer?.scrollBottom === "number"
      && typeof core?._charsetService?.glevel === "number";
    const clean = (text) => [...String(text ?? "")].filter((ch) => !/\p{Cc}/u.test(ch)).slice(0, 256).join("");
    this.screen.term.onTitleChange((text) => { this.#title = clean(text); });
    this.screen.term.parser.registerOscHandler(9, (data) => { this.#progress = clean(data); return false; });
  }

  /**
   * The screen as it stands after everything queued so far: one string per viewport row (trailing
   * blanks trimmed, a wide character's spacer skipped), with the latest title and progress. Null once
   * disposed. Plain text for a reader deciding what the screen SAYS; `snapshot` is for redrawing it.
   *
   * Two facts plain rows lose, both counted in the row's own characters so a wide character cannot shift them: `dim`
   * holds, per row, `d` under each character drawn dim and a space under any other; `cursor` is the viewport row the
   * cursor is on and how many characters stand before it there.
   *
   * @returns {Promise<{rows: string[], dim: string[], cursor: {row: number, at: number}, title: string, progress: string}|null>}
   */
  text() {
    if (this.screen.disposed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      this.#open.add(waiter);
      this.#enqueue("", () => {
        const { buffer, rows } = this.screen.term;
        const active = buffer.active;
        const lines = [];
        const dim = [];
        for (let row = 0; row < rows; row += 1) {
          const line = active.getLine(active.baseY + row);
          lines.push(line?.translateToString(true) ?? "");
          dim.push(line ? dimMask(line) : "");
        }
        const before = active.getLine(active.baseY + active.cursorY)?.translateToString(false, 0, active.cursorX) ?? "";
        this.#settle(waiter, { rows: lines, dim, cursor: { row: active.cursorY, at: before.length },
          title: this.#title, progress: this.#progress });
      });
    });
  }

  /** Bytes fed but not yet parsed. */
  get lag() {
    return this.#fed - this.#parsed;
  }

  /** Feed one chunk, in order with everything else. */
  feed(text) {
    if (this.screen.disposed || !text) return;
    this.#fed += text.length;
    this.#enqueue(text, () => {
      this.#parsed += text.length;
      this.#retry();
    });
  }

  /** Resize in order with the bytes. `term.resize` is immediate and `write` is not, so it queues. */
  resize(cols, rows) {
    if (this.screen.disposed) return;
    if (!fits(cols, rows)) {
      this.dispose();
      return;
    }
    this.#enqueue("", () => {
      this.screen.resize({ cols, rows });
      this.#resizes += 1;
    });
  }

  /**
   * The screen after every operation queued so far, or null when one cannot be given.
   *
   * @returns {Promise<{data: string, cols: number, rows: number, at: number, resizes: number}|null>}
   *   `at` counts the characters fed before it and `resizes` the resizes applied before it, so a
   *   caller can tell exactly which live events the snapshot already includes.
   */
  snapshot() {
    if (this.screen.disposed || !this.usable) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      this.#open.add(waiter);
      this.#enqueue("", () => {
        if (this.#take(waiter)) return;
        waiter.timer = setTimeout(() => this.#settle(waiter, null), BOUNDARY_WAIT_MS);
        waiter.timer.unref?.();
        this.#waiting.push(waiter);
      });
    });
  }

  /** Let go. Every snapshot still waiting is answered with null. */
  dispose() {
    for (const waiter of this.#open) this.#settle(waiter, null);
    this.#waiting = [];
    this.screen.dispose();
  }

  #enqueue(text, then) {
    try {
      this.screen.term.write(text, () => {
        if (!this.screen.disposed) then();
      });
    } catch {
      // xterm refuses writes past 50 MB of unparsed data. A checkpoint that fell that far behind
      // cannot be trusted to catch up, so it stops being one.
      this.dispose();
    }
  }

  #atBoundary() {
    const core = this.screen.term._core;
    const handler = core._inputHandler;
    const { scrollTop, scrollBottom } = core.buffer;
    const charsets = core._charsetService;
    return handler._parser.currentState === 0 && handler._stringDecoder._interim === 0
      && scrollTop === 0 && scrollBottom === this.screen.term.rows - 1
      && charsets.charset === undefined && charsets.glevel === 0;
  }

  /** Take the snapshot now if this is a clean boundary. Runs only inside a write callback. */
  #take(waiter) {
    if (!this.#atBoundary()) return false;
    let data;
    try {
      data = selfClearing(this.#serializer.serialize({ scrollback: 0 }));
    } catch {
      data = null;
    }
    const { cols, rows } = this.screen.term;
    this.#settle(waiter, data === null ? null : { data, cols, rows, at: this.#parsed, resizes: this.#resizes });
    return true;
  }

  #retry() {
    if (!this.#waiting.length) return;
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const waiter of waiting) {
      if (!this.#open.has(waiter)) continue;
      if (!this.#take(waiter)) this.#waiting.push(waiter);
    }
  }

  #settle(waiter, value) {
    if (!this.#open.delete(waiter)) return;
    clearTimeout(waiter.timer);
    waiter.resolve(value);
  }
}
