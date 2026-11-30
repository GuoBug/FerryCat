/**
 * ADR-0008 (REQ-ENG-05): Controlled Ephemeral `git worktree` Isolation Executor.
 *
 * Bridges FerryCat's contract-driven execution harness with isolated temporary Git worktrees:
 *   - Spins up a detached `HEAD` worktree under `os.tmpdir()/ferrycat-wt-*` so background
 *     workers can edit files freely, generate >512KB multi-file refactors or binary artifacts,
 *     and run real compilers/test suites without polluting or colliding with the requester's
 *     live IDE working tree.
 *   - Verifies that `HEAD` pointer files inside the detached worktree match the contract's
 *     dispatched SHA-256 baseline before spawning the child (`WORKTREE_HEAD_MISMATCH` otherwise).
 *   - Harvests results deterministically on exit 0:
 *       * `write_mode: 'proposal'`: auto-captures unified diff via `git diff --relative HEAD`
 *         when `proposed_patch` was not emitted on stdout, leaving host `workspace_root` untouched.
 *       * `write_mode: 'direct'`: verifies host `workspace_root` baseline SHA-256 lock has not
 *         drifted mid-flight, validates all changed/created paths via `assertSafePointerPath`,
 *         blocks symlinks & undeclared existing-file mutations, and atomically syncs raw file
 *         buffers (supporting >512KB & binary files) into `workspace_root`.
 *   - Provides idempotent `cleanupIsolatedWorktree` invoked both in supervisor `finally` blocks
 *     and in `FerryCatDaemon.recoverFromJournal()` for crash-resilient orphan worktree reclamation.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafePointerPath,
  canonicalPointerKey,
  SecurityPolicyError,
  verifyAllPointers,
} from './fingerprint.js';
import { MAX_GIT_PATCH_BYTES } from './schemas.js';
import type { ArtifactPointer, FileFingerprint } from './types.js';

export interface IsolatedWorktreeSession {
  repoRoot: string;
  worktreeRoot: string;
  effectiveWorkspaceRoot: string;
  hostWorkspaceRoot: string;
  headSha: string;
}

export interface WorktreeHarvestResult {
  proposedPatch?: string;
  syncedPaths?: string[];
  addedArtifacts?: ArtifactPointer[];
}

const STRIP_GIT_ENV_KEYS = new Set([
  'git_dir',
  'git_work_tree',
  'git_index_file',
  'git_object_directory',
  'git_alternate_object_directories',
  'git_common_dir',
  'git_prefix',
]);

export function buildCleanGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (STRIP_GIT_ENV_KEYS.has(key.toLowerCase())) {
      delete env[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/**
 * Canonicalizes filesystem paths using OS-native handle resolution (`fs.realpathSync.native`),
 * expanding Windows 8.3 short names (e.g. `RUNNER~1` -> `runneradmin` on GitHub Actions) and
 * macOS `/var` -> `/private/var` symlinks so Node paths match `git rev-parse --show-toplevel`.
 */
export function resolveCanonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let canonical = resolved;
  try {
    if (typeof fs.realpathSync.native === 'function') {
      canonical = fs.realpathSync.native(resolved);
    } else {
      canonical = fs.realpathSync(resolved);
    }
  } catch {
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      canonical = resolved;
    }
  }
  if (process.platform === 'win32' && /^[a-z]:/.test(canonical)) {
    canonical = canonical[0].toUpperCase() + canonical.slice(1);
  }
  return canonical;
}

