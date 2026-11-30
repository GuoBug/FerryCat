export type ContractStatus =
  | 'SUBMITTED'
  | 'CLAIMED'
  | 'COMPLETED'
  | 'POINTER_STALE'
  | 'VALIDATION_FAILED'
  | 'TIMED_OUT'
  | 'FAILED';

export type TaskType =
  | 'code_review'
  | 'architecture_audit'
  | 'implementation'
  | 'test_generation';

export type WriteMode = 'direct' | 'proposal';

export type IsolationMode = 'none' | 'worktree';

export type FerryCatRole = 'full' | 'requester' | 'worker';

export type RemediationAction =
  | 'RESTORE_POINTERS_AND_VERIFY'
  | 'FIX_SCHEMA_AND_RESUBMIT'
  | 'FIX_PATCH_AND_RESUBMIT'
  | 'REDISPATCH_WITH_FRESH_BASELINE'
  | 'INSPECT_SALVAGED_RESULT'
  | 'RESOLVE_PROPOSAL_CONFLICT'
  | 'RENEW_OR_RELEASE'
  | 'DO_NOT_RETRY';

export interface RemediationEnvelope {
  action: RemediationAction;
  retryable: boolean;
  hint: string;
}

export interface OverlappingContractWarning {
  contract_id: string;
  status: 'SUBMITTED' | 'CLAIMED';
  target_agent: string;
  task_type: TaskType;
  write_mode: WriteMode;
  overlapping_paths: string[];
}

export interface FilePointerInput {
  path: string;
  line_range?: [number, number];
}

export interface FileFingerprint {
  path: string;
  size: number;
  mtime_ms: number;
  sha256: string; // Full-file SHA-256 (64 hex chars)
  first_line: string;
  last_line: string;
  line_range?: [number, number];
}

export interface ArtifactPointer {
  path: string;
  description: string;
}

export interface ContractRow {
  id: string;
  requester_agent: string;
  target_agent: string;
  task_type: TaskType;
  title: string;
  context_summary: string;
  workspace_root: string;
  pointers_json: string;
  contract_schema_json: string | null;
  status: ContractStatus;
  retry_count: number;
  max_retries: number;
  queue_ttl_sec: number;
  exec_ttl_sec: number;
  result_summary: string | null;
  structured_output_json: string | null;
  artifacts_pointers_json: string | null;
  verified_sha256_json?: string | null;
  error_reason: string | null;
  created_at: number;
  /** Start of the current queue window; reset on release. NULL for rows written by pre-0.2 hosts. */
  queued_at: number | null;
  claimed_at: number | null;
  completed_at: number | null;
  /** Number of extend_ttl calls by the current holder (reset on release). */
  extend_count: number;
  /** Number of times the contract was released back to the queue. */
  release_count: number;
  /** Number of fulfill-time TOCTOU mismatch strikes (contract-level, max 1 soft warning before POINTER_STALE). */
  toctou_strike: number;
  /** Preserved submission payload if fulfill transitions to terminal POINTER_STALE. */
  salvaged_result_json?: string | null;
  /** Exclusive lease token issued at claim time (FC-301). NULL for unassigned or released rows. */
  claim_token?: string | null;
  /** Optional unified git diff patch payload for cross-branch / self-contained reviews (FC-202). */
  git_patch?: string | null;
  /** SHA-256 hex digest of git_patch when present (FC-202). */
  patch_sha256?: string | null;
  /** Mutation delivery mode (ADR-0007): 'direct' (default, NULL in legacy rows) or 'proposal' (zero disk write by worker). */
  write_mode?: WriteMode | null;
  /** Worker-submitted unified git diff proposal when write_mode === 'proposal' (ADR-0007). */
  proposed_patch?: string | null;
  /** SHA-256 hex digest of proposed_patch when present (ADR-0007). */
  proposed_patch_sha256?: string | null;
  /** Epoch ms timestamp when proposed_patch was atomically applied via apply_contract_patch (ADR-0007). */
  proposal_applied_at?: number | null;
}

export interface DispatchContractInput {
  requester_agent?: string;
  target_agent: string;
  task_type: TaskType;
  title: string;
  context_summary: string;
  workspace_root: string;
  pointers: FilePointerInput[];
  contract_schema?: Record<string, unknown>;
  queue_ttl_sec?: number;
  exec_ttl_sec?: number;
  /** Optional unified git diff patch snapshot (max 512KB) for cross-branch / disjoint workspace handoffs (FC-202). */
  git_patch?: string;
  /** Mutation fulfillment mode for 'implementation' | 'test_generation': 'direct' (default) or 'proposal' (ADR-0007). */
  write_mode?: WriteMode;
}

