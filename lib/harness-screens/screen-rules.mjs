// What a runtime's screen says it is doing: working, idle or blocked.
//
// HERDR'S RULES, HERDR'S ENGINE, THIS HOST'S SCREEN. Herdr (herdrdev/herdr, Apache-2.0) publishes a
// manifest of screen rules per coding-agent runtime and evaluates them against each pane; its pane
// dot is the most accurate status an operator here has. The manifests are vendored as JSON beside
// this file (`agent-detection/`, provenance and NOTICE there) and this module is a port of the
// evaluation in src/detect/manifest.rs at v0.9.0: rules in manifest order, a match replaces the pick
// only on a strictly higher priority, no match on a known runtime is idle with no visible flag.
//
// Owner decision D2 (2026-11-04, aify-comms#46) supersedes the 2026-09-14 PTY-only rule.
// The Runner observes its own PTY using harness data; the caller decides whether to act on it.
//
// PURE evaluation. Manifest files are loaded once; unreadable/missing/invalid data remains an explicit unknown observation.
//
// KNOWN DIFFERENCES FROM HERDR, each small and each stated rather than hidden:
//   - The screen is the checkpoint's viewport only. Herdr's primary-screen window can reach back
//     into scrollback when the content ends above the bottom row; the checkpoint keeps none.
//   - Regex translation: Rust `\d` and `\b` are Unicode-aware, JavaScript's are ASCII. None of the
//     vendored patterns depends on a non-ASCII digit or word boundary.
//   - The prompt box's borders are only rows whose `─` starts in the first column (`isBoxBorder`, #66). Herdr
//     counts an indented row too, so a status line or a draft that draws one moves its box.
//   - Lower-casing uses JavaScript's `toLowerCase`, which agrees with Rust's `to_lowercase` for
//     every needle in the vendored manifests.

import { HarnessManifests } from '../harness-manifests.mjs';

const INVENTORY = new HarnessManifests({ directory: new URL('./agent-detection/', import.meta.url) }).load();
const MANIFESTS = [...INVENTORY.values()].filter(row => row.state === 'loaded').map(row => row.manifest);

/** A declared harness's manifest observation, including failed reads that must not disappear. */
export function manifestStatusFor(harness) {
  const row = INVENTORY.get(harness);
  return row ? { state: row.state, reason: row.reason } : { state: 'unknown', reason: 'harness not declared' };
}

const KNOWN_STATES = new Set(["idle", "working", "blocked", "unknown"]);
const MAX_TOP_REGION_LINE_COUNT = 65535;

/** The vendored manifest for a runtime name (its id or an alias), or null when there is none. */
export function manifestForRuntime(runtime) {
  const name = String(runtime ?? "").trim().toLowerCase();
  if (!name) return null;
  return MANIFESTS.find((m) => m.id === name || (m.aliases || []).includes(name)) || null;
}

/**
 * The text Herdr hands its rules, built from the screen's rows (pane/terminal.rs): each row with its
 * trailing whitespace trimmed, trailing blank rows dropped, joined by newlines and ended with one.
 */
export function screenText(rows) {
  const trimmed = (Array.isArray(rows) ? rows : []).map((row) => String(row ?? "").trimEnd());
  while (trimmed.length && trimmed[trimmed.length - 1] === "") trimmed.pop();
  return trimmed.length ? `${trimmed.join("\n")}\n` : "";
}

/**
 * Evaluate a manifest against one screen.
 *
 * @param manifest  a vendored manifest (or any object of the same shape)
 * @param input     `{screen, title, progress}` -- screen text, the OSC 0/2 title, the OSC 9 payload
 * @returns {{state: string, rule: string|null, visibleIdle: boolean, visibleBlocker: boolean,
 *            visibleWorking: boolean, skipStateUpdate: boolean}}
 */
export function evaluateScreen(manifest, input = {}) {
  const compiled = compile(manifest);
  const regions = new Map();
  let picked = null;
  for (const entry of compiled) {
    let region = regions.get(entry.region);
    if (!region) {
      const text = regionText(input, entry.region);
      region = { text, lower: text.toLowerCase(), lines: null };
      regions.set(entry.region, region);
    }
    if (!gateMatches(entry.gate, region)) continue;
    if (picked && picked.priority >= entry.priority) continue;
    picked = entry;
  }
  if (!picked) {
    return { state: "idle", rule: null, visibleIdle: false, visibleBlocker: false, visibleWorking: false, skipStateUpdate: false };
  }
  const { state } = picked;
  return {
    state,
    rule: picked.id,
    visibleIdle: picked.visibleIdle && state === "idle",
    visibleBlocker: picked.visibleBlocker && state === "blocked",
    visibleWorking: picked.visibleWorking && state === "working",
    skipStateUpdate: picked.skipStateUpdate,
  };
}

