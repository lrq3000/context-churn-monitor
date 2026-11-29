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

- [ ] Add `tests/activities.test.ts` coverage for compact storage that still pages legacy and Unicode text. Run the file to reproduce the missing compression.
- [ ] Encode profitable body chunks in `src/storage/activities.ts`, preserving existing offsets, identifiers and the legacy representation. Avoid retaining a duplicate delivered inbox body in the OpenCode adapter.
- [ ] Run activity, export and adapter tests; build and commit.

### Task 2: Retention, reclamation and runtime policy

- [ ] Add `tests/replay-retention.test.ts` covering seven-day cutoff, protected replay, actual disk shrink and opt-out; add a two-database oldest-first budget test while capture continues. Run the tests against the baseline.
- [ ] Add a storage-maintenance module taking a replay directory, policy and timestamp. Reuse the shared database for policy and sweep coordination. Schedule maintenance outside the OpenCode event loop and Codex hook.
- [ ] Expose a global OpenChamber setting and standalone runtime override. Add settings route and runtime wiring tests, then run the relevant suites on the built artifacts.
- [ ] Verify built output and diff, record any baseline failures, and commit the complete retention milestone.
