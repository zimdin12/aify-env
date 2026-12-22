// Which plugin serves which registered service.
//
// THE HOST MUST NOT KNOW. `bin/aify-env.mjs` asks this for the plugins a set of registered services
// needs and starts whatever comes back; it never names a service. That is what keeps the daemon
// general -- adding a second `aify-` service is an entry here plus a directory beside this file, and
// nothing in the host changes.
//
// A NAME IS NOT COUPLING, and the boundary gate deliberately does not treat it as such: what makes a
// module a service's own is naming its PROTOCOL -- an endpoint, a header, a request shape. This file
// maps names to factories and to what each plugin offers, and spells no protocol itself: a route it hands
// the host is the plugin's own constant.

import { ADVERTISEMENT_PATH as COMMS_ADVERTISEMENT_PATH } from "./aify-comms/api.mjs";
import { createCommsPlugin } from "./aify-comms/index.mjs";
import { createDashboardPlugin } from "./aify-dashboard/index.mjs";
import { commsDoctorChecks } from "./aify-comms/doctor-checks.mjs";
import { hostProofFor } from "../host-secret.mjs";
import { readPluginConfig } from "../plugin-config.mjs";
import { serviceIdentity } from "../services.mjs";
import { HOST_FUNCTIONS } from "./host-functions.mjs";

// Only these built-ins supply code. A registry name selects a row, never an inherited property.
// A service can omit either the default advertisement path or the doctor contributor.
const PLUGINS = new Map([
  ["aify-comms", { create: createCommsPlugin, advertisementPath: COMMS_ADVERTISEMENT_PATH, doctorChecks: commsDoctorChecks }],
  ["aify-dashboard", { create: createDashboardPlugin }],
]);

/** Select a callable from a named entry, or null when absent or malformed. */
export function callableFor(table, name, select = entry => entry) {
  if (typeof name !== "string") return null;
  const entry = table.get(name.trim());
  const value = entry == null ? null : select(entry);
  return typeof value === "function" ? value : null;
}

/** The doctor can diagnose a service by name even when it lacks a usable launch endpoint. */
export function doctorChecksFor(name) {
  return callableFor(PLUGINS, name, plugin => plugin.doctorChecks);
}

/** Names this host has a plugin for. Exported so a doctor can say "registered, but nothing here
 *  speaks to it" rather than staying silent about a service nobody serves. */
export function servicesWithPlugins() {
  return [...PLUGINS.keys()];
}

/**
 * The plugin a registry entry is served by, or null: the ONE lookup both plugin selection and the route below make,
 * through `serviceIdentity`, so the two cannot disagree about which service an entry is.
 */
function pluginFor(service) {
  const { name, admitted } = serviceIdentity(service);
  return admitted ? PLUGINS.get(name) ?? null : null;
}

/**
 * The path a registered service's plugin says it takes this host's description on, or "" when it has no plugin or its
 * plugin offers none. AN ENTRY IN, A PATH OUT, the entry read as plugin selection reads it: the caller joins the path
 * to the service's own endpoint.
 */
export function advertisementPathFor(service) {
  return String(pluginFor(service)?.advertisementPath ?? "");
}

/**
 * What a plugin's factory is given for one registry entry. `service` is the entry itself, so the plugin's key
 * is resolved from the entry it was built for; `hostProof` is this host's proof for THAT service only
 * (lib/host-secret.mjs), read when asked; `config` is THAT service's own section of ~/.aify/config.json, by its
 * registry name (lib/plugin-config.mjs), read on every call so an edited file reaches a running plugin. `hostFunctions`
 * is the core a plugin may use without importing it (host-functions.mjs).
 */
export function factoryArguments(service, shared = {}) {
  const { name, endpoint } = serviceIdentity(service);
  const proofFor = shared.hostProofFor ?? hostProofFor;
  const readConfig = shared.readPluginConfig ?? readPluginConfig;
  return { hostFunctions: HOST_FUNCTIONS, ...shared, endpoint, service, hostProof: () => proofFor(name), config: () => readConfig({ name }) };
}

/**
 * Build a plugin for every registered service this host can serve.
 *
 * A SERVICE WITH NO PLUGIN IS NOT AN ERROR. A host may legitimately advertise to a service it cannot
 * host work for -- describing a machine and running processes for it are different offers, and the
 * whole point of the split is that the first does not imply the second.
 *
 * @param {Array<{name: string, endpoint: string}>} services  registry entries
 * @param {object} shared  what every plugin needs from the host that is not the host itself
 * ONE THAT CANNOT BE BUILT COSTS ONLY ITSELF: it is returned in `failed` and the others are built.
 *
 * @returns {{plugins: object[], from: object[], unserved: string[], failed: Array<{service: object, error: any}>}}
 *   `from` holds the entry each plugin was built from, in the order of `plugins`
 */
export function pluginsForServices(services = [], shared = {}) {
  const plugins = [];
  const from = [];
  const unserved = [];
  const failed = [];
  for (const service of services) {
    // `serviceIdentity` admits an entry only with both a name and an endpoint; the factory must also be callable.
    const create = pluginFor(service)?.create;
    const factory = typeof create === "function" ? create : null;
    if (!factory) {
      const { name } = serviceIdentity(service);
      if (name) unserved.push(name);
      continue;
    }
    try {
      plugins.push(factory(factoryArguments(service, shared)));
      from.push(service);
    } catch (error) { failed.push({ service, error }); }
  }
  return { plugins, from, unserved, failed };
}
