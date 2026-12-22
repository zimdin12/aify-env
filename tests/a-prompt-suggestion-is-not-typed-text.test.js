// Claude paints a suggested next prompt in its input box after most turns. It is not typed text, so a guarded input (#74)
// may be written over it; typed text, a draft of several lines and a pasted-text marker still refuse it.
//
// THE BYTES ARE THE SHAPES CLAUDE CODE 2.1.354 DREW in a managed terminal (the marker, a no-break space, dim on, the text,
// dim off, the cursor moved back to the input's start), with invented text. They go through the real checkpoint, rules,
// observer and guard; only the PTY and the agent's turn state are stand-ins.

import assert from "node:assert/strict";
import { test } from "node:test";

import { manifestForRuntime, promptIsEmpty, screenText } from "../lib/harness-screens/screen-rules.mjs";
import { guardedInputOver, screenOf } from "./_guarded-screen.mjs";

const COLS = 60;
const SIZE = { cols: COLS, rows: 12 };
const ESC = "\u001b";
const NBSP = "\u00a0";
const BORDER = `${ESC}[38;2;136;136;136m${"─".repeat(COLS)}${ESC}[0m`;
const dim = (text) => `${ESC}[2m${text}${ESC}[22m`;
const SUGGESTION = "add the second line";
//: The input box's marker is on row 4 (counted from 1) and its input starts in column 3.
const START = [4, 3];

/** Claude's screen with `inner` in its input box, the cursor left at `at` ([row, column], from 1). */
const drawn = (inner, at) => [`${ESC}[2J${ESC}[H✻ Brewed for 4s`, "", BORDER, `❯${NBSP}${inner}`, BORDER, "  ⏵⏵ bypass permissions on"].join("\r\n")
  + `${ESC}[${at[0]};${at[1]}H`;

// name, what the box holds, where the cursor is, whether a guarded input may be written.
const CASES = [
  ["an empty box", "", START, true],
  ["a suggestion", dim(SUGGESTION), START, true],
  ["a suggestion wrapped onto a second line", `${dim("add the second line of the poem and then show me")}\r\n  ${dim("the whole of it")}`, START, true],
  ["a suggestion with wide characters", dim("俳句の二行目を書いて"), START, true],
  ["typed text", "an unfinished draft", [4, 22], false],
  ["typed text with the cursor moved to its start", "an unfinished draft", START, false],
  ["a draft of two lines", "line one\r\n  line two", [5, 11], false],
  ["a draft of two lines with the cursor at its start", "line one\r\n  line two", START, false],
  ["a pasted block's marker", "[Pasted text #1 +11 lines]", [4, 29], false],
  ["a pasted block's marker with the cursor before it", "[Pasted text #1 +11 lines]", START, false],
  // Neither fact alone is enough.
  ["dim text the cursor stands after", dim(SUGGESTION), [4, 3 + SUGGESTION.length], false],
  ["dim text the cursor stands below", dim(SUGGESTION), [6, 3], false],
  ["typed text the program completes in dim", `ad${dim("d the second line")}`, [4, 5], false],
  ["typed text with a dim completion and the cursor at its start", `ad${dim("d the second line")}`, START, false],
  ["a dim first line over a typed second one", `${dim(SUGGESTION)}\r\n  typed`, START, false],
  ["an empty first line over a dim second one", `\r\n  ${dim(SUGGESTION)}`, [5, 3], false],
];

test("THE CHECKPOINT says which characters are dim and what stands before the cursor, counted in the row's own characters", async (t) => {
  const seen = await screenOf(t, SIZE, `${ESC}[H日本${dim("語 x")}y${ESC}[1;5H`);
  assert.equal(seen.rows[0], "日本語 xy");
  assert.equal(seen.dim[0], "  ddd", "the wide characters each count once, and the plain y is not dim");
  assert.deepEqual(seen.cursor, { row: 0, at: 2 }, "column 5 is after two wide characters");
  assert.equal(seen.dim.length, seen.rows.length);
});

test("A GUARDED INPUT is written over an empty box or a suggestion, and over nothing a person typed or pasted", async (t) => {
  for (const [name, inner, at, allowed] of CASES) {
    const { sight, result, writes, ready } = await guardedInputOver(t, SIZE, drawn(inner, at));
    assert.deepEqual([sight.state, sight.rule], ["idle", "live_prompt_box"], `the control, ${name}: still Claude's prompt box, its word unchanged`);
    assert.deepEqual([result.written, writes, ready], allowed ? [true, 1, 1] : [false, 0, 0], `${name}: ${JSON.stringify(result)}`);
  }
});

test("WITHOUT BOTH FACTS a suggestion counts as typed text", async (t) => {
  const claude = manifestForRuntime("claude");
  const { rows, dim: mask, cursor } = await screenOf(t, SIZE, drawn(dim(SUGGESTION), START));
  const empty = (facts) => promptIsEmpty(claude, "live_prompt_box", { screen: screenText(rows), ...facts });
  assert.equal(empty({ dim: mask, cursor }), true, "the control: both facts, and it is a suggestion");
  assert.equal(empty({ dim: mask }), false, "no cursor");
  assert.equal(empty({ cursor }), false, "no dim cells");
  assert.equal(empty({}), false, "plain rows alone");
});
