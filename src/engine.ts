import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertSafeExportPath,
  assertSafeGitPatch,
  assertSafePointerPath,
  assertSafeProposalPatch,
  canonicalPointerKey,
  computeFingerprints,
  computeFullFileSha256,
  normalizeRelPointerPath,
  SecurityPolicyError,
  verifyAllPointers,
  verifyAndSnapshotMutationPointers,
  verifyCommittedMutationSnapshot,
  verifyFingerprintsWithRetry,
} from './fingerprint.js';
import { validateContractOutput } from './schema-validator.js';
import { MAX_GIT_PATCH_BYTES, MAX_JSON_PAYLOAD_BYTES, validateJsonPayload } from './schemas.js';
import type {
  AcquireDaemonLeaseInput,
  AcquireDaemonLeaseResult,
  ApplyContractPatchInput,
  ApplyContractPatchResult,
  ContractRow,
  DaemonLockRow,
  DispatchContractInput,
  DispatchContractResult,
  ExportContractPatchInput,
  ExportContractPatchResult,
  ExtendTtlInput,
  ExtendTtlResult,
  FailContractInput,
  FailContractResult,
  FileFingerprint,
  FulfillContractInput,
  FulfillContractResult,
  InspectMeshStateInput,
  OverlappingContractWarning,
  PollNextTaskInput,
  PollNextTaskResult,
  ProposalDriftItem,
  PruneContractsInput,
  PruneContractsResult,
  PruneTerminalStatus,
  ReleaseContractInput,
  ReleaseContractResult,
  ReleaseDaemonLeaseInput,
  ReleaseDaemonLeaseResult,
  RemediationEnvelope,
  RenewDaemonLeaseInput,
  RenewDaemonLeaseResult,
  TaskType,
  VerifyContractInput,
  VerifyContractResult,
  WriteMode,
} from './types.js';

/** Default queue window (SUBMITTED) in seconds. */
export const DEFAULT_QUEUE_TTL_SEC = 1800;

/**
 * Tiered default execution window (CLAIMED) per task type.
 * Review/audit work usually involves deep reasoning or a human in the loop,
 * while implementation/test generation is expected to run as an automated pipeline.
 */
export const DEFAULT_EXEC_TTL_SEC_BY_TASK_TYPE: Readonly<Record<TaskType, number>> = {
  code_review: 1800,
  architecture_audit: 1800,
  implementation: 300,
  test_generation: 300,
};

/** Max extend_ttl calls per holder (counter resets when the contract is released). */
export const MAX_TTL_EXTENSIONS = 5;

/** Max times a contract may be released back to the queue before the holder must fail it. */
export const MAX_RELEASES = 3;

/**
 * Number of TOCTOU-blocked fulfill attempts TOLERATED before transitioning to
 * terminal POINTER_STALE (ADR-0004). Exact counting semantics:
 *
 *   attempt N where N <= MAX_TOCTOU_STRIKES  -> RETRY_NEEDED (contract stays CLAIMED,
 *                                               window renewed so files can be restored)
 *   attempt N where N >  MAX_TOCTOU_STRIKES  -> POINTER_STALE (terminal, payload salvaged)
 *
 * With MAX_TOCTOU_STRIKES = 1 the holder gets exactly ONE recoverable rejection:
 * the 1st blocked fulfill is recoverable, the 2nd is terminal. Do not describe this
 * as "Strike 1 and Strike 2" as though two independent chances existed.
 */
export const MAX_TOCTOU_STRIKES = 1;

/**
 * extend_ttl is refused once now >= created_at + LIFETIME_QUEUE_TTL_MULTIPLIER * queue_ttl_sec,
 * bounding the total lifetime of a contract even under a misbehaving heartbeat loop.
 */
export const LIFETIME_QUEUE_TTL_MULTIPLIER = 4;

/** SQL expression for the start of the current queue window (NULL-safe for rows from older hosts). */
const QUEUE_START_SQL = 'COALESCE(queued_at, created_at)';

export function resolveWriteMode(row: { write_mode?: string | null }): WriteMode {
  return row.write_mode === 'proposal' ? 'proposal' : 'direct';
}

export function classifyThrownErrorRemediation(err: unknown): RemediationEnvelope {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof SecurityPolicyError) {
    return {
      action: 'DO_NOT_RETRY',
      retryable: false,
      hint: message,
    };
  }
  if (
    /NOT_A_UNIFIED_DIFF|EMPTY_PATCH_HUNKS|EMPTY_PATCH_CONTENT|PATCH_DOES_NOT_COVER_POINTERS|MALFORMED_HUNK_HEADER|MALFORMED_PATCH_HEADER|INVALID_PATCH_PREFIX|INCONSISTENT_PATCH_HEADERS|BINARY_PATCH_UNSUPPORTED|UNDECLARED_PATCH_TARGET|git_patch must be a non-empty|git_patch size .* exceeds/i.test(
      message
    )
  ) {
    return {
      action: 'FIX_PATCH_AND_RESUBMIT',
      retryable: true,
      hint: message,
    };
  }
  return {
    action: 'DO_NOT_RETRY',
    retryable: false,
    hint: message,
  };
}

function buildBoundedSalvageJson(
  input: FulfillContractInput,
  nowMs: number,
  extra: Record<string, unknown>
): string {
  let boundedProposedPatch: string | undefined;
  let proposedPatchTruncated = false;

  if (typeof input.proposed_patch === 'string') {
    const rawBuf = Buffer.from(input.proposed_patch, 'utf8');
    if (rawBuf.byteLength > MAX_GIT_PATCH_BYTES) {
      boundedProposedPatch = rawBuf.subarray(0, MAX_GIT_PATCH_BYTES).toString('utf8');
      proposedPatchTruncated = true;
    } else {
      boundedProposedPatch = input.proposed_patch;
    }
  }

  return JSON.stringify({
    result_summary: input.result_summary,
    structured_output: input.structured_output ?? null,
    artifacts_pointers: input.artifacts_pointers ?? null,
    ...(boundedProposedPatch !== undefined
      ? {
          proposed_patch: boundedProposedPatch,
          ...(proposedPatchTruncated ? { proposed_patch_truncated: true } : {}),
        }
      : {}),
    ...extra,
    salvaged_at: nowMs,
  });
}

function buildSanitizedGitApplyEnv(resolvedWorkspace: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const stripKeys = new Set([
    'git_dir',
    'git_work_tree',
    'git_index_file',
    'git_object_directory',
    'git_alternate_object_directories',
    'git_common_dir',
    'git_prefix',
  ]);
  for (const key of Object.keys(env)) {
    if (stripKeys.has(key.toLowerCase())) {
      delete env[key];
    }
  }

  const baseCandidates = new Set<string>([resolvedWorkspace]);
  try {
    baseCandidates.add(fs.realpathSync(resolvedWorkspace));
  } catch {
    // ignore if workspace cannot be resolved
  }
  try {
    if (typeof fs.realpathSync.native === 'function') {
      baseCandidates.add(fs.realpathSync.native(resolvedWorkspace));
    }
  } catch {
    // ignore native realpath errors
  }

  const ceilingSet = new Set<string>();
  const addWithDriveCaseVariants = (dirPath: string): void => {
    if (!dirPath) return;
    ceilingSet.add(dirPath);
    if (process.platform === 'win32' && /^[a-zA-Z]:/.test(dirPath)) {
      const upper = dirPath[0].toUpperCase() + dirPath.slice(1);
      const lower = dirPath[0].toLowerCase() + dirPath.slice(1);
      ceilingSet.add(upper);
      ceilingSet.add(lower);
      ceilingSet.add(upper.replace(/\\/g, '/'));
      ceilingSet.add(lower.replace(/\\/g, '/'));
    }
  };

  // In Git's longest_ancestor_length(), GIT_CEILING_DIRECTORIES matches proper ancestors of cwd.
  // Include dirname(workspace) (and workspace itself) so git never climbs into parent repositories.
  for (const cand of baseCandidates) {
    addWithDriveCaseVariants(cand);
    addWithDriveCaseVariants(path.dirname(cand));
  }

  if (env.GIT_CEILING_DIRECTORIES) {
    for (const existing of env.GIT_CEILING_DIRECTORIES.split(path.delimiter)) {
      if (existing.trim()) {
        ceilingSet.add(existing.trim());
      }
    }
  }

  env.GIT_CEILING_DIRECTORIES = Array.from(ceilingSet).join(path.delimiter);
  return env;
}

function parseGitApplyNumstatPaths(stdout: string): string[] {
  const paths: string[] = [];
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) {
      i += 1;
      continue;
    }
    const firstTab = tok.indexOf('\t');
    const secondTab = firstTab >= 0 ? tok.indexOf('\t', firstTab + 1) : -1;
    if (secondTab >= 0) {
      const inlinePath = tok.slice(secondTab + 1);
      if (inlinePath.length > 0) {
        paths.push(inlinePath);
        i += 1;
      } else {
        const prePath = tokens[i + 1] ?? '';
        const postPath = tokens[i + 2] ?? '';
        if (prePath) paths.push(prePath);
        if (postPath) paths.push(postPath);
        i += 3;
      }
    } else {
      i += 1;
    }
  }
  return paths;
}