export function prepareIsolatedWorktree(contract: {
  contract_id: string;
  workspace_root: string;
  pointers: unknown[];
}): IsolatedWorktreeSession {
  const resolvedHostWs = path.resolve(contract.workspace_root);
  if (!fs.existsSync(resolvedHostWs)) {
    throw new Error(`WORKTREE_MISSING_WORKSPACE: workspace_root "${resolvedHostWs}" does not exist.`);
  }
  const realHostWs = resolveCanonicalPath(resolvedHostWs);
  const gitEnv = buildCleanGitEnv();

  const topRes = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: realHostWs,
    encoding: 'utf8',
    env: gitEnv,
    windowsHide: true,
  });
  if (topRes.error || topRes.status !== 0) {
    const detail = topRes.error
      ? topRes.error.message
      : (topRes.stderr || topRes.stdout || 'not a git repository').trim();
    throw new Error(
      `WORKTREE_NOT_GIT_REPO: workspace_root "${contract.workspace_root}" is not inside a valid Git repository (${detail}).`
    );
  }

  const realRepoRoot = resolveCanonicalPath(topRes.stdout.trim());
  const relSubdir = path.relative(realRepoRoot, realHostWs);
  if (relSubdir.startsWith('..') || path.isAbsolute(relSubdir)) {
    throw new Error(
      `WORKTREE_PATH_ESCAPE: workspace_root "${realHostWs}" resolved outside Git top-level "${realRepoRoot}".`
    );
  }

  const headRes = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: realRepoRoot,
    encoding: 'utf8',
    env: gitEnv,
    windowsHide: true,
  });
  if (headRes.error || headRes.status !== 0) {
    throw new Error(
      `WORKTREE_NO_HEAD: Git repository "${realRepoRoot}" does not have a committed HEAD revision.`
    );
  }
  const headSha = headRes.stdout.trim();

  const safeId = contract.contract_id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  const randSuffix = crypto.randomBytes(4).toString('hex');
  const canonicalTmpDir = resolveCanonicalPath(os.tmpdir());
  const rawWorktreeRoot = path.join(canonicalTmpDir, `ferrycat-wt-${safeId}-${randSuffix}`);

  const addRes = spawnSync(
    'git',
    ['-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', rawWorktreeRoot, headSha],
    {
      cwd: realRepoRoot,
      encoding: 'utf8',
      env: gitEnv,
      windowsHide: true,
    }
  );
  if (addRes.error || addRes.status !== 0) {
    const detail = addRes.error
      ? addRes.error.message
      : (addRes.stderr || addRes.stdout || 'git worktree add failed').trim();
    throw new Error(`WORKTREE_CREATE_FAILED: failed to create detached worktree at "${rawWorktreeRoot}": ${detail}`);
  }

  const worktreeRoot = resolveCanonicalPath(rawWorktreeRoot);

  try {
    const effectiveWorkspaceRoot = relSubdir
      ? path.join(worktreeRoot, relSubdir)
      : worktreeRoot;

    // Verify that pointer files in detached HEAD match the contract's dispatched SHA-256 baseline.
    const fingerprints = contract.pointers as FileFingerprint[];
    const baselineCheck = verifyAllPointers(effectiveWorkspaceRoot, fingerprints);
    if (!baselineCheck.valid) {
      const drifted = baselineCheck.dirtyFiles.map((d) => `${d.path} (${d.reason})`).join(', ');
      throw new Error(
        `WORKTREE_HEAD_MISMATCH: pointer file(s) in committed HEAD (${headSha.slice(0, 12)}) differ from dispatched baseline [${drifted}]. Commit local baseline changes before using isolation="worktree".`
      );
    }

    return {
      repoRoot: realRepoRoot,
      worktreeRoot,
      effectiveWorkspaceRoot,
      hostWorkspaceRoot: realHostWs,
      headSha,
    };
  } catch (err) {
    cleanupIsolatedWorktree(realRepoRoot, worktreeRoot);
    throw err;
  }
}

