// Claude's input box is found by its own two borders, whatever a status line under it or a draft in it draws (#66).
//
// The bugs: a status line that printed a row of `─` hid the box, so a deferred compaction never ran; and one that printed
// `❯` between two such rows was taken for the box, so a `/compact` could be typed into a person's draft.
//
// THE SCREENS ARE CLAUDE CODE 2.1.354'S OWN, from a real console with a status line made for this. The fixture says what
// was left out of them.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { guardedInputOver } from "./_guarded-screen.mjs";

const { screens } = JSON.parse(readFileSync(new URL("./fixtures/claude-2.1.354-status-line-rules.json", import.meta.url), "utf8"));
const ESC = "\u001b";

for (const [name, { cols, rows, bytes }] of Object.entries(screens)) {
  const holdsDraft = name.includes("a draft");
  test(`${name}: the box is found, and a guarded input is ${holdsDraft ? "refused" : "written"}`, async (t) => {
    const { sight, result, writes, ready } = await guardedInputOver(t, { cols, rows }, bytes);
    assert.deepEqual([sight.state, sight.rule], ["idle", "live_prompt_box"]);
    assert.deepEqual([result.written, writes, ready], holdsDraft ? [false, 0, 0] : [true, 1, 1], JSON.stringify(result));
  });
}

// An idle title stays over any rows, so it is no proof of a box.
const TITLE = `${ESC}]0;✳ ready\u0007`;
const RULE = "─".repeat(40);
const BOX = [RULE, "❯\u00a0", RULE, "  ⏵⏵ bypass permissions on"];
const shown = (rows) => `${ESC}[2J${ESC}[H${TITLE}${rows.join("\r\n")}${ESC}[2;3H`;

test("a draft that starts with an empty line and a row of `─` is not an empty box", async (t) => {
  const { sight, result, writes } = await guardedInputOver(t, { cols: 40, rows: 8 },
    shown([...BOX.slice(0, 2), "  ─────", "  typed", ...BOX.slice(2)]));
  assert.equal(sight.rule, "live_prompt_box");
  assert.deepEqual([result.written, writes], [false, 0], JSON.stringify(result));
});

test("WHERE THE BOX IS NOT FOUND nothing is written, though the title says idle", async (t) => {
  const over = (rows) => guardedInputOver(t, { cols: 40, rows: 8 }, shown(rows));
  assert.deepEqual([(await over(BOX)).sight.rule, (await over(BOX)).writes], ["live_prompt_box", 1], "the control: the whole box");
  for (const [name, rows] of [
    ["its top border is gone", ["", ...BOX.slice(1)]],
    ["its bottom border is gone", [...BOX.slice(0, 2), "", BOX[3]]],
    ["both borders are indented", BOX.map((row) => (row === RULE ? `  ${RULE.slice(2)}` : row))],
  ]) {
    const { sight, result, writes, ready } = await over(rows);
    assert.equal(sight.rule, "osc_title_idle", `${name}: no box is claimed`);
    assert.deepEqual([result.written, writes, ready], [false, 0, 0], `${name}: ${JSON.stringify(result)}`);
  }
});
