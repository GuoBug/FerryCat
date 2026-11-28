#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { classifyThrownErrorRemediation, FerryCatEngine } from './engine.js';
import {
  ApplyContractPatchShape,
  DispatchContractShape,
  ExtendTtlShape,
  FailContractShape,
  FulfillContractShape,
  InspectMeshStateShape,
  PollNextTaskShape,
  ReleaseContractShape,
  VerifyContractShape,
} from './schemas.js';
import type { FerryCatRole } from './types.js';

function loadPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.6.0';
  } catch {
    return '0.6.0';
  }
}

const PKG_VERSION = loadPackageVersion();

const VALID_ROLES: ReadonlySet<FerryCatRole> = new Set(['full', 'requester', 'worker']);

export function resolveMcpRole(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): FerryCatRole {
  let cliRoleRaw: string | undefined;
  let hasCliRoleFlag = false;

  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--role') {
      hasCliRoleFlag = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        cliRoleRaw = next;
        i += 1;
      } else {
        cliRoleRaw = '';
      }
    } else if (token.startsWith('--role=')) {
      hasCliRoleFlag = true;
      cliRoleRaw = token.slice('--role='.length);
    }
  }

  if (hasCliRoleFlag) {
    const candidate = (cliRoleRaw ?? '').trim();
    if (!VALID_ROLES.has(candidate as FerryCatRole)) {
      throw new Error(
        `Invalid --role "${cliRoleRaw ?? ''}": expected one of "full", "requester", or "worker" (ADR-0007).`
      );
    }
    return candidate as FerryCatRole;
  }

  if (env.FERRYCAT_ROLE !== undefined) {
    const candidate = env.FERRYCAT_ROLE.trim();
    if (!VALID_ROLES.has(candidate as FerryCatRole)) {
      throw new Error(
        `Invalid FERRYCAT_ROLE="${env.FERRYCAT_ROLE}": expected one of "full", "requester", or "worker" (ADR-0007).`
      );
    }
    return candidate as FerryCatRole;
  }

  return 'full';
}

const ROLE_TOOL_ALLOWLIST: Readonly<Record<FerryCatRole, ReadonlySet<string>>> = {
  full: new Set([
    'dispatch_contract',
    'poll_next_task',
    'fulfill_contract',
    'inspect_mesh_state',
    'release_contract',
    'extend_ttl',
    'fail_contract',
    'verify_contract',
    'apply_contract_patch',
  ]),
  requester: new Set([
    'dispatch_contract',
    'inspect_mesh_state',
    'verify_contract',
    'apply_contract_patch',
  ]),
  worker: new Set([
    'poll_next_task',
    'verify_contract',
    'fulfill_contract',
    'extend_ttl',
    'release_contract',
    'fail_contract',
  ]),
};

