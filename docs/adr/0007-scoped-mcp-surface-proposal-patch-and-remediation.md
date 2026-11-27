# ADR-0007: Role-Scoped MCP Surface, Overlap Detection, Zero-Write Proposal Mode, and Structured Remediation Envelopes

- **Status**: Accepted (Extends [ADR-0004](0004-review-mutation-separation-and-toctou-buffer.md) and [ADR-0006](0006-dual-track-mutation-fulfillment.md))
- **Date**: 2026-11-26
- **Authors**: Guo Qiang (GuoBug), Antigravity Engine
- **Context**: Resolving [ADR-0006 §3](0006-dual-track-mutation-fulfillment.md#3-trade-offs--boundaries) shared-workspace concurrency limits, reducing IDE host confirmation friction, and eliminating LLM error-parsing guesswork

---

## 1. Context & Problem Statement

After [ADR-0006](0006-dual-track-mutation-fulfillment.md) introduced Dual-Track TOCTOU verification (`Track A` immutable review vs. `Track B` post-mutation SHA-256 snapshotting), four operational bottlenecks remained in daily multi-IDE workflows:

1. **Unscoped MCP Tool Surface & Missing `ToolAnnotations`**: Every host received all tools without MCP `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`). Read-only checks (`inspect_mesh_state`, `verify_contract`) triggered unnecessary HITL approval prompts in desktop IDEs, while requester-only hosts still paid context-window token overhead for worker lifecycle tools (and risked accidentally calling `poll_next_task`).
2. **Silent Concurrent File Collisions at Dispatch Time**: When two contracts targeted overlapping files inside the same `workspace_root`, `dispatch_contract` succeeded silently; the collision only surfaced later when the second agent failed with `POINTER_STALE` or overwrote in-place edits.
3. **Shared-Workspace Mutation Contention (ADR-0006 §3)**: Under `write_mode: 'direct'`, workers modify pointer files directly inside `workspace_root`. Two IDE agents cannot safely draft concurrent implementations on overlapping files without separate git worktrees.
4. **Prose-Only Error Recovery**: Recovery instructions lived inside human-readable `message` strings, forcing automated supervisors and LLM agents to infer whether an error was retryable or terminal from free-form English text.

---

## 2. Architectural Decisions

```mermaid
flowchart TD
    subgraph Surface ["1. Governed MCP Tool Surface"]
        R1["FERRYCAT_ROLE = full | requester | worker"]
        R2["Native ToolAnnotations<br>(readOnlyHint / destructiveHint / openWorldHint=false)"]
    end

    subgraph Dispatch ["2. Dispatch Pre-Warning"]
        O1["Active Pointer Overlap Query<br>(Non-Expired SUBMITTED / CLAIMED in workspace_root)"]
        O2["overlapping_contracts + warning<br>(Advise Serialization or write_mode='proposal')"]
        O1 --> O2
    end

    subgraph Proposal ["3. Track B2: Zero-Write Proposal Loop"]
        P1["Worker: verifyAllPointers (0 Disk Edits)<br>+ assertSafeProposalPatch (<= 512KB Unified Diff)"]
        P2["SQLite: proposed_patch + proposed_patch_sha256<br>(Status = COMPLETED, proposal_applied_at = NULL)"]
        P3["Requester: apply_contract_patch<br>Gate 1: COMPLETED & Unapplied<br>Gate 2: Exact Baseline SHA-256 Lock<br>Gate 3: git apply --check -> git apply"]
        P1 --> P2 --> P3
    end

    subgraph Remediation ["4. Machine-Branchable Self-Healing"]
        M1["remediation: { action, retryable, hint }"]
    end
```

### 2.1 Native `ToolAnnotations` & `FERRYCAT_ROLE` Toolset Scoping
- **Explicit `ToolAnnotations`**: Every MCP tool declares `openWorldHint: false` (strictly local SQLite WAL and local filesystem operations, zero external network I/O):
  - Read-only tools (`inspect_mesh_state`, `verify_contract`): `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`.
  - Non-destructive state transitions (`dispatch_contract`, `poll_next_task`, `fulfill_contract`, `release_contract`, `extend_ttl`): `{ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }`.
  - Irreversible terminal failure or workspace disk mutation (`fail_contract`, `apply_contract_patch`): `{ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }`.
- **Role-Based Toolset Trimming (`FERRYCAT_ROLE` / `--role`)**:
  - `full` (default, 9 tools): 100% backward-compatible full tool surface.
  - `requester` (4 tools): `dispatch_contract`, `inspect_mesh_state`, `verify_contract`, `apply_contract_patch`.
  - `worker` (6 tools): `poll_next_task`, `verify_contract`, `fulfill_contract`, `extend_ttl`, `release_contract`, `fail_contract`.
  - **Fail-Closed Startup**: Any invalid `FERRYCAT_ROLE` or `--role` value prints a diagnostic message to `stderr` and exits with code `1` without writing to `stdout`.

### 2.2 Cross-Contract Active Pointer Overlap Detection
- During `dispatchContract`, FerryCat queries non-logically-expired `SUBMITTED` and `CLAIMED` rows sharing the canonical `workspace_root` and intersects their normalized pointer paths against the incoming pointers.
- When an intersection exists, `DispatchContractResult` includes structured `overlapping_contracts` metadata (`contract_id`, `status`, `target_agent`, `task_type`, `write_mode`, `overlapping_paths`) and merges an `ACTIVE_POINTER_OVERLAP` notice into `warning`, recommending serialization or `write_mode: 'proposal'`.

