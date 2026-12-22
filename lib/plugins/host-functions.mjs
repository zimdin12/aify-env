// The core functions this host hands every service plugin, under one number (docs/PLUGIN-INTERFACE.md).
//
// A plugin that will live in its service's own repository cannot import this host's files, so what it needs of them is
// handed to its factory as `hostFunctions` (index.mjs `factoryArguments`). ADDING a function keeps the number. Removing
// one, or changing what one takes or answers, raises PLUGIN_INTERFACE, and a plugin asking for another number is refused
// by name (`pluginProblem`).

import { resolveExecutable } from "../interpreter.mjs";
import { linuxStartTokenFrom, sameLinuxStartToken, validLinuxPidScope } from "../linux-process-token.mjs";
import { withOperationLock } from "../operation-lock.mjs";
import { verifyLifetime } from "../resident-lifetimes.mjs";
import { PLUGIN_INTERFACE } from "../service-plugins.mjs";
import { installedWrapperRoot } from "../stack-record.mjs";
import { watchRootsFrom, withinWatchRoots } from "../watch-roots.mjs";
import { endOwnedChildTree, PosixProcessGroup } from "./ports.mjs";

export const HOST_FUNCTIONS = Object.freeze({
  interface: PLUGIN_INTERFACE,
  installedWrapperRoot,
  resolveExecutable,
  linuxStartTokenFrom,
  sameLinuxStartToken,
  validLinuxPidScope,
  verifyLifetime,
  watchRootsFrom,
  withinWatchRoots,
  withOperationLock,
  // ⛔ THESE TWO GO TOGETHER: the first accepts only a group made by this same copy of the second.
  endOwnedChildTree,
  PosixProcessGroup,
});
