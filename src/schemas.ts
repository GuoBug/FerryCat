import { z } from 'zod';

export const MAX_JSON_PAYLOAD_BYTES = 1024 * 1024; // 1MB limit (FC-302)
export const MAX_JSON_DEPTH = 32; // Max nesting depth limit (FC-302)
export const MAX_GIT_PATCH_BYTES = 512 * 1024; // 512KB limit for self-contained git patches (FC-202)

export function measureJsonDepth(val: unknown, currentDepth: number = 0): number {
  if (currentDepth > MAX_JSON_DEPTH) return currentDepth;
  if (typeof val !== 'object' || val === null) return currentDepth;
  let max = currentDepth;
  if (Array.isArray(val)) {
    for (const item of val) {
      const d = measureJsonDepth(item, currentDepth + 1);
      if (d > max) max = d;
      if (max > MAX_JSON_DEPTH) return max;
    }
  } else {
    for (const key of Object.keys(val as Record<string, unknown>)) {
      const d = measureJsonDepth((val as Record<string, unknown>)[key], currentDepth + 1);
      if (d > max) max = d;
      if (max > MAX_JSON_DEPTH) return max;
    }
  }
  return max;
}

export function validateJsonPayload(val: unknown): { valid: boolean; error?: string } {
  if (val === undefined || val === null) return { valid: true };
  const depth = measureJsonDepth(val);
  if (depth > MAX_JSON_DEPTH) {
    return {
      valid: false,
      error: `JSON payload nesting depth (${depth}) exceeds maximum allowed depth of ${MAX_JSON_DEPTH} (FC-302).`,
    };
  }
  try {
    const serialized = JSON.stringify(val);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > MAX_JSON_PAYLOAD_BYTES) {
      return {
        valid: false,
        error: `JSON payload size (${bytes} bytes) exceeds maximum allowed limit of ${MAX_JSON_PAYLOAD_BYTES} bytes (1MB) (FC-302).`,
      };
    }
  } catch (err) {
    return {
      valid: false,
      error: `JSON payload could not be serialized: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { valid: true };
}

export const DispatchContractShape = {
  requester_agent: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Requester agent identifier. Defaults to AGENT_NAME env var (e.g., "antigravity", "workbuddy").'),
  target_agent: z
    .string()
    .min(1)
    .max(64)
    .describe('Target worker agent identifier expected to claim and execute this contract (e.g., "workbuddy", "antigravity").'),
  task_type: z
    .enum(['code_review', 'architecture_audit', 'implementation', 'test_generation'])
    .describe(
      'Type of contract task. Tiered default execution TTL: 1800s for code_review/architecture_audit, 300s for implementation/test_generation.'
    ),
  title: z
    .string()
    .min(1)
    .max(120)
    .describe('Concise contract title (1-120 chars) summarizing the goal of the request.'),
  context_summary: z
    .string()
    .min(1)
    .max(20000)
    .describe(
      'Detailed task instructions, audit focus areas, architectural constraints, and background context for the worker agent (1-20000 chars).'
    ),
  workspace_root: z
    .string()
    .min(1)
    .max(512)
    .describe(
      'Absolute canonical path to the shared local workspace directory accessible by both hosts (e.g. "F:/git/FerryCat"). Path escapes and sensitive files are blocked.'
    ),
  pointers: z
    .array(
      z.object({
        path: z
          .string()
          .min(1)
          .max(512)
          .describe(
            'File path relative to workspace_root. Must exist on disk. Sensitive files (.env*, *.pem, *.key, id_rsa*, *credentials*, *secret*, .npmrc, .git/config) and path escapes are strictly rejected.'
          ),
        line_range: z
          .tuple([z.number().int().positive(), z.number().int().positive()])
          .optional()
          .describe('Optional [startLine, endLine] 1-based inclusive line range focus for the task.'),
      })
    )
    .min(1)
    .max(50)
    .describe('Array of 1 to 50 target file pointers hashed with full-file SHA-256 and snapshot boundaries for tamper detection.'),
  contract_schema: z
    .record(z.unknown())
    .optional()
    .refine((val) => !val || validateJsonPayload(val).valid, {
      message: 'contract_schema must not exceed 1MB serialized or 32 levels of nesting (FC-302)',
    })
    .describe(
      'Optional Draft-07 JSON Schema that structured_output must validate against. Bounded to 1MB and max 32 depth (FC-302).'
    ),
  queue_ttl_sec: z
    .number()
    .int()
    .positive()
    .max(86400)
    .optional()
    .describe('Queue expiration TTL in seconds while status is SUBMITTED (default: 1800s / 30m). Transitions to TIMED_OUT if unclaimed before expiry.'),
  exec_ttl_sec: z
    .number()
    .int()
    .positive()
    .max(7200)
    .optional()
    .describe(
      'Execution TTL in seconds once CLAIMED (default: 1800s for review/audit, 300s for implementation/test). Worker must fulfill, extend, release, or fail within this window.'
    ),
  git_patch: z
    .string()
    .min(1)
    .optional()
    .refine(
      (val) => !val || (val.trim().length > 0 && !val.includes('\0') && Buffer.byteLength(val, 'utf8') <= MAX_GIT_PATCH_BYTES),
      {
        message: `git_patch must be non-empty UTF-8 text without null bytes and must not exceed ${MAX_GIT_PATCH_BYTES} bytes (512KB) (FC-202)`,
      }
    )
    .describe(
      'Optional unified git diff patch payload (max 512KB, FC-202) enabling self-contained cross-branch or disjoint workspace reviews without requiring identical on-disk working tree state.'
    ),
  write_mode: z
    .enum(['direct', 'proposal'])
    .optional()
    .describe(
      'Mutation delivery mode for "implementation" | "test_generation" contracts (ADR-0007). Defaults to "direct" (worker edits pointer files in place per ADR-0006). Set "proposal" to forbid worker disk edits and require delivering a unified diff via proposed_patch for requester-controlled atomic apply.'
    ),
};

export const PollNextTaskShape = {
  agent_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Worker agent identifier claiming tasks (defaults to AGENT_NAME env var, e.g., "workbuddy").'),
};

export const FulfillContractShape = {
  contract_id: z
    .string()
    .min(1)
    .max(128)
    .describe('The contract ID returned by poll_next_task that is currently in CLAIMED status.'),
  agent_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Worker agent identifier. Must match the contract target_agent (defaults to AGENT_NAME env var).'),
  claim_token: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Exclusive lease token returned in contract.claim_token by poll_next_task (FC-301). Mutating operations must provide matching claim_token to prevent cross-worker interference.'
    ),
  result_summary: z
    .string()
    .min(1)
    .max(20000)
    .describe('Detailed markdown or plain text summary of review findings, implementation details, or test execution outcomes (1-20000 chars).'),
  structured_output: z
    .record(z.unknown())
    .optional()
    .refine((val) => !val || validateJsonPayload(val).valid, {
      message: 'structured_output must not exceed 1MB serialized or 32 levels of nesting (FC-302)',
    })
    .describe(
      'Structured JSON payload matching contract_schema. Bounded to 1MB and max 32 depth (FC-302). For code reviews, pass proposed patches in fixes: [{ path, patch, description }] rather than editing pointer files directly (ADR-0004).'
    ),
  artifacts_pointers: z
    .array(
      z.object({
        path: z.string().min(1).max(512).describe('File path of created or modified artifact relative to workspace_root'),
        description: z.string().min(1).max(1000).describe('Description of the artifact and its role'),
      })
    )
    .max(50)
    .optional()
    .describe('Optional pointers to new or modified artifact files created during task execution (max 50 files).'),
  proposed_patch: z
    .string()
    .optional()
    .describe(
      `Unified git diff patch payload (max ${MAX_GIT_PATCH_BYTES} bytes / 512KB, ADR-0007) required when fulfilling a contract dispatched with write_mode="proposal". Do NOT modify pointer files on disk in proposal mode; submit all file edits and new files in this unified diff.`
    ),
};

export const VerifyContractShape = {
  contract_id: z
    .string()
    .min(1)
    .max(128)
    .describe(
      'The contract ID whose on-disk pointer files should be verified against the baseline SHA-256 snapshot without mutating contract state.'
    ),
  agent_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Optional caller agent identifier for audit logging. Does not restrict read-only verification.'),
  claim_token: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional lease token for caller verification (FC-301).'),
};

export const ReleaseContractShape = {
  contract_id: z
    .string()
    .min(1)
    .max(128)
    .describe('The CLAIMED contract ID to release back to the queue tail as SUBMITTED.'),
  agent_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Current holder agent identifier. Must match target_agent of the claimed contract (defaults to AGENT_NAME env var).'),
  claim_token: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Exclusive lease token returned in contract.claim_token by poll_next_task (FC-301).'),
  reason: z
    .string()
    .min(1)
    .max(2000)
    .optional()
    .describe('Optional reason for releasing (e.g., "wrong context", "missing tool", "switching git branch"). Appended to error_reason history.'),
};

export const ExtendTtlShape = {
  contract_id: z
    .string()
    .min(1)
    .max(128)
    .describe('The CLAIMED contract ID whose active execution window should be renewed.'),
  agent_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Current holder agent identifier. Must match target_agent of the claimed contract (defaults to AGENT_NAME env var).'),
  claim_token: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Exclusive lease token returned in contract.claim_token by poll_next_task (FC-301).'),
};

export const FailContractShape = {
  contract_id: z
    .string()
    .min(1)
    .max(128)
    .describe('The CLAIMED contract ID to mark as terminal FAILED.'),
  agent_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Current holder agent identifier. Must match target_agent of the claimed contract (defaults to AGENT_NAME env var).'),
  claim_token: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Exclusive lease token returned in contract.claim_token by poll_next_task (FC-301).'),
  reason: z
    .string()
    .min(1)
    .max(2000)
    .describe('Mandatory explanation of why the task cannot be completed. Stored in error_reason for the requester.'),
};

export const InspectMeshStateShape = {
  contract_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional specific contract_id to inspect single contract details, counters, errors, and output payloads.'),
  target_agent: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Optional filter by target worker agent identifier (e.g., "workbuddy") to view pending or completed queue items.'),
  status: z
    .enum([
      'SUBMITTED',
      'CLAIMED',
      'COMPLETED',
      'POINTER_STALE',
      'VALIDATION_FAILED',
      'TIMED_OUT',
      'FAILED',
      'ACTIVE',
      'ALL',
    ])
    .optional()
    .describe('Filter by status (default: ALL)'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Maximum number of records to return (default: 10)'),
  include_patch: z
    .boolean()
    .optional()
    .describe(
      'When true, includes the raw git_patch and proposed_patch strings in each inspected contract (default: false to avoid large inline responses).'
    ),
};

export const ApplyContractPatchShape = {
  contract_id: z
    .string()
    .min(1)
    .max(128)
    .describe(
      'The COMPLETED contract ID carrying a worker-submitted proposed_patch (write_mode="proposal", ADR-0007).'
    ),
  agent_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Optional caller agent identifier for audit attribution (defaults to AGENT_NAME env var).'),
  dry_run: z
    .boolean()
    .optional()
    .describe(
      'When true, verifies the cryptographic baseline SHA-256 lock and runs `git apply --check` without modifying any workspace files or database state (default: false).'
    ),
  export_patch_path: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      'Optional local file path to safely export proposed_patch for manual inspection or conflict resolution without applying to the workspace (REQ-CLI-08).'
    ),
  force_export: z
    .boolean()
    .optional()
    .describe('When true with export_patch_path, allows overwriting an existing non-sensitive file (default: false).'),
};

export const PruneTerminalStatusEnum = z.enum([
  'COMPLETED',
  'POINTER_STALE',
  'VALIDATION_FAILED',
  'TIMED_OUT',
  'FAILED',
]);

export const PruneContractsShape = {
  older_than_ms: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Prune terminal contracts older than this age in milliseconds (default: 14 days).'),
  statuses: z
    .array(PruneTerminalStatusEnum)
    .min(1)
    .optional()
    .describe('Optional subset of terminal statuses to prune. SUBMITTED and CLAIMED are strictly excluded.'),
  strip_blobs: z
    .boolean()
    .optional()
    .describe('Null out large patch/salvage text blobs while retaining contract audit metadata rows (default: false).'),
  dry_run: z
    .boolean()
    .optional()
    .describe('Preview matched contract count and reclaimable bytes without mutating SQLite (default: false).'),
  vacuum: z
    .boolean()
    .optional()
    .describe('Run WAL truncate checkpoint and SQLite VACUUM after pruning (default: false).'),
};

export const DispatchContractSchema = z.object(DispatchContractShape);
export const PollNextTaskSchema = z.object(PollNextTaskShape);
export const FulfillContractSchema = z.object(FulfillContractShape);
export const VerifyContractSchema = z.object(VerifyContractShape);
export const ReleaseContractSchema = z.object(ReleaseContractShape);
export const ExtendTtlSchema = z.object(ExtendTtlShape);
export const FailContractSchema = z.object(FailContractShape);
export const InspectMeshStateSchema = z.object(InspectMeshStateShape);
export const ApplyContractPatchSchema = z.object(ApplyContractPatchShape);
export const PruneContractsSchema = z.object(PruneContractsShape).strict();

export const WorkerCommandShape = {
  agent_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Worker agent identifier (defaults to AGENT_NAME env var)'),
  mode: z
    .enum(['watch', 'claim', 'exec'])
    .optional()
    .describe(
      'Explicit worker behavior mode: "watch" (persistent non-claiming notifier), "claim" (single-shot claim and exit), or "exec" (auto-claim and run --exec / --exec-file)'
    ),
  once: z
    .boolean()
    .optional()
    .describe('Run single poll attempt and exit immediately (Subprocess-per-Task mode)'),
  interval_ms: z
    .number()
    .int()
    .min(100)
    .max(60000)
    .optional()
    .describe('Polling interval in milliseconds for persistent worker loop (default: 1000)'),
  exec: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      'Shell command string to execute upon task claim (UNSAFE: executes via system shell, contract JSON piped via stdin). Prefer --exec-file for scripts.'
    ),
  exec_file: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      'Recommended script file (.js/.mjs/.cjs/.ts/.ps1/.sh) to execute directly via execFile without shell quote escaping or injection risks.'
    ),
  pass_env: z
    .array(z.string().min(1).max(128))
    .optional()
    .describe('List of explicit host environment variable names to forward into child execution environment (CK-06)'),
  delivery: z
    .enum(['auto', 'envelope'])
    .optional()
    .describe(
      'REQ-ENG-04 stdout delivery mode: "auto" (default; envelope, legacy result_summary/structured_output keys, or plain text) or "envelope" (only {"ferrycat_delivery": {...}} is accepted).'
    ),
  isolation: z
    .enum(['none', 'worktree'])
    .optional()
    .describe(
      'ADR-0008 execution isolation mode: "none" (default; runs against workspace_root) or "worktree" (runs inside an ephemeral detached git worktree and harvests patches or validated file changes).'
    ),
};

export const WorkerCommandSchema = z.object(WorkerCommandShape).strict();

export const HandlerDefinitionSchema = z
  .object({
    exec_file: z
      .string()
      .min(1)
      .max(1024)
      .describe('Absolute or workspace-relative path to handler script file (disallows arbitrary shell execution)'),
    pass_env: z.array(z.string().min(1).max(128)).optional(),
    args: z.array(z.string()).optional(),
    delivery: z.enum(['auto', 'envelope']).optional(),
    isolation: z.enum(['none', 'worktree']).optional(),
  })
  .strict();

export const AgentConfigSchema = z
  .object({
    handlers: z.record(
      z.enum(['code_review', 'architecture_audit', 'implementation', 'test_generation']),
      HandlerDefinitionSchema
    ),
    default_handler: HandlerDefinitionSchema.optional(),
  })
  .strict();

export const DaemonConfigSchema = z
  .object({
    lock_id: z.string().min(1).max(64).default('global'),
    lease_ttl_sec: z.number().int().min(5).max(300).default(30),
    heartbeat_interval_ms: z.number().int().min(1000).max(30000).default(5000),
    poll_interval_ms: z.number().int().min(200).max(30000).default(1000),
    notify: z.boolean().default(true),
    webhook_url: z
      .string()
      .url()
      .max(512)
      .optional()
      .describe(
        'Optional HTTP endpoint receiving daemon lifecycle events as JSON (FC-403). Falls back to the FERRYCAT_WEBHOOK_URL environment variable. Delivery is fire-and-forget with a 3s timeout; failures are swallowed so notifications can never affect lifecycle correctness.'
      ),
    journal_path: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe(
        'Optional path to the write-ahead crash recovery journal file (default: daemon-journal.jsonl alongside mesh.db).'
      ),
  })
  .strict()
  .refine(
    (data) => data.heartbeat_interval_ms <= Math.floor((data.lease_ttl_sec * 1000) / 2),
    {
      message: 'heartbeat_interval_ms must be at most half of lease_ttl_sec (e.g. heartbeat <= TTL / 2) to ensure safe lease renewal margin',
      path: ['heartbeat_interval_ms'],
    }
  );

export const FerryCatConfigFileSchema = z
  .object({
    version: z.literal(1).default(1),
    daemon: DaemonConfigSchema.default({}),
    agents: z.record(z.string().min(1).max(64), AgentConfigSchema).default({}),
  })
  .strict();

export type FerryCatConfigFile = z.infer<typeof FerryCatConfigFileSchema>;
export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type HandlerDefinition = z.infer<typeof HandlerDefinitionSchema>;

