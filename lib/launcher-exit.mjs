// Exit diagnostics do not carry launcher output or an arbitrary signal string.
export function launcherExitLabel({ code, signal, observed }) {
  if (observed === false) return 'exit not observed';
  if (Number.isSafeInteger(code)) return `code ${code}`;
  return typeof signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(signal) ? `signal ${signal}` : 'status unavailable';
}

/** Only a Runner event for this particular birth, not missing identity or time since launch. */
export function startExitFailure(birth) {
  const exit = birth?.exitFact?.();
  return exit?.stopRequested === false ? `launcher exited during start (${launcherExitLabel(exit)})` : '';
}

/** A cancellation closes only the owned birth's latch. Legacy launches have no new wait. */
export async function awaitLauncherReady(birth, signal, onWait) {
  const readiness = birth?.launcherReady;
  if (!readiness) return 'ready';
  const cancel = () => readiness.cancel();
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  try {
    onWait?.();
    const result = await readiness.result;
    return signal?.aborted ? 'cancelled' : result;
  } finally { signal?.removeEventListener('abort', cancel); }
}
