// Whether a declared heavy job fits on this host now. PURE: host figures and the
// other claims in, a verdict out. Memory is in MiB, cores are logical processors.
//
// Every other claim counts at its FULL reservation, orphans included. A job that
// has already used its memory is then counted twice (once in the lower measured
// figure, once as reserved), so this can refuse when room exists. A long run would
// keep others out that way for hours: it says what it has `used`, and only the rest of
// its reservation is set against the measured figures. It never promises more than is
// measured. It cannot protect against later outside
// allocations or a job exceeding its declaration.

export const EXIT = Object.freeze({ IMPOSSIBLE: 64, PRESSURE: 75 });

export class LeaseRefusal extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

/**
 * @param {{cores: number, memory: number}} request
 * @param {{cores: number, totalPhysical: number, availablePhysical: number, commitLimit: number, availableCommit: number}} host
 * @param {{cores: number, memory: number, used?: {physical: number, commit: number}}[]} others  every other claim on this pool
 */
export function admission(request, host, others) {
  const reserved = {
    cores: others.reduce((sum, claim) => sum + claim.cores, 0),
    memory: others.reduce((sum, claim) => sum + claim.memory, 0),
  };
  const unused = kind => others.reduce((sum, claim) => sum + claim.memory - Math.min(claim.memory, claim.used?.[kind] ?? 0), 0);
  const limits = [
    ['cores', 'cores', request.cores, host.cores],
    ['physical memory', 'MiB', request.memory, host.totalPhysical],
    ['commit', 'MiB', request.memory, host.commitLimit],
  ];
  for (const [dimension, unit, needed, total] of limits) {
    if (needed > total) return { verdict: 'impossible', dimension, unit, needed, available: total, reserved: 0 };
  }
  // The declared sum bounds what the lease hands out; the measured figures catch pressure from outside it.
  const room = [
    ['cores', 'cores', request.cores, host.cores, reserved.cores],
    ['physical memory', 'MiB', request.memory, host.totalPhysical, reserved.memory],
    ['available physical memory', 'MiB', request.memory, host.availablePhysical, unused('physical')],
    ['available commit', 'MiB', request.memory, host.availableCommit, unused('commit')],
  ];
  for (const [dimension, unit, needed, available, held] of room) {
    if (available - held < needed) return { verdict: 'blocked', dimension, unit, needed, available, reserved: held };
  }
  return { verdict: 'admit' };
}

/** The refusal a caller reads: the dimension, what was needed, what was measured and what others hold. */
export function describe({ dimension, unit, needed, available, reserved }) {
  return `${dimension}: needs ${needed} ${unit}, measured ${available} ${unit}, reserved by other claims ${reserved} ${unit}`;
}
