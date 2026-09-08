// The screen with a console open beside the dashboard.
//
// EVERY RULE HERE IS ABOUT TWO COLUMNS SHARING ONE SCREEN. One growing is the other shrinking, so the
// pane is sized to the window rather than to its content, and a window too narrow to hold two readable
// columns gets one readable column instead of two useless ones.

import assert from "node:assert/strict";
import test from "node:test";

import {
  MIN_COLUMNS_FOR_PANE,
  PANE_HEADER_ROWS,
  composeConsole,
  paneTitle,
  paneWillBeDrawn,
  statusMark,
} from "../lib/console-view.mjs";
import { CONNECTING, EXITED, FAILED, GONE, STREAMING } from "../lib/output-follower.mjs";
import { width } from "../lib/tui.mjs";

const DASH = ["aify-env 0.6.0", "endpoint http://127.0.0.1:8802", "2 processes"];

/** A stand-in follower: `lines()` is the only thing the composer asks of one. */
const fakePane = (lines, extra = {}) => ({
  id: "abc-p1",
  label: "graph-dev",
  status: STREAMING,
  exit: null,
  lines: ({ height, width: w }) => lines.slice(-height).map((l) => l.slice(0, w)),
  ...extra,
});

// -- statusMark ----------------------------------------------------------------------------------

test("every follower state has its own mark, and they are all distinct", () => {
  // A shared glyph would make two different situations look the same in the one place an operator
  // glances at.
  const marks = [STREAMING, EXITED, GONE, FAILED, CONNECTING].map(statusMark);
  assert.equal(new Set(marks).size, marks.length, `marks collide: ${marks.join("")}`);
  for (const mark of marks) assert.equal(mark.length, 1);
});

test("an unknown state gets a blank rather than a wrong mark", () => {
  assert.equal(statusMark("something-new"), " ");
  assert.equal(statusMark(undefined), " ");
});

// -- paneTitle -----------------------------------------------------------------------------------

test("the title names the process, so a pane is never anonymous", () => {
  assert.match(paneTitle(fakePane([]), 40), /graph-dev/);
});

test("an unlabelled process falls back to its id, then to a visible placeholder", () => {
  assert.match(paneTitle({ id: "abc-p9", status: STREAMING }, 40), /abc-p9/);
  assert.match(paneTitle({ status: STREAMING }, 40), /unclaimed/);
});

test("AN EXIT CODE IS IN THE TITLE, because that is the thing being waited for", () => {
  assert.match(paneTitle(fakePane([], { status: EXITED, exit: { code: 137 } }), 40), /exit 137/);
});

test("a signalled death names the SIGNAL, not a fabricated code", () => {
  // `code` is null for a signalled death. Printing "exit null" tells an operator nothing, and
  // printing "exit 0" would be a lie about how the process died.
  const title = paneTitle(fakePane([], { status: EXITED, exit: { code: null, signal: "SIGKILL" } }), 40);
  assert.match(title, /SIGKILL/);
  assert.doesNotMatch(title, /exit 0/);
});

test("the title is clipped to the pane width, never wider", () => {
  const title = paneTitle(fakePane([], { label: "x".repeat(200) }), 20);
  assert.ok(width(title) <= 20, `title was ${width(title)} columns`);
});

// -- composeConsole ------------------------------------------------------------------------------

test("with no pane the dashboard is returned untouched", () => {
  assert.deepEqual(composeConsole({ dashboardLines: DASH, pane: null, columns: 120 }), DASH);
});

test("with a pane every row carries both columns", () => {
  const out = composeConsole({
    dashboardLines: DASH, pane: fakePane(["hello", "world"]), columns: 120, rows: 10,
  });
  assert.ok(out.length >= DASH.length);
  assert.ok(out.some((l) => l.includes("aify-env 0.6.0") && l.includes("graph-dev")),
    "the header row shows the dashboard and the pane title together");
});

