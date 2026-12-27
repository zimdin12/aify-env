import { harnessLauncherInventory } from './harness-launchers.mjs';
import { observeScreen } from './harness-screens/screen-observer.mjs';
import { contextReading } from './context-footer.mjs';

function notify(listener, ...values) {
  try { listener?.(...values); } catch { /* A departed reader cannot stop the PTY. */ }
}

/** One observation for each admitted, supported PTY. Subscribers never own or recreate it. */
export class RunnerScreens {
  #byHandle = new Map();
  #changed;
  #timers;

  constructor({ changed = null, timers = {} } = {}) {
    this.#changed = changed;
    this.#timers = timers;
  }

  start({ handle, lifetime, launcher, fileText, read }) {
    if (this.#byHandle.has(handle)) return;
    const facts = harnessLauncherInventory([{ file: launcher, text: fileText }]).known[0];
    if (facts?.capabilities.screen !== true) return;
    const readers = new Set();
    // The last read, failed reads included, so a context answer never outlives the screen it came from.
    const seen = { rows: null, at: NaN };
    const now = this.#timers.now ?? Date.now;
    const observed = async () => {
      let screen = null;
      try { screen = await read(); } finally {
        seen.rows = Array.isArray(screen?.rows) ? screen.rows : null;
        seen.at = now();
      }
      return screen;
    };
    const observer = observeScreen({
      ...this.#timers, runtime: facts.client, read: observed,
      onScreen: screen => { for (const reader of readers) notify(reader.onScreen, screen); },
      onChanged: (activity, outputAt) => {
        notify(this.#changed, { lifetime: lifetime ?? null, outputAt: outputAt ?? now(), readAt: now() });
        for (const reader of readers) notify(reader.onActivity, activity);
      },
      onReady: () => { for (const reader of readers) notify(reader.onReady); },
    });
    if (observer) {
      this.#byHandle.set(handle, { lifetime, readers, observer, runtime: facts.client, seen });
      observer.noteOutput('');
    }
  }

  /**
   * Context room for the live console of one lifetime. A process that ended took its reading with it;
   * a new one starts unread. Two live consoles claiming one lifetime are not guessed between.
   */
  context(lifetime) {
    const slots = lifetime ? [...this.#byHandle.values()].filter(slot => slot.lifetime === lifetime) : [];
    if (!slots.length) return { reading: null, reason: 'not-running' };
    if (slots.length > 1) return { reading: null, reason: 'screen-unreadable' };
    return contextReading(slots[0].runtime, slots[0].seen);
  }

  output(handle, chunk) { this.#byHandle.get(handle)?.observer.noteOutput(chunk); }

  end(handle) {
    const closed = this.#byHandle.get(handle);
    if (!closed) return;
    this.#byHandle.delete(handle);
    closed.readers.clear();
    closed.observer.dispose();
    notify(this.#changed);
  }

  current(handle) { return this.#byHandle.get(handle)?.observer.current() ?? null; }

  /** What a guarded input reads (#74): the screen's lifetime, its reported word, whether a read is pending, and whether
   *  the latest read showed a prompt. */
  inputSight(handle) {
    const slot = this.#byHandle.get(handle);
    const seen = slot?.observer.current();
    return slot && seen ? { lifetime: slot.lifetime ?? null, ...seen, quiet: slot.observer.quiet(), prompt: slot.observer.prompt() } : null;
  }

  sightings() {
    return [...this.#byHandle].flatMap(([handle, { lifetime, observer }]) => {
      const activity = observer.current();
      return lifetime && activity ? [{ handle, lifetime, ...activity }] : [];
    });
  }

  watch(handle, reader) {
    const slot = this.#byHandle.get(handle);
    if (!slot) return null;
    slot.readers.add(reader);
    const current = slot.observer.current();
    if (current) notify(reader.onActivity, current);
    // Answer policy must see a fresh viewport, not dialog text replayed from an earlier read.
    slot.observer.noteOutput('');
    return () => slot.readers.delete(reader);
  }
}