// ── compiling ──────────────────────────────────────────────────────────────────────────────────

const compiledCache = new WeakMap();

function compile(manifest) {
  let compiled = compiledCache.get(manifest);
  if (compiled) return compiled;
  compiled = (manifest?.rules || []).map((rule) => {
    try {
      return {
        id: String(rule.id),
        state: KNOWN_STATES.has(rule.state) ? rule.state : "unknown",
        priority: Number(rule.priority) || 0,
        region: String(rule.region ?? "whole_recent").trim(),
        visibleIdle: rule.visible_idle === true,
        visibleBlocker: rule.visible_blocker === true,
        visibleWorking: rule.visible_working === true,
        skipStateUpdate: rule.skip_state_update === true,
        gate: compileGate(rule),
      };
    } catch (error) {
      throw new Error(`manifest ${manifest?.id} rule ${rule?.id} could not be compiled: ${error.message}`);
    }
  });
  compiledCache.set(manifest, compiled);
  return compiled;
}

function compileGate(gate) {
  return {
    contains: (gate.contains || []).map((needle) => String(needle).toLowerCase()),
    regex: (gate.regex || []).map(rustRegex),
    lineRegex: (gate.line_regex || []).map(rustRegex),
    all: (gate.all || []).map(compileGate),
    any: (gate.any || []).map(compileGate),
    not: (gate.not || []).map(compileGate),
  };
}

/**
 * A Rust `regex` pattern as a JavaScript RegExp. Covers exactly the syntax the vendored manifests
 * use: leading inline flags, `\x{H..}` escapes, and `\A` / `\z` anchors. Anything else is passed
 * through, and the `u` flag makes JavaScript refuse an escape it does not understand rather than
 * reading it as a literal.
 */
function rustRegex(pattern) {
  let source = String(pattern);
  let flags = "u";
  for (let lead = /^\(\?([ims]+)\)/.exec(source); lead; lead = /^\(\?([ims]+)\)/.exec(source)) {
    for (const flag of lead[1]) if (!flags.includes(flag)) flags += flag;
    source = source.slice(lead[0].length);
  }
  if (/\(\?[a-zA-Z-]+[):]/.test(source)) throw new Error(`inline flags inside a pattern are not translated: ${pattern}`);
  if (flags.includes("m") && /\\[Az]/.test(source)) throw new Error(`\\A or \\z under (?m) is not translated: ${pattern}`);
  source = source.replace(/\\x\{([0-9a-fA-F]+)\}/g, "\\u{$1}").replace(/\\A/g, "^").replace(/\\z/g, "$");
  return new RegExp(source, flags);
}

function gateMatches(gate, region) {
  if (!gate.contains.every((needle) => region.lower.includes(needle))) return false;
  if (!gate.regex.every((re) => re.test(region.text))) return false;
  if (gate.lineRegex.length) {
    region.lines ??= lines(region.text);
    if (!gate.lineRegex.every((re) => region.lines.some((line) => re.test(line)))) return false;
  }
  if (!gate.all.every((nested) => gateMatches(nested, region))) return false;
  if (gate.any.length && !gate.any.some((nested) => gateMatches(nested, region))) return false;
  if (gate.not.some((nested) => gateMatches(nested, region))) return false;
  return true;
}

// ── regions (manifest.rs `region`) ─────────────────────────────────────────────────────────────

/** The text a region name selects from `{screen, title, progress}`; an unknown name selects "". */
//: The regions read from what the program SAYS of itself (its OSC title and progress), not from the rows it shows.
const SIGNAL_REGIONS = Object.freeze({ osc_title: "title", osc_progress: "progress" });

/**
 * The rules of `manifest` that show an input prompt on the rows themselves (#74): marked visible_idle and read from the
 * viewport, never from the title or progress, which a program can leave saying idle over any screen.
 */
export function viewportPromptRules(manifest) {
  return new Set((manifest?.rules || []).filter((rule) => rule.visible_idle === true && rule.state === "idle"
    && !Object.hasOwn(SIGNAL_REGIONS, String(rule.region ?? "whole_recent").trim())).map((rule) => String(rule.id)));
}

