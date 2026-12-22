// Which registered services have a plugin that is not running now, where it failed and why, for /health and the doctor.
//
// ONLY WHAT IS WRONG NOW: an entry goes when the plugin starts or the registry no longer names the service.
//
// THE REASON IS SOMEBODY ELSE'S TEXT, and /health answers without a key. So it is one short line, with every credential
// stored for that service taken out before it is cut, and it is left out whole when it may quote a file or a
// credential cannot be read. aify-env's own terminal has the message in full (plugin-bootstrap.mjs).

import { serviceIdentity } from "./services.mjs";

const REASON_MAX = 200;
const IN_TERMINAL = "aify-env's own terminal has the message";

/** The stages a plugin passes, in order, and what it means to fail there. */
export const FAILED_AT = Object.freeze({
  build: "its plugin could not be built",
  interface: "its plugin does not fit this aify-env's plugin interface",
  start: "its plugin did not start",
});

/** One short line of `error` with none of `keys` in it. */
function shortReason(error, keys) {
  // A parser's message quotes what it was parsing.
  if (error?.name === "SyntaxError") return `a SyntaxError; ${IN_TERMINAL}`;
  let text = String(error?.message || error);
  for (const key of keys) text = text.split(key).join("<the service's key>");
  const line = text.split(/[\r\n]/).find((part) => part.trim()) ?? "";
  const clean = line.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return clean.length > REASON_MAX ? `${clean.slice(0, REASON_MAX)}…` : clean;
}

export class PluginFailures {
  #now = new Map();

  /** @returns {Array<{service: string, stage: string, reason: string}>} */
  list() { return [...this.#now.values()]; }

  /**
   * @param {object} service  the registry entry the plugin was built from
   * @param {"build"|"interface"|"start"} stage
   * @param {(service: object, field?: string) => Promise<string>} [credential]  the entry's keys, as its plugin gets them
   */
  async note(service, stage, error, credential = async () => "") {
    const name = serviceIdentity(service).name || String(service?.name ?? "");
    if (!name) return;
    let reason;
    try {
      const fields = [undefined, ...Object.keys(service.credentialRefs ?? {})];
      const keys = await Promise.all(fields.map((field) => credential(service, field)));
      reason = shortReason(error, keys.filter((key) => typeof key === "string" && key));
    } catch { reason = `its keys could not be read to keep them out of the reason; ${IN_TERMINAL}`; }
    this.#now.set(name, { service: name, stage, reason });
  }

  clear(name) { this.#now.delete(name); }

  /** Drop every service the registry no longer names. */
  keepOnly(services) {
    const named = new Set(services.map((service) => serviceIdentity(service).name));
    for (const name of this.#now.keys()) if (!named.has(name)) this.#now.delete(name);
  }
}