export function cleanupIsolatedWorktree(
  workspaceOrRepoRoot: string,
  worktreeRoot: string
): { cleaned: boolean; error?: string } {
  if (!worktreeRoot) {
    return { cleaned: true };
  }

  const rawResolvedWt = path.resolve(worktreeRoot);
  const resolvedWt = fs.existsSync(rawResolvedWt)
    ? resolveCanonicalPath(rawResolvedWt)
    : path.join(resolveCanonicalPath(path.dirname(rawResolvedWt)), path.basename(rawResolvedWt));
  // Safety guard: only ever delete directories inside os.tmpdir() matching ferrycat-wt-*
  const resolvedTmp = resolveCanonicalPath(os.tmpdir());
  const cmpTmp = process.platform === 'win32' ? resolvedTmp.toLowerCase() : resolvedTmp;
  const cmpWt = process.platform === 'win32' ? resolvedWt.toLowerCase() : resolvedWt;
  const relToTmp = path.relative(cmpTmp, cmpWt);
  if (
    relToTmp.startsWith('..') ||
    path.isAbsolute(relToTmp) ||
    !path.basename(resolvedWt).startsWith('ferrycat-wt-')
  ) {
    return {
      cleaned: false,
      error: `Refused to remove worktree path "${resolvedWt}" outside os.tmpdir()/ferrycat-wt-*.`,
    };
  }

  const gitEnv = buildCleanGitEnv();
  let repoCwd: string | null = null;
  if (workspaceOrRepoRoot && fs.existsSync(workspaceOrRepoRoot)) {
    const topRes = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolveCanonicalPath(workspaceOrRepoRoot),
      encoding: 'utf8',
      env: gitEnv,
      windowsHide: true,
    });
    if (!topRes.error && topRes.status === 0 && topRes.stdout.trim()) {
      repoCwd = resolveCanonicalPath(topRes.stdout.trim());
    }
  }

  const errors: string[] = [];
  if (repoCwd) {
    const rmRes = spawnSync('git', ['worktree', 'remove', '--force', resolvedWt], {
      cwd: repoCwd,
      encoding: 'utf8',
      env: gitEnv,
      windowsHide: true,
    });
    if (rmRes.error) {
      errors.push(rmRes.error.message);
    }
  }

  if (fs.existsSync(resolvedWt)) {
    try {
      fs.rmSync(resolvedWt, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (rmErr) {
      errors.push(rmErr instanceof Error ? rmErr.message : String(rmErr));
    }
  }

  if (repoCwd) {
    spawnSync('git', ['worktree', 'prune'], {
      cwd: repoCwd,
      encoding: 'utf8',
      env: gitEnv,
      windowsHide: true,
    });
  }

  const stillExists = fs.existsSync(resolvedWt);
  return {
    cleaned: !stillExists,
    ...(stillExists && errors.length > 0 ? { error: errors.join('; ') } : {}),
  };
}

interface ParsedPorcelainItem {
  status: string;
  relToWorkspace: string;
}

function parseWorktreeStatusEntries(session: IsolatedWorktreeSession): ParsedPorcelainItem[] {
  const gitEnv = buildCleanGitEnv();
  const statusRes = spawnSync('git', ['status', '--porcelain', '-z', '-uall', '--', '.'], {
    cwd: session.effectiveWorkspaceRoot,
    encoding: 'utf8',
    env: gitEnv,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (statusRes.error || statusRes.status !== 0) {
    const detail = statusRes.error
      ? statusRes.error.message
      : (statusRes.stderr || statusRes.stdout || 'git status failed').trim();
    throw new Error(`WORKTREE_STATUS_FAILED: failed to inspect isolated worktree changes: ${detail}`);
  }

  const realWtRoot = resolveCanonicalPath(session.worktreeRoot);
  const realEffectiveWs = resolveCanonicalPath(session.effectiveWorkspaceRoot);
  const tokens = (statusRes.stdout || '').split('\0');
  const items: ParsedPorcelainItem[] = [];

  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) {
      i += 1;
      continue;
    }
    const xy = entry.slice(0, 2);
    const repoRelPath = entry.slice(3);
    const absInWt = path.resolve(realWtRoot, repoRelPath);
    const relToWs = path.relative(realEffectiveWs, absInWt).replace(/\\/g, '/');
    if (!relToWs || relToWs.startsWith('..') || path.isAbsolute(relToWs)) {
      throw new SecurityPolicyError(
        `Worktree change "${repoRelPath}" escapes effective workspace "${session.effectiveWorkspaceRoot}".`
      );
    }
    items.push({ status: xy, relToWorkspace: relToWs });

    // In `git status --porcelain -z`, rename/copy entries (`R` or `C` in X or Y) are followed by `\0origPath\0`
    if (xy.includes('R') || xy.includes('C')) {
      const origRepoRel = tokens[i + 1] ?? '';
      if (origRepoRel) {
        const absOrig = path.resolve(realWtRoot, origRepoRel);
        const origRelToWs = path.relative(realEffectiveWs, absOrig).replace(/\\/g, '/');
        if (!origRelToWs || origRelToWs.startsWith('..') || path.isAbsolute(origRelToWs)) {
          throw new SecurityPolicyError(
            `Worktree rename source "${origRepoRel}" escapes effective workspace "${session.effectiveWorkspaceRoot}".`
          );
        }
        items.push({ status: 'D ', relToWorkspace: origRelToWs });
      }
      i += 2;
    } else {
      i += 1;
    }
  }

  return items;
}

export function harvestWorktreeChanges(
  session: IsolatedWorktreeSession,
  contract: {
    task_type: string;
    write_mode?: string;
    workspace_root: string;
    pointers: unknown[];
  },
  existingDelivery: {
    proposed_patch?: string;
    artifacts_pointers?: ArtifactPointer[];
  }
): WorktreeHarvestResult {
  const isMutationTask =
    contract.task_type === 'implementation' || contract.task_type === 'test_generation';

  if (!isMutationTask) {
    // Read-only review/audit: host workspace remained untouched; discard ephemeral worktree scratch state.
    return {};
  }

  const entries = parseWorktreeStatusEntries(session);

  // Security validation across every touched file in the worktree (block symlinks, sensitive files, escapes)
  for (const item of entries) {
    assertSafePointerPath(session.hostWorkspaceRoot, item.relToWorkspace);
    const absInWt = path.resolve(session.effectiveWorkspaceRoot, item.relToWorkspace);
    if (fs.existsSync(absInWt)) {
      const lstat = fs.lstatSync(absInWt);
      if (lstat.isSymbolicLink()) {
        throw new SecurityPolicyError(
          `Worktree output rejected: "${item.relToWorkspace}" is a symbolic link.`
        );
      }
    }
  }

  if (contract.write_mode === 'proposal') {
    if (existingDelivery.proposed_patch && existingDelivery.proposed_patch.trim().length > 0) {
      return { proposedPatch: existingDelivery.proposed_patch };
    }
    if (entries.length === 0) {
      return {};
    }

    const gitEnv = buildCleanGitEnv();
    const intentRes = spawnSync('git', ['add', '-N', '--', '.'], {
      cwd: session.effectiveWorkspaceRoot,
      encoding: 'utf8',
      env: gitEnv,
      windowsHide: true,
    });
    if (intentRes.error || intentRes.status !== 0) {
      throw new Error(
        `WORKTREE_DIFF_FAILED: failed to stage intent-to-add in isolated worktree: ${(intentRes.stderr || '').trim()}`
      );
    }

    const diffRes = spawnSync(
      'git',
      [
        '-c',
        'core.quotepath=true',
        '-c',
        'core.autocrlf=false',
        'diff',
        '--no-ext-diff',
        '--unified=3',
        '--relative',
        'HEAD',
        '--',
        '.',
      ],
      {
        cwd: session.effectiveWorkspaceRoot,
        encoding: 'utf8',
        env: gitEnv,
        windowsHide: true,
        maxBuffer: MAX_GIT_PATCH_BYTES * 2,
      }
    );
    if (diffRes.error || diffRes.status !== 0) {
      const detail = diffRes.error
        ? diffRes.error.message
        : (diffRes.stderr || 'git diff failed').trim();
      throw new Error(`WORKTREE_DIFF_FAILED: failed to harvest unified diff from worktree: ${detail}`);
    }

    return { proposedPatch: diffRes.stdout };
  }

  // Track B `direct` mode: supports >512KB multi-file refactors and binary artifacts!
  if (entries.length === 0) {
    return { syncedPaths: [] };
  }

  const fingerprints = contract.pointers as FileFingerprint[];
  const declaredPointerKeys = new Set(fingerprints.map((fp) => canonicalPointerKey(fp.path)));

  const toCopy: string[] = [];
  const createdRelPaths: string[] = [];

  for (const item of entries) {
    const key = canonicalPointerKey(item.relToWorkspace);
    const absInWt = path.resolve(session.effectiveWorkspaceRoot, item.relToWorkspace);
    const existsInWt = fs.existsSync(absInWt);
    const isUntrackedOrAdded = item.status === '??' || item.status.includes('A');

    if (!existsInWt || item.status.includes('D')) {
      if (declaredPointerKeys.has(key)) {
        throw new Error(
          `WORKTREE_DIRECT_DELETE_UNSUPPORTED: isolated direct worker deleted declared pointer "${item.relToWorkspace}". Use write_mode="proposal" to delete tracked pointer files.`
        );
      }
      continue;
    }

    if (!isUntrackedOrAdded && !declaredPointerKeys.has(key)) {
      throw new SecurityPolicyError(
        `Worktree output rejected: worker modified undeclared existing file "${item.relToWorkspace}" outside contract pointers.`
      );
    }

    toCopy.push(item.relToWorkspace);
    if (isUntrackedOrAdded && !declaredPointerKeys.has(key)) {
      createdRelPaths.push(item.relToWorkspace);
    }
  }

  // Cryptographic baseline lock on host workspace BEFORE syncing a single byte!
  const hostBaselineCheck = verifyAllPointers(session.hostWorkspaceRoot, fingerprints);
  if (!hostBaselineCheck.valid) {
    const driftedList = hostBaselineCheck.dirtyFiles.map((d) => `${d.path} (${d.reason})`).join(', ');
    throw new Error(
      `WORKTREE_HOST_BASELINE_DRIFTED: host workspace_root drifted while isolated worktree executed [${driftedList}]. Refusing to overwrite host files.`
    );
  }

  for (const createdRel of createdRelPaths) {
    const hostTarget = assertSafePointerPath(session.hostWorkspaceRoot, createdRel);
    if (fs.existsSync(hostTarget)) {
      throw new Error(
        `WORKTREE_HOST_TARGET_COLLISION: newly created worktree file "${createdRel}" already exists on host workspace_root. Refusing to overwrite.`
      );
    }
  }

  // Binary-safe atomic file copy from isolated worktree to host workspace_root
  const syncedPaths: string[] = [];
  for (const rel of toCopy) {
    const srcAbs = path.resolve(session.effectiveWorkspaceRoot, rel);
    const destAbs = assertSafePointerPath(session.hostWorkspaceRoot, rel);
    const rawBytes = fs.readFileSync(srcAbs);
    const srcMode = fs.statSync(srcAbs).mode;
    fs.mkdirSync(path.dirname(destAbs), { recursive: true });
    const tmpDest = `${destAbs}.ferrycat-wt-sync-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpDest, rawBytes, { mode: srcMode });
    try {
      fs.renameSync(tmpDest, destAbs);
    } catch (err) {
      try {
        fs.rmSync(tmpDest, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
    syncedPaths.push(rel);
  }

  // Auto-populate artifacts_pointers for newly created files not already listed by stdout delivery
  const existingArtifactKeys = new Set(
    (existingDelivery.artifacts_pointers ?? []).map((a) => canonicalPointerKey(a.path))
  );
  const addedArtifacts: ArtifactPointer[] = [];
  for (const createdRel of createdRelPaths) {
    if (!existingArtifactKeys.has(canonicalPointerKey(createdRel))) {
      addedArtifacts.push({
        path: createdRel,
        description: 'Created in isolated git worktree execution (ADR-0008)',
      });
    }
  }

  return {
    syncedPaths,
    ...(addedArtifacts.length > 0 ? { addedArtifacts } : {}),
  };
}
