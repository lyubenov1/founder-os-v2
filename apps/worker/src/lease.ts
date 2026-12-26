/** Lease on a running run. Another worker reconciles the run once it lapses. */
export const RUN_LEASE_MS = 15_000;
/** How often a run's lease is renewed by default: a third of the lease. */
export const RUN_RENEW_MS = RUN_LEASE_MS / 3;