export function expandTilde(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed === '~') {
    return os.homedir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveDbPath(customDbPath?: string): string {
  if (customDbPath) {
    return path.resolve(expandTilde(customDbPath));
  }
  if (process.env.FERRYCAT_DB_PATH) {
    return path.resolve(expandTilde(process.env.FERRYCAT_DB_PATH));
  }
  if (process.env.MESH_DB_DIR) {
    return path.resolve(expandTilde(process.env.MESH_DB_DIR), 'mesh.db');
  }
  return path.join(os.homedir(), '.ferrycat', 'mesh.db');
}

export interface FerryCatEngineOptions {
  dbPath?: string;
  defaultAgentName?: string;
  fingerprintRetryDelayMs?: number;
  strictLeaseTokens?: boolean;
}

export class FerryCatEngine {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly defaultAgentName?: string;
  private readonly fingerprintRetryDelayMs: number;
  public readonly strictLeaseTokens: boolean;

  constructor(options: FerryCatEngineOptions = {}) {
    this.assertNodeVersion();
    this.dbPath = resolveDbPath(options.dbPath);
    this.defaultAgentName = options.defaultAgentName ?? process.env.AGENT_NAME;
    this.fingerprintRetryDelayMs = options.fingerprintRetryDelayMs ?? 150;
    this.strictLeaseTokens = options.strictLeaseTokens ?? true;

    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private assertNodeVersion(): void {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 5)) {
      throw new Error(
        `FerryCat requires Node.js >= 22.5.0 (current: ${process.version}). Please upgrade Node or configure MCP command to use Node >= 22.5 with --experimental-sqlite.`
      );
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS contracts (
        id TEXT PRIMARY KEY,
        requester_agent TEXT NOT NULL,
        target_agent TEXT NOT NULL,
        task_type TEXT NOT NULL,
        title TEXT NOT NULL,
        context_summary TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        pointers_json TEXT NOT NULL,
        contract_schema_json TEXT,
        status TEXT NOT NULL DEFAULT 'SUBMITTED',
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 2,
        queue_ttl_sec INTEGER NOT NULL DEFAULT 1800,
        exec_ttl_sec INTEGER NOT NULL DEFAULT 300,
        result_summary TEXT,
        structured_output_json TEXT,
        artifacts_pointers_json TEXT,
        verified_sha256_json TEXT,
        error_reason TEXT,
        created_at INTEGER NOT NULL,
        queued_at INTEGER,
        claimed_at INTEGER,
        completed_at INTEGER,
        extend_count INTEGER NOT NULL DEFAULT 0,
        release_count INTEGER NOT NULL DEFAULT 0,
        toctou_strike INTEGER NOT NULL DEFAULT 0,
        salvaged_result_json TEXT,
        claim_token TEXT,
        git_patch TEXT,
        patch_sha256 TEXT,
        write_mode TEXT DEFAULT 'direct',
        proposed_patch TEXT,
        proposed_patch_sha256 TEXT,
        proposal_applied_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_contracts_poll
      ON contracts(target_agent, status, created_at);

      CREATE TABLE IF NOT EXISTS daemon_locks (
        id TEXT PRIMARY KEY,
        owner_token TEXT NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        metadata_json TEXT
      );
    `);

    // Additive, idempotent column migrations for databases created by older FerryCat versions.
    // Older hosts sharing the same mesh.db keep working: they simply leave the new columns at defaults.
    const migrations: Array<[column: string, ddl: string]> = [
      ['verified_sha256_json', 'TEXT'],
      ['queued_at', 'INTEGER'],
      ['extend_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['release_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['toctou_strike', 'INTEGER NOT NULL DEFAULT 0'],
      ['salvaged_result_json', 'TEXT'],
      ['claim_token', 'TEXT'],
      ['git_patch', 'TEXT'],
      ['patch_sha256', 'TEXT'],
      ['write_mode', "TEXT DEFAULT 'direct'"],
      ['proposed_patch', 'TEXT'],
      ['proposed_patch_sha256', 'TEXT'],
      ['proposal_applied_at', 'INTEGER'],
    ];
    const existingColumns = new Set(
      (this.db.prepare('PRAGMA table_info(contracts)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    for (const [column, ddl] of migrations) {
      if (existingColumns.has(column)) continue;
      try {
        this.db.exec(`ALTER TABLE contracts ADD COLUMN ${column} ${ddl};`);
      } catch {
        // Another process added the column concurrently
      }
    }

    // Poll order follows the current queue window so released contracts go to the tail.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_contracts_queue_order
      ON contracts(target_agent, status, ${QUEUE_START_SQL});
    `);
  }

  private resolveAgentIdentity(explicitAgent?: string, roleLabel: string = 'agent'): string {
    const resolved = (explicitAgent ?? this.defaultAgentName ?? '').trim();
    if (!resolved) {
      throw new Error(
        `${roleLabel} identity is missing: please provide it explicitly in tool arguments or set AGENT_NAME in the MCP server env configuration.`
      );
    }
    return resolved;
  }

  public dispatchContract(
    input: DispatchContractInput,
    nowMs: number = Date.now()
  ): DispatchContractResult {
    const requester = this.resolveAgentIdentity(input.requester_agent, 'requester_agent');
    const target = input.target_agent.trim();
    if (!target) {
      throw new Error('target_agent must not be empty.');
    }
    if (!input.pointers || input.pointers.length === 0) {
      throw new Error('pointers must contain at least one file pointer.');
    }

    if (input.contract_schema) {
      const payloadCheck = validateJsonPayload(input.contract_schema);
      if (!payloadCheck.valid) {
        throw new Error(`contract_schema validation failed: ${payloadCheck.error}`);
      }
    }

    const isMutationTask =
      input.task_type === 'implementation' || input.task_type === 'test_generation';
    if (
      input.write_mode !== undefined &&
      input.write_mode !== 'direct' &&
      input.write_mode !== 'proposal'
    ) {
      throw new Error(
        `Invalid write_mode "${String(input.write_mode)}": expected "direct" or "proposal".`
      );
    }
    if (input.write_mode !== undefined && !isMutationTask) {
      throw new Error(
        `write_mode ("${input.write_mode}") is only supported for mutation task types ("implementation" | "test_generation"); read-only task "${input.task_type}" already enforces immutable pointers under Track A (ADR-0004).`
      );
    }
    const writeMode: WriteMode = isMutationTask ? (input.write_mode ?? 'direct') : 'direct';

    const resolvedWorkspace = path.resolve(expandTilde(input.workspace_root));
    const { fingerprints, recentlyModified } = computeFingerprints(
      resolvedWorkspace,
      input.pointers,
      nowMs
    );

    let gitPatch: string | null = null;
    let patchSha256: string | null = null;
    let patchBytes: number | undefined;
    if (input.git_patch !== undefined) {
      const patchInfo = assertSafeGitPatch(input.git_patch, input.pointers);
      gitPatch = input.git_patch;
      patchSha256 = patchInfo.sha256;
      patchBytes = patchInfo.byteLength;
    }

    // ADR-0007 §2: Detect overlapping pointer files across active (SUBMITTED | CLAIMED) contracts
    // in the same canonical workspace_root before inserting the new contract.
    const normWsKey = (ws: string): string => {
      const resolved = path.resolve(ws);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const targetWsKey = normWsKey(resolvedWorkspace);
    const incomingPathMap = new Map<string, string>();
    for (const fp of fingerprints) {
      const normRel = normalizeRelPointerPath(fp.path);
      const canonKey =
        process.platform === 'win32' ? normRel.toLowerCase() : normRel;
      incomingPathMap.set(canonKey, normRel);
    }

    const activeRows = this.db
      .prepare(`SELECT * FROM contracts WHERE status IN ('SUBMITTED', 'CLAIMED') ORDER BY created_at ASC`)
      .all() as unknown as ContractRow[];
    const overlappingContracts: OverlappingContractWarning[] = [];

    for (const active of activeRows) {
      if (normWsKey(active.workspace_root) !== targetWsKey) continue;
      const queueStart = active.queued_at ?? active.created_at;
      const logicallyExpired =
        (active.status === 'SUBMITTED' && nowMs > queueStart + active.queue_ttl_sec * 1000) ||
        (active.status === 'CLAIMED' &&
          active.claimed_at !== null &&
          nowMs > active.claimed_at + active.exec_ttl_sec * 1000);
      if (logicallyExpired) continue;

      let activePointers: FileFingerprint[] = [];
      try {
        activePointers = JSON.parse(active.pointers_json) as FileFingerprint[];
      } catch {
        continue;
      }

      const overlapSet = new Set<string>();
      for (const afp of activePointers) {
        const normRel = normalizeRelPointerPath(afp.path);
        const canonKey =
          process.platform === 'win32' ? normRel.toLowerCase() : normRel;
        const matched = incomingPathMap.get(canonKey);
        if (matched) {
          overlapSet.add(matched);
        }
      }

      if (overlapSet.size > 0) {
        overlappingContracts.push({
          contract_id: active.id,
          status: active.status as 'SUBMITTED' | 'CLAIMED',
          target_agent: active.target_agent,
          task_type: active.task_type,
          write_mode: resolveWriteMode(active),
          overlapping_paths: Array.from(overlapSet),
        });
      }
    }

    const contractId = `fc_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
    const queueTtlSec = input.queue_ttl_sec ?? DEFAULT_QUEUE_TTL_SEC;
    const execTtlSec =
      input.exec_ttl_sec ?? DEFAULT_EXEC_TTL_SEC_BY_TASK_TYPE[input.task_type] ?? 300;

    const stmt = this.db.prepare(`
      INSERT INTO contracts (
        id, requester_agent, target_agent, task_type, title, context_summary,
        workspace_root, pointers_json, contract_schema_json, status,
        retry_count, max_retries, queue_ttl_sec, exec_ttl_sec, created_at, queued_at,
        git_patch, patch_sha256, write_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', 0, 2, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      contractId,
      requester,
      target,
      input.task_type,
      input.title,
      input.context_summary,
      resolvedWorkspace,
      JSON.stringify(fingerprints),
      input.contract_schema ? JSON.stringify(input.contract_schema) : null,
      queueTtlSec,
      execTtlSec,
      nowMs,
      nowMs,
      gitPatch,
      patchSha256,
      writeMode
    );

    const result: DispatchContractResult = {
      contract_id: contractId,
      status: 'SUBMITTED',
      created_at: nowMs,
      ...(isMutationTask ? { write_mode: writeMode } : {}),
      files: fingerprints.map((fp) => ({
        path: fp.path,
        size: fp.size,
        mtime_ms: fp.mtime_ms,
        sha256: fp.sha256,
        first_line: fp.first_line,
        last_line: fp.last_line,
        ...(fp.line_range ? { line_range: fp.line_range } : {}),
      })),
      ...(patchSha256 ? { patch_sha256: patchSha256, patch_bytes: patchBytes } : {}),
      ...(overlappingContracts.length > 0 ? { overlapping_contracts: overlappingContracts } : {}),
    };

    const warnings: string[] = [];
    if (recentlyModified) {
      warnings.push(
        'One or more target files were modified within the last 3 seconds. Verify first_line/last_line to ensure unsaved IDE buffer changes were flushed to disk.'
      );
    }
    if (overlappingContracts.length > 0) {
      const hasDirectMutationConflict =
        (isMutationTask && writeMode === 'direct') ||
        overlappingContracts.some(
          (oc) =>
            (oc.task_type === 'implementation' || oc.task_type === 'test_generation') &&
            oc.write_mode === 'direct'
        );
      const overlapSummary = overlappingContracts
        .map(
          (oc) =>
            `${oc.contract_id} (${oc.status}, ${oc.task_type}, write_mode=${oc.write_mode}, files=[${oc.overlapping_paths.join(', ')}])`
        )
        .join('; ');
      warnings.push(
        hasDirectMutationConflict
          ? `ACTIVE_POINTER_OVERLAP (HIGH COLLISION RISK): Target pointer file(s) overlap with active contract(s) [${overlapSummary}]. Concurrent in-place edits risk TOCTOU/POINTER_STALE collisions — serialize execution or dispatch mutation contracts with write_mode="proposal" (ADR-0007).`
          : `ACTIVE_POINTER_OVERLAP: Target pointer file(s) overlap with active contract(s) [${overlapSummary}]. Serialize overlapping mutations or keep write_mode="proposal" to prevent workspace baseline conflicts (ADR-0007).`
      );
    }
    if (warnings.length > 0) {
      result.warning = warnings.join(' | ');
    }

    return result;
  }

  /**
   * Read-before-write lazy timeout sweep:
   * Only acquires a write lock if expired active contracts actually exist.
   */
  private sweepExpiredContractsIfNeeded(nowMs: number): void {
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM contracts
         WHERE (status = 'SUBMITTED' AND (${QUEUE_START_SQL} + queue_ttl_sec * 1000) < ?)
            OR (status = 'CLAIMED'   AND (claimed_at + exec_ttl_sec * 1000) < ?)`
      )
      .get(nowMs, nowMs) as { c: number | bigint } | undefined;

    if (countRow && Number(countRow.c) > 0) {
      this.db
        .prepare(
          `UPDATE contracts
           SET status = 'TIMED_OUT',
               error_reason = CASE
                 WHEN status = 'SUBMITTED' THEN 'QUEUE_TTL_EXPIRED'
                 ELSE 'EXEC_TTL_EXPIRED'
               END
           WHERE (status = 'SUBMITTED' AND (${QUEUE_START_SQL} + queue_ttl_sec * 1000) < ?)
              OR (status = 'CLAIMED'   AND (claimed_at + exec_ttl_sec * 1000) < ?)`
        )
        .run(nowMs, nowMs);
    }
  }

  /**
   * Evaluates whether a read-only contract carrying `git_patch` can safely operate in
   * Self-Contained Patch Mode (FC-202) when the worker's local disk differs from the
   * requester's working tree snapshot (e.g. different Git branch or disjoint checkout).
   *
   * Security invariant:
   * - All pointer paths MUST still pass `assertSafePointerPath` (sensitive files & symlink escapes are never bypassed).
   * - `git_patch` MUST pass `assertSafeGitPatch` and match `patch_sha256`.
   *
   * R5: every refusal carries a machine-readable `rejectReason` so a POINTER_STALE outcome can
   * tell "your patch is unusable" apart from "the files really drifted on disk".
   */
  private canAcceptSelfContainedPatch(
    row: { git_patch?: string | null; patch_sha256?: string | null; workspace_root: string },
    fingerprints: FileFingerprint[]
  ): { accepted: boolean; patchSha256?: string; touchedPaths?: string[]; rejectReason?: string } {
    if (!row.git_patch || typeof row.git_patch !== 'string' || row.git_patch.trim().length === 0) {
      return { accepted: false, rejectReason: 'NO_PATCH_ATTACHED' };
    }
    try {
      for (const fp of fingerprints) {
        assertSafePointerPath(row.workspace_root, fp.path);
      }
    } catch (err) {
      return {
        accepted: false,
        rejectReason: `POINTER_SECURITY_REJECTED: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    try {
      // Enforce unified-diff validity, hunk/content presence AND full pointer coverage (FC-202 P0/R1)
      const patchInfo = assertSafeGitPatch(row.git_patch, fingerprints);
      if (row.patch_sha256 && patchInfo.sha256 !== row.patch_sha256) {
        return {
          accepted: false,
          rejectReason: `PATCH_SHA_MISMATCH: stored ${row.patch_sha256.slice(0, 16)} != recomputed ${patchInfo.sha256.slice(0, 16)}`,
        };
      }
      return {
        accepted: true,
        patchSha256: patchInfo.sha256,
        touchedPaths: patchInfo.touchedPaths,
      };
    } catch (err) {
      return {
        accepted: false,
        rejectReason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async pollNextTask(
    input: PollNextTaskInput = {},
    nowMs: number = Date.now()
  ): Promise<PollNextTaskResult> {
    const agentId = this.resolveAgentIdentity(input.agent_id, 'agent_id');

    // Step 1: Lazy timeout sweep (SELECT first to avoid write lock contention)
    this.sweepExpiredContractsIfNeeded(nowMs);

    // Step 2: Fetch and evaluate candidate SUBMITTED contracts with continuous pagination
    const claimStmt = this.db.prepare(
      `UPDATE contracts
       SET status = 'CLAIMED', claimed_at = ?, claim_token = ?
       WHERE id = ? AND status = 'SUBMITTED'`
    );

    const taskTypesFilter = input.task_types && input.task_types.length > 0 ? input.task_types : null;
    let candidatesQuery = `SELECT * FROM contracts WHERE target_agent = ? AND status = 'SUBMITTED'`;
    if (taskTypesFilter) {
      const placeholders = taskTypesFilter.map(() => '?').join(',');
      candidatesQuery += ` AND task_type IN (${placeholders})`;
    }
    candidatesQuery += ` ORDER BY ${QUEUE_START_SQL} ASC, rowid ASC LIMIT 10`;

    const candidatesStmt = this.db.prepare(candidatesQuery);
    const queryParams: Array<string | number> = [agentId];
    if (taskTypesFilter) {
      queryParams.push(...taskTypesFilter);
    }

    let lastStaleError: PollNextTaskResult['stale_error'] | undefined;
    let anyCandidatesSeen = false;

    while (true) {
      const candidates = candidatesStmt.all(...queryParams) as unknown as ContractRow[];
      if (candidates.length === 0) {
        break;
      }
      anyCandidatesSeen = true;

      for (const candidate of candidates) {
        // Step 3: Atomic optimistic lock preemption with unique lease token (FC-301)
        const claimToken = crypto.randomUUID();
        const updateResult = claimStmt.run(nowMs, claimToken, candidate.id);
        if (Number(updateResult.changes) !== 1) {
          // Preempted by another concurrent worker process; try next candidate
          continue;
        }

        // Step 4: Verify file fingerprints on disk (with non-blocking 150ms transient write retry, FC-203)
        let fingerprints: FileFingerprint[];
        let verification;
        try {
          fingerprints = JSON.parse(candidate.pointers_json) as FileFingerprint[];
          verification = await verifyFingerprintsWithRetry(
            candidate.workspace_root,
            fingerprints,
            this.fingerprintRetryDelayMs
          );
        } catch (err) {
          const errMsg = `UNEXPECTED_FS_ERROR: ${err instanceof Error ? err.message : String(err)}`;
          // CAS-protected state transition to prevent racing with concurrent timeout/cancellation
          const updRes = this.db
            .prepare(
              `UPDATE contracts
               SET status = 'POINTER_STALE', error_reason = ?
               WHERE id = ? AND status = 'CLAIMED' AND claim_token = ?`
            )
            .run(errMsg, candidate.id, claimToken);
          if (updRes.changes > 0) {
            lastStaleError = {
              contract_id: candidate.id,
              reason: 'UNEXPECTED_FS_ERROR',
              message: `Contract "${candidate.id}" marked POINTER_STALE due to filesystem error (${errMsg}).`,
            };
          }
          continue;
        }

        let patchMode: 'ATTACHED' | 'SELF_CONTAINED' | undefined = candidate.git_patch
          ? 'ATTACHED'
          : undefined;

        if (!verification.valid) {
          // FC-202: If the worker is on a different Git branch or disjoint checkout, allow claiming
          // in SELF_CONTAINED patch mode when a verified git_patch is attached and no security policy was violated.
          const isReadOnlyTask =
            candidate.task_type === 'code_review' || candidate.task_type === 'architecture_audit';
          const patchFallback =
            isReadOnlyTask && verification.reason !== 'SECURITY_REJECTED'
              ? this.canAcceptSelfContainedPatch(candidate, fingerprints)
              : {
                  accepted: false,
                  rejectReason: isReadOnlyTask
                    ? 'SECURITY_REJECTED'
                    : `TASK_TYPE_NOT_ELIGIBLE: ${candidate.task_type} is a mutation task`,
                };

          if (patchFallback.accepted) {
            patchMode = 'SELF_CONTAINED';
          } else {
            // R5: surface WHY the patch fallback was refused, so a stale claim can be diagnosed
            // as "bad patch" vs "files really drifted" without re-reading the source.
            const patchNote = candidate.git_patch
              ? ` [patch_rejected: ${patchFallback.rejectReason ?? 'UNKNOWN'}]`
              : '';
            const errorReason = `${verification.reason}: ${verification.detail}${patchNote}`;
            // CAS-protected state transition to prevent racing with concurrent timeout/cancellation
            const updRes = this.db
              .prepare(
                `UPDATE contracts
                 SET status = 'POINTER_STALE', error_reason = ?
                 WHERE id = ? AND status = 'CLAIMED' AND claim_token = ?`
              )
              .run(errorReason, candidate.id, claimToken);

            if (updRes.changes > 0) {
              lastStaleError = {
                contract_id: candidate.id,
                reason: verification.reason!,
                message: `Contract "${candidate.id}" rejected as POINTER_STALE (${errorReason}). Please ask requester "${candidate.requester_agent}" to re-dispatch with fresh file fingerprints.`,
              };
            }
            continue;
          }
        }

        return {
          has_task: true,
          status: 'CLAIMED',
          contract: {
            contract_id: candidate.id,
            requester_agent: candidate.requester_agent,
            target_agent: candidate.target_agent,
            task_type: candidate.task_type,
            write_mode: resolveWriteMode(candidate),
            title: candidate.title,
            context_summary: candidate.context_summary,
            workspace_root: candidate.workspace_root,
            pointers: fingerprints,
            contract_schema: candidate.contract_schema_json
              ? (JSON.parse(candidate.contract_schema_json) as Record<string, unknown>)
              : null,
            claimed_at: nowMs,
            exec_ttl_sec: candidate.exec_ttl_sec,
            claim_token: claimToken,
            ...(candidate.git_patch
              ? {
                  git_patch: candidate.git_patch,
                  patch_sha256: candidate.patch_sha256 ?? null,
                  patch_mode: patchMode,
                  ...(patchMode === 'SELF_CONTAINED'
                    ? {
                        workspace_warning:
                          'SELF_CONTAINED_PATCH_MODE: On-disk pointer files do NOT match the dispatched revision (cross-branch or disjoint checkout). Do NOT review stale on-disk files directly; inspect contract.git_patch as the authoritative diff baseline.',
                      }
                    : {}),
                }
              : {}),
          },
        };
      }
    }

    if (lastStaleError) {
      return {
        has_task: false,
        status: 'POINTER_STALE',
        stale_error: lastStaleError,
        remediation: {
          action: 'REDISPATCH_WITH_FRESH_BASELINE',
          retryable: false,
          hint: 'On-disk pointer files drifted before claim and the contract was marked POINTER_STALE. Ask the requester to re-dispatch with fresh SHA-256 file fingerprints.',
        },
      };
    }

    return {
      has_task: false,
      message: anyCandidatesSeen
        ? `All candidate contracts for "${agentId}" were preempted by concurrent workers.`
        : `No pending SUBMITTED contracts for agent "${agentId}".`,
    };
  }

  public fulfillContract(
    input: FulfillContractInput,
    nowMs: number = Date.now()
  ): FulfillContractResult {
    const agentId = this.resolveAgentIdentity(input.agent_id, 'agent_id');
    const row = this.loadClaimedContractForHolder(
      input.contract_id,
      agentId,
      'fulfill',
      input.claim_token
    );

    if (input.structured_output) {
      const payloadCheck = validateJsonPayload(input.structured_output);
      if (!payloadCheck.valid) {
        throw new Error(`structured_output validation failed: ${payloadCheck.error}`);
      }
    }

    const writeMode = resolveWriteMode(row);
    const isMutationTask = row.task_type === 'implementation' || row.task_type === 'test_generation';
    const isProposalMode = isMutationTask && writeMode === 'proposal';

    if (!isProposalMode && input.proposed_patch !== undefined) {
      throw new Error(
        `proposed_patch is only accepted for mutation contracts dispatched with write_mode="proposal" (contract "${row.id}" has task_type="${row.task_type}", write_mode="${writeMode}").`
      );
    }

    // Check execution TTL
    if (this.expireIfExecTtlElapsed(row, nowMs)) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'TIMED_OUT',
        retry_count: row.retry_count,
        max_retries: row.max_retries,
        remediation: {
          action: 'REDISPATCH_WITH_FRESH_BASELINE',
          retryable: false,
          hint: 'Contract execution TTL expired before fulfillment; ask the requester to re-dispatch with fresh file fingerprints.',
        },
        message: `Contract "${row.id}" exceeded execution TTL (${row.exec_ttl_sec}s) and was marked TIMED_OUT.`,
      };
    }

    // Re-verify file fingerprints at fulfill time to close the claim->read->fulfill TOCTOU window (ADR-0004 / ADR-0006 / ADR-0007).
    // - Read-only tasks AND proposal-mode mutation tasks (`write_mode === 'proposal'`) enforce 100% immutable on-disk pointers (`verifyAllPointers`).
    // - Direct-mode mutation tasks (`write_mode === 'direct'`) allow pointer edits and snapshot post-mutation hashes (`verifyAndSnapshotMutationPointers`).
    const fingerprints = JSON.parse(row.pointers_json) as FileFingerprint[];
    const toctouCheck =
      isMutationTask && !isProposalMode
        ? verifyAndSnapshotMutationPointers(row.workspace_root, fingerprints, input.artifacts_pointers)
        : verifyAllPointers(row.workspace_root, fingerprints);

    const hasSecurityRejection = toctouCheck.dirtyFiles.some((d) => d.reason === 'SECURITY_REJECTED');
    const patchFallback =
      !toctouCheck.valid && !isMutationTask && !hasSecurityRejection
        ? this.canAcceptSelfContainedPatch(row, fingerprints)
        : {
            accepted: false,
            rejectReason: isMutationTask
              ? `MUTATION_TASK_NO_PATCH_FALLBACK: ${row.task_type}`
              : hasSecurityRejection
                ? 'SECURITY_REJECTED'
                : undefined,
          };

    if (!toctouCheck.valid && toctouCheck.firstFailure && !patchFallback.accepted) {
      // R5: append the concrete patch refusal so the holder can tell a bad patch from real drift
      const patchNote =
        row.git_patch && patchFallback.rejectReason
          ? ` [patch_rejected: ${patchFallback.rejectReason}]`
          : '';
      const toctouReason = `TOCTOU_${toctouCheck.firstFailure.reason}: ${toctouCheck.firstFailure.detail}${patchNote}`;
      const nextStrike = (row.toctou_strike ?? 0) + 1;

      if (nextStrike <= MAX_TOCTOU_STRIKES) {
        // ADR-0004 Soft-Failure Buffering: keep CLAIMED and renew window once so holder can restore files
        const s1Res = this.db
          .prepare(
            `UPDATE contracts
             SET toctou_strike = ?, claimed_at = ?
             WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND COALESCE(claim_token, '') = ?`
          )
          .run(nextStrike, nowMs, row.id, row.target_agent, row.claim_token ?? '');

        if (Number(s1Res.changes) !== 1) {
          throw new Error(
            `Concurrent state change detected: contract "${row.id}" is no longer owned by this lease in 'CLAIMED' state.`
          );
        }

        const rescueGuidance = isProposalMode
          ? `Contract "${row.id}" uses write_mode="proposal" which forbids direct workspace edits. Restore/stash modified pointer files (e.g., "git checkout -- <file>" or "git stash"), confirm via verify_contract, and re-submit fulfill_contract with your unified diff in proposed_patch.`
          : `(1) If you edited pointer files during review, restore/stash them (e.g., "git stash" or "git checkout -- <file>"), verify via "ferrycat-cli verify --id ${row.id}", and re-run fulfill_contract with your proposed diffs inside structured_output.fixes; (2) If the baseline itself changed on disk, call release_contract or ask "${row.requester_agent}" to re-dispatch.`;

        return {
          ok: false,
          contract_id: row.id,
          status: 'RETRY_NEEDED',
          retry_count: row.retry_count,
          max_retries: row.max_retries,
          toctou_strike: nextStrike,
          max_toctou_strikes: MAX_TOCTOU_STRIKES,
          dirty_files: toctouCheck.dirtyFiles,
          remediation: {
            action: 'RESTORE_POINTERS_AND_VERIFY',
            retryable: true,
            hint: isProposalMode
              ? 'Restore modified pointer files on disk, verify cleanliness via verify_contract, and re-submit fulfill_contract with your unified diff in proposed_patch.'
              : 'Restore or stash modified/missing pointer files on disk, verify via verify_contract, and call fulfill_contract again.',
          },
          message: `Contract "${row.id}" blocked by TOCTOU guard (strike ${nextStrike}/${MAX_TOCTOU_STRIKES}; contract stays CLAIMED with renewed ${row.exec_ttl_sec}s window): ${toctouReason}. RESCUE: ${rescueGuidance}`,
        };
      }

      // Exceeded MAX_TOCTOU_STRIKES: transition to terminal POINTER_STALE, preserving submitted output in salvaged_result_json
      const salvagedJson = buildBoundedSalvageJson(input, nowMs, {
        dirty_files: toctouCheck.dirtyFiles,
      });

      const s2Res = this.db
        .prepare(
          `UPDATE contracts
           SET status = 'POINTER_STALE',
               toctou_strike = ?,
               error_reason = ?,
               salvaged_result_json = ?,
               completed_at = ?
           WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND COALESCE(claim_token, '') = ?`
        )
        .run(nextStrike, toctouReason, salvagedJson, nowMs, row.id, row.target_agent, row.claim_token ?? '');

      if (Number(s2Res.changes) !== 1) {
        throw new Error(
          `Concurrent state change detected: contract "${row.id}" is no longer owned by this lease in 'CLAIMED' state.`
        );
      }

      return {
        ok: false,
        contract_id: row.id,
        status: 'POINTER_STALE',
        retry_count: row.retry_count,
        max_retries: row.max_retries,
        toctou_strike: nextStrike,
        max_toctou_strikes: MAX_TOCTOU_STRIKES,
        dirty_files: toctouCheck.dirtyFiles,
        remediation: {
          action: 'INSPECT_SALVAGED_RESULT',
          retryable: false,
          hint: `Contract transitioned to terminal POINTER_STALE, and your submitted payload was saved in salvaged_result. Inspect via inspect_mesh_state or ask "${row.requester_agent}" to re-dispatch with fresh fingerprints.`,
        },
        message: `Contract "${row.id}" rejected at fulfill time as terminal POINTER_STALE after exceeding max_toctou_strikes (${MAX_TOCTOU_STRIKES}) (${toctouReason}). Your submitted payload was preserved in salvaged_result so work is not lost. Please ask "${row.requester_agent}" to re-dispatch with fresh file fingerprints.`,
      };
    }

    // ADR-0007 §3: Validate proposed_patch when write_mode === 'proposal'
    let proposalPatchInfo:
      | {
          sha256: string;
          byteLength: number;
        }
      | undefined;
    if (isProposalMode) {
      try {
        if (typeof input.proposed_patch !== 'string' || input.proposed_patch.trim().length === 0) {
          throw new Error(
            'MISSING_PROPOSED_PATCH: Contract requires write_mode="proposal"; fulfill_contract must provide a non-empty unified git diff in proposed_patch (or call release_contract / fail_contract).'
          );
        }
        proposalPatchInfo = assertSafeProposalPatch(
          row.workspace_root,
          input.proposed_patch,
          fingerprints
        );
      } catch (patchErr) {
        const patchErrMsg = patchErr instanceof Error ? patchErr.message : String(patchErr);
        const nextRetryCount = row.retry_count + 1;
        if (nextRetryCount <= row.max_retries) {
          const patchRetryRes = this.db
            .prepare(
              `UPDATE contracts
               SET retry_count = ?, claimed_at = ?
               WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND COALESCE(claim_token, '') = ?`
            )
            .run(nextRetryCount, nowMs, row.id, row.target_agent, row.claim_token ?? '');

          if (Number(patchRetryRes.changes) !== 1) {
            throw new Error(
              `Concurrent state change detected: contract "${row.id}" is no longer owned by this lease in 'CLAIMED' state.`
            );
          }

          return {
            ok: false,
            contract_id: row.id,
            status: 'RETRY_NEEDED',
            retry_count: nextRetryCount,
            max_retries: row.max_retries,
            validation_errors: [patchErrMsg],
            remediation: {
              action: 'FIX_PATCH_AND_RESUBMIT',
              retryable: true,
              hint: 'Provide a valid unified git diff (<= 512KB) in proposed_patch touching only safe workspace paths and declared existing pointer files, then retry fulfill_contract.',
            },
            message: `proposed_patch validation failed for proposal contract "${row.id}" (attempt ${nextRetryCount}/${row.max_retries}): ${patchErrMsg}. Execution window renewed for ${row.exec_ttl_sec}s.`,
          };
        }

        const salvagedJson = buildBoundedSalvageJson(input, nowMs, {
          patch_validation_error: patchErrMsg,
        });
        const errSummary = `Proposal patch validation failed after ${row.max_retries} retries: ${patchErrMsg}`;
        const patchFailRes = this.db
          .prepare(
            `UPDATE contracts
             SET status = 'VALIDATION_FAILED',
                 retry_count = ?,
                 error_reason = ?,
                 salvaged_result_json = ?,
                 completed_at = ?
             WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND COALESCE(claim_token, '') = ?`
          )
          .run(nextRetryCount, errSummary, salvagedJson, nowMs, row.id, row.target_agent, row.claim_token ?? '');

        if (Number(patchFailRes.changes) !== 1) {
          throw new Error(
            `Concurrent state change detected: contract "${row.id}" is no longer owned by this lease in 'CLAIMED' state.`
          );
        }

        return {
          ok: false,
          contract_id: row.id,
          status: 'VALIDATION_FAILED',
          retry_count: nextRetryCount,
          max_retries: row.max_retries,
          validation_errors: [patchErrMsg],
          remediation: {
            action: 'DO_NOT_RETRY',
            retryable: false,
            hint: 'Proposal patch retry quota exhausted; contract is terminal VALIDATION_FAILED with payload preserved in salvaged_result.',
          },
          message: `Contract "${row.id}" transitioned to terminal VALIDATION_FAILED after exceeding max_retries (${row.max_retries}): ${patchErrMsg}`,
        };
      }
    }

    let verifiedShaMap: Record<string, string>;
    if (isMutationTask && !isProposalMode && 'verifiedShaMap' in toctouCheck) {
      verifiedShaMap = { ...(toctouCheck as { verifiedShaMap: Record<string, string> }).verifiedShaMap };
    } else if (patchFallback.accepted) {
      // FC-202 Audit Integrity (P0): Never record unverified on-disk pointer hashes as verified_sha256.
      // Only include pointer files whose on-disk SHA-256 actually matched the dispatched baseline.
      const dirtyPathsSet = new Set(toctouCheck.dirtyFiles.map((d) => d.path));
      verifiedShaMap = {};
      for (const fp of fingerprints) {
        if (!dirtyPathsSet.has(fp.path)) {
          verifiedShaMap[fp.path] = fp.sha256;
        }
      }
      verifiedShaMap.__patch_mode__ = 'SELF_CONTAINED';
      verifiedShaMap.__git_patch_sha256__ = row.patch_sha256 ?? patchFallback.patchSha256 ?? '';
      // R2: explicit YES/NO instead of the string 'false' (a truthy value in JS).
      verifiedShaMap.__verified_on_disk__ = 'NO';
      verifiedShaMap.__unverified_pointers__ = toctouCheck.dirtyFiles.map((d) => d.path).join(',');
    } else {
      verifiedShaMap = Object.fromEntries(fingerprints.map((fp) => [fp.path, fp.sha256]));
      if (!isMutationTask && row.patch_sha256) {
        verifiedShaMap.__patch_mode__ = 'ATTACHED';
        verifiedShaMap.__git_patch_sha256__ = row.patch_sha256;
        verifiedShaMap.__verified_on_disk__ = 'YES';
      }
    }
    const verifiedSha256Json = JSON.stringify(verifiedShaMap);

    // Validate against contract_schema if defined
    if (row.contract_schema_json) {
      const schema = JSON.parse(row.contract_schema_json) as Record<string, unknown>;
      const validation = validateContractOutput(schema, input.structured_output);

      if (!validation.valid) {
        const nextRetryCount = row.retry_count + 1;

        if (nextRetryCount <= row.max_retries) {
          // A rejected submission renews the execution window so the fix attempt is not starved by TTL
          const schRetryRes = this.db
            .prepare(
              `UPDATE contracts
               SET retry_count = ?, claimed_at = ?
               WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND COALESCE(claim_token, '') = ?`
            )
            .run(nextRetryCount, nowMs, row.id, row.target_agent, row.claim_token ?? '');

          if (Number(schRetryRes.changes) !== 1) {
            throw new Error(
              `Concurrent state change detected: contract "${row.id}" is no longer owned by this lease in 'CLAIMED' state.`
            );
          }

          return {
            ok: false,
            contract_id: row.id,
            status: 'RETRY_NEEDED',
            retry_count: nextRetryCount,
            max_retries: row.max_retries,
            validation_errors: validation.errors,
            remediation: {
              action: 'FIX_SCHEMA_AND_RESUBMIT',
              retryable: true,
              hint: 'Correct the structured_output fields listed in validation_errors to match contract_schema and call fulfill_contract again.',
            },
            message: `structured_output failed schema validation (failed attempt ${nextRetryCount}, max_retries=${row.max_retries}). Execution window renewed for ${row.exec_ttl_sec}s. Fix the fields and call fulfill_contract again.`,
          };
        } else {
          const errSummary = `Schema validation failed after ${row.max_retries} retries: ${validation.errors.join('; ')}`;
          const salvagedJson = buildBoundedSalvageJson(input, nowMs, {
            validation_errors: validation.errors,
          });
          const schFailRes = this.db
            .prepare(
              `UPDATE contracts
               SET status = 'VALIDATION_FAILED',
                   retry_count = ?,
                   error_reason = ?,
                   salvaged_result_json = ?,
                   completed_at = ?
               WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND COALESCE(claim_token, '') = ?`
            )
            .run(nextRetryCount, errSummary, salvagedJson, nowMs, row.id, row.target_agent, row.claim_token ?? '');

          if (Number(schFailRes.changes) !== 1) {
            throw new Error(
              `Concurrent state change detected: contract "${row.id}" is no longer owned by this lease in 'CLAIMED' state.`
            );
          }

          return {
            ok: false,
            contract_id: row.id,
            status: 'VALIDATION_FAILED',
            retry_count: nextRetryCount,
            max_retries: row.max_retries,
            validation_errors: validation.errors,
            remediation: {
              action: 'DO_NOT_RETRY',
              retryable: false,
              hint: 'Schema validation retries exhausted; contract is in terminal VALIDATION_FAILED state.',
            },
            message: `Contract "${row.id}" transitioned to terminal VALIDATION_FAILED after exceeding max_retries (${row.max_retries}).`,
          };
        }
      }
    }

    // Validation succeeded (or no schema required): transition to COMPLETED
    const completeRes = this.db
      .prepare(
        `UPDATE contracts
         SET status = 'COMPLETED',
             result_summary = ?,
             structured_output_json = ?,
             artifacts_pointers_json = ?,
             verified_sha256_json = ?,
             proposed_patch = ?,
             proposed_patch_sha256 = ?,
             completed_at = ?
         WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND COALESCE(claim_token, '') = ?`
      )
      .run(
        input.result_summary,
        input.structured_output ? JSON.stringify(input.structured_output) : null,
        input.artifacts_pointers ? JSON.stringify(input.artifacts_pointers) : null,
        verifiedSha256Json,
        isProposalMode ? (input.proposed_patch ?? null) : null,
        proposalPatchInfo ? proposalPatchInfo.sha256 : null,
        nowMs,
        row.id,
        row.target_agent,
        row.claim_token ?? ''
      );

    if (Number(completeRes.changes) !== 1) {
      throw new Error(
        `Concurrent state change detected: contract "${row.id}" is no longer in 'CLAIMED' state.`
      );
    }

    const isNoOp = Boolean(
      isMutationTask && !isProposalMode && 'noOp' in toctouCheck && toctouCheck.noOp
    );
    const noOpWarning = isNoOp
      ? ' (WARNING: no-op fulfillment — 0 pointer files modified and 0 new artifact files added on disk.)'
      : '';
    const proposalNotice =
      isProposalMode && proposalPatchInfo
        ? ` Proposal patch recorded (sha256: ${proposalPatchInfo.sha256.slice(0, 16)}..., ${proposalPatchInfo.byteLength} bytes); requester may review and apply via apply_contract_patch.`
        : '';

    return {
      ok: true,
      contract_id: row.id,
      status: 'COMPLETED',
      retry_count: row.retry_count,
      max_retries: row.max_retries,
      ...(isNoOp ? { no_op: true } : {}),
      ...(proposalPatchInfo
        ? {
            proposed_patch_sha256: proposalPatchInfo.sha256,
            proposed_patch_bytes: proposalPatchInfo.byteLength,
          }
        : {}),
      message: `Contract "${row.id}" fulfilled by "${agentId}" and marked COMPLETED.${noOpWarning}${proposalNotice}`,
    };
  }

  /**
   * Shared holder guard for every CLAIMED-state mutation (fulfill / release / extend / fail):
   * the contract must exist, belong to the calling agent, still be CLAIMED,
   * and carry matching claim_token lease credentials (FC-301).
   */
  private loadClaimedContractForHolder(
    contractId: string,
    agentId: string,
    operation: 'fulfill' | 'release' | 'extend' | 'fail',
    claimToken?: string
  ): ContractRow {
    const row = this.db
      .prepare(`SELECT * FROM contracts WHERE id = ?`)
      .get(contractId) as unknown as ContractRow | undefined;

    if (!row) {
      throw new Error(`Contract "${contractId}" not found.`);
    }

    if (row.target_agent !== agentId) {
      const action = operation === 'fulfill' ? 'fulfillment' : operation;
      throw new Error(
        `Permission denied: contract "${row.id}" was assigned to "${row.target_agent}", but ${action} was attempted by "${agentId}".`
      );
    }

    if (row.status !== 'CLAIMED') {
      throw new Error(
        `Cannot ${operation} contract "${contractId}": expected status 'CLAIMED', but current status is '${row.status}'.`
      );
    }

    // FC-301 Exclusive lease token guard
    if (row.claim_token) {
      if (!claimToken && this.strictLeaseTokens) {
        throw new Error(
          `Permission denied: contract "${row.id}" is protected by an exclusive lease token (claim_token), but none was provided for ${operation}.`
        );
      }
      if (claimToken && row.claim_token !== claimToken) {
        throw new Error(
          `Permission denied: invalid lease token (claim_token) provided for ${operation} on contract "${row.id}".`
        );
      }
    }

    return row;
  }

  /**
   * If the execution window already elapsed, deterministically transition to TIMED_OUT
   * (the same outcome the lazy sweep would produce) and return true.
   */
  private expireIfExecTtlElapsed(
    row: ContractRow,
    nowMs: number,
    errorReason: string = 'EXEC_TTL_EXPIRED'
  ): boolean {
    if (row.claimed_at === null || nowMs <= row.claimed_at + row.exec_ttl_sec * 1000) {
      return false;
    }
    const upd = this.db
      .prepare(
        `UPDATE contracts
         SET status = 'TIMED_OUT', error_reason = ?
         WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND COALESCE(claim_token, '') = ? AND claimed_at = ?`
      )
      .run(errorReason, row.id, row.target_agent, row.claim_token ?? '', row.claimed_at);
    if (Number(upd.changes) !== 1) {
      throw new Error(
        `Concurrent state change detected: contract "${row.id}" is no longer owned by this lease in 'CLAIMED' state.`
      );
    }
    return true;
  }

  /**
   * Helper to compute the absolute lifetime deadline:
   * created_at + LIFETIME_QUEUE_TTL_MULTIPLIER * queue_ttl_sec.
   */
  private getLifetimeDeadline(row: ContractRow): number {
    return row.created_at + LIFETIME_QUEUE_TTL_MULTIPLIER * row.queue_ttl_sec * 1000;
  }

  /**
   * CLAIMED -> SUBMITTED. Hands a contract back to the queue (tail position) with a fresh
   * queue window. extend_count is reset because the renewal budget belongs to the holder;
   * retry_count is deliberately PRESERVED because the schema-failure circuit breaker is a
   * contract-level quota. Resetting it would let a holder launder retry budget by cycling
   * release -> re-claim. Refused once past the absolute lifetime deadline (-> TIMED_OUT).
   */
  public releaseContract(
    input: ReleaseContractInput,
    nowMs: number = Date.now()
  ): ReleaseContractResult {
    const agentId = this.resolveAgentIdentity(input.agent_id, 'agent_id');
    const row = this.loadClaimedContractForHolder(
      input.contract_id,
      agentId,
      'release',
      input.claim_token
    );

    if (this.expireIfExecTtlElapsed(row, nowMs)) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'TIMED_OUT',
        release_count: row.release_count,
        max_releases: MAX_RELEASES,
        remediation: {
          action: 'REDISPATCH_WITH_FRESH_BASELINE',
          retryable: false,
          hint: 'Execution window elapsed before release; ask the requester to re-dispatch the contract.',
        },
        message: `Contract "${row.id}" exceeded execution TTL (${row.exec_ttl_sec}s) before release and was marked TIMED_OUT.`,
      };
    }

    const lifetimeDeadline = this.getLifetimeDeadline(row);
    if (nowMs >= lifetimeDeadline) {
      const capRes = this.db
        .prepare(
          `UPDATE contracts
           SET status = 'TIMED_OUT', error_reason = 'LIFETIME_DEADLINE_EXPIRED'
           WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND COALESCE(claim_token, '') = ?`
        )
        .run(row.id, row.target_agent, row.claim_token ?? '');
      if (Number(capRes.changes) !== 1) {
        throw new Error(
          `Concurrent state change detected: contract "${row.id}" is no longer owned by this lease in 'CLAIMED' state.`
        );
      }
      return {
        ok: false,
        contract_id: row.id,
        status: 'TIMED_OUT',
        release_count: row.release_count,
        max_releases: MAX_RELEASES,
        remediation: {
          action: 'REDISPATCH_WITH_FRESH_BASELINE',
          retryable: false,
          hint: 'Contract absolute lifetime cap elapsed; ask the requester to re-dispatch with fresh file fingerprints.',
        },
        message: `Contract "${row.id}" reached its absolute lifetime cap (${LIFETIME_QUEUE_TTL_MULTIPLIER} x queue_ttl_sec) and cannot be released; marked TIMED_OUT.`,
      };
    }

    if (row.release_count >= MAX_RELEASES) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'CLAIMED',
        release_count: row.release_count,
        max_releases: MAX_RELEASES,
        remediation: {
          action: 'DO_NOT_RETRY',
          retryable: false,
          hint: 'Maximum release quota reached; complete the task via fulfill_contract or terminate it via fail_contract.',
        },
        message: `Contract "${row.id}" has already been released ${row.release_count} times (max ${MAX_RELEASES}). It stays CLAIMED by "${agentId}"; call fail_contract with a reason if it cannot be completed.`,
      };
    }

    const reason = input.reason?.trim();
    const releaseEntry = reason ? `RELEASED_BY_HOLDER: ${reason}` : 'RELEASED_BY_HOLDER';
    const errorReason = row.error_reason
      ? `${releaseEntry} | prev: ${row.error_reason}`.slice(0, 2000)
      : releaseEntry;

    const res = this.db
      .prepare(
        `UPDATE contracts
         SET status = 'SUBMITTED',
             claimed_at = NULL,
             claim_token = NULL,
             queued_at = ?,
             extend_count = 0,
             toctou_strike = 0,
             release_count = release_count + 1,
             error_reason = ?
         WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND release_count = ? AND COALESCE(claim_token, '') = ?`
      )
      .run(nowMs, errorReason, row.id, agentId, row.release_count, row.claim_token ?? '');

    if (Number(res.changes) !== 1) {
      throw new Error(
        `Concurrent state change detected: contract "${row.id}" is no longer in 'CLAIMED' state.`
      );
    }

    const releaseCount = row.release_count + 1;
    return {
      ok: true,
      contract_id: row.id,
      status: 'SUBMITTED',
      release_count: releaseCount,
      max_releases: MAX_RELEASES,
      message: `Contract "${row.id}" released by "${agentId}" and re-queued as SUBMITTED (release ${releaseCount}/${MAX_RELEASES}, fresh ${row.queue_ttl_sec}s queue window).`,
    };
  }

  /**
   * Heartbeat / renewal: resets claimed_at to now, i.e. restarts the full exec_ttl_sec window.
   * Bounded by MAX_TTL_EXTENSIONS per holder and an absolute lifetime cap
   * (created_at + LIFETIME_QUEUE_TTL_MULTIPLIER * queue_ttl_sec).
   */
  public extendTtl(input: ExtendTtlInput, nowMs: number = Date.now()): ExtendTtlResult {
    const agentId = this.resolveAgentIdentity(input.agent_id, 'agent_id');
    const row = this.loadClaimedContractForHolder(
      input.contract_id,
      agentId,
      'extend',
      input.claim_token
    );

    if (this.expireIfExecTtlElapsed(row, nowMs)) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'TIMED_OUT',
        extend_count: row.extend_count,
        max_extends: MAX_TTL_EXTENSIONS,
        remediation: {
          action: 'REDISPATCH_WITH_FRESH_BASELINE',
          retryable: false,
          hint: 'Execution window already expired before extend_ttl; ask the requester to re-dispatch the contract.',
        },
        message: `Contract "${row.id}" exceeded execution TTL (${row.exec_ttl_sec}s) before renewal and was marked TIMED_OUT. Renewal must happen inside the active window.`,
      };
    }

    const currentExpiresAt = (row.claimed_at ?? nowMs) + row.exec_ttl_sec * 1000;

    if (row.extend_count >= MAX_TTL_EXTENSIONS) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'CLAIMED',
        claimed_at: row.claimed_at ?? undefined,
        expires_at: currentExpiresAt,
        extend_count: row.extend_count,
        max_extends: MAX_TTL_EXTENSIONS,
        remediation: {
          action: 'RENEW_OR_RELEASE',
          retryable: false,
          hint: 'Renewal quota reached; finish and call fulfill_contract, hand back via release_contract, or abort via fail_contract before expires_at.',
        },
        message: `Extension limit reached for contract "${row.id}" (${MAX_TTL_EXTENSIONS}/${MAX_TTL_EXTENSIONS}). Deliver via fulfill_contract, hand it back via release_contract, or call fail_contract before the window closes.`,
      };
    }

    const lifetimeDeadline = this.getLifetimeDeadline(row);
    if (nowMs >= lifetimeDeadline) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'CLAIMED',
        claimed_at: row.claimed_at ?? undefined,
        expires_at: currentExpiresAt,
        extend_count: row.extend_count,
        max_extends: MAX_TTL_EXTENSIONS,
        remediation: {
          action: 'RENEW_OR_RELEASE',
          retryable: false,
          hint: 'Contract absolute lifetime cap reached; complete via fulfill_contract or call fail_contract before expires_at.',
        },
        message: `Contract "${row.id}" reached its absolute lifetime cap (created_at + ${LIFETIME_QUEUE_TTL_MULTIPLIER} x queue_ttl_sec) and can no longer be renewed. The current window still ends at ${new Date(currentExpiresAt).toISOString()}.`,
      };
    }

    const proposedExpiresAt = nowMs + row.exec_ttl_sec * 1000;
    if (proposedExpiresAt > lifetimeDeadline) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'CLAIMED',
        claimed_at: row.claimed_at ?? undefined,
        expires_at: currentExpiresAt,
        extend_count: row.extend_count,
        max_extends: MAX_TTL_EXTENSIONS,
        remediation: {
          action: 'RENEW_OR_RELEASE',
          retryable: false,
          hint: 'Proposed renewal exceeds the contract lifetime ceiling; deliver via fulfill_contract, release_contract, or fail_contract inside the remaining window.',
        },
        message: `Contract "${row.id}" renewal would push execution window to ${new Date(proposedExpiresAt).toISOString()}, exceeding the absolute lifetime cap (${new Date(lifetimeDeadline).toISOString()}). The current window still ends at ${new Date(currentExpiresAt).toISOString()}.`,
      };
    }

    const res = this.db
      .prepare(
        `UPDATE contracts
         SET claimed_at = ?, extend_count = extend_count + 1
         WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND extend_count = ? AND COALESCE(claim_token, '') = ?`
      )
      .run(nowMs, row.id, agentId, row.extend_count, row.claim_token ?? '');

    if (Number(res.changes) !== 1) {
      throw new Error(
        `Concurrent state change detected: contract "${row.id}" was modified while extending its TTL.`
      );
    }

    const extendCount = row.extend_count + 1;
    const expiresAt = nowMs + row.exec_ttl_sec * 1000;
    return {
      ok: true,
      contract_id: row.id,
      status: 'CLAIMED',
      claimed_at: nowMs,
      expires_at: expiresAt,
      extend_count: extendCount,
      max_extends: MAX_TTL_EXTENSIONS,
      message: `Execution window for contract "${row.id}" renewed for ${row.exec_ttl_sec}s (extension ${extendCount}/${MAX_TTL_EXTENSIONS}).`,
    };
  }

  /**
   * Read-only lease snapshot used by the execution supervisor (Phase 3 Step 0, CK-03) to
   * re-read row state after an optimistic-lock conflict instead of crashing the worker.
   * Never mutates state.
   */
  public getLeaseSnapshot(contractId: string): {
    status: string;
    task_type: string;
    write_mode: string | null;
    claim_token: string | null;
    claimed_at: number | null;
    exec_ttl_sec: number;
    extend_count: number;
  } | null {
    const row = this.db
      .prepare(
        `SELECT status, task_type, write_mode, claim_token, claimed_at, exec_ttl_sec, extend_count FROM contracts WHERE id = ?`
      )
      .get(contractId) as
      | {
          status: string;
          task_type: string;
          write_mode: string | null;
          claim_token: string | null;
          claimed_at: number | null;
          exec_ttl_sec: number;
          extend_count: number;
        }
      | undefined;
    return row ?? null;
  }

  /**
   * Persist partial worker output into salvaged_result_json WITHOUT any status transition
   * (Phase 3 Step 0, CK-07 / CK-09). Allowed for the lease holder while CLAIMED, and also
   * right after the window closed (TIMED_OUT) so produced output is never silently dropped.
   * Returns false when the caller no longer owns the lease (no write happens).
   */
  public recordSalvage(input: {
    contract_id: string;
    agent_id?: string;
    claim_token?: string;
    salvage: Record<string, unknown>;
  }): boolean {
    const agentId = this.resolveAgentIdentity(input.agent_id, 'agent_id');
    const payload = JSON.stringify(input.salvage);
    if (Buffer.byteLength(payload, 'utf8') > MAX_JSON_PAYLOAD_BYTES) {
      throw new Error('salvage payload exceeds 1MB limit (FC-302).');
    }
    const res = this.db
      .prepare(
        `UPDATE contracts
         SET salvaged_result_json = ?
         WHERE id = ?
           AND target_agent = ?
           AND status IN ('CLAIMED', 'TIMED_OUT')
           AND (claim_token IS NULL OR claim_token = ?)`
      )
      .run(payload, input.contract_id, agentId, input.claim_token ?? '');
    return Number(res.changes) === 1;
  }

  /**
   * CLAIMED -> FAILED (terminal). Lets the holder close the loop explicitly instead of
   * leaving the requester waiting for the execution TTL to expire.
   */
  public failContract(input: FailContractInput, nowMs: number = Date.now()): FailContractResult {
    const agentId = this.resolveAgentIdentity(input.agent_id, 'agent_id');
    const reason = (input.reason ?? '').trim();
    if (!reason) {
      throw new Error('reason must not be empty when failing a contract.');
    }

    const row = this.loadClaimedContractForHolder(
      input.contract_id,
      agentId,
      'fail',
      input.claim_token
    );

    // A late failure report still loses to the TTL, but the worker's reason is preserved for the requester
    if (this.expireIfExecTtlElapsed(row, nowMs, `EXEC_TTL_EXPIRED (late failure report: ${reason})`)) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'TIMED_OUT',
        remediation: {
          action: 'REDISPATCH_WITH_FRESH_BASELINE',
          retryable: false,
          hint: 'Contract had already timed out before fail_contract was called; ask the requester to re-dispatch if needed.',
        },
        message: `Contract "${row.id}" had already exceeded execution TTL (${row.exec_ttl_sec}s); marked TIMED_OUT with the failure reason attached.`,
      };
    }

    const failSql =
      row.claim_token !== null && row.claim_token !== undefined
        ? `UPDATE contracts
           SET status = 'FAILED', error_reason = ?, completed_at = ?
           WHERE id = ? AND status = 'CLAIMED' AND target_agent = ? AND claim_token = ?`
        : `UPDATE contracts
           SET status = 'FAILED', error_reason = ?, completed_at = ?
           WHERE id = ? AND status = 'CLAIMED' AND target_agent = ?`;

    const failParams: Array<string | number> =
      row.claim_token !== null && row.claim_token !== undefined
        ? [`WORKER_FAILED: ${reason}`, nowMs, row.id, agentId, row.claim_token]
        : [`WORKER_FAILED: ${reason}`, nowMs, row.id, agentId];

    const res = this.db.prepare(failSql).run(...failParams);

    if (Number(res.changes) !== 1) {
      throw new Error(
        `Concurrent state change detected: contract "${row.id}" is no longer in 'CLAIMED' state.`
      );
    }

    return {
      ok: true,
      contract_id: row.id,
      status: 'FAILED',
      message: `Contract "${row.id}" marked FAILED by "${agentId}".`,
    };
  }

  /**
   * Read-only pre-flight verification (ADR-0004): checks whether on-disk pointer files
   * still match the contract's dispatched SHA-256 baseline without mutating any state.
   */
  public verifyContract(input: VerifyContractInput): VerifyContractResult {
    const row = this.db
      .prepare(`SELECT * FROM contracts WHERE id = ?`)
      .get(input.contract_id) as unknown as ContractRow | undefined;

    if (!row) {
      throw new Error(`Contract "${input.contract_id}" not found.`);
    }

    const fingerprints = JSON.parse(row.pointers_json) as FileFingerprint[];
    const writeMode = resolveWriteMode(row);
    const isMutationTask = row.task_type === 'implementation' || row.task_type === 'test_generation';
    const isDirectMutation = isMutationTask && writeMode === 'direct';
    const toctouStrike = row.toctou_strike ?? 0;
    const callerAgent = input.agent_id?.trim();
    const holderNote =
      callerAgent && callerAgent !== row.target_agent
        ? ` (Note: contract is assigned to "${row.target_agent}", verified by "${callerAgent}".)`
        : '';

    if (row.status === 'CLAIMED' && isDirectMutation) {
      const mutationCheck = verifyAndSnapshotMutationPointers(row.workspace_root, fingerprints);
      if (mutationCheck.valid) {
        const modifiedCount = mutationCheck.dirtyFiles.length;
        const modifiedSummary =
          modifiedCount > 0
            ? `${modifiedCount} of ${fingerprints.length} pointer file(s) modified on disk [${mutationCheck.dirtyFiles.map((d) => d.path).join(', ')}]; post-mutation SHA-256 hashes will be committed into verified_sha256 upon fulfill_contract.`
            : `All ${fingerprints.length} pointer file(s) currently match the pre-mutation baseline.`;
        return {
          ok: true,
          valid: true,
          contract_id: row.id,
          status: row.status,
          fulfillable: true,
          target_agent: row.target_agent,
          toctou_strike: toctouStrike,
          max_toctou_strikes: MAX_TOCTOU_STRIKES,
          dirty_files: mutationCheck.dirtyFiles,
          message: `Mutation contract "${row.id}" (${row.task_type}) passed security & existence checks. ${modifiedSummary} Safe to fulfill.${holderNote}`,
        };
      }

      const badPaths = mutationCheck.dirtyFiles.map((d) => d.path).join(', ');
      return {
        ok: true,
        valid: false,
        contract_id: row.id,
        status: row.status,
        fulfillable: false,
        target_agent: row.target_agent,
        toctou_strike: toctouStrike,
        max_toctou_strikes: MAX_TOCTOU_STRIKES,
        dirty_files: mutationCheck.dirtyFiles,
        remediation: {
          action: 'RESTORE_POINTERS_AND_VERIFY',
          retryable: true,
          hint: 'Restore missing or security-rejected pointer files on disk and re-run verify_contract before calling fulfill_contract.',
        },
        message: `Mutation contract "${row.id}" (${row.task_type}) failed pointer verification [${badPaths}]: ${mutationCheck.firstFailure?.detail ?? 'missing or rejected file'}. Restore missing/unsafe pointer files before calling fulfill_contract.${holderNote}`,
      };
    }

    if (row.status === 'COMPLETED' && isMutationTask) {
      const isUnappliedProposal =
        writeMode === 'proposal' &&
        (row.proposal_applied_at === null || row.proposal_applied_at === undefined);

      if (isUnappliedProposal) {
        if (!row.proposed_patch) {
          return {
            ok: true,
            valid: false,
            contract_id: row.id,
            status: row.status,
            fulfillable: false,
            target_agent: row.target_agent,
            toctou_strike: toctouStrike,
            max_toctou_strikes: MAX_TOCTOU_STRIKES,
            dirty_files: [],
            remediation: {
              action: 'DO_NOT_RETRY',
              retryable: false,
              hint: 'Completed proposal contract is missing proposed_patch.',
            },
            message: `Completed proposal contract "${row.id}" has no recorded proposed_patch.${holderNote}`,
          };
        }

        let propInfo: ReturnType<typeof assertSafeProposalPatch>;
        try {
          propInfo = assertSafeProposalPatch(row.workspace_root, row.proposed_patch, fingerprints);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: true,
            valid: false,
            contract_id: row.id,
            status: row.status,
            fulfillable: false,
            target_agent: row.target_agent,
            toctou_strike: toctouStrike,
            max_toctou_strikes: MAX_TOCTOU_STRIKES,
            dirty_files: [{ path: '(proposed_patch)', reason: 'SECURITY_REJECTED', detail: msg }],
            remediation: { action: 'DO_NOT_RETRY', retryable: false, hint: msg },
            message: `Unapplied proposal contract "${row.id}" failed patch safety check: ${msg}${holderNote}`,
          };
        }

        const ptrMap = new Map<string, FileFingerprint>();
        for (const fp of fingerprints) {
          ptrMap.set(canonicalPointerKey(fp.path), fp);
        }
        const preApplyDirty: Array<{ path: string; reason: string; detail: string }> = [];

        for (const modPath of propInfo.modifiedExistingPaths) {
          const fp = ptrMap.get(canonicalPointerKey(modPath));
          try {
            const absMod = assertSafePointerPath(row.workspace_root, fp ? fp.path : modPath);
            if (!fs.existsSync(absMod) || !fs.statSync(absMod).isFile()) {
              preApplyDirty.push({
                path: modPath,
                reason: 'FILE_MISSING',
                detail: `Baseline file "${modPath}" is missing on disk prior to apply_contract_patch.`,
              });
            } else {
              const currSha = computeFullFileSha256(fs.readFileSync(absMod));
              if (!fp || currSha !== fp.sha256) {
                preApplyDirty.push({
                  path: modPath,
                  reason: 'CONTENT_CHANGED',
                  detail: `Baseline SHA-256 drifted for "${modPath}" before proposal application.`,
                });
              }
            }
          } catch (secErr) {
            preApplyDirty.push({
              path: modPath,
              reason: 'SECURITY_REJECTED',
              detail: secErr instanceof Error ? secErr.message : String(secErr),
            });
          }
        }

        for (const createdPath of propInfo.createdPaths) {
          try {
            const absNew = assertSafePointerPath(row.workspace_root, createdPath);
            if (fs.existsSync(absNew)) {
              preApplyDirty.push({
                path: createdPath,
                reason: 'CONTENT_CHANGED',
                detail: `Proposed new file "${createdPath}" already exists on disk before apply_contract_patch.`,
              });
            }
          } catch (secErr) {
            preApplyDirty.push({
              path: createdPath,
              reason: 'SECURITY_REJECTED',
              detail: secErr instanceof Error ? secErr.message : String(secErr),
            });
          }
        }

        if (preApplyDirty.length === 0) {
          return {
            ok: true,
            valid: true,
            contract_id: row.id,
            status: row.status,
            fulfillable: false,
            target_agent: row.target_agent,
            toctou_strike: toctouStrike,
            max_toctou_strikes: MAX_TOCTOU_STRIKES,
            dirty_files: [],
            remediation: {
              action: 'DO_NOT_RETRY',
              retryable: false,
              hint: 'Contract is COMPLETED with an unapplied proposal; call apply_contract_patch (requester) rather than fulfill_contract.',
            },
            message: `Proposal contract "${row.id}" (${row.task_type}) is COMPLETED (unapplied): baseline SHA-256 lock is intact across ${propInfo.touchedPaths.length} target file(s). Ready for apply_contract_patch.${holderNote}`,
          };
        }

        return {
          ok: true,
          valid: false,
          contract_id: row.id,
          status: row.status,
          fulfillable: false,
          target_agent: row.target_agent,
          toctou_strike: toctouStrike,
          max_toctou_strikes: MAX_TOCTOU_STRIKES,
          dirty_files: preApplyDirty,
          remediation: {
            action: 'RESOLVE_PROPOSAL_CONFLICT',
            retryable: false,
            hint: 'Workspace baseline drifted before proposal patch application; restore baseline files or re-dispatch a fresh proposal contract.',
          },
          message: `Pre-apply baseline conflict detected in ${preApplyDirty.length} file(s) [${preApplyDirty.map((d) => d.path).join(', ')}] for unapplied proposal contract "${row.id}".${holderNote}`,
        };
      }

      if (!row.verified_sha256_json) {
        return {
          ok: true,
          valid: false,
          contract_id: row.id,
          status: row.status,
          fulfillable: false,
          target_agent: row.target_agent,
          toctou_strike: toctouStrike,
          max_toctou_strikes: MAX_TOCTOU_STRIKES,
          dirty_files: [],
          remediation: {
            action: 'DO_NOT_RETRY',
            retryable: false,
            hint: 'Legacy completed contract has no recorded verified_sha256 snapshot.',
          },
          message: `Completed mutation contract "${row.id}" (${row.task_type}) has no recorded verified_sha256 snapshot (legacy row); post-completion verification skipped.${holderNote}`,
        };
      }
      const committedShaMap = JSON.parse(row.verified_sha256_json) as Record<string, string>;
      const postCheck = verifyCommittedMutationSnapshot(row.workspace_root, committedShaMap);
      const combinedDirty: Array<{ path: string; reason: string; detail: string }> = [
        ...postCheck.dirtyFiles,
      ];
      let deletedCount = 0;

      if (writeMode === 'proposal' && row.proposed_patch) {
        try {
          const appliedInfo = assertSafeProposalPatch(
            row.workspace_root,
            row.proposed_patch,
            fingerprints
          );
          deletedCount = appliedInfo.deletedPaths.length;
          for (const delPath of appliedInfo.deletedPaths) {
            const absDel = assertSafePointerPath(row.workspace_root, delPath);
            if (fs.existsSync(absDel)) {
              combinedDirty.push({
                path: delPath,
                reason: 'CONTENT_CHANGED',
                detail: `Deleted file "${delPath}" reappeared on disk after proposal patch application.`,
              });
            }
          }
        } catch (err) {
          combinedDirty.push({
            path: '(proposed_patch)',
            reason: 'SECURITY_REJECTED',
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const deliveredCount = Object.keys(committedShaMap).filter(
        (k) => !(k.startsWith('__') && k.endsWith('__'))
      ).length;
      if (combinedDirty.length === 0) {
        const countLabel =
          deliveredCount === 0 && deletedCount > 0
            ? `All ${deletedCount} deleted file(s)`
            : `All ${deliveredCount} delivered file(s)`;
        return {
          ok: true,
          valid: true,
          contract_id: row.id,
          status: row.status,
          fulfillable: false,
          target_agent: row.target_agent,
          toctou_strike: toctouStrike,
          max_toctou_strikes: MAX_TOCTOU_STRIKES,
          dirty_files: [],
          remediation: {
            action: 'DO_NOT_RETRY',
            retryable: false,
            hint: 'Contract is already COMPLETED and cannot be fulfilled again.',
          },
          message: `${countLabel} for completed mutation contract "${row.id}" (${row.task_type}) match the committed post-mutation verified_sha256 snapshot.${holderNote}`,
        };
      }

      const driftedPaths = combinedDirty.map((d) => d.path).join(', ');
      return {
        ok: true,
        valid: false,
        contract_id: row.id,
        status: row.status,
        fulfillable: false,
        target_agent: row.target_agent,
        toctou_strike: toctouStrike,
        max_toctou_strikes: MAX_TOCTOU_STRIKES,
        dirty_files: combinedDirty,
        remediation: {
          action: 'REDISPATCH_WITH_FRESH_BASELINE',
          retryable: false,
          hint: 'Delivered files drifted on disk after contract completion; restore files or re-dispatch a fresh contract.',
        },
        message: `Post-completion drift detected in ${combinedDirty.length} delivered file(s) [${driftedPaths}] for completed mutation contract "${row.id}" against committed verified_sha256.${holderNote}`,
      };
    }

    const check = verifyAllPointers(row.workspace_root, fingerprints);

    if (check.valid) {
      const fulfillable = row.status === 'CLAIMED';
      return {
        ok: true,
        valid: true,
        contract_id: row.id,
        status: row.status,
        fulfillable,
        target_agent: row.target_agent,
        toctou_strike: toctouStrike,
        max_toctou_strikes: MAX_TOCTOU_STRIKES,
        dirty_files: [],
        ...(!fulfillable
          ? {
              remediation: {
                action:
                  row.status === 'SUBMITTED' || row.status === 'COMPLETED'
                    ? ('DO_NOT_RETRY' as const)
                    : ('REDISPATCH_WITH_FRESH_BASELINE' as const),
                retryable: false,
                hint:
                  row.status === 'SUBMITTED'
                    ? 'Contract is still SUBMITTED; claim it via poll_next_task before fulfilling.'
                    : row.status === 'COMPLETED'
                      ? 'Contract is already COMPLETED and cannot be fulfilled again.'
                      : `Contract is in terminal '${row.status}' state; ask the requester to re-dispatch with fresh fingerprints.`,
              },
            }
          : {}),
        message: fulfillable
          ? `All ${fingerprints.length} pointer file(s) for contract "${row.id}" match the dispatched SHA-256 baseline. Safe to fulfill.${holderNote}`
          : row.status === 'SUBMITTED'
            ? `All ${fingerprints.length} pointer file(s) for contract "${row.id}" match the baseline, but contract status is 'SUBMITTED' (not yet claimed). Claim it via poll_next_task before calling fulfill_contract.${holderNote}`
            : `All ${fingerprints.length} pointer file(s) for contract "${row.id}" match the baseline, but contract status is '${row.status}' and it can no longer be fulfilled. Ask the requester to re-dispatch with fresh fingerprints.${holderNote}`,
      };
    }

    const hasSecurityRejection = check.dirtyFiles.some((d) => d.reason === 'SECURITY_REJECTED');
    const patchFallback =
      !isMutationTask && !hasSecurityRejection
        ? this.canAcceptSelfContainedPatch(row, fingerprints)
        : { accepted: false };

    if (patchFallback.accepted) {
      const fulfillable = row.status === 'CLAIMED';
      return {
        ok: true,
        valid: true,
        contract_id: row.id,
        status: row.status,
        fulfillable,
        target_agent: row.target_agent,
        toctou_strike: toctouStrike,
        max_toctou_strikes: MAX_TOCTOU_STRIKES,
        dirty_files: check.dirtyFiles,
        ...(!fulfillable
          ? {
              remediation: {
                action:
                  row.status === 'SUBMITTED' || row.status === 'COMPLETED'
                    ? ('DO_NOT_RETRY' as const)
                    : ('REDISPATCH_WITH_FRESH_BASELINE' as const),
                retryable: false,
                hint: `Contract status is '${row.status}' and can no longer be fulfilled.`,
              },
            }
          : {}),
        message: fulfillable
          ? `Self-contained git_patch baseline verified (sha256: ${patchFallback.patchSha256?.slice(0, 16)}...) for cross-branch contract "${row.id}". Safe to fulfill despite ${check.dirtyFiles.length} local working-tree difference(s).${holderNote}`
          : `Self-contained git_patch baseline verified for contract "${row.id}", but contract status is '${row.status}' and it can no longer be fulfilled.${holderNote}`,
      };
    }

    const dirtyPaths = check.dirtyFiles.map((d) => d.path).join(', ');
    const isClaimed = row.status === 'CLAIMED';
    return {
      ok: true,
      valid: false,
      contract_id: row.id,
      status: row.status,
      fulfillable: false,
      target_agent: row.target_agent,
      toctou_strike: toctouStrike,
      max_toctou_strikes: MAX_TOCTOU_STRIKES,
      dirty_files: check.dirtyFiles,
      remediation: {
        action: isClaimed ? 'RESTORE_POINTERS_AND_VERIFY' : 'REDISPATCH_WITH_FRESH_BASELINE',
        retryable: isClaimed,
        hint: isClaimed
          ? writeMode === 'proposal'
            ? 'Proposal mode forbids editing workspace files directly. Restore/stash modified pointer files, verify via verify_contract, and submit edits in proposed_patch.'
            : 'Restore/stash modified pointer files on disk, re-run verify_contract, and deliver any proposed edits inside structured_output.fixes.'
          : 'Pointer files drifted from dispatched baseline; restore workspace files or re-dispatch with fresh SHA-256 fingerprints.',
      },
      message: `Pointer drift detected in ${check.dirtyFiles.length} file(s) [${dirtyPaths}] for contract "${row.id}". Restore/stash the modified file(s) before calling fulfill_contract, and deliver any proposed edits inside ${writeMode === 'proposal' ? 'proposed_patch' : 'structured_output.fixes'}.${holderNote}`,
    };
  }

  /**
   * ADR-0007 §3: Requester-controlled cryptographic baseline verification and atomic patch application
   * for `COMPLETED` contracts dispatched with `write_mode: 'proposal'`.
   *
   * Enforces three strict gates (never fuzzy-merging or overwriting drifted files):
   *   1. Contract must be `COMPLETED`, carry non-empty `proposed_patch`, and not yet have `proposal_applied_at` set;
   *   2. Every existing pointer file touched by `proposed_patch` must match its `pointers_json` baseline SHA-256 on disk,
   *      and every newly created file (`--- /dev/null`) must not already exist on disk (`PROPOSAL_CONFLICT` otherwise);
   *   3. `git apply --check` must pass in `workspace_root` before `git apply` executes and commits post-apply SHA-256s.
   */
  public applyContractPatch(
    input: ApplyContractPatchInput,
    nowMs: number = Date.now()
  ): ApplyContractPatchResult {
    const dryRun = Boolean(input.dry_run);
    let row = this.db
      .prepare(`SELECT * FROM contracts WHERE id = ?`)
      .get(input.contract_id) as unknown as ContractRow | undefined;

    if (!row) {
      throw new Error(`Contract "${input.contract_id}" not found.`);
    }

    const callerIdentity = (input.agent_id ?? this.defaultAgentName ?? '').trim();
    if (callerIdentity && callerIdentity !== row.requester_agent) {
      throw new Error(
        `Permission denied: proposal patch for contract "${row.id}" can only be applied by requester "${row.requester_agent}", but was attempted by "${callerIdentity}".`
      );
    }

    // REQ-CLI-08: Safe proposal patch export (works even when ALREADY_APPLIED or in PROPOSAL_CONFLICT).
    // When invoked via applyContractPatch (MCP-accessible), export_patch_path must stay inside workspace_root.
    if (input.export_patch_path !== undefined) {
      const resolvedInsideWorkspace = assertSafePointerPath(
        row.workspace_root,
        input.export_patch_path
      );
      const expRes = this.exportContractPatch({
        contract_id: row.id,
        output_path: resolvedInsideWorkspace,
        force: Boolean(input.force_export),
        agent_id: input.agent_id,
      });
      return {
        ok: expRes.ok,
        contract_id: expRes.contract_id,
        status: expRes.status,
        dry_run: true,
        proposed_patch_sha256: expRes.proposed_patch_sha256,
        proposed_patch_bytes: expRes.proposed_patch_bytes,
        exported_patch_path: expRes.exported_patch_path,
        proposal_applied_at: expRes.proposal_applied_at ?? undefined,
        ...(expRes.remediation ? { remediation: expRes.remediation } : {}),
        message: expRes.message,
      };
    }

    if (row.status !== 'COMPLETED') {
      const isActiveStatus = row.status === 'SUBMITTED' || row.status === 'CLAIMED';
      return {
        ok: false,
        contract_id: row.id,
        status: 'PRECONDITION_FAILED',
        dry_run: dryRun,
        remediation: {
          action: isActiveStatus ? 'DO_NOT_RETRY' : 'REDISPATCH_WITH_FRESH_BASELINE',
          retryable: false,
          hint: isActiveStatus
            ? `Wait until contract "${row.id}" reaches status 'COMPLETED' before applying its proposal patch (current status: '${row.status}').`
            : `Contract "${row.id}" is in terminal '${row.status}' state without a completed proposal; re-dispatch if needed.`,
        },
        message: `Cannot apply proposal patch for contract "${row.id}": expected status 'COMPLETED', got '${row.status}'.`,
      };
    }

    const writeMode = resolveWriteMode(row);
    if (writeMode !== 'proposal' || !row.proposed_patch || row.proposed_patch.trim().length === 0) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'PRECONDITION_FAILED',
        dry_run: dryRun,
        remediation: {
          action: 'DO_NOT_RETRY',
          retryable: false,
          hint: 'Only COMPLETED contracts dispatched with write_mode="proposal" and carrying a non-empty proposed_patch can be applied.',
        },
        message: `Cannot apply proposal patch for contract "${row.id}": write_mode is "${writeMode}" and proposed_patch is ${row.proposed_patch ? 'present' : 'absent'}.`,
      };
    }

    if (row.proposal_applied_at !== null && row.proposal_applied_at !== undefined) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'ALREADY_APPLIED',
        dry_run: dryRun,
        proposed_patch_sha256: row.proposed_patch_sha256 ?? undefined,
        proposal_applied_at: row.proposal_applied_at,
        verified_sha256: row.verified_sha256_json
          ? (JSON.parse(row.verified_sha256_json) as Record<string, string>)
          : undefined,
        remediation: {
          action: 'DO_NOT_RETRY',
          retryable: false,
          hint: 'Proposed patch has already been applied to workspace_root; duplicate application is refused to prevent double-patching.',
        },
        message: `Proposal patch for contract "${row.id}" was already applied at ${new Date(row.proposal_applied_at).toISOString()}.`,
      };
    }

    const applyLockId = `apply:${row.id}`;
    const applyOwnerToken = `apply_${crypto.randomUUID()}`;
    if (!dryRun) {
      const lockRes = this.acquireDaemonLease({
        lock_id: applyLockId,
        owner_token: applyOwnerToken,
        ttl_sec: 30,
      });
      if (!lockRes.ok) {
        return {
          ok: false,
          contract_id: row.id,
          status: 'ALREADY_APPLIED',
          dry_run: false,
          remediation: {
            action: 'DO_NOT_RETRY',
            retryable: false,
            hint: 'Another process is concurrently applying this contract proposal patch.',
          },
          message: `Concurrent apply_contract_patch in progress for contract "${row.id}".`,
        };
      }
    }

    try {
      if (!dryRun) {
        const refreshed = this.db
          .prepare(`SELECT * FROM contracts WHERE id = ?`)
          .get(row.id) as unknown as ContractRow | undefined;
        if (refreshed) {
          row = refreshed;
        }
        if (row.proposal_applied_at !== null && row.proposal_applied_at !== undefined) {
          return {
            ok: false,
            contract_id: row.id,
            status: 'ALREADY_APPLIED',
            dry_run: false,
            proposed_patch_sha256: row.proposed_patch_sha256 ?? undefined,
            proposal_applied_at: row.proposal_applied_at,
            verified_sha256: row.verified_sha256_json
              ? (JSON.parse(row.verified_sha256_json) as Record<string, string>)
              : undefined,
            remediation: {
              action: 'DO_NOT_RETRY',
              retryable: false,
              hint: 'Proposed patch has already been applied to workspace_root; duplicate application is refused to prevent double-patching.',
            },
            message: `Proposal patch for contract "${row.id}" was already applied at ${new Date(row.proposal_applied_at).toISOString()}.`,
          };
        }
      }

      const proposedPatchText = row.proposed_patch!;
      const fingerprints = JSON.parse(row.pointers_json) as FileFingerprint[];
      let patchInfo: ReturnType<typeof assertSafeProposalPatch>;
      try {
        patchInfo = assertSafeProposalPatch(row.workspace_root, proposedPatchText, fingerprints);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          contract_id: row.id,
          status: 'PRECONDITION_FAILED',
          dry_run: dryRun,
          remediation: {
            action: 'DO_NOT_RETRY',
            retryable: false,
            hint: errMsg,
          },
          message: `Stored proposed_patch for contract "${row.id}" failed safety verification: ${errMsg}`,
        };
      }

      if (row.proposed_patch_sha256 && patchInfo.sha256 !== row.proposed_patch_sha256) {
        return {
          ok: false,
          contract_id: row.id,
          status: 'PRECONDITION_FAILED',
          dry_run: dryRun,
          remediation: {
            action: 'DO_NOT_RETRY',
            retryable: false,
            hint: 'Stored proposed_patch_sha256 does not match recomputed SHA-256; refuse corrupted patch.',
          },
          message: `Integrity check failed for contract "${row.id}": stored proposed_patch_sha256 (${row.proposed_patch_sha256.slice(0, 16)}...) != recomputed (${patchInfo.sha256.slice(0, 16)}...).`,
        };
      }

      // Gate 2: Cryptographic Baseline Drift Lock
      const pointerMap = new Map<string, FileFingerprint>();
      for (const fp of fingerprints) {
        pointerMap.set(canonicalPointerKey(fp.path), fp);
      }

      const driftedFiles: ProposalDriftItem[] = [];
      for (const modPath of patchInfo.modifiedExistingPaths) {
        const fp = pointerMap.get(canonicalPointerKey(modPath));
        let absPath: string;
        try {
          absPath = assertSafePointerPath(row.workspace_root, fp ? fp.path : modPath);
        } catch (secErr) {
          driftedFiles.push({
            path: modPath,
            reason: 'SECURITY_REJECTED',
            baseline_sha256: fp?.sha256 ?? null,
            current_sha256: null,
            detail: secErr instanceof Error ? secErr.message : String(secErr),
          });
          continue;
        }

        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
          driftedFiles.push({
            path: modPath,
            reason: 'FILE_MISSING',
            baseline_sha256: fp?.sha256 ?? null,
            current_sha256: null,
            detail: `Baseline file "${modPath}" is missing on disk.`,
          });
          continue;
        }

        const currentSha = computeFullFileSha256(fs.readFileSync(absPath));
        if (!fp || currentSha !== fp.sha256) {
          driftedFiles.push({
            path: modPath,
            reason: 'CONTENT_CHANGED',
            baseline_sha256: fp?.sha256 ?? null,
            current_sha256: currentSha,
            detail: `Baseline SHA-256 drifted for "${modPath}": expected ${fp?.sha256.slice(0, 16) ?? 'none'}..., got ${currentSha.slice(0, 16)}...`,
          });
        }
      }

      for (const createdPath of patchInfo.createdPaths) {
        let absCreated: string;
        try {
          absCreated = assertSafePointerPath(row.workspace_root, createdPath);
        } catch (secErr) {
          driftedFiles.push({
            path: createdPath,
            reason: 'SECURITY_REJECTED',
            baseline_sha256: null,
            current_sha256: null,
            detail: secErr instanceof Error ? secErr.message : String(secErr),
          });
          continue;
        }

        if (fs.existsSync(absCreated)) {
          const currentSha = fs.statSync(absCreated).isFile()
            ? computeFullFileSha256(fs.readFileSync(absCreated))
            : null;
          driftedFiles.push({
            path: createdPath,
            reason: 'TARGET_ALREADY_EXISTS',
            baseline_sha256: null,
            current_sha256: currentSha,
            detail: `Patch creates new file "${createdPath}", which already exists on disk.`,
          });
        }
      }

      if (driftedFiles.length > 0) {
        return {
          ok: false,
          contract_id: row.id,
          status: 'PROPOSAL_CONFLICT',
          dry_run: dryRun,
          proposed_patch_sha256: patchInfo.sha256,
          touched_files: patchInfo.touchedPaths,
          drifted_files: driftedFiles,
          remediation: {
            action: 'RESOLVE_PROPOSAL_CONFLICT',
            retryable: false,
            hint: `On-disk files drifted from the dispatched baseline SHA-256. Restore baseline files before applying, export the patch via "ferrycat apply --id ${row.id} --export-patch ./pending.patch" for manual review, or re-dispatch a fresh proposal contract.`,
          },
          message: `Proposal patch rejected with PROPOSAL_CONFLICT for contract "${row.id}": ${driftedFiles.length} file(s) drifted from baseline [${driftedFiles.map((d) => d.path).join(', ')}]. Zero workspace files were modified.`,
        };
      }

      // Gate 3: Cross-verify `git apply --numstat -z`, pre-flight `git apply --check`, and atomic `git apply`
      const resolvedWorkspace = path.resolve(row.workspace_root);
      const gitEnv = buildSanitizedGitApplyEnv(resolvedWorkspace);
      const patchInput = proposedPatchText.endsWith('\n')
        ? proposedPatchText
        : `${proposedPatchText}\n`;

      const numstatRes = spawnSync(
        'git',
        ['-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', 'apply', '--numstat', '-z', '-'],
        {
          cwd: resolvedWorkspace,
          input: patchInput,
          encoding: 'utf8',
          env: gitEnv,
          windowsHide: true,
        }
      );

      if (numstatRes.error) {
        return {
          ok: false,
          contract_id: row.id,
          status: 'PRECONDITION_FAILED',
          dry_run: dryRun,
          proposed_patch_sha256: patchInfo.sha256,
          git_check_error: numstatRes.error.message,
          remediation: {
            action: 'DO_NOT_RETRY',
            retryable: false,
            hint: 'Ensure git is installed and available on PATH to run apply_contract_patch.',
          },
          message: `Failed to invoke git apply in "${resolvedWorkspace}": ${numstatRes.error.message}`,
        };
      }

      if (numstatRes.status !== 0) {
        const numstatErr = (
          numstatRes.stderr ||
          numstatRes.stdout ||
          'git apply --numstat exited non-zero'
        ).trim();
        return {
          ok: false,
          contract_id: row.id,
          status: 'PROPOSAL_CONFLICT',
          dry_run: dryRun,
          proposed_patch_sha256: patchInfo.sha256,
          touched_files: patchInfo.touchedPaths,
          drifted_files: [],
          git_check_error: numstatErr,
          remediation: {
            action: 'RESOLVE_PROPOSAL_CONFLICT',
            retryable: false,
            hint: 'git apply rejected the patch structure; inspect proposed_patch or re-dispatch.',
          },
          message: `Proposal patch rejected by git apply --numstat for contract "${row.id}": ${numstatErr}`,
        };
      }

      const gitParsedPaths = parseGitApplyNumstatPaths(numstatRes.stdout || '');
      const expectedKeys = new Set(patchInfo.touchedPaths.map((p) => canonicalPointerKey(p)));
      const gitKeys = new Set<string>();
      try {
        for (const gp of gitParsedPaths) {
          assertSafePointerPath(resolvedWorkspace, gp);
          gitKeys.add(canonicalPointerKey(gp));
        }
      } catch (secErr) {
        const secMsg = secErr instanceof Error ? secErr.message : String(secErr);
        return {
          ok: false,
          contract_id: row.id,
          status: 'PRECONDITION_FAILED',
          dry_run: dryRun,
          proposed_patch_sha256: patchInfo.sha256,
          git_check_error: secMsg,
          remediation: { action: 'DO_NOT_RETRY', retryable: false, hint: secMsg },
          message: `git apply target path rejected by security policy for contract "${row.id}": ${secMsg}`,
        };
      }

      const hasKeyMismatch =
        gitKeys.size !== expectedKeys.size ||
        Array.from(gitKeys).some((k) => !expectedKeys.has(k));
      if (hasKeyMismatch) {
        const diffDetail = `git apply resolved [${gitParsedPaths.join(', ')}], which differs from validated targets [${patchInfo.touchedPaths.join(', ')}].`;
        return {
          ok: false,
          contract_id: row.id,
          status: 'PRECONDITION_FAILED',
          dry_run: dryRun,
          proposed_patch_sha256: patchInfo.sha256,
          git_check_error: diffDetail,
          remediation: { action: 'DO_NOT_RETRY', retryable: false, hint: diffDetail },
          message: `Parser consistency guard blocked contract "${row.id}": ${diffDetail}`,
        };
      }

      const checkRes = spawnSync(
        'git',
        ['-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', 'apply', '--check', '--whitespace=nowarn', '-'],
        {
          cwd: resolvedWorkspace,
          input: patchInput,
          encoding: 'utf8',
          env: gitEnv,
          windowsHide: true,
        }
      );

      if (checkRes.error || checkRes.status !== 0) {
        const checkErr = checkRes.error
          ? checkRes.error.message
          : (checkRes.stderr || checkRes.stdout || 'git apply --check exited non-zero').trim();
        return {
          ok: false,
          contract_id: row.id,
          status: 'PROPOSAL_CONFLICT',
          dry_run: dryRun,
          proposed_patch_sha256: patchInfo.sha256,
          touched_files: patchInfo.touchedPaths,
          drifted_files: [],
          git_check_error: checkErr,
          remediation: {
            action: 'RESOLVE_PROPOSAL_CONFLICT',
            retryable: false,
            hint: 'git apply --check rejected the patch hunk context against workspace_root; inspect proposed_patch or re-dispatch the proposal contract.',
          },
          message: `Proposal patch rejected by git apply --check for contract "${row.id}": ${checkErr}`,
        };
      }

      if (dryRun) {
        return {
          ok: true,
          contract_id: row.id,
          status: 'DRY_RUN_OK',
          dry_run: true,
          proposed_patch_sha256: patchInfo.sha256,
          touched_files: patchInfo.touchedPaths,
          message: `Dry-run passed for contract "${row.id}": baseline SHA-256 lock and git apply --check succeeded across [${patchInfo.touchedPaths.join(', ')}].`,
        };
      }

      const applyRes = spawnSync(
        'git',
        ['-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', '-'],
        {
          cwd: resolvedWorkspace,
          input: patchInput,
          encoding: 'utf8',
          env: gitEnv,
          windowsHide: true,
        }
      );

      if (applyRes.error || applyRes.status !== 0) {
        const applyErr = applyRes.error
          ? applyRes.error.message
          : (applyRes.stderr || applyRes.stdout || 'git apply exited non-zero').trim();
        return {
          ok: false,
          contract_id: row.id,
          status: 'PROPOSAL_CONFLICT',
          dry_run: false,
          proposed_patch_sha256: patchInfo.sha256,
          touched_files: patchInfo.touchedPaths,
          drifted_files: [],
          git_check_error: applyErr,
          remediation: {
            action: 'RESOLVE_PROPOSAL_CONFLICT',
            retryable: false,
            hint: 'git apply failed; inspect workspace_root status and resolve patch conflict manually.',
          },
          message: `git apply failed for contract "${row.id}": ${applyErr}`,
        };
      }

      // Re-hash surviving touched files; for untouched pointer files, include only if unmutated & safe
      const deletedKeySet = new Set(patchInfo.deletedPaths.map((p) => canonicalPointerKey(p)));
      const touchedKeySet = new Set(patchInfo.touchedPaths.map((p) => canonicalPointerKey(p)));
      const verifiedShaMap: Record<string, string> = {};

      for (const touchedRel of patchInfo.touchedPaths) {
        const tKey = canonicalPointerKey(touchedRel);
        if (deletedKeySet.has(tKey)) continue;
        const matchingFp = pointerMap.get(tKey);
        const key = matchingFp ? matchingFp.path : touchedRel;
        if (verifiedShaMap[key]) continue;
        const absTouched = assertSafePointerPath(resolvedWorkspace, key);
        if (fs.existsSync(absTouched) && fs.statSync(absTouched).isFile()) {
          verifiedShaMap[key] = computeFullFileSha256(fs.readFileSync(absTouched));
        }
      }

      for (const fp of fingerprints) {
        const fpKey = canonicalPointerKey(fp.path);
        if (deletedKeySet.has(fpKey) || touchedKeySet.has(fpKey)) continue;
        try {
          const absFp = assertSafePointerPath(resolvedWorkspace, fp.path);
          if (fs.existsSync(absFp) && fs.statSync(absFp).isFile()) {
            const currSha = computeFullFileSha256(fs.readFileSync(absFp));
            if (currSha === fp.sha256) {
              verifiedShaMap[fp.path] = currSha;
            }
          }
        } catch {
          // Do not abort DB state transition over an untouched pointer outside the applied patch
        }
      }

      const updRes = this.db
        .prepare(
          `UPDATE contracts
           SET verified_sha256_json = ?,
               proposal_applied_at = ?
           WHERE id = ? AND status = 'COMPLETED' AND proposal_applied_at IS NULL`
        )
        .run(JSON.stringify(verifiedShaMap), nowMs, row.id);

      if (Number(updRes.changes) !== 1) {
        return {
          ok: false,
          contract_id: row.id,
          status: 'ALREADY_APPLIED',
          dry_run: false,
          proposed_patch_sha256: patchInfo.sha256,
          remediation: {
            action: 'DO_NOT_RETRY',
            retryable: false,
            hint: 'Concurrent apply_contract_patch already updated proposal_applied_at.',
          },
          message: `Concurrent application detected for contract "${row.id}".`,
        };
      }

      const callerLabel = callerIdentity || 'requester';
      return {
        ok: true,
        contract_id: row.id,
        status: 'APPLIED',
        dry_run: false,
        proposed_patch_sha256: patchInfo.sha256,
        proposal_applied_at: nowMs,
        touched_files: patchInfo.touchedPaths,
        verified_sha256: verifiedShaMap,
        message: `Proposal patch (sha256: ${patchInfo.sha256.slice(0, 16)}...) for contract "${row.id}" applied cleanly by "${callerLabel}" across ${patchInfo.touchedPaths.length} file(s) [${patchInfo.touchedPaths.join(', ')}].`,
      };
    } finally {
      if (!dryRun) {
        try {
          this.releaseDaemonLease({ lock_id: applyLockId, owner_token: applyOwnerToken });
        } catch {
          // ignore lease cleanup error
        }
      }
    }
  }

  /**
   * Strictly read-only inspection: never mutates the SQLite database.
   * Computes `is_logically_expired` dynamically on read.
   */
  public inspectMeshState(
    input: InspectMeshStateInput = {},
    nowMs: number = Date.now()
  ): {
    total_returned: number;
    contracts: Array<Record<string, unknown>>;
  } {
    let rows: ContractRow[];
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 100);
    const targetFilter = input.target_agent?.trim();

    if (input.contract_id) {
      const single = this.db
        .prepare(`SELECT * FROM contracts WHERE id = ?`)
        .get(input.contract_id) as unknown as ContractRow | undefined;
      rows = single && (!targetFilter || single.target_agent === targetFilter) ? [single] : [];
    } else {
      const conditions: string[] = [];
      const params: Array<string | number> = [];

      if (input.status && input.status !== 'ALL') {
        if (input.status === 'ACTIVE') {
          conditions.push(`status IN ('SUBMITTED', 'CLAIMED')`);
        } else {
          conditions.push(`status = ?`);
          params.push(input.status);
        }
      }

      if (targetFilter) {
        conditions.push(`target_agent = ?`);
        params.push(targetFilter);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit);

      rows = this.db
        .prepare(`SELECT * FROM contracts ${whereClause} ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as unknown as ContractRow[];
    }

    const formatted = rows.map((r) => {
      const queueStart = r.queued_at ?? r.created_at;
      const isLogicallyExpired =
        (r.status === 'SUBMITTED' && nowMs > queueStart + r.queue_ttl_sec * 1000) ||
        (r.status === 'CLAIMED' &&
          r.claimed_at !== null &&
          nowMs > r.claimed_at + r.exec_ttl_sec * 1000);

      return {
        contract_id: r.id,
        requester_agent: r.requester_agent,
        target_agent: r.target_agent,
        task_type: r.task_type,
        write_mode: resolveWriteMode(r),
        title: r.title,
        context_summary: r.context_summary,
        workspace_root: r.workspace_root,
        status: r.status,
        is_logically_expired: isLogicallyExpired,
        retry_count: r.retry_count,
        max_retries: r.max_retries,
        extend_count: r.extend_count ?? 0,
        release_count: r.release_count ?? 0,
        toctou_strike: r.toctou_strike ?? 0,
        pointers: JSON.parse(r.pointers_json),
        patch_sha256: r.patch_sha256 ?? null,
        patch_bytes: r.git_patch ? Buffer.byteLength(r.git_patch, 'utf8') : null,
        proposed_patch_sha256: r.proposed_patch_sha256 ?? null,
        proposed_patch_bytes: r.proposed_patch ? Buffer.byteLength(r.proposed_patch, 'utf8') : null,
        proposal_applied_at: r.proposal_applied_at ?? null,
        ...(input.include_patch
          ? {
              git_patch: r.git_patch ?? null,
              proposed_patch: r.proposed_patch ?? null,
            }
          : {}),
        contract_schema: r.contract_schema_json ? JSON.parse(r.contract_schema_json) : null,
        result_summary: r.result_summary,
        structured_output: r.structured_output_json ? JSON.parse(r.structured_output_json) : null,
        artifacts_pointers: r.artifacts_pointers_json
          ? JSON.parse(r.artifacts_pointers_json)
          : null,
        verified_sha256: r.verified_sha256_json ? JSON.parse(r.verified_sha256_json) : null,
        salvaged_result: r.salvaged_result_json ? JSON.parse(r.salvaged_result_json) : null,
        error_reason: r.error_reason,
        created_at: r.created_at,
        queued_at: queueStart,
        claimed_at: r.claimed_at,
        exec_expires_at:
          r.status === 'CLAIMED' && r.claimed_at !== null
            ? r.claimed_at + r.exec_ttl_sec * 1000
            : null,
        completed_at: r.completed_at,
      };
    });

    return {
      total_returned: formatted.length,
      contracts: formatted,
    };
  }

  // =========================================================================
  // Daemon CAS Lease Management (ADR-0005)
  // Single-statement atomic micro-transactions (Zero multi-step lock starvation)
  // =========================================================================

  public acquireDaemonLease(input: AcquireDaemonLeaseInput): AcquireDaemonLeaseResult {
    const lockId = (input.lock_id ?? 'global').trim();
    const ownerToken = input.owner_token?.trim();
    if (!ownerToken) {
      throw new Error('owner_token is required to acquire a daemon lease.');
    }
    const ttlSec = input.ttl_sec && input.ttl_sec > 0 ? input.ttl_sec : 30;
    const nowMs = Date.now();
    const expiresAt = nowMs + ttlSec * 1000;
    const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;

    // Single-statement atomic UPSERT with CAS condition:
    // Acquire if new OR existing lease has expired OR same owner is re-acquiring.
    const stmt = this.db.prepare(`
      INSERT INTO daemon_locks(id, owner_token, heartbeat_at, expires_at, metadata_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        owner_token = excluded.owner_token,
        heartbeat_at = excluded.heartbeat_at,
        expires_at = excluded.expires_at,
        metadata_json = excluded.metadata_json
      WHERE daemon_locks.expires_at < ? OR daemon_locks.owner_token = ?
    `);

    const result = stmt.run(lockId, ownerToken, nowMs, expiresAt, metadataJson, nowMs, ownerToken);

    if (result.changes > 0) {
      return {
        ok: true,
        lock_id: lockId,
        owner_token: ownerToken,
        expires_at: expiresAt,
      };
    }

    const current = this.inspectDaemonLease(lockId);
    return {
      ok: false,
      lock_id: lockId,
      owner_token: ownerToken,
      expires_at: current ? current.expires_at : 0,
      message: current
        ? `Lease '${lockId}' is held by '${current.owner_token}' until ${new Date(current.expires_at).toISOString()}.`
        : `Failed to acquire lease '${lockId}'.`,
    };
  }

  public renewDaemonLease(input: RenewDaemonLeaseInput): RenewDaemonLeaseResult {
    const lockId = (input.lock_id ?? 'global').trim();
    const ownerToken = input.owner_token?.trim();
    if (!ownerToken) {
      throw new Error('owner_token is required to renew a daemon lease.');
    }
    const ttlSec = input.ttl_sec && input.ttl_sec > 0 ? input.ttl_sec : 30;
    const nowMs = Date.now();
    const expiresAt = nowMs + ttlSec * 1000;

    const stmt = this.db.prepare(`
      UPDATE daemon_locks
      SET heartbeat_at = ?, expires_at = ?
      WHERE id = ? AND owner_token = ?
    `);

    const result = stmt.run(nowMs, expiresAt, lockId, ownerToken);

    if (result.changes > 0) {
      return {
        ok: true,
        lock_id: lockId,
        expires_at: expiresAt,
      };
    }

    return {
      ok: false,
      lock_id: lockId,
      expires_at: 0,
      message: `Failed to renew lease '${lockId}': not owned by token '${ownerToken}' or expired/deleted.`,
    };
  }

  public releaseDaemonLease(input: ReleaseDaemonLeaseInput): ReleaseDaemonLeaseResult {
    const lockId = (input.lock_id ?? 'global').trim();
    const ownerToken = input.owner_token?.trim();
    if (!ownerToken) {
      throw new Error('owner_token is required to release a daemon lease.');
    }

    const stmt = this.db.prepare(`
      DELETE FROM daemon_locks
      WHERE id = ? AND owner_token = ?
    `);

    const result = stmt.run(lockId, ownerToken);
    return {
      ok: result.changes > 0,
      lock_id: lockId,
      message: result.changes > 0 ? undefined : `Lease '${lockId}' was not held by '${ownerToken}'.`,
    };
  }

  public inspectDaemonLease(lockId: string = 'global'): DaemonLockRow | null {
    const row = this.db
      .prepare('SELECT id, owner_token, heartbeat_at, expires_at, metadata_json FROM daemon_locks WHERE id = ?')
      .get(lockId) as unknown as DaemonLockRow | undefined;
    return row ?? null;
  }

  /**
   * REQ-CLI-08: Safely export a contract's `proposed_patch` to a local `.patch` file without
   * mutating workspace pointer files or `proposal_applied_at`. Enforces sensitive-file blacklist,
   * symlink rejection, SHA-256 integrity check, and atomic write-rename (refusing overwrite unless `force` is true).
   */
  public exportContractPatch(input: ExportContractPatchInput): ExportContractPatchResult {
    const row = this.db
      .prepare(`SELECT * FROM contracts WHERE id = ?`)
      .get(input.contract_id) as unknown as ContractRow | undefined;

    if (!row) {
      throw new Error(`Contract "${input.contract_id}" not found.`);
    }

    const callerIdentity = (input.agent_id ?? this.defaultAgentName ?? '').trim();
    if (callerIdentity && callerIdentity !== row.requester_agent) {
      throw new Error(
        `Permission denied: proposal patch for contract "${row.id}" can only be exported by requester "${row.requester_agent}", but was attempted by "${callerIdentity}".`
      );
    }

    const writeMode = resolveWriteMode(row);
    if (writeMode !== 'proposal' || !row.proposed_patch || row.proposed_patch.trim().length === 0) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'PRECONDITION_FAILED',
        remediation: {
          action: 'DO_NOT_RETRY',
          retryable: false,
          hint: 'Only contracts dispatched with write_mode="proposal" carrying a non-empty proposed_patch can be exported.',
        },
        message: `Cannot export proposal patch for contract "${row.id}": write_mode is "${writeMode}" and proposed_patch is ${row.proposed_patch ? 'present' : 'absent'}.`,
      };
    }

    const patchBuf = Buffer.from(row.proposed_patch, 'utf8');
    const computedSha = computeFullFileSha256(patchBuf);
    if (row.proposed_patch_sha256 && computedSha !== row.proposed_patch_sha256) {
      return {
        ok: false,
        contract_id: row.id,
        status: 'PRECONDITION_FAILED',
        remediation: {
          action: 'DO_NOT_RETRY',
          retryable: false,
          hint: 'Stored proposed_patch_sha256 does not match recomputed SHA-256; refusing to export corrupted patch.',
        },
        message: `Integrity check failed for contract "${row.id}": stored proposed_patch_sha256 != recomputed SHA-256.`,
      };
    }

    const safeDest = assertSafeExportPath(expandTilde(input.output_path), Boolean(input.force));
    fs.mkdirSync(path.dirname(safeDest), { recursive: true });
    const tmpDest = `${safeDest}.ferrycat-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const formattedPatch = row.proposed_patch.endsWith('\n')
      ? row.proposed_patch
      : `${row.proposed_patch}\n`;
    fs.writeFileSync(tmpDest, formattedPatch, 'utf8');
    try {
      fs.renameSync(tmpDest, safeDest);
    } catch (err) {
      try {
        fs.rmSync(tmpDest, { force: true });
      } catch {
        // ignore temp cleanup error
      }
      throw err;
    }

    return {
      ok: true,
      contract_id: row.id,
      status: 'EXPORTED',
      exported_patch_path: safeDest,
      proposed_patch_sha256: computedSha,
      proposed_patch_bytes: patchBuf.byteLength,
      proposal_applied_at: row.proposal_applied_at ?? null,
      message: `Exported proposed_patch (${patchBuf.byteLength} bytes, sha256: ${computedSha.slice(0, 16)}...) for contract "${row.id}" to "${safeDest}".`,
    };
  }

  /**
   * REQ-OPS-01: Prune or strip large text blobs on terminal contracts older than `older_than_ms`.
   * Hard safety redline: NEVER touches active contracts (`SUBMITTED` / `CLAIMED`) or `daemon_locks`.
   */
  public pruneContracts(
    input: PruneContractsInput = {},
    nowMs: number = Date.now()
  ): PruneContractsResult {
    const ALLOWED_TERMINAL_STATUSES: ReadonlySet<PruneTerminalStatus> = new Set([
      'COMPLETED',
      'POINTER_STALE',
      'VALIDATION_FAILED',
      'TIMED_OUT',
      'FAILED',
    ]);

    const defaultFourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
    const olderThanMs = input.older_than_ms !== undefined ? input.older_than_ms : defaultFourteenDaysMs;
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new Error(`Invalid older_than_ms "${String(olderThanMs)}": must be a non-negative integer.`);
    }

    let targetStatuses: PruneTerminalStatus[];
    if (input.statuses && input.statuses.length > 0) {
      for (const st of input.statuses) {
        if (!ALLOWED_TERMINAL_STATUSES.has(st)) {
          throw new Error(
            `Refusing to prune non-terminal status "${String(st)}": only COMPLETED, POINTER_STALE, VALIDATION_FAILED, TIMED_OUT, and FAILED can be pruned.`
          );
        }
      }
      targetStatuses = Array.from(new Set(input.statuses));
    } else {
      targetStatuses = Array.from(ALLOWED_TERMINAL_STATUSES);
    }

    const dryRun = Boolean(input.dry_run);
    const stripBlobs = Boolean(input.strip_blobs);
    const wantVacuum = Boolean(input.vacuum);
    const mode: 'DELETE_ROWS' | 'STRIP_BLOBS' = stripBlobs ? 'STRIP_BLOBS' : 'DELETE_ROWS';
    const cutoffTimestamp = nowMs - olderThanMs;

    const measureDbDiskSize = (): number => {
      if (this.dbPath === ':memory:') return 0;
      let total = 0;
      for (const candidate of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
        try {
          if (fs.existsSync(candidate)) {
            total += fs.statSync(candidate).size;
          }
        } catch {
          // ignore transient stat error
        }
      }
      return total;
    };

    const dbSizeBefore = measureDbDiskSize();
    const placeholders = targetStatuses.map(() => '?').join(', ');
    const blobFilterSql = stripBlobs
      ? ` AND (git_patch IS NOT NULL OR proposed_patch IS NOT NULL OR salvaged_result_json IS NOT NULL)`
      : '';
    const whereSql =
      `WHERE status IN (${placeholders}) AND status NOT IN ('SUBMITTED', 'CLAIMED') ` +
      `AND COALESCE(completed_at, created_at) <= ?${blobFilterSql}`;

    const matchedRows = this.db
      .prepare(
        `SELECT status,
                COALESCE(OCTET_LENGTH(git_patch), 0) +
                COALESCE(OCTET_LENGTH(proposed_patch), 0) +
                COALESCE(OCTET_LENGTH(salvaged_result_json), 0) AS blob_bytes
         FROM contracts
         ${whereSql}`
      )
      .all(...targetStatuses, cutoffTimestamp) as Array<{ status: string; blob_bytes: number }>;

    const statusBreakdown: Record<string, number> = {};
    let reclaimedBlobBytes = 0;
    for (const r of matchedRows) {
      statusBreakdown[r.status] = (statusBreakdown[r.status] ?? 0) + 1;
      reclaimedBlobBytes += Number(r.blob_bytes ?? 0);
    }

    const matchedCount = matchedRows.length;
    let affectedCount = 0;
    let vacuumed = false;

    if (!dryRun && matchedCount > 0) {
      if (stripBlobs) {
        const upd = this.db
          .prepare(
            `UPDATE contracts
             SET git_patch = NULL,
                 proposed_patch = NULL,
                 salvaged_result_json = NULL
             ${whereSql}`
          )
          .run(...targetStatuses, cutoffTimestamp);
        affectedCount = Number(upd.changes);
      } else {
        const del = this.db
          .prepare(`DELETE FROM contracts ${whereSql}`)
          .run(...targetStatuses, cutoffTimestamp);
        affectedCount = Number(del.changes);
      }

      if (wantVacuum && affectedCount > 0 && this.dbPath !== ':memory:') {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        this.db.exec('VACUUM;');
        vacuumed = true;
      }
    }

    const dbSizeAfter = measureDbDiskSize();
    const actionVerb = dryRun
      ? `Dry-run matched ${matchedCount}`
      : stripBlobs
        ? `Stripped blobs from ${affectedCount}`
        : `Deleted ${affectedCount}`;

    return {
      ok: true,
      dry_run: dryRun,
      mode,
      older_than_ms: olderThanMs,
      cutoff_timestamp: cutoffTimestamp,
      matched_count: matchedCount,
      affected_count: dryRun ? 0 : affectedCount,
      reclaimed_blob_bytes: reclaimedBlobBytes,
      vacuumed,
      db_size_before_bytes: dbSizeBefore,
      db_size_after_bytes: dbSizeAfter,
      status_breakdown: statusBreakdown,
      message: `${actionVerb} terminal contract(s) (reclaimable blob payload: ${reclaimedBlobBytes} bytes${vacuumed ? '; WAL truncated & VACUUM completed' : ''}). Active contracts (SUBMITTED/CLAIMED) untouched.`,
    };
  }

  public close(): void {
    this.db.close();
  }
}