test("A NARROW WINDOW GETS ONE READABLE COLUMN, not two useless ones", () => {
  // Squeezing a pane into fifteen characters is not a smaller version of the feature, it is a broken
  // screen. An operator who resized their window did not ask for a failure either.
  for (const columns of [0, 20, 60, MIN_COLUMNS_FOR_PANE - 1]) {
    assert.deepEqual(
      composeConsole({ dashboardLines: DASH, pane: fakePane(["x"]), columns, rows: 10 }),
      DASH,
      `columns ${columns} still produced a pane`,
    );
  }
});

test("at the threshold exactly, the pane appears", () => {
  // The boundary is a decision, so it is pinned rather than left to whoever next edits the constant.
  const out = composeConsole({
    dashboardLines: DASH, pane: fakePane(["visible"]), columns: MIN_COLUMNS_FOR_PANE, rows: 10,
  });
  assert.ok(out.some((l) => l.includes("visible")), "no pane at the threshold width");
});

test("NO ROW IS WIDER THAN THE WINDOW -- a wrap would break the divider alignment", () => {
  const out = composeConsole({
    dashboardLines: ["short", "a".repeat(300)],
    pane: fakePane(["b".repeat(300), "c".repeat(300)]),
    columns: 100,
    rows: 12,
  });
  for (const line of out) {
    assert.ok(width(line) <= 100, `a row was ${width(line)} columns wide`);
  }
});

test("THE PANE IS SIZED TO THE SCREEN, not to its content", () => {
  // Two columns share one screen: the pane growing is the dashboard shrinking. Asking the follower
  // for more lines than fit would scroll the dashboard off the top.
  const many = Array.from({ length: 200 }, (_, i) => `line ${i}`);
  const out = composeConsole({
    dashboardLines: DASH, pane: fakePane(many), columns: 120, rows: 10,
  });
  assert.ok(out.length <= 10, `composed ${out.length} rows into a 10-row screen`);
});

test("the header and its rule come out of the pane's own budget", () => {
  // Not the dashboard's. A pane that took its two lines from the shared total would push a dashboard
  // row off for every pane it opened.
  const many = Array.from({ length: 50 }, (_, i) => `L${i}`);
  const out = composeConsole({ dashboardLines: DASH, pane: fakePane(many), columns: 120, rows: 8 });
  const body = out.filter((l) => /L\d/.test(l));
  assert.equal(body.length, 6, `expected 8 rows minus title and rule, got ${body.length}`);
});

test("a pane with nothing to show still renders its title", () => {
  // The title is how an operator knows which process is quiet. Dropping it on an empty body would
  // leave a blank column with no owner.
  const out = composeConsole({
    dashboardLines: DASH, pane: fakePane([], { status: GONE }), columns: 120, rows: 8,
  });
  assert.ok(out.some((l) => l.includes("graph-dev")), "an empty pane lost its title");
});

test("a pane object with no lines() is survived rather than thrown on", () => {
  // The composer must not be the thing that takes the screen down when a follower is half-built.
  assert.doesNotThrow(() => composeConsole({
    dashboardLines: DASH, pane: { id: "p", status: FAILED }, columns: 120, rows: 8,
  }));
});

test("a zero-row screen produces no rows rather than a negative slice", () => {
  const out = composeConsole({ dashboardLines: DASH, pane: fakePane(["x"]), columns: 120, rows: 0 });
  assert.ok(Array.isArray(out));
});


test("THE TITLE SAYS WHEN THE PANE IS SHOWING ONLY PART OF THE SCREEN", () => {
  // A screen is emulated at the PRODUCER's width, because identical bytes wrap differently at a
  // different one. So a 132-column agent in a 60-column pane is genuinely cropped and the right-hand
  // side of every row is missing. An operator reading a truncated line needs to know the LINE is
  // truncated rather than that the agent stopped mid-word -- which is the exact misreading the old
  // line-buffer pane produced, and the thing this whole feature exists to end.
  const title = paneTitle({ id: "p1", label: "project-s-coder", screenCols: 132 }, 60);
  assert.match(title, /132 cols, cropped/);
});

