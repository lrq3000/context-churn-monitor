# Replay storage and retention

Replay databases are local diagnostic copies. Reduce their write footprint without losing the contents of retained activity bodies. Automatically remove replay older than seven days, with a user-wide opt-out. Offer a separate disk budget, disabled by default, which evicts the oldest eligible replay across a data directory while capture continues. Host conversations and exported reports are outside the managed directory and policy.

## Approaches

Lossless compression preserves replay and shrank a representative text sample by 57%. Per-body truncation would permanently lose evidence while removing less than 1 MiB from the latest sampled database at 64 KiB per body. A hard write limit would interfere with capture; the optional budget is instead an asynchronous target that may be temporarily exceeded.

## Behavior

Protect running or streaming activities, the current unfinished turn, and very recent capture from budget eviction. Expire completed records by recorded time, never by database file age. Keep compact reducer state and deduplication markers so resuming a session does not corrupt accounting. Expire analysis records and duplicated delivered input alongside the replay where safe. Apply the policy to dormant databases as well as the current project. Reuse freed SQLite pages first, then return pages to the filesystem in the background. Long-running readers, busy databases, and protected replay can delay reclamation. Do not perform unbounded legacy compaction against a live writer.

## Acceptance

Read old text and newly compressed bodies through the same pagination and export paths. In an isolated root, verify the default cutoff, disabling it, cross-database oldest-first budget eviction, active/recent replay protection, actual file shrinkage, preserved accounting continuity, and capture after the budget is exceeded. The OpenChamber control applies across projects; the standalone runtime must offer the same policy.