### 2.3 Controlled Zero-Write Proposal Mode (`write_mode: 'proposal'` + `apply_contract_patch`)
For `implementation` and `test_generation` contracts, `write_mode` defaults to `'direct'` (preserving ADR-0006 behavior) and adds opt-in `'proposal'`:
1. **Idempotent SQLite Migration**: `initSchema` checks `PRAGMA table_info(contracts)` and idempotently adds `write_mode`, `proposed_patch`, `proposed_patch_sha256`, and `proposal_applied_at`. Legacy `NULL` `write_mode` values resolve to `'direct'`.
2. **Worker Fulfillment (`fulfill_contract`)**:
   - Enforces **zero disk mutation** via `verifyAllPointers` (with ADR-0004's 1-strike `RETRY_NEEDED` buffer if the worker accidentally edits files on disk).
   - Validates `proposed_patch` via `assertSafeProposalPatch`: non-empty unified diff $\le 512\text{KB}$, stateful hunk/content verification, zero symlink modes (`120000`), `assertSafePointerPath` (including ancestor symlink checks for newly created files), and mandatory pointer coverage for all modified/deleted existing files. Missing or malformed patches return recoverable `RETRY_NEEDED` (`FIX_PATCH_AND_RESUBMIT`).
3. **Requester Atomic Application (`apply_contract_patch` / `ferrycat-cli apply`)**:
   - Supports `dry_run: true` for zero-mutation pre-flight verification.
   - **Gate 1 (Authorization, Lifecycle & Idempotency)**: Enforces requester identity when present (`caller === requester_agent`), requires `status === 'COMPLETED'`, `write_mode === 'proposal'`, non-empty `proposed_patch`, and `proposal_applied_at === null` (refuses duplicate patching with `ALREADY_APPLIED`, serialized via a short-TTL `daemon_locks` CAS lease).
   - **Gate 2 (Cryptographic Baseline Drift Lock)**: Verifies that every existing pointer file touched by the patch still has its exact `pointers_json` SHA-256 on disk, and that newly created files (`--- /dev/null`) do not already exist. Any byte change since dispatch—even on distant lines where `git apply` context would otherwise match—immediately aborts with `PROPOSAL_CONFLICT` (`drifted_files` with baseline vs. current SHA-256). **Fuzzy merging and forced overwrites are strictly forbidden.**
   - **Gate 3 (`git apply --numstat -z` $\to$ `--check` $\to$ `git apply`)**: Sanitizes inherited `GIT_*` repo overrides, resolves canonical `GIT_CEILING_DIRECTORIES` (including Windows native drive-letter casing), cross-verifies Git's parsed path list via `git -c core.symlinks=false apply --numstat -z -`, runs `git -c core.symlinks=false apply --check --whitespace=nowarn -`, applies atomically when `dry_run` is false, and commits post-apply file SHA-256 hashes into `verified_sha256_json` alongside `proposal_applied_at`.

### 2.4 Structured `remediation` Envelope
Non-`COMPLETED` lifecycle outcomes (`RETRY_NEEDED`, `POINTER_STALE`, `VALIDATION_FAILED`, `TIMED_OUT`, `PROPOSAL_CONFLICT`, `ALREADY_APPLIED`, `PRECONDITION_FAILED`, quota ceilings) and top-level MCP tool errors include `{ action: RemediationAction, retryable: boolean, hint: string }` across 8 deterministic actions:
- Retryable (`retryable: true`): `RESTORE_POINTERS_AND_VERIFY`, `FIX_SCHEMA_AND_RESUBMIT`, `FIX_PATCH_AND_RESUBMIT`.
- Non-retryable (`retryable: false`): `REDISPATCH_WITH_FRESH_BASELINE`, `INSPECT_SALVAGED_RESULT`, `RESOLVE_PROPOSAL_CONFLICT`, `RENEW_OR_RELEASE`, `DO_NOT_RETRY`.

---

## 3. Trade-Offs, Costs & Operational Boundaries

1. **Local `git` Binary Requirement for `apply_contract_patch`**: While contract dispatch, polling, verification, and proposal fulfillment use pure Node.js built-ins, `apply_contract_patch` invokes `git apply --check` and `git apply` on the requester machine. Environments without `git` on `PATH` return `PRECONDITION_FAILED` during patch application.
2. **512KB Text-Only Unified Diff Ceiling**: `proposed_patch` shares the `MAX_GIT_PATCH_BYTES` (`512KB`) limit and rejects binary diffs (`GIT binary patch`), null bytes, mode-only edits without `@@` hunks, and symlink modes (`120000`). Tasks generating binary assets or multi-megabyte snapshots should use `write_mode: 'direct'` in an isolated worktree.
3. **Strict Full-File SHA-256 Baseline Lock vs. 3-Way Merge**: Gate 2 intentionally rejects `apply_contract_patch` with `PROPOSAL_CONFLICT` if *any* byte of a touched pointer file changed after dispatch, even when hunk context lines do not overlap. We trade away automatic 3-way merging in exchange for deterministic semantic safety (preventing silent logical regressions when two agents edit different functions in the same file).
