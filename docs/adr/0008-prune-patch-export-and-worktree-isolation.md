# ADR-0008: Terminal Storage Pruning, Conflict Patch Export & Ephemeral Git Worktree Isolation

- **Status**: Accepted
- **Date**: 2026-11-30
- **Related**: [ADR-0005](0005-controlled-daemon-and-process-supervision.md), [ADR-0006](0006-dual-track-mutation-fulfillment.md), [ADR-0007](0007-scoped-mcp-surface-proposal-patch-and-remediation.md)

---

## 1. Context & Problem Statement

Following the rollout of `ADR-0007` (`v0.6.0`), three operational and architectural boundaries surfaced in day-to-day multi-agent orchestration:

1. **Unbounded SQLite Blob Growth (`REQ-OPS-01`)**: Contracts carrying `git_patch` (up to 512KB), `proposed_patch` (up to 512KB), and `salvaged_result_json` (up to 512KB) accumulate in `~/.ferrycat/mesh.db` over long-lived workstation sessions without a safe, status-aware retention mechanism.
2. **Manual Friction on `PROPOSAL_CONFLICT` (`REQ-CLI-08`)**: `ADR-0007` intentionally rejects drifted baselines with `PROPOSAL_CONFLICT` rather than performing silent 3-way fuzzy merges. However, extracting `proposed_patch` from raw `inspect --include-patch --json` output for manual inspection or `git apply --3way` required ad-hoc scripting.
3. **512KB / Binary & In-Flight Build Limits of Memory-Only Proposals (`REQ-ENG-05`)**:
   - In `write_mode: "proposal"` without filesystem isolation, workers cannot edit files on disk, preventing headless handlers from running compilers (`tsc`, `cargo check`) or test suites against their candidate edits before fulfilling.
   - In `write_mode: "direct"`, large multi-file refactors (>512KB) or binary artifact generation on a shared `workspace_root` collide with concurrent human IDE edits.

---

## 2. Decision

### 2.1 Terminal-Only Storage Reclamation (`ferrycat prune`)
We introduce `FerryCatEngine.pruneContracts()` and CLI subcommand `ferrycat prune`:
- **Hard Invariant**: Only terminal contract statuses (`COMPLETED`, `POINTER_STALE`, `VALIDATION_FAILED`, `TIMED_OUT`, `FAILED`) older than `--older-than <duration>` (default `14d`, evaluated on `COALESCE(completed_at, created_at)`) are eligible. `SUBMITTED`, `CLAIMED`, and `daemon_locks` rows are guarded both in application validation and in the SQL `WHERE` predicate.
- **Dual Modes**:
  - Default (`DELETE_ROWS`): removes expired terminal rows.
  - `--strip-blobs` (`STRIP_BLOBS`): sets `git_patch = NULL`, `proposed_patch = NULL`, and `salvaged_result_json = NULL` while preserving the contract audit row and cryptographic SHA-256 columns (`patch_sha256`, `proposed_patch_sha256`, `verified_sha256_json`, `proposal_applied_at`).
- **Physical Page Reclamation**: `--vacuum` runs `PRAGMA wal_checkpoint(TRUNCATE)` followed by `VACUUM`.

### 2.2 Safe Proposal Patch Export (`--export-patch`)
We introduce `FerryCatEngine.exportContractPatch()` and `ferrycat apply --id <id> --export-patch <file> [--force]`:
- Verifies requester authorization and recomputes `proposed_patch` SHA-256 against `proposed_patch_sha256` before writing.
- Enforces `assertSafeExportPath()` (`src/fingerprint.ts`): blocks control bytes, Win32 trailing dot/space normalization hazards, NTFS ADS streams, symlinks, `.git/**` and `.env*` / key / credential patterns (including `realpath` ancestor resolution), and existing-file overwrites unless `--force` is explicitly provided.
- Leaves workspace files and `proposal_applied_at` completely untouched, working identically whether the contract is unapplied, `ALREADY_APPLIED`, or in `PROPOSAL_CONFLICT`. When invoked via MCP `apply_contract_patch`, `export_patch_path` is additionally constrained inside `workspace_root`.