export const TOOL_ANNOTATIONS: Readonly<Record<string, ToolAnnotations>> = {
  inspect_mesh_state: {
    title: 'Inspect Mesh State',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  verify_contract: {
    title: 'Verify Contract Baseline',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  dispatch_contract: {
    title: 'Dispatch Contract',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  poll_next_task: {
    title: 'Poll Next Task',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  fulfill_contract: {
    title: 'Fulfill Contract',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  release_contract: {
    title: 'Release Contract to Queue',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  extend_ttl: {
    title: 'Extend Execution TTL',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  fail_contract: {
    title: 'Fail Contract',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  apply_contract_patch: {
    title: 'Apply Contract Proposal Patch',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
};

if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log(PKG_VERSION);
  process.exit(0);
}

if (
  process.argv.includes('--help') ||
  process.argv.includes('-h') ||
  process.argv[2] === 'help'
) {
  console.log(`FerryCat MCP Stdio Server v${PKG_VERSION}
Contract-driven cross-host AI agent handoff & review bus over MCP and SQLite WAL.

Usage:
  ferrycat [--role <full|requester|worker>]   Start MCP stdio server (for IDE/Host integration)
  ferrycat --help | -h                        Show this help message
  ferrycat --version | -v                     Print version

Environment Variables:
  AGENT_NAME                      Default agent identity for this host (e.g., "antigravity", "workbuddy")
  FERRYCAT_ROLE                   Scoped MCP toolset: "full" (default), "requester", or "worker" (ADR-0007)
  FERRYCAT_DB_PATH                Custom SQLite database path (default: ~/.ferrycat/mesh.db)

Exposed MCP Tools (9 in "full" role):
  dispatch_contract               Dispatch a contract locking full-file SHA-256 pointers (with overlap detection)
  poll_next_task                  Atomically claim oldest SUBMITTED contract & verify pointers
  verify_contract                 Read-only pre-flight / post-completion check of on-disk pointer files
  fulfill_contract                Submit review or mutation deliverables (Track A read-only / Track B direct or proposal)
  apply_contract_patch            Verify baseline SHA-256 lock and atomically apply a proposal patch via git apply
  release_contract                Return CLAIMED contract to queue tail (max 3 releases)
  extend_ttl                      Heartbeat renewal of execution window (max 5 extensions)
  fail_contract                   Mark CLAIMED contract as terminal FAILED with reason
  inspect_mesh_state              Read-only query of contracts by status, ID, or target_agent

CLI Subcommands (same binary: \`npx ferrycat <command>\`):
  demo                            Zero-config sandbox walkthrough of the full lifecycle (no MCP setup)
  init                            Detect installed MCP hosts and add FerryCat to their configs
  dispatch | poll | verify | fulfill | apply | release | extend | fail | inspect | worker | daemon
  Run \`ferrycat-cli --help\` (after a global install) for the full CLI reference.`);
  process.exit(0);
}

let activeRole: FerryCatRole;
try {
  activeRole = resolveMcpRole(process.argv, process.env);
} catch (roleErr) {
  process.stderr.write(
    `[FerryCat Fatal] ${roleErr instanceof Error ? roleErr.message : String(roleErr)}\n`
  );
  process.exit(1);
}

const allowedTools = ROLE_TOOL_ALLOWLIST[activeRole];
const engine = new FerryCatEngine();

const server = new McpServer({
  name: 'ferrycat',
  version: PKG_VERSION,
});

function formatToolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  const remediation = classifyThrownErrorRemediation(err);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ ok: false, error: message, remediation }, null, 2),
      },
    ],
  };
}

function toToolResult(run: () => unknown) {
  try {
    const result = run();
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    return formatToolError(err);
  }
}

async function toAsyncToolResult(run: () => Promise<unknown>) {
  try {
    const result = await run();
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    return formatToolError(err);
  }
}

// Tool 1: dispatch_contract
if (allowedTools.has('dispatch_contract')) {
  server.registerTool(
    'dispatch_contract',
    {
      title: TOOL_ANNOTATIONS.dispatch_contract.title,
      description: `Dispatch a task or code review contract to another local AI agent host via the shared SQLite WAL mesh.

### Purpose
Registers a new contract in SUBMITTED status with full-file SHA-256 fingerprint snapshots of all target files, establishing an immutable baseline for cross-host verification and emitting active pointer overlap warnings.

### Usage Guidelines
- When to use: Use when requesting code reviews, architecture audits, implementation, or test generation from a target agent (e.g., target_agent="workbuddy" or "antigravity").
- Mutation Write Modes (ADR-0006 / ADR-0007):
  - write_mode="direct" (default for implementation / test_generation): Worker edits pointer files directly on disk and commits post-mutation SHA-256 hashes at fulfill time.
  - write_mode="proposal": Worker is forbidden from editing disk files and must deliver a unified git diff in proposed_patch; requester reviews and atomically applies it via apply_contract_patch. Recommended when concurrent agents share workspace_root.
- When NOT to use:
  - Do NOT use to claim or execute tasks (use poll_next_task).
  - Do NOT use to check task status or inspect outputs (use inspect_mesh_state).
  - Do NOT pass write_mode on read-only tasks (code_review / architecture_audit).

### Behavior & Side Effects
- Mutates local SQLite database (~/.ferrycat/mesh.db) only; makes zero network requests.
- Active Pointer Overlap Detection (ADR-0007): Checks non-expired SUBMITTED / CLAIMED contracts in the same workspace_root and populates overlapping_contracts + warning if pointer files intersect.

### Return Value
Returns { contract_id, status: 'SUBMITTED', created_at, write_mode?, files, patch_sha256?, patch_bytes?, overlapping_contracts?, warning? }.`,
      inputSchema: DispatchContractShape,
      annotations: TOOL_ANNOTATIONS.dispatch_contract,
    },
    async (args) => toToolResult(() => engine.dispatchContract(args))
  );
}

// Tool 2: poll_next_task
if (allowedTools.has('poll_next_task')) {
  server.registerTool(
    'poll_next_task',
    {
      title: TOOL_ANNOTATIONS.poll_next_task.title,
      description: `Atomically claim the oldest pending SUBMITTED contract assigned to this agent and verify local file fingerprints.

### Purpose
Retrieves and claims next available contract work for the current agent, transitioning it from SUBMITTED to CLAIMED.

### Usage Guidelines
- When to use: Call to discover and atomically take ownership of pending tasks assigned to your agent_id.
- When NOT to use:
  - Do NOT use to non-destructively inspect queue depth or monitor status without claiming (use inspect_mesh_state).
  - Do NOT use to create contracts (use dispatch_contract).
- Delivery Track Rules (check contract.task_type & contract.write_mode):
  - Read-only tasks (code_review / architecture_audit): NEVER edit pointer files on disk; place suggested diffs in structured_output.fixes (ADR-0004).
  - Mutation tasks with write_mode="direct": Edit target files on disk; post-mutation SHA-256 hashes are snapshotted at fulfill_contract (ADR-0006).
  - Mutation tasks with write_mode="proposal": NEVER edit pointer files on disk; deliver a unified diff via proposed_patch in fulfill_contract (ADR-0007).

### Return Value
- When work is claimed: { has_task: true, status: 'CLAIMED', contract: { contract_id, requester_agent, target_agent, task_type, write_mode, title, context_summary, workspace_root, pointers, contract_schema, claimed_at, exec_ttl_sec, claim_token } }.
- When stale or empty: { has_task: false, status?, stale_error?, remediation?, message? }.`,
      inputSchema: PollNextTaskShape,
      annotations: TOOL_ANNOTATIONS.poll_next_task,
    },
    async (args) => toAsyncToolResult(() => engine.pollNextTask(args))
  );
}

// Tool 3: fulfill_contract
if (allowedTools.has('fulfill_contract')) {
  server.registerTool(
    'fulfill_contract',
    {
      title: TOOL_ANNOTATIONS.fulfill_contract.title,
      description: `Submit execution or review deliverables for a CLAIMED contract under Dual-Track TOCTOU verification (ADR-0004 / ADR-0006 / ADR-0007) and Ajv JSON Schema validation.

### Purpose
Delivers task outputs, enforces track-specific workspace integrity and cryptographic SHA-256 auditing, validates structured payloads, and transitions the contract to terminal COMPLETED.

### Track-Specific Fulfillment Rules
1. **Track A — Read-Only Audit (code_review | architecture_audit, ADR-0004)**:
   - Pointer files on disk MUST remain 100% unchanged (verifyAllPointers). Pass suggested code fixes in structured_output.fixes.
   - Accidental disk edits trigger a 1-strike recoverable RETRY_NEEDED buffer (restore via git checkout/stash, call verify_contract, then retry); a 2nd dirty attempt transitions to terminal POINTER_STALE while salvaging your output.
2. **Track B1 — Direct Mutation (implementation | test_generation with write_mode="direct", default, ADR-0006)**:
   - Editing pointer files on disk and creating declared artifacts_pointers files is expected and permitted (SECURITY_REJECTED and FILE_MISSING remain hard blockers).
   - Post-mutation full-file SHA-256 hashes are committed into verified_sha256 while pointers preserves the pre-mutation baseline.
3. **Track B2 — Zero-Write Proposal Mode (implementation | test_generation with write_mode="proposal", ADR-0007)**:
   - Pointer files on disk MUST remain 100% unchanged (enforced by the same 1-strike TOCTOU guard as Track A).
   - You MUST provide a valid non-empty unified git diff (<= 512KB) in proposed_patch touching only safe workspace paths and declared existing pointer files (or new files from /dev/null). Missing or invalid patches return recoverable RETRY_NEEDED (remediation.action="FIX_PATCH_AND_RESUBMIT").

### Return Value
Returns { ok, contract_id, status: 'COMPLETED' | 'RETRY_NEEDED' | 'POINTER_STALE' | 'VALIDATION_FAILED' | 'TIMED_OUT', retry_count, max_retries, toctou_strike?, max_toctou_strikes?, dirty_files?, validation_errors?, no_op?, proposed_patch_sha256?, proposed_patch_bytes?, remediation?, message }.`,
      inputSchema: FulfillContractShape,
      annotations: TOOL_ANNOTATIONS.fulfill_contract,
    },
    async (args) => toToolResult(() => engine.fulfillContract(args))
  );
}

// Tool 4: inspect_mesh_state
if (allowedTools.has('inspect_mesh_state')) {
  server.registerTool(
    'inspect_mesh_state',
    {
      title: TOOL_ANNOTATIONS.inspect_mesh_state.title,
      description: `Strictly read-only query of contracts, execution progress, outputs, proposal patches, diagnostic counters, and failure causes.

### Purpose
Provides comprehensive observability into the multi-agent mesh state without acquiring database write locks or mutating rows.

### Behavior & Side Effects
- Zero side effects: Pure read-only SELECT query against local SQLite WAL. Never alters rows or triggers sweeps.
- Pass include_patch=true to expand raw git_patch and proposed_patch payloads (omitted by default to conserve context tokens).

### Return Value
Returns { total_returned, contracts: Array<{ contract_id, requester_agent, target_agent, task_type, write_mode, title, status, is_logically_expired, created_at, claimed_at, completed_at, proposal_applied_at, retry_count, extend_count, release_count, toctou_strike, result_summary, structured_output, artifacts_pointers, proposed_patch_sha256, proposed_patch_bytes, proposed_patch?, error_reason, salvaged_result, verified_sha256 }> }.`,
      inputSchema: InspectMeshStateShape,
      annotations: TOOL_ANNOTATIONS.inspect_mesh_state,
    },
    async (args) => toToolResult(() => engine.inspectMeshState(args))
  );
}

// Tool 5: release_contract
if (allowedTools.has('release_contract')) {
  server.registerTool(
    'release_contract',
    {
      title: TOOL_ANNOTATIONS.release_contract.title,
      description: `Hand a CLAIMED contract back to the queue tail as SUBMITTED with a fresh queue window.

### Behavior & Side Effects
- Mutates database: Resets claimed_at=NULL, claim_token=NULL, updates queued_at=nowMs, resets extend_count=0 and toctou_strike=0, and increments release_count.
- Preserves contract-level retry_count so schema validation retries cannot be laundered across releases.
- Limits: Maximum 3 releases per contract; refused once past created_at + 4 * queue_ttl_sec.

### Return Value
Returns { ok, contract_id, status: 'SUBMITTED' | 'CLAIMED' | 'TIMED_OUT', release_count, max_releases, remediation?, message }.`,
      inputSchema: ReleaseContractShape,
      annotations: TOOL_ANNOTATIONS.release_contract,
    },
    async (args) => toToolResult(() => engine.releaseContract(args))
  );
}

// Tool 6: extend_ttl
if (allowedTools.has('extend_ttl')) {
  server.registerTool(
    'extend_ttl',
    {
      title: TOOL_ANNOTATIONS.extend_ttl.title,
      description: `Heartbeat renewal for long-running execution: restarts the active execution window of a CLAIMED contract.

### Behavior & Side Effects
- Mutates database: Resets claimed_at=nowMs and increments extend_count (max 5 renewals per holder, bounded by created_at + 4 * queue_ttl_sec).

### Return Value
Returns { ok, contract_id, status: 'CLAIMED' | 'TIMED_OUT', claimed_at?, expires_at?, extend_count, max_extends, remediation?, message }.`,
      inputSchema: ExtendTtlShape,
      annotations: TOOL_ANNOTATIONS.extend_ttl,
    },
    async (args) => toToolResult(() => engine.extendTtl(args))
  );
}

// Tool 7: fail_contract
if (allowedTools.has('fail_contract')) {
  server.registerTool(
    'fail_contract',
    {
      title: TOOL_ANNOTATIONS.fail_contract.title,
      description: `Explicitly mark a CLAIMED contract as terminal FAILED with a mandatory failure reason.

### Behavior & Side Effects
- Destructive terminal transition: Sets status='FAILED', error_reason='WORKER_FAILED: <reason>', and completed_at=nowMs.

### Return Value
Returns { ok, contract_id, status: 'FAILED' | 'TIMED_OUT', remediation?, message }.`,
      inputSchema: FailContractShape,
      annotations: TOOL_ANNOTATIONS.fail_contract,
    },
    async (args) => toToolResult(() => engine.failContract(args))
  );
}

// Tool 8: verify_contract
if (allowedTools.has('verify_contract')) {
  server.registerTool(
    'verify_contract',
    {
      title: TOOL_ANNOTATIONS.verify_contract.title,
      description: `Read-only pre-flight and post-completion consistency check (ADR-0004 / ADR-0006 / ADR-0007): audits on-disk pointer files against the contract's SHA-256 baseline or committed post-mutation snapshot.

### Behavior & Side Effects
- Zero side effects: Pure read-only operation. Never updates SQLite state and never consumes a TOCTOU strike.
- Track-aware verification:
  - Read-only tasks & CLAIMED write_mode="proposal" contracts: checks immutable baseline SHA-256.
  - CLAIMED write_mode="direct" mutation contracts: checks path safety & file existence while reporting modified files.
  - COMPLETED mutation contracts: verifies on-disk files against committed verified_sha256.

### Return Value
Returns { ok: true, valid, fulfillable, contract_id, status, target_agent, toctou_strike, max_toctou_strikes, dirty_files, remediation?, message }.`,
      inputSchema: VerifyContractShape,
      annotations: TOOL_ANNOTATIONS.verify_contract,
    },
    async (args) => toToolResult(() => engine.verifyContract(args))
  );
}

// Tool 9: apply_contract_patch (ADR-0007)
if (allowedTools.has('apply_contract_patch')) {
  server.registerTool(
    'apply_contract_patch',
    {
      title: TOOL_ANNOTATIONS.apply_contract_patch.title,
      description: `Verify the cryptographic dispatch baseline SHA-256 lock and atomically apply a COMPLETED contract's proposed_patch to workspace_root via git apply (ADR-0007).

### Purpose
Completes the zero-write proposal loop (write_mode="proposal") by allowing the requester host to dry-run or atomically land a worker's unified diff only when the local baseline has not drifted.

### Strict Preconditions & Safety Gates
1. Contract must be in COMPLETED status with write_mode="proposal", non-empty proposed_patch, and proposal_applied_at === null (refuses duplicate application with ALREADY_APPLIED).
2. Baseline Drift Lock: Every existing pointer file touched by proposed_patch must currently match its exact dispatched SHA-256 in pointers_json, and newly created files must not already exist on disk. Any drift immediately aborts with status="PROPOSAL_CONFLICT" (zero fuzzy merging, zero overwrites).
3. Runs "git apply --check" in workspace_root; when dry_run is false, executes "git apply", computes post-apply SHA-256 hashes into verified_sha256, and records proposal_applied_at.

### Return Value
Returns { ok, contract_id, status: 'APPLIED' | 'DRY_RUN_OK' | 'ALREADY_APPLIED' | 'PROPOSAL_CONFLICT' | 'PRECONDITION_FAILED', dry_run, proposed_patch_sha256?, proposal_applied_at?, touched_files?, verified_sha256?, drifted_files?, git_check_error?, remediation?, message }.`,
      inputSchema: ApplyContractPatchShape,
      annotations: TOOL_ANNOTATIONS.apply_contract_patch,
    },
    async (args) => toToolResult(() => engine.applyContractPatch(args))
  );
}

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[FerryCat Fatal] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