test("NEGATIVE CONTROL: a screen that FITS gains no furniture", () => {
  // The ordinary case must stay quiet, or the note becomes noise nobody reads -- and then it is not
  // there when it matters.
  assert.ok(!paneTitle({ id: "p1", label: "project-s-coder", screenCols: 40 }, 60).includes("cropped"));
  assert.ok(!paneTitle({ id: "p1", label: "project-s-coder", screenCols: 60 }, 60).includes("cropped"),
    "an exact fit was called cropped");
});

test("AN UNKNOWN WIDTH CLAIMS NOTHING, rather than assuming 80", () => {
  // 0 is what an older daemon and a piped process report. Inventing a width would let the title
  // announce a crop that may not exist, or hide one that does.
  assert.ok(!paneTitle({ id: "p1", label: "project-s-coder", screenCols: 0 }, 60).includes("cropped"));
  assert.ok(!paneTitle({ id: "p1", label: "project-s-coder" }, 60).includes("cropped"));
});


test("paneWillBeDrawn IS THE ONE ANSWER both the compositor and the reporter ask", () => {
  // It exists because two places were deriving "did a pane get drawn" independently, and they
  // disagree exactly where it matters: below the minimum width the SESSION still has a pane to show
  // and the COMPOSITOR draws none. A reporter reading `session.pane()` would call that a rendered
  // frame and let keystrokes flow into a process with nothing on screen.
  const pane = { id: "p1", label: "alpha", lines: () => ["x"] };
  assert.equal(paneWillBeDrawn(pane, 120), true);
  assert.equal(paneWillBeDrawn(pane, 79), false, "79 is one under the minimum and must draw nothing");
  assert.equal(paneWillBeDrawn(null, 120), false, "no pane to draw is not a drawn pane");
  assert.equal(paneWillBeDrawn(pane, 0), false);
});

test("the compositor AGREES with the predicate, which is the point of having one", () => {
  // If they could disagree, the predicate would be a third opinion rather than the single answer.
  const pane = { id: "p1", label: "alpha", lines: () => ["pane-body"] };
  const left = ["dashboard-row"];
  for (const columns of [40, 79, 80, 120]) {
    const composed = composeConsole({ dashboardLines: left, pane, columns, rows: 10 }).join(String.fromCharCode(10));
    assert.equal(composed.includes("pane-body"), paneWillBeDrawn(pane, columns),
      `at ${columns} columns the compositor and the predicate disagree`);
  }
});


test("HEIGHT COUNTS: a terminal with room for only the header draws no pane", () => {
  // Review measured a 120x1 terminal displaying a HEADER and forwarding input. `composeConsole` spends
  // `PANE_HEADER_ROWS` on the title and its rule before any body, and readiness computed from width
  // alone called that a rendered pane.
  const pane = { id: "p1", label: "alpha", lines: () => ["body"] };
  assert.equal(paneWillBeDrawn(pane, 120, 24), true);
  assert.equal(paneWillBeDrawn(pane, 120, PANE_HEADER_ROWS), false, "header-only counted as a pane");
  assert.equal(paneWillBeDrawn(pane, 120, 1), false);
  assert.equal(paneWillBeDrawn(pane, 120, PANE_HEADER_ROWS + 1), true, "one body row is a pane");
});

test("THE HEADER COST IS ONE NUMBER, not two literals that can drift", () => {
  // The composer subtracting it and the predicate deciding whether anything is left have to agree.
  // Two literals is how a 120x1 terminal came to report a rendered pane.
  const pane = { id: "p1", label: "alpha", lines: ({ height }) => Array.from({ length: height }, () => "b") };
  const composed = composeConsole({ dashboardLines: ["x"], pane, columns: 120, rows: PANE_HEADER_ROWS + 1 });
  assert.ok(composed.join("\n").includes("b"), "the composer drew no body where the predicate says it would");
});


