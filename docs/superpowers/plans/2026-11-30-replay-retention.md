# Replay Storage and Retention Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Limit replay growth and reclaim old replay automatically without rejecting new capture.

**Architecture:** Preserve the existing SQLite format for reads while accepting compressed body chunks. Reuse the shared local database for policy and sweep coordination; do replay deletion and compaction on a background connection.

**Tech Stack:** TypeScript, built-in SQLite, zlib, Node and Bun, OpenChamber panel.

**Spec:** `docs/superpowers/specs/2026-11-30-replay-retention-design.md`

## Global Constraints

Seven-day retention defaults on; the optional disk budget defaults off. Use recorded timestamps, retain new/active replay, and leave source conversations and exported reports alone. No new dependency.

## Review Focus

Legacy TEXT versus compressed binary; SQLite rollback or busy/pinned state; same-age candidates across files; started or newly completed replay under pressure; persisted opt-out without an active project.

### Task 1: Lossless storage

- [x] Add `tests/activities.test.ts` coverage for compact storage that still pages legacy and Unicode text. Run the file to reproduce the missing compression.
- [x] Encode profitable body chunks in `src/storage/activities.ts`, preserving existing offsets, identifiers and the legacy representation. Avoid retaining a duplicate delivered inbox body in the OpenCode adapter.
- [x] Run activity, export and adapter tests; build and commit.

### Task 2: Retention, reclamation and runtime policy

- [x] Add `tests/replay-retention.test.ts` covering seven-day cutoff, protected replay, actual disk shrink and opt-out; add a two-database oldest-first budget test while capture continues. Run the tests against the baseline.
- [x] Add a storage-maintenance module taking a replay directory, policy and timestamp. Reuse the shared database for policy and sweep coordination. Schedule maintenance outside the OpenCode event loop and Codex hook.
- [x] Expose a global OpenChamber setting and standalone runtime defaults. Add settings route and runtime wiring tests, then run the relevant suites on the built artifacts.
- [x] Verify built output and diff, record any baseline failures, and commit the complete retention milestone.

## Review notes

- The independent review reproduced risks around live index construction, large delete transactions, foreign databases blocking the budget, expired rows reappearing after resumption, abandoned work and saved opt-outs. New stores build the index before capture; legacy selection occurs outside the writer lock. Body chunks are deleted in bounded transactions after logical removal. Invalid matching files are ignored, while an unreadable replay store defers oldest-first selection. Resumption does not recreate expired rows; authoritative cancellation/deletion closes pending replay. The worker rechecks the shared policy and lease across maintenance batches.
- Ruling: preserve unfinished capture whose terminal event is unknown, and compact legacy stores automatically only if quiet with at most 64 MiB of live pages. These limits avoid deleting a genuinely paused capture or holding a write lock to rebuild a large live database. An over-budget root can therefore stay oversized when protected, pinned, or legacy replay dominates.
- Baseline: the highly concurrent Windows test run timed out three loopback fixtures and the packaging build. The bounded-concurrency rerun with an explicit npm entrypoint passed those cases.
- Verification: typecheck and reproducible build, 125 core/service/packaging tests, 13 Chromium fixture tests, and four native runtime tests using the installed OpenChamber engine and local providers. The standalone Codex hook and bundled OpenCode each cleaned an isolated dormant database from their normal entry points.