/**
 * Whether the input area a viewport prompt rule found holds nothing typed (#74). The area is the rule's own region, read
 * as the rule reads it; the rule's own prompt marker (its line_regex) is taken off the one line it marks, and what is
 * left must be whitespace, or a suggestion the program paints there.
 *
 * A SUGGESTION IS TOLD FROM TYPED TEXT BY TWO FACTS TOGETHER, neither enough alone: every character of it is drawn dim,
 * and the cursor stands on its first character, on the marker's line. Claude draws one after most turns. Typed text and
 * a pasted-text marker are not dim, also with the cursor moved to their start; dim text the cursor stands after is
 * input. Without `dim` and `cursor` (ScreenCheckpoint.text), or in a region whose rows are not known, any text is typed.
 *
 * @param input  what evaluateScreen takes, with `dim` and `cursor` for the same rows
 */
export function promptIsEmpty(manifest, ruleId, input) {
  const rule = (manifest?.rules || []).find((candidate) => String(candidate.id) === ruleId);
  const markers = (rule?.line_regex || []).map(rustRegex);
  if (!markers.length) return false;
  const firstRow = regionFirstRow(input, rule.region);
  let marked = 0;
  let suggested = false;
  for (const [index, line] of lines(regionText(input, rule.region)).entries()) {
    const marker = markers.find((re) => re.test(line));
    if (marker) marked += 1;
    const from = marker ? marker.exec(line)[0].length : 0;
    const left = line.slice(from);
    if (left.trim() === "") continue;
    const row = firstRow + index;
    if (firstRow === -1 || !allDim(left, input.dim?.[row]?.slice(from))) return false;
    // The first text must be on the marker's line with the cursor on it; dim lines after it are the same one wrapped.
    const start = from + left.search(/\S/);
    if (!suggested && !(marker && input.cursor?.row === row && input.cursor.at === start)) return false;
    suggested = true;
  }
  return marked === 1;
}

/** Whether every character of `text` that is not blank stands over a `d` of `mask`. */
function allDim(text, mask) {
  return typeof mask === "string" && Array.from({ length: text.length }, (_, i) => i).every((i) => /\s/.test(text[i]) || mask[i] === "d");
}

/** The viewport row a region starts at, or -1 for a region whose rows are not told apart here. */
function regionFirstRow(input, spec) {
  if (String(spec ?? "").trim() !== "prompt_box_body") return -1;
  const top = promptBoxTopBorderIndex(lines(String(input?.screen ?? "")));
  return top === -1 ? -1 : top + 1;
}

export function regionText(input, spec) {
  const name = String(spec ?? "").trim();
  if (Object.hasOwn(SIGNAL_REGIONS, name)) return String(input?.[SIGNAL_REGIONS[name]] ?? "");
  const content = String(input?.screen ?? "");
  const ls = lines(content);
  switch (name) {
    case "whole_recent": return content;
    case "after_last_prompt_marker": {
      const index = lastIndex(ls, codexPromptLine);
      return index === -1 ? content : fromLine(content, ls, index + 1);
    }
    case "before_current_prompt_marker": {
      const index = currentCodexPromptIndex(ls);
      return index === -1 ? content : content.slice(0, Math.min(lineOffset(ls, index), content.length));
    }
    case "whole_recent_without_current_prompt_marker":
      return currentCodexPromptIndex(ls) === -1 ? content : "";
    case "current_prompt_block_marker": {
      const prompt = currentCodexPromptIndex(ls);
      if (prompt === -1) return "";
      const block = lastIndex(ls.slice(0, prompt), codexBlockMarkerLine);
      return block === -1 ? "" : ls[block];
    }
    case "after_current_prompt_block_marker": {
      const prompt = currentCodexPromptIndex(ls);
      if (prompt === -1) return "";
      const block = lastIndex(ls.slice(0, prompt), codexBlockMarkerLine);
      return block === -1 ? "" : fromLine(content, ls, block);
    }
    case "prompt_box_body": {
      const top = promptBoxTopBorderIndex(ls);
      if (top === -1) return "";
      const relative = ls.slice(top + 1).findIndex(isBoxBorder);
      const end = relative === -1 ? ls.length : top + 1 + relative;
      return content.slice(lineOffset(ls, top + 1, content), lineOffset(ls, end, content));
    }
    case "above_prompt_box": return abovePromptBox(content, ls);
    case "last_non_empty_above_prompt_box": {
      const above = lines(abovePromptBox(content, ls));
      const index = lastIndex(above, (line) => line.trim() !== "");
      return index === -1 ? "" : above[index];
    }
    case "after_last_horizontal_rule": {
      let lastRuleEnd = 0;
      let offset = 0;
      for (const line of ls) {
        const next = offset + line.length + 1;
        if (isHorizontalRule(line)) lastRuleEnd = Math.min(next, content.length);
        offset = next;
      }
      return content.slice(lastRuleEnd);
    }
    default: break;
  }
  let count = regionCount(name, "bottom_lines");
  if (count !== null) return fromLine(content, ls, Math.max(0, ls.length - count));
  count = regionCount(name, "bottom_non_empty_lines");
  if (count !== null) {
    const nonEmpty = [];
    for (let i = ls.length - 1; i >= 0 && nonEmpty.length < count; i -= 1) if (ls[i].trim() !== "") nonEmpty.push(i);
    return nonEmpty.length ? fromLine(content, ls, nonEmpty[nonEmpty.length - 1]) : "";
  }
  count = topRegionCount(name);
  if (count !== null) {
    const nonEmpty = [];
    for (let i = 0; i < ls.length && nonEmpty.length < count; i += 1) if (ls[i].trim() !== "") nonEmpty.push(i);
    return nonEmpty.length ? content.slice(0, lineOffset(ls, nonEmpty[nonEmpty.length - 1] + 1, content)) : "";
  }
  return "";
}