### 2.3 Controlled Ephemeral `git worktree` Isolation (`isolation: "worktree"`)
We introduce `src/worktree.ts` integrated into `executeTaskAndFulfill` (`ferrycat worker --isolation worktree` and `ferrycat.config.json` handler `"isolation": "worktree"`), introducing **zero new contract states** (`CK-09`) and **zero new npm dependencies**:
1. **Detached `HEAD` Provisioning & Baseline Verification**:
   - Resolves the enclosing Git repository (`git rev-parse --show-toplevel`, supporting both repo roots and monorepo subdirectories) and creates `os.tmpdir()/ferrycat-wt-<contract_id>-<rand>` via `git -c core.symlinks=false -c core.autocrlf=false worktree add --detach <dir> HEAD`.
   - Verifies that all declared `pointers` inside the detached worktree match the contract's dispatched SHA-256 baseline (`WORKTREE_HEAD_MISMATCH` if uncommitted host edits were not committed to `HEAD`).
2. **Isolated Child Execution**:
   - Spawns the child with `cwd` and `FERRYCAT_WORKSPACE_ROOT` pointed at the isolated worktree (`FERRYCAT_HOST_WORKSPACE_ROOT` carries the original host path, `FERRYCAT_ISOLATION=worktree`). The child can freely edit files, generate binaries, and run compilers/tests without triggering IDE file-watcher churn on the host.
3. **Deterministic Post-Execution Harvest**:
   - **Security Gate**: Every modified/added/renamed path in `git status --porcelain -z -uall` is checked via `assertSafePointerPath`, and symlinks created inside the worktree are rejected.
   - **`write_mode: "proposal"`**: If the child did not emit `proposed_patch` on stdout, Supervisor stages intent-to-add (`git add -N -- .`) and harvests `git diff --no-ext-diff --unified=3 --relative HEAD` automatically into `proposed_patch`, leaving the host workspace untouched until `apply_contract_patch`.
   - **`write_mode: "direct"`**: Supports >512KB multi-file refactors and binary files. Before syncing a single byte back to the host `workspace_root`, Supervisor verifies that (a) only declared existing `pointers` were modified, (b) host `workspace_root` pointer SHA-256s have not drifted mid-flight (`WORKTREE_HOST_BASELINE_DRIFTED`), and (c) newly created files do not collide with untracked host files (`WORKTREE_HOST_TARGET_COLLISION`). Validated files are copied via atomic temp-file rename and newly created files are auto-appended to `artifacts_pointers`.
4. **Crash-Resilient Cleanup via Write-Ahead Journal**:
   - Supervisor cleans up the worktree (`git worktree remove --force` + `fs.rmSync` + `git worktree prune`) in a `finally` block (confined strictly to `os.tmpdir()/ferrycat-wt-*`).
   - `FerryCatDaemon` logs `WORKTREE_CREATED` to `daemon-journal.jsonl` prior to `CHILD_SPAWNED`. On crash recovery (`recoverFromJournal`), once predecessor and child PIDs are confirmed dead, orphaned worktrees are automatically removed and pruned, and interrupted `isolation: "worktree"` contracts are safely re-queued (`RELEASED_TO_QUEUE`) rather than burned as `MARKED_FAILED_MUTATION_UNSAFE`.

---

## 3. Trade-offs & Boundaries

1. **Committed `HEAD` Requirement for `isolation: "worktree"`**: Because `git worktree add --detach` checks out `HEAD`, pointer files with uncommitted local edits on the host fail fast with `WORKTREE_HEAD_MISMATCH`. For uncommitted dirty buffers, use `write_mode: "proposal"` with `isolation: "none"` or attach `--patch-file` (`FC-202`).
2. **Disk & Checkout Overhead**: Creating a Git worktree checks out tracked files into `os.tmpdir()`. While fast for small-to-medium repositories, huge monorepos incur checkout I/O proportional to working-tree size; `isolation` therefore defaults to `"none"` and is opt-in per worker or daemon handler.
3. **Operator-Only `prune` Surface**: `prune` is intentionally exposed on the CLI (`ferrycat prune`) and Engine API rather than as an MCP tool, ensuring LLM agents cannot erase historical audit records.