export interface DispatchContractResult {
  contract_id: string;
  status: 'SUBMITTED';
  created_at: number;
  write_mode?: WriteMode;
  files: Array<{
    path: string;
    size: number;
    mtime_ms: number;
    sha256: string;
    first_line: string;
    last_line: string;
    line_range?: [number, number];
  }>;
  patch_sha256?: string;
  patch_bytes?: number;
  overlapping_contracts?: OverlappingContractWarning[];
  warning?: string;
}

export interface PollNextTaskInput {
  agent_id?: string;
  task_types?: TaskType[];
}

export interface PollNextTaskResult {
  has_task: boolean;
  status?: 'CLAIMED' | 'POINTER_STALE';
  contract?: {
    contract_id: string;
    requester_agent: string;
    target_agent: string;
    task_type: TaskType;
    write_mode: WriteMode;
    title: string;
    context_summary: string;
    workspace_root: string;
    pointers: FileFingerprint[];
    contract_schema: Record<string, unknown> | null;
    claimed_at: number;
    exec_ttl_sec: number;
    /** Exclusive lease token issued for this claim session (FC-301). Pass to mutating operations. */
    claim_token?: string;
    /** Optional unified git diff patch carried by the contract (FC-202). */
    git_patch?: string | null;
    /** SHA-256 hex digest of git_patch when present (FC-202). */
    patch_sha256?: string | null;
    /** Indicates whether the contract was claimed with an attached patch or via self-contained cross-branch fallback (FC-202). */
    patch_mode?: 'ATTACHED' | 'SELF_CONTAINED';
    /** Explicit warning emitted when patch_mode === 'SELF_CONTAINED' alerting the worker that on-disk files do not match the reviewed revision (FC-202). */
    workspace_warning?: string;
  };
  stale_error?: {
    contract_id: string;
    reason: string;
    message: string;
  };
  remediation?: RemediationEnvelope;
  message?: string;
}

export interface FulfillContractInput {
  contract_id: string;
  agent_id?: string;
  claim_token?: string;
  result_summary: string;
  structured_output?: Record<string, unknown>;
  artifacts_pointers?: ArtifactPointer[];
  /** Unified diff patch (max 512KB) required when fulfilling a contract with write_mode === 'proposal' (ADR-0007). */
  proposed_patch?: string;
}

export interface FulfillContractResult {
  ok: boolean;
  contract_id: string;
  status: 'COMPLETED' | 'RETRY_NEEDED' | 'VALIDATION_FAILED' | 'TIMED_OUT' | 'POINTER_STALE';
  retry_count: number;
  max_retries: number;
  toctou_strike?: number;
  max_toctou_strikes?: number;
  dirty_files?: Array<{
    path: string;
    reason: string;
    detail: string;
  }>;
  validation_errors?: string[];
  /** True when a mutation contract ('implementation' | 'test_generation') completed with 0 modified pointers and 0 added artifacts. */
  no_op?: boolean;
  proposed_patch_sha256?: string;
  proposed_patch_bytes?: number;
  remediation?: RemediationEnvelope;
  message: string;
}

export interface VerifyContractInput {
  contract_id: string;
  agent_id?: string;
  claim_token?: string;
}

export interface VerifyContractResult {
  ok: boolean;
  valid: boolean;
  contract_id: string;
  status: ContractStatus;
  /** True only when status === 'CLAIMED'; file validity alone does not imply fulfillability. */
  fulfillable?: boolean;
  target_agent: string;
  toctou_strike: number;
  max_toctou_strikes: number;
  dirty_files: Array<{
    path: string;
    reason: string;
    detail: string;
  }>;
  remediation?: RemediationEnvelope;
  message: string;
}

export interface ReleaseContractInput {
  contract_id: string;
  agent_id?: string;
  claim_token?: string;
  reason?: string;
}

export interface ReleaseContractResult {
  ok: boolean;
  contract_id: string;
  status: 'SUBMITTED' | 'CLAIMED' | 'TIMED_OUT';
  release_count: number;
  max_releases: number;
  remediation?: RemediationEnvelope;
  message: string;
}

export interface ExtendTtlInput {
  contract_id: string;
  agent_id?: string;
  claim_token?: string;
}

export interface ExtendTtlResult {
  ok: boolean;
  contract_id: string;
  status: 'CLAIMED' | 'TIMED_OUT';
  claimed_at?: number;
  expires_at?: number;
  extend_count: number;
  max_extends: number;
  remediation?: RemediationEnvelope;
  message: string;
}

export interface FailContractInput {
  contract_id: string;
  agent_id?: string;
  claim_token?: string;
  reason: string;
}

export interface FailContractResult {
  ok: boolean;
  contract_id: string;
  status: 'FAILED' | 'TIMED_OUT';
  remediation?: RemediationEnvelope;
  message: string;
}

