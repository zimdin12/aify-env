// What this host tells aify-comms about each terminal control it carried out.
//
// A REPORT THAT WAS NOT CONFIRMED IS KEPT (#98). aify-comms closes a typed message on this report and on nothing else, so
// one that got lost, for example while the service was starting again, left the message "running" for half an hour and
// then failed, although the agent had it. Kept reports go out again before the next pass asks for controls, in the
// order they were made, and a newer one waits behind them. The same report twice changes nothing: it names its control.
//
// An answer that refuses a report is final. Nothing here depends on time.

/**
 * No answer at all, or one that says "not now". A 500 is not one of them: there the service failed on this very report
 * and would again, and every later report would wait behind it. A busy database answers 503.
 */
const NOT_NOW = new Set([0, 408, 429, 502, 503, 504]);
const unconfirmed = (failure) => NOT_NOW.has(failure?.status);

/**
 * A kept report is about the control, not about the terminal as it is by now. "Attached" said late would open a
 * terminal again that has ended meanwhile. A failed report keeps its terminal status: without one the service ends
 * the terminal.
 */
function late(patch) {
  const { terminalStatus, ...rest } = patch;
  return patch.status === "completed" && terminalStatus === "attached" ? rest : patch;
}

export class ControlReports {
  #api; #kept = []; #turn = Promise.resolve();
  /** Where a failed report is written: a control that never settles must not be silent about why. Set by each pass. */
  log = () => {};

  constructor(api) {
    this.#api = api;
  }

  /** One report, after every kept one. Resolves to whether the service has it. `keep: false` gives it one chance. */
  send(controlId, patch, { keep = true } = {}) {
    return this.#next(async () => {
      await this.#resend();
      if (this.#kept.length) this.log(`report of control ${controlId} as ${patch.status} waits behind ${this.#kept.length} that the service has not confirmed`);
      else {
        const failure = await this.#try(controlId, patch);
        if (!failure) return true;
        if (!unconfirmed(failure)) return false;
      }
      if (keep) this.#kept.push([controlId, late(patch)]);
      return false;
    });
  }

  /** The kept reports, oldest first, until one is not confirmed again. */
  resend() {
    return this.#next(() => this.#resend());
  }

  #next(work) {
    const done = this.#turn.then(work);
    this.#turn = done.catch(() => {});
    return done;
  }

  async #resend() {
    while (this.#kept.length) {
      const failure = await this.#try(...this.#kept[0]);
      if (failure && unconfirmed(failure)) return;
      this.#kept.shift();
    }
  }

  async #try(controlId, patch) {
    try {
      await this.#api.reportControl(controlId, patch);
      return null;
    } catch (failure) {
      this.log(`could not report control ${controlId} as ${patch.status}: ${failure?.message || failure}`);
      return failure ?? new Error("no reason given");
    }
  }
}

const books = new WeakMap();

/** The reports to one service: what a pass kept is still there in the next one. */
export function reportsTo(api) {
  if (!books.has(api)) books.set(api, new ControlReports(api));
  return books.get(api);
}