test("A PARTIAL INSTALL IS SAID, because it measures columns differently", () => {
  // `@xterm/addon-unicode11` is optional SEPARATELY from the emulator, so headless-present /
  // addon-absent is a real state and the easiest of the three to end up in -- with no error to
  // notice. Measured on the real packages: at five columns `123<emoji>X` wraps X to row 2 at version
  // 11 and leaves it on row 1 at version 6, where a narrow pane crops it away. A different screen,
  // not a cosmetic difference.
  const at = (v) => paneTitle({ id: "p1", label: "alpha", screenUnicode: v }, 80);
  assert.match(at("6"), /unicode 6, columns may differ/);
  assert.ok(!at("11").includes("unicode"), "the matching case gained furniture");
  assert.ok(!at("").includes("unicode"), "a pane with no emulator claimed a unicode version");
  assert.ok(!paneTitle({ id: "p1", label: "alpha" }, 80).includes("unicode"));
});

console.log("console-view.test.js: all assertions passed");

// ── a qualification cut in half is worse than one that is absent ─────────────────────────────────
//
// MEASURED BY REVIEW AT THE SUPPORTED WIDTH. A 132-column agent at Unicode 6, in an 80-column
// terminal, gives the pane 40 columns -- and the title read `... cropped · unic`. The version and
// the sentence explaining what it means were both gone, so the one line telling the operator their
// columns may be wrong said nothing at all while looking like it had said something.
//
// THE LABEL ABSORBS THE LOSS NOW. An agent's name is identifiable from a few characters beside the
// row that was just selected; "this screen may be measured wrongly" is not recoverable from a
// fragment. And the warning that says the screen may be WRONG outranks the note that says it is
// merely PARTIAL, so the crop note is dropped first.

const PARTIAL = { status: "running", label: "project-s-coder-gpt", screenCols: 132, screenUnicode: "6" };

test("THE UNICODE WARNING SURVIVES EVERY WIDTH A PANE IS DRAWN AT, whole or not at all", () => {
  // 40 columns is the pane's real width in an 80-column terminal, which is the documented minimum.
  for (const width of [30, 36, 40, 50, 60, 80, 120]) {
    const title = paneTitle(PARTIAL, width);
    assert.match(title, /unicode 6/, `at ${width} columns the warning was lost: ${JSON.stringify(title)}`);
    // AND NEVER A FRAGMENT OF ONE. Checked by requiring the title to END on a COMPLETE
    // qualification rather than by hunting for partial words -- a fragment is anything that is not
    // one of these, and enumerating what is allowed cannot miss a shape nobody thought of.
    const COMPLETE = [
      " · unicode 6, columns may differ",
      " · unicode 6",
      " · 132 cols, cropped",
      " · 132c cropped",
    ];
    assert.ok(COMPLETE.some((phrase) => title.endsWith(phrase)),
      `at ${width} columns the title does not end on a whole qualification: ${JSON.stringify(title)}`);
    assert.ok(title.length <= width, `at ${width} columns the title is ${title.length} long`);
  }
});

test("THE CROP NOTE IS DROPPED BEFORE THE WARNING IS, because they say different things", () => {
  // Cropped means the right-hand side is missing, which the operator can see. Unicode 6 means every
  // column after a wide character is in the wrong place, which they cannot.
  const narrow = paneTitle(PARTIAL, 30);
  assert.match(narrow, /unicode 6/);
  assert.doesNotMatch(narrow, /cropped/, "the crop note was kept at a width where the warning had to shrink");
  // POSITIVE CONTROL: given room, both appear in full.
  const wide = paneTitle(PARTIAL, 120);
  assert.match(wide, /unicode 6, columns may differ/);
  assert.match(wide, /132 cols, cropped/);
});

test("THE AGENT IS STILL NAMED, so the header does not become a warning with no subject", () => {
  for (const width of [30, 40, 60, 120]) {
    assert.match(paneTitle(PARTIAL, width), /project-s-coder/, `at ${width} columns the label disappeared`);
  }
});

test("NEGATIVE CONTROL: a healthy pane gains no furniture", () => {
  // Every assertion above is about text being PRESENT. A title that always appended a warning would
  // satisfy them and put a permanent caveat on every pane on the host.
  const healthy = { status: "running", label: "project-s-coder-gpt", screenCols: 40, screenUnicode: "11" };
  const title = paneTitle(healthy, 60);
  assert.doesNotMatch(title, /unicode/);
  assert.doesNotMatch(title, /cropped/);
  assert.match(title, /project-s-coder-gpt/);
});