export interface ProposalDriftItem {
  path: string;
  reason: 'CONTENT_CHANGED' | 'FILE_MISSING' | 'TARGET_ALREADY_EXISTS' | 'SECURITY_REJECTED';
  baseline_sha256: string | null;
  current_sha256: string | null;
  detail: string;
}

export interface ApplyContractPatchInput {
  contract_id: string;
  agent_id?: string;
  dry_run?: boolean;
  /** Optional safe local file path to export proposed_patch to without mutating workspace pointers (REQ-CLI-08). */
  export_patch_path?: string;
  /** Allow overwriting an existing regular file at export_patch_path (default: false, REQ-CLI-08). */
  force_export?: boolean;
}

export interface ApplyContractPatchResult {
  ok: boolean;
  contract_id: string;
  status:
    | 'APPLIED'
    | 'DRY_RUN_OK'
    | 'EXPORTED'
    | 'ALREADY_APPLIED'
    | 'PROPOSAL_CONFLICT'
    | 'PRECONDITION_FAILED';
  dry_run: boolean;
  proposed_patch_sha256?: string;
  proposed_patch_bytes?: number;
  exported_patch_path?: string;
  proposal_applied_at?: number;
  touched_files?: string[];
  verified_sha256?: Record<string, string>;
  drifted_files?: ProposalDriftItem[];
  git_check_error?: string;
  remediation?: RemediationEnvelope;
  message: string;
}

export interface ExportContractPatchInput {
  contract_id: string;
  output_path: string;
  force?: boolean;
  agent_id?: string;
}

export interface ExportContractPatchResult {
  ok: boolean;
  contract_id: string;
  status: 'EXPORTED' | 'PRECONDITION_FAILED';
  exported_patch_path?: string;
  proposed_patch_sha256?: string;
  proposed_patch_bytes?: number;
  proposal_applied_at?: number | null;
  remediation?: RemediationEnvelope;
  message: string;
}

export type PruneTerminalStatus =
  | 'COMPLETED'
  | 'POINTER_STALE'
  | 'VALIDATION_FAILED'
  | 'TIMED_OUT'
  | 'FAILED';

export interface PruneContractsInput {
  /** Retain terminal contracts newer than (nowMs - older_than_ms). Default: 14 days. */
  older_than_ms?: number;
  /** Optional subset of terminal statuses to prune. Active statuses (SUBMITTED/CLAIMED) are strictly forbidden. */
  statuses?: PruneTerminalStatus[];
  /** When true, clears git_patch / proposed_patch / salvaged_result_json blobs while keeping contract audit rows. */
  strip_blobs?: boolean;
  /** Preview affected rows and reclaimable blob bytes without mutating SQLite. */
  dry_run?: boolean;
  /** Run WAL TRUNCATE checkpoint + VACUUM after pruning to reclaim physical disk pages. */
  vacuum?: boolean;
}

export interface PruneContractsResult {
  ok: boolean;
  dry_run: boolean;
  mode: 'DELETE_ROWS' | 'STRIP_BLOBS';
  older_than_ms: number;
  cutoff_timestamp: number;
  matched_count: number;
  affected_count: number;
  reclaimed_blob_bytes: number;
  vacuumed: boolean;
  db_size_before_bytes: number;
  db_size_after_bytes: number;
  status_breakdown: Record<string, number>;
  message: string;
}

export interface InspectMeshStateInput {
  contract_id?: string;
  target_agent?: string;
  status?: ContractStatus | 'ACTIVE' | 'ALL';
  limit?: number;
  /** When true, includes the raw git_patch and proposed_patch strings in each inspected contract row (default: false to avoid multi-hundred-KB responses). */
  include_patch?: boolean;
}

export interface DaemonLockRow {
  id: string;
  owner_token: string;
  heartbeat_at: number;
  expires_at: number;
  metadata_json: string | null;
}

export interface AcquireDaemonLeaseInput {
  lock_id?: string;
  owner_token: string;
  ttl_sec?: number;
  metadata?: Record<string, unknown>;
}

export interface AcquireDaemonLeaseResult {
  ok: boolean;
  lock_id: string;
  owner_token: string;
  expires_at: number;
  message?: string;
}

export interface RenewDaemonLeaseInput {
  lock_id?: string;
  owner_token: string;
  ttl_sec?: number;
}

export interface RenewDaemonLeaseResult {
  ok: boolean;
  lock_id: string;
  expires_at: number;
  message?: string;
}

export interface ReleaseDaemonLeaseInput {
  lock_id?: string;
  owner_token: string;
}

export interface ReleaseDaemonLeaseResult {
  ok: boolean;
  lock_id: string;
  message?: string;
}