/** Rust's `str::lines`: split on LF, drop one trailing empty piece, strip a CR ending a line. */
function lines(text) {
  if (!text) return [];
  const parts = text.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function lineOffset(ls, index, content = null) {
  let offset = 0;
  for (let i = 0; i < Math.min(index, ls.length); i += 1) offset += ls[i].length + 1;
  return content === null ? offset : Math.min(offset, content.length);
}

function fromLine(content, ls, index) {
  return content.slice(lineOffset(ls, index, content));
}

function lastIndex(list, predicate) {
  for (let i = list.length - 1; i >= 0; i -= 1) if (predicate(list[i])) return i;
  return -1;
}

function regionCount(spec, name) {
  if (!spec.startsWith(`${name}(`) || !spec.endsWith(")")) return null;
  const count = spec.slice(name.length + 1, -1);
  // Rust's usize parse: ASCII digits with an optional leading `+`, nothing else.
  if (!/^\+?\d+$/.test(count)) return null;
  const value = Number(count);
  return Number.isSafeInteger(value) ? value : null;
}

function topRegionCount(spec) {
  const name = "top_non_empty_lines";
  if (!spec.startsWith(`${name}(`) || !spec.endsWith(")")) return null;
  const count = spec.slice(name.length + 1, -1);
  if (!/^\d+$/.test(count) || count.startsWith("0")) return null;
  const value = Number(count);
  return value <= MAX_TOP_REGION_LINE_COUNT ? value : null;
}

function codexPromptLine(line) {
  return line === "›" || line.startsWith("› ");
}

function codexBlockMarkerLine(line) {
  return line.startsWith("•") || line.startsWith("■") || line.startsWith("✗") || line.startsWith("✓");
}

function currentCodexPromptIndex(ls) {
  const prompt = lastIndex(ls, codexPromptLine);
  if (prompt === -1) return -1;
  return ls.slice(prompt + 1).some(codexBlockMarkerLine) ? -1 : prompt;
}

function promptBoxTopBorderIndex(ls) {
  let borders = 0;
  for (let i = ls.length - 1; i >= 0; i -= 1) {
    if (isBoxBorder(ls[i])) {
      borders += 1;
      if (borders === 2) return i;
    }
  }
  return -1;
}

function abovePromptBox(content, ls) {
  const top = promptBoxTopBorderIndex(ls);
  return top === -1 ? content : content.slice(0, lineOffset(ls, top, content));
}

/**
 * A border of Claude's input box. Claude draws both from the first column, at every width, and indents by two what an
 * operator's status line prints under the box and every later line of a draft in it. Counting those rows too hid the
 * box, or found a second one below it and called a typed draft empty.
 */
function isBoxBorder(line) {
  return line.startsWith("─") && isHorizontalRule(line);
}

function isHorizontalRule(line) {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let rules = 0;
  while (rules < trimmed.length && trimmed[rules] === "─") rules += 1;
  if (rules === 0) return false;
  return trimmed.slice(rules).trimStart() === "" || rules >= 3;
}
