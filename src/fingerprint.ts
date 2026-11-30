import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_GIT_PATCH_BYTES } from './schemas.js';
import type { ArtifactPointer, FileFingerprint, FilePointerInput } from './types.js';

export { MAX_GIT_PATCH_BYTES };

const SENSITIVE_PATTERNS: RegExp[] = [
  /(^|[\\/])\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx)$/i,
  /(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /credentials/i,
  /secret/i,
  /(^|[\\/])\.(npmrc|pypirc|netrc)$/i,
  /(^|[\\/])\.git([\\/]|$)/i,
];

export class SecurityPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecurityPolicyError';
  }
}

export function canonicalPointerKey(rawPath: string): string {
  const norm = normalizeRelPointerPath(rawPath);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function assertCleanPathSegments(rawPath: string, label: string): void {
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new SecurityPolicyError(
      `${label} rejected: path contains NUL or control characters.`
    );
  }
  const normalized = rawPath.replace(/\\/g, '/');
  for (const seg of normalized.split('/')) {
    if (!seg || seg === '.' || seg === '..') continue;
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      throw new SecurityPolicyError(
        `${label} rejected: path segment "${seg}" in "${rawPath}" has trailing dot or space (Win32 normalization hazard).`
      );
    }
    if (seg.includes(':')) {
      throw new SecurityPolicyError(
        `${label} rejected: path segment "${seg}" in "${rawPath}" contains colon / NTFS stream syntax.`
      );
    }
  }
}

export function assertSafeExportPath(rawDestPath: string, force: boolean = false): string {
  if (!rawDestPath || !rawDestPath.trim()) {
    throw new SecurityPolicyError('Export path rejected: path cannot be empty.');
  }
  if (/[\x00-\x1f\x7f]/.test(rawDestPath)) {
    throw new SecurityPolicyError('Export path rejected: path contains NUL or control characters.');
  }

  const resolvedDest = path.resolve(rawDestPath.trim());
  const parsed = path.parse(resolvedDest);
  const relAfterRoot = resolvedDest.slice(parsed.root.length);
  assertCleanPathSegments(relAfterRoot, 'Export path');

  const normalizedDest = resolvedDest.replace(/\\/g, '/');
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(normalizedDest) || pattern.test(path.basename(normalizedDest))) {
      throw new SecurityPolicyError(
        `Export path rejected by security blacklist: "${rawDestPath}" matches sensitive file pattern.`
      );
    }
  }

  // Validate nearest existing ancestor physical realpath against sensitive directories (e.g. symlink -> .git/hooks)
  let ancestor = path.dirname(resolvedDest);
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (fs.existsSync(ancestor)) {
    const realAncestor = fs.realpathSync(ancestor).replace(/\\/g, '/');
    for (const pattern of SENSITIVE_PATTERNS) {
      if (pattern.test(realAncestor)) {
        throw new SecurityPolicyError(
          `Export path rejected by security blacklist: ancestor "${ancestor}" resolves inside sensitive directory "${realAncestor}".`
        );
      }
    }
  }

  if (fs.existsSync(resolvedDest)) {
    const lstat = fs.lstatSync(resolvedDest);
    if (lstat.isSymbolicLink()) {
      throw new SecurityPolicyError(
        `Export path rejected: target "${resolvedDest}" is a symbolic link.`
      );
    }
    if (lstat.isDirectory()) {
      throw new SecurityPolicyError(
        `Export path rejected: target "${resolvedDest}" is an existing directory, expected a file path.`
      );
    }
    const realTarget = fs.realpathSync(resolvedDest).replace(/\\/g, '/');
    for (const pattern of SENSITIVE_PATTERNS) {
      if (pattern.test(realTarget) || pattern.test(path.basename(realTarget))) {
        throw new SecurityPolicyError(
          `Export path rejected by security blacklist: "${resolvedDest}" resolves to sensitive file "${realTarget}".`
        );
      }
    }
    if (!force) {
      throw new Error(
        `Export target "${resolvedDest}" already exists. Pass --force to overwrite it.`
      );
    }
  }

  return resolvedDest;
}

export function assertSafePointerPath(workspaceRoot: string, rawPath: string): string {
  assertCleanPathSegments(rawPath, 'Pointer');
  const normalizedRaw = rawPath.replace(/\\/g, '/');
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(normalizedRaw) || pattern.test(path.basename(normalizedRaw))) {
      throw new SecurityPolicyError(
        `Pointer rejected by security blacklist: "${rawPath}" matches sensitive file pattern.`
      );
    }
  }

  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.resolve(resolvedRoot, rawPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new SecurityPolicyError(
      `Pointer rejected: "${rawPath}" escapes workspace_root "${workspaceRoot}".`
    );
  }

  // Symlink physical resolution and real path boundary guard
  if (fs.existsSync(resolvedTarget)) {
    try {
      const realTarget = fs.realpathSync(resolvedTarget);
      const realRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
      const realRelative = path.relative(realRoot, realTarget);

      if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
        throw new SecurityPolicyError(
          `Pointer rejected: "${rawPath}" resolves to symlink target "${realTarget}" outside workspace_root "${workspaceRoot}".`
        );
      }

      // Re-verify real target against sensitive blacklist to prevent symlink masking (e.g. foo.ts -> .env)
      const normalizedReal = realTarget.replace(/\\/g, '/');
      for (const pattern of SENSITIVE_PATTERNS) {
        if (pattern.test(normalizedReal) || pattern.test(path.basename(normalizedReal))) {
          throw new SecurityPolicyError(
            `Pointer rejected by security blacklist: symlink target "${realTarget}" matches sensitive file pattern.`
          );
        }
      }

      return realTarget;
    } catch (err) {
      if (err instanceof SecurityPolicyError) {
        throw err;
      }
      throw new SecurityPolicyError(
        `Pointer rejected: failed to physically resolve path "${rawPath}" safely (${(err as Error).message}).`
      );
    }
  }

  // For not-yet-existing files (e.g., new file targets in proposed_patch), verify the nearest
  // existing ancestor directory does not escape workspaceRoot via a directory symlink/junction.
  if (fs.existsSync(resolvedRoot)) {
    try {
      const realRoot = fs.realpathSync(resolvedRoot);
      let ancestor = path.dirname(resolvedTarget);
      while (ancestor.length >= resolvedRoot.length && !fs.existsSync(ancestor)) {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
      if (fs.existsSync(ancestor)) {
        const realAncestor = fs.realpathSync(ancestor);
        const ancestorRel = path.relative(realRoot, realAncestor);
        if (ancestorRel.startsWith('..') || path.isAbsolute(ancestorRel)) {
          throw new SecurityPolicyError(
            `Pointer rejected: parent directory of "${rawPath}" resolves to symlink target "${realAncestor}" outside workspace_root "${workspaceRoot}".`
          );
        }
      }
    } catch (err) {
      if (err instanceof SecurityPolicyError) {
        throw err;
      }
      throw new SecurityPolicyError(
        `Pointer rejected: failed to physically resolve ancestor directory for "${rawPath}" (${(err as Error).message}).`
      );
    }
  }

  return resolvedTarget;
}

export function computeFullFileSha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Sensitive file patterns enforced on diff headers (`diff --git`, `---`, `+++`).
 * Uses exact sensitive basenames and key/cert extensions rather than broad `secret` / `credentials`
 * substring matches so legitimate source files (e.g. `src/secretManager.ts`, `docs/credentials-guide.md`)
 * are not falsely blocked. Note: this checks diff header target paths, not patch body content.
 */
const PATCH_HEADER_SENSITIVE_PATTERNS: RegExp[] = [
  /(^|[\\/])\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx)$/i,
  /(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|[\\/])(credentials|secrets?)(\.(json|ya?ml|toml|ini|conf|env|txt))?$/i,
  /(^|[\\/])\.(npmrc|pypirc|netrc)$/i,
  /(^|[\\/])\.git([\\/]|$)/i,
];

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= '0' && next <= '7') {
          const octal = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] ?? next;
          bytes.push(parseInt(octal, 8) & 0xff);
          i += octal.length;
          continue;
        }
        i += 1;
        if (next === 'a') bytes.push(0x07);
        else if (next === 'b') bytes.push(0x08);
        else if (next === 'f') bytes.push(0x0c);
        else if (next === 'n') bytes.push(0x0a);
        else if (next === 'r') bytes.push(0x0d);
        else if (next === 't') bytes.push(0x09);
        else if (next === 'v') bytes.push(0x0b);
        else if (next === '\\') bytes.push(0x5c);
        else if (next === '"') bytes.push(0x22);
        else {
          throw new SecurityPolicyError(
            `Git patch rejected: unsupported escape sequence "\\${next}" in quoted diff path.`
          );
        }
      } else {
        bytes.push(...Buffer.from(inner[i], 'utf8'));
      }
    }
    const decoded = Buffer.from(bytes).toString('utf8');
    if (/[\x00-\x1f\x7f]/.test(decoded)) {
      throw new SecurityPolicyError(
        'Git patch rejected: decoded quoted diff path contains NUL or control characters.'
      );
    }
    return decoded;
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new SecurityPolicyError(
      'Git patch rejected: diff header path contains NUL or control characters.'
    );
  }
  return trimmed;
}

function parseDiffGitHeaderPaths(rest: string): string[] {
  const tokens: string[] = [];
  const trimmed = rest.trim();
  if (!trimmed) return tokens;

  // Handle C-quoted paths: diff --git "a/my file.ts" "b/my file.ts"
  if (trimmed.includes('"')) {
    const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(trimmed)) !== null) {
      tokens.push(unquoteGitPath(m[0]));
    }
    return tokens;
  }

  // Handle unquoted paths with or without spaces: diff --git a/my file.ts b/my file.ts
  const bSplitIdx = trimmed.indexOf(' b/');
  if (bSplitIdx > 0 && trimmed.startsWith('a/')) {
    tokens.push(trimmed.slice(0, bSplitIdx).trim());
    tokens.push(trimmed.slice(bSplitIdx + 1).trim());
    return tokens;
  }

  return trimmed.split(/\s+/);
}

export function normalizeRelPointerPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '');
}

function assertSafePatchRelPath(rawPath: string): { path: string; hadAbPrefix: boolean } {
  const cleaned = unquoteGitPath(rawPath).replace(/\\/g, '/');
  if (!cleaned || cleaned === '/dev/null' || cleaned === 'dev/null') {
    return { path: '', hadAbPrefix: true };
  }
  const hadAbPrefix = /^[ab]\//.test(cleaned);
  const stripped = cleaned.replace(/^[ab]\//, '').replace(/^(\.\/)+/, '');
  if (!stripped || stripped === '/dev/null') {
    return { path: '', hadAbPrefix };
  }
  assertCleanPathSegments(stripped, 'Git patch');
  if (
    stripped.startsWith('/') ||
    /^[A-Za-z]:/.test(stripped) ||
    /(^|\/)\.\.(\/|$)/.test(stripped)
  ) {
    throw new SecurityPolicyError(
      `Git patch rejected: diff header path "${rawPath}" escapes workspace boundary.`
    );
  }
  for (const pattern of PATCH_HEADER_SENSITIVE_PATTERNS) {
    if (pattern.test(stripped) || pattern.test(path.basename(stripped))) {
      throw new SecurityPolicyError(
        `Git patch rejected by security blacklist: diff header "${rawPath}" matches sensitive file pattern.`
      );
    }
  }
  return { path: stripped, hadAbPrefix };
}

interface GitPatchFileBlock {
  paths: string[];
  hunks: number;
  changedLines: number;
  hasGitHeader: boolean;
  gitHeaderPaths: string[];
  oldPath: string | null;
  newPath: string | null;
  oldIsDevNull: boolean;
  newIsDevNull: boolean;
  seenMinusHeader: boolean;
  seenPlusHeader: boolean;
  isRename: boolean;
  isCopy: boolean;
  hasNonAbHeaderPrefix: boolean;
  invalidModeLine: string | null;
  hasBinaryPatch: boolean;
}

function createEmptyPatchBlock(hasGitHeader: boolean = false): GitPatchFileBlock {
  return {
    paths: [],
    hunks: 0,
    changedLines: 0,
    hasGitHeader,
    gitHeaderPaths: [],
    oldPath: null,
    newPath: null,
    oldIsDevNull: false,
    newIsDevNull: false,
    seenMinusHeader: false,
    seenPlusHeader: false,
    isRename: false,
    isCopy: false,
    hasNonAbHeaderPrefix: false,
    invalidModeLine: null,
    hasBinaryPatch: false,
  };
}

/**
 * Statefully walks a unified diff and groups its lines into per-file blocks.
 *
 * Statefulness is load-bearing: a hunk body line can itself begin with `--- ` / `+++ `
 * (a removed line whose content starts with `--`, or an added line starting with `++`).
 * Only outside an open hunk is a `--- ` / `+++ ` line treated as a file header, so payload
 * lines can no longer be mis-parsed as headers or injected as bogus touched paths.
 *
 * Hunk extents are tracked from the `@@ -l,s +l,s @@` counts rather than guessed, which is
 * what makes the "no hunk / no changed content" gate below reliable.
 */
function parseGitPatchBlocks(gitPatch: string): {
  blocks: GitPatchFileBlock[];
  touched: Set<string>;
  hasDiffHeader: boolean;
} {
  const blocks: GitPatchFileBlock[] = [];
  const touched = new Set<string>();
  let hasDiffHeader = false;
  let current: GitPatchFileBlock | null = null;
  let oldRemaining = 0;
  let newRemaining = 0;
  let inHunk = false;

  for (const line of gitPatch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      hasDiffHeader = true;
      inHunk = false;
      oldRemaining = 0;
      newRemaining = 0;
      const block = createEmptyPatchBlock(true);
      blocks.push(block);
      current = block;
      const parts = parseDiffGitHeaderPaths(line.slice('diff --git '.length).trim());
      if (parts.length !== 2) {
        throw new Error(
          `MALFORMED_PATCH_HEADER: cannot parse two file paths from "${line.slice(0, 80)}" (FC-202).`
        );
      }
      parts.forEach((part, idx) => {
        const res = assertSafePatchRelPath(part);
        if (!res.hadAbPrefix) {
          block.hasNonAbHeaderPrefix = true;
        }
        if (res.path) {
          block.paths.push(res.path);
          block.gitHeaderPaths.push(res.path);
          touched.add(res.path);
          if (idx === 0) block.oldPath = res.path;
          if (idx === 1) block.newPath = res.path;
        }
      });
      continue;
    }

    if (inHunk) {
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      if (line.startsWith('+')) {
        if (newRemaining > 0) newRemaining -= 1;
        if (current) current.changedLines += 1;
      } else if (line.startsWith('-')) {
        if (oldRemaining > 0) oldRemaining -= 1;
        if (current) current.changedLines += 1;
      } else {
        if (oldRemaining > 0) oldRemaining -= 1;
        if (newRemaining > 0) newRemaining -= 1;
      }
      if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
      continue;
    }

    if (line === 'GIT binary patch' || /^Binary files .* differ$/.test(line)) {
      hasDiffHeader = true;
      if (current === null) {
        current = createEmptyPatchBlock(false);
        blocks.push(current);
      }
      current.hasBinaryPatch = true;
      continue;
    }

    if (current !== null) {
      const modeHeaderMatch = /^(?:old|new|deleted)(?: file)? mode\b(.*)$/.exec(line);
      if (modeHeaderMatch) {
        const modeVal = modeHeaderMatch[1].trim();
        if (modeVal !== '100644' && modeVal !== '100755') {
          current.invalidModeLine = line;
        }
        continue;
      }
      const indexModeMatch = /^index [0-9a-f]+\.\.[0-9a-f]+\s+(\S+)\s*$/.exec(line);
      if (indexModeMatch) {
        const idxMode = indexModeMatch[1].trim();
        if (idxMode !== '100644' && idxMode !== '100755') {
          current.invalidModeLine = line;
        }
        continue;
      }

      const renameCopyMatch = /^(rename|copy) (from|to) (.*)$/.exec(line);
      if (renameCopyMatch) {
        const [, kind, dir, rawRest] = renameCopyMatch;
        if (rawRest.trim().startsWith('"') && !/^"((?:[^"\\]|\\.)*)"$/.test(rawRest.trim())) {
          throw new Error(`MALFORMED_PATCH_HEADER: unclosed quote in "${line.slice(0, 80)}".`);
        }
        const res = assertSafePatchRelPath(rawRest.trim());
        if (!res.path) {
          throw new Error(`MALFORMED_PATCH_HEADER: empty path in "${line.slice(0, 80)}".`);
        }
        if (kind === 'rename') current.isRename = true;
        if (kind === 'copy') current.isCopy = true;
        if (dir === 'from') current.oldPath = res.path;
        if (dir === 'to') current.newPath = res.path;
        current.paths.push(res.path);
        touched.add(res.path);
        continue;
      }
    }

    if (line.startsWith('@@')) {
      const match = /^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) {
        throw new Error(
          `MALFORMED_HUNK_HEADER: cannot parse hunk extent from "${line.slice(0, 60)}" (FC-202).`
        );
      }
      hasDiffHeader = true;
      if (current === null) {
        current = createEmptyPatchBlock(false);
        blocks.push(current);
      }
      oldRemaining = match[2] === undefined ? 1 : Number(match[2]);
      newRemaining = match[4] === undefined ? 1 : Number(match[4]);
      current.hunks += 1;
      inHunk = oldRemaining > 0 || newRemaining > 0;
      continue;
    }

    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      hasDiffHeader = true;
      // A fresh `--- ` after a completed file block starts a new block (diff without `diff --git`)
      if (current === null || (line.startsWith('--- ') && current.hunks > 0)) {
        current = createEmptyPatchBlock(false);
        blocks.push(current);
      }
      if (line.startsWith('--- ')) {
        if (current.seenMinusHeader) {
          throw new Error(
            `MALFORMED_PATCH_HEADER: duplicate "--- " header in diff block ("${line.slice(0, 60)}").`
          );
        }
        current.seenMinusHeader = true;
      } else {
        if (current.seenPlusHeader) {
          throw new Error(
            `MALFORMED_PATCH_HEADER: duplicate "+++ " header in diff block ("${line.slice(0, 60)}").`
          );
        }
        current.seenPlusHeader = true;
      }

      const afterPrefix = line.slice(4).trim();
      let rawTarget: string;
      if (afterPrefix.startsWith('"')) {
        const quotedMatch = /^"((?:[^"\\]|\\.)*)"(?:\s.*)?$/.exec(afterPrefix);
        if (!quotedMatch) {
          throw new Error(
            `MALFORMED_PATCH_HEADER: unclosed quoted path in "${line.slice(0, 80)}".`
          );
        }
        rawTarget = `"${quotedMatch[1]}"`;
      } else {
        const beforeTab = afterPrefix.split('\t')[0].trim();
        // Match git/apply.c: traditional unquoted headers terminate at the first space unless
        // `diff --git` already established an exact space-containing filename for this block.
        const strippedCandidate = beforeTab.replace(/^[ab]\//, '').replace(/^(\.\/)+/, '');
        const matchesGitHeader =
          current.hasGitHeader && current.gitHeaderPaths.includes(strippedCandidate);
        rawTarget = matchesGitHeader ? beforeTab : beforeTab.split(/\s+/)[0];
      }

      const unquoted = unquoteGitPath(rawTarget).replace(/\\/g, '/').trim();
      if (unquoted === '/dev/null' || unquoted === 'dev/null') {
        if (line.startsWith('--- ')) current.oldIsDevNull = true;
        if (line.startsWith('+++ ')) current.newIsDevNull = true;
      } else {
        const res = assertSafePatchRelPath(rawTarget);
        if (!res.hadAbPrefix) {
          current.hasNonAbHeaderPrefix = true;
        }
        if (res.path) {
          current.paths.push(res.path);
          touched.add(res.path);
          if (line.startsWith('--- ')) current.oldPath = res.path;
          if (line.startsWith('+++ ')) current.newPath = res.path;
        }
      }
      continue;
    }
  }

  return { blocks, touched, hasDiffHeader };
}

/**
 * Validates an optional unified git diff patch payload (FC-202):
 *  - Non-empty UTF-8 string without binary null bytes
 *  - Bounded to MAX_GIT_PATCH_BYTES (512KB)
 *  - Scans diff header paths (diff --git / --- / +++) against workspace escape and sensitive file blacklists
 *  - Requires at least one valid unified diff header (`NOT_A_UNIFIED_DIFF` if prose/empty)
 *  - Requires every declared file block to carry at least one `@@` hunk (`EMPTY_PATCH_HUNKS`)
 *    and at least one `+` / `-` changed content line (`EMPTY_PATCH_CONTENT`), so a header-only
 *    patch can never stand in for a reviewable diff
 *  - When `requiredPointers` is provided, requires `touchedPaths` to cover every pointer path (`PATCH_DOES_NOT_COVER_POINTERS`)
 *  - Computes deterministic SHA-256 hex digest of the patch content
 *
 * Known limitation: mode-only changes (`old mode` / `new mode` with no hunk) and text-encoded
 * binary diffs (`GIT binary patch`) carry no `@@` hunk and are therefore rejected. Self-contained
 * review is a text-diff feature; use a normal on-disk contract for those cases.
 */
export function assertSafeGitPatch(
  gitPatch: string,
  requiredPointers?: Array<{ path: string } | string>
): {
  sha256: string;
  byteLength: number;
  touchedPaths: string[];
} {
  if (typeof gitPatch !== 'string' || gitPatch.trim().length === 0) {
    throw new Error('git_patch must be a non-empty string when provided (FC-202).');
  }
  if (gitPatch.includes('\0')) {
    throw new SecurityPolicyError('Git patch rejected: payload contains binary null bytes.');
  }
  const buf = Buffer.from(gitPatch, 'utf8');
  if (buf.byteLength > MAX_GIT_PATCH_BYTES) {
    throw new Error(
      `git_patch size (${buf.byteLength} bytes) exceeds maximum allowed limit of ${MAX_GIT_PATCH_BYTES} bytes (512KB) (FC-202).`
    );
  }

  const { blocks, touched, hasDiffHeader } = parseGitPatchBlocks(gitPatch);

  if (!hasDiffHeader || touched.size === 0 || blocks.length === 0) {
    throw new Error(
      'NOT_A_UNIFIED_DIFF: git_patch must be a valid unified diff containing at least one file diff header (diff --git / --- / +++) (FC-202).'
    );
  }

  for (const block of blocks) {
    if (block.invalidModeLine !== null) {
      throw new SecurityPolicyError(
        `Git patch rejected: non-regular file mode in "${block.invalidModeLine.slice(0, 80)}" is forbidden (only 100644 and 100755 are allowed).`
      );
    }
    if (block.hasBinaryPatch) {
      throw new Error(
        `BINARY_PATCH_UNSUPPORTED: binary diff block [${block.paths.join(', ') || 'unknown'}] is not supported; use UTF-8 text unified diffs only.`
      );
    }
    if (block.paths.length === 0) {
      throw new Error(
        'MALFORMED_PATCH_HEADER: diff block is missing valid target file headers (FC-202).'
      );
    }
  }

  // R1: a header-only patch names files without carrying any diff content. Reject it so
  // `SELF_CONTAINED` can never be unlocked by a patch the reviewer cannot actually read.
  const headerOnly = Array.from(
    new Set(blocks.filter((b) => b.hunks === 0).flatMap((b) => b.paths))
  );
  if (headerOnly.length > 0) {
    throw new Error(
      `EMPTY_PATCH_HUNKS: git_patch file block(s) [${headerOnly.join(', ')}] declare a diff header but carry no "@@ ... @@" hunk; a header-only patch is not reviewable (FC-202).`
    );
  }

  const contentless = Array.from(
    new Set(
      blocks
        .filter((b) => b.hunks > 0 && b.changedLines === 0)
        .flatMap((b) => b.paths)
    )
  );
  if (contentless.length > 0) {
    throw new Error(
      `EMPTY_PATCH_CONTENT: git_patch file block(s) [${contentless.join(', ')}] contain hunk headers but no "+" / "-" changed content line; a context-only hunk carries no reviewable change (FC-202).`
    );
  }

  if (requiredPointers && requiredPointers.length > 0) {
    const touchedKeys = new Set(Array.from(touched).map((t) => canonicalPointerKey(t)));
    const missingPointers: string[] = [];
    for (const ptr of requiredPointers) {
      const rawPtr = typeof ptr === 'string' ? ptr : ptr.path;
      const normPtr = normalizeRelPointerPath(rawPtr);
      if (normPtr && !touchedKeys.has(canonicalPointerKey(normPtr))) {
        missingPointers.push(normPtr);
      }
    }
    if (missingPointers.length > 0) {
      throw new Error(
        `PATCH_DOES_NOT_COVER_POINTERS: git_patch touched [${Array.from(touched).join(', ')}] does not cover pointer file(s) [${missingPointers.join(', ')}] (FC-202).`
      );
    }
  }

  return {
    sha256: computeFullFileSha256(buf),
    byteLength: buf.byteLength,
    touchedPaths: Array.from(touched),
  };
}

/**
 * Validates a worker-submitted `proposed_patch` for `write_mode: 'proposal'` contracts (ADR-0007):
 *  - Reuses `assertSafeGitPatch` (non-empty UTF-8, no null bytes, <= 512KB, regular file mode allowlist, hunk & content validation)
 *  - Requires standard `a/` and `b/` `-p1` prefixes on diff headers so `git apply` path resolution cannot shift components
 *  - Enforces header consistency (`oldPath` vs `newPath`, `rename`/`copy` semantics)
 *  - Enforces `assertSafePointerPath(workspaceRoot, p)` on EVERY path in `touchedPaths`
 *  - Verifies that every modified/deleted existing file was locked in `declaredPointers`
 */
export function assertSafeProposalPatch(
  workspaceRoot: string,
  proposedPatch: string,
  declaredPointers?: Array<{ path: string } | string>
): {
  sha256: string;
  byteLength: number;
  touchedPaths: string[];
  createdPaths: string[];
  deletedPaths: string[];
  modifiedExistingPaths: string[];
} {
  const baseInfo = assertSafeGitPatch(proposedPatch);
  const { blocks } = parseGitPatchBlocks(proposedPatch);

  for (const relPath of baseInfo.touchedPaths) {
    assertSafePointerPath(workspaceRoot, relPath);
  }

  const createdSet = new Set<string>();
  const deletedSet = new Set<string>();
  const modifiedExistingSet = new Set<string>();

  for (const block of blocks) {
    if (block.hasNonAbHeaderPrefix) {
      throw new Error(
        `INVALID_PATCH_PREFIX: proposed_patch file headers for [${block.paths.join(', ')}] must use standard "a/" and "b/" prefixes for deterministic git apply resolution (ADR-0007).`
      );
    }
    if (!block.hasGitHeader && (!block.seenMinusHeader || !block.seenPlusHeader)) {
      throw new Error(
        `MALFORMED_PATCH_HEADER: traditional unified diff block [${block.paths.join(', ')}] must include both "--- " and "+++ " headers.`
      );
    }

    if (block.oldIsDevNull && block.newIsDevNull) {
      throw new Error('MALFORMED_PATCH_HEADER: both old and new paths in diff block are /dev/null.');
    }

    if (block.oldIsDevNull && !block.newIsDevNull) {
      if (!block.newPath) {
        throw new Error('MALFORMED_PATCH_HEADER: new-file diff block is missing "+++ b/<path>".');
      }
      createdSet.add(block.newPath);
    } else if (!block.oldIsDevNull && block.newIsDevNull) {
      if (!block.oldPath) {
        throw new Error('MALFORMED_PATCH_HEADER: deleted-file diff block is missing "--- a/<path>".');
      }
      deletedSet.add(block.oldPath);
      modifiedExistingSet.add(block.oldPath);
    } else if (block.isRename) {
      if (!block.oldPath || !block.newPath) {
        throw new Error('MALFORMED_PATCH_HEADER: rename diff block is missing source or destination path.');
      }
      deletedSet.add(block.oldPath);
      modifiedExistingSet.add(block.oldPath);
      createdSet.add(block.newPath);
    } else if (block.isCopy) {
      if (!block.oldPath || !block.newPath) {
        throw new Error('MALFORMED_PATCH_HEADER: copy diff block is missing source or destination path.');
      }
      modifiedExistingSet.add(block.oldPath);
      createdSet.add(block.newPath);
    } else {
      if (!block.oldPath || !block.newPath) {
        throw new Error('MALFORMED_PATCH_HEADER: modification diff block is missing old or new path.');
      }
      if (canonicalPointerKey(block.oldPath) !== canonicalPointerKey(block.newPath)) {
        throw new Error(
          `INCONSISTENT_PATCH_HEADERS: diff block has mismatched old/new paths "${block.oldPath}" vs "${block.newPath}" without explicit rename/copy headers.`
        );
      }
      modifiedExistingSet.add(block.oldPath);
    }
  }

  if (declaredPointers !== undefined) {
    const declaredKeySet = new Set(
      declaredPointers.map((ptr) => canonicalPointerKey(typeof ptr === 'string' ? ptr : ptr.path))
    );
    const undeclaredExisting = Array.from(modifiedExistingSet).filter(
      (p) => !declaredKeySet.has(canonicalPointerKey(p))
    );
    if (undeclaredExisting.length > 0) {
      throw new Error(
        `UNDECLARED_PATCH_TARGET: proposed_patch modifies existing file(s) [${undeclaredExisting.join(', ')}] that were not locked in contract pointers. Only declared pointer files or newly created files (--- /dev/null) may appear in proposed_patch (ADR-0007).`
      );
    }
  }

  return {
    sha256: baseInfo.sha256,
    byteLength: baseInfo.byteLength,
    touchedPaths: baseInfo.touchedPaths,
    createdPaths: Array.from(createdSet),
    deletedPaths: Array.from(deletedSet),
    modifiedExistingPaths: Array.from(modifiedExistingSet),
  };
}

function extractFirstAndLastLine(content: string, maxLen: number = 48): {
  first_line: string;
  last_line: string;
  total_lines: number;
} {
  const lines = content.split(/\r?\n/);
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) {
    return { first_line: '', last_line: '', total_lines: lines.length };
  }
  return {
    first_line: nonEmpty[0].slice(0, maxLen),
    last_line: nonEmpty[nonEmpty.length - 1].slice(0, maxLen),
    total_lines: lines.length,
  };
}

export function computeFingerprints(
  workspaceRoot: string,
  pointers: FilePointerInput[],
  nowMs: number = Date.now()
): { fingerprints: FileFingerprint[]; recentlyModified: boolean } {
  if (!fs.existsSync(workspaceRoot)) {
    throw new Error(`workspace_root does not exist: "${workspaceRoot}"`);
  }

  let recentlyModified = false;
  const fingerprints: FileFingerprint[] = [];

  for (const ptr of pointers) {
    const absPath = assertSafePointerPath(workspaceRoot, ptr.path);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Pointer target file does not exist: "${ptr.path}" (resolved: "${absPath}")`);
    }

    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      throw new Error(`Pointer target is not a regular file: "${ptr.path}"`);
    }

    const buffer = fs.readFileSync(absPath);
    const sha256 = computeFullFileSha256(buffer);
    const text = buffer.toString('utf8');
    const { first_line, last_line, total_lines } = extractFirstAndLastLine(text);

    if (ptr.line_range) {
      const [startLine, endLine] = ptr.line_range;
      if (startLine > endLine) {
        throw new Error(
          `Invalid line_range [${startLine}, ${endLine}] for "${ptr.path}": startLine must be <= endLine.`
        );
      }
      if (startLine > total_lines) {
        throw new Error(
          `Invalid line_range [${startLine}, ${endLine}] for "${ptr.path}": file only has ${total_lines} lines.`
        );
      }
    }

    if (nowMs - stat.mtimeMs < 3000) {
      recentlyModified = true;
    }

    fingerprints.push({
      path: ptr.path,
      size: stat.size,
      mtime_ms: Math.floor(stat.mtimeMs),
      sha256,
      first_line,
      last_line,
      ...(ptr.line_range ? { line_range: ptr.line_range } : {}),
    });
  }

  return { fingerprints, recentlyModified };
}

export interface FingerprintVerificationResult {
  valid: boolean;
  reason?: 'FILE_MISSING' | 'SIZE_MISMATCH' | 'CONTENT_CHANGED' | 'SECURITY_REJECTED';
  detail?: string;
}

export interface PointerDriftItem {
  path: string;
  reason: 'FILE_MISSING' | 'SIZE_MISMATCH' | 'CONTENT_CHANGED' | 'SECURITY_REJECTED';
  detail: string;
}

export function verifyAllPointers(
  workspaceRoot: string,
  fingerprints: FileFingerprint[]
): {
  valid: boolean;
  firstFailure?: FingerprintVerificationResult;
  dirtyFiles: PointerDriftItem[];
} {
  const dirtyFiles: PointerDriftItem[] = [];
  for (const fp of fingerprints) {
    const res = verifySingleRun(workspaceRoot, [fp]);
    if (!res.valid && res.reason) {
      dirtyFiles.push({
        path: fp.path,
        reason: res.reason,
        detail: res.detail ?? res.reason,
      });
    }
  }
  if (dirtyFiles.length > 0) {
    return {
      valid: false,
      firstFailure: {
        valid: false,
        reason: dirtyFiles[0].reason,
        detail: dirtyFiles[0].detail,
      },
      dirtyFiles,
    };
  }
  return { valid: true, dirtyFiles: [] };
}

/**
 * Verifies pointer files at fulfillment/pre-flight time for mutation tasks
 * (`implementation` | `test_generation`).
 *
 * Unlike read-only review tasks (`code_review` | `architecture_audit`), mutation tasks
 * are expected to modify pointer files on disk after claiming the contract. Therefore:
 * - `SECURITY_REJECTED` (workspace escape / sensitive file / symlink escape) and
 *   `FILE_MISSING` (deleted pointer target) remain hard failures (`valid: false`).
 * - `SIZE_MISMATCH` and `CONTENT_CHANGED` are permitted; modified files are recorded in
 *   `dirtyFiles` for audit visibility, and every pointer's post-mutation SHA-256 is
 *   captured in `verifiedShaMap` so `verified_sha256` records the exact delivered state
 *   while `pointers` preserves the pre-mutation baseline.
 */
export function verifyAndSnapshotMutationPointers(
  workspaceRoot: string,
  fingerprints: FileFingerprint[],
  artifacts?: Array<ArtifactPointer | string>
): {
  valid: boolean;
  firstFailure?: FingerprintVerificationResult;
  dirtyFiles: PointerDriftItem[];
  verifiedShaMap: Record<string, string>;
  noOp: boolean;
} {
  const dirtyFiles: PointerDriftItem[] = [];
  const blockingFailures: PointerDriftItem[] = [];
  const verifiedShaMap: Record<string, string> = {};
  let addedArtifactCount = 0;

  for (const fp of fingerprints) {
    let absPath: string;
    try {
      absPath = assertSafePointerPath(workspaceRoot, fp.path);
    } catch (err) {
      const item: PointerDriftItem = {
        path: fp.path,
        reason: 'SECURITY_REJECTED',
        detail: err instanceof Error ? err.message : String(err),
      };
      dirtyFiles.push(item);
      blockingFailures.push(item);
      continue;
    }

    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      const item: PointerDriftItem = {
        path: fp.path,
        reason: 'FILE_MISSING',
        detail: `File missing on worker disk: "${fp.path}"`,
      };
      dirtyFiles.push(item);
      blockingFailures.push(item);
      continue;
    }

    const stat = fs.statSync(absPath);
    const buffer = fs.readFileSync(absPath);
    const currentSha256 = computeFullFileSha256(buffer);
    verifiedShaMap[fp.path] = currentSha256;

    if (stat.size !== fp.size) {
      dirtyFiles.push({
        path: fp.path,
        reason: 'SIZE_MISMATCH',
        detail: `File size changed for "${fp.path}": baseline ${fp.size} bytes -> post-mutation ${stat.size} bytes`,
      });
    } else if (currentSha256 !== fp.sha256) {
      dirtyFiles.push({
        path: fp.path,
        reason: 'CONTENT_CHANGED',
        detail: `File content SHA-256 updated for "${fp.path}": baseline ${fp.sha256.slice(0, 16)}... -> post-mutation ${currentSha256.slice(0, 16)}...`,
      });
    }
  }

  if (artifacts && artifacts.length > 0) {
    for (const entry of artifacts) {
      const rawArtifact = typeof entry === 'string' ? entry : entry.path;
      if (!rawArtifact || verifiedShaMap[rawArtifact]) continue;
      let absArtifact: string;
      try {
        absArtifact = assertSafePointerPath(workspaceRoot, rawArtifact);
      } catch (err) {
        const item: PointerDriftItem = {
          path: rawArtifact,
          reason: 'SECURITY_REJECTED',
          detail: err instanceof Error ? err.message : String(err),
        };
        dirtyFiles.push(item);
        blockingFailures.push(item);
        continue;
      }

      if (!fs.existsSync(absArtifact) || !fs.statSync(absArtifact).isFile()) {
        const item: PointerDriftItem = {
          path: rawArtifact,
          reason: 'FILE_MISSING',
          detail: `Declared artifact file missing on worker disk: "${rawArtifact}"`,
        };
        dirtyFiles.push(item);
        blockingFailures.push(item);
        continue;
      }

      const buffer = fs.readFileSync(absArtifact);
      verifiedShaMap[rawArtifact] = computeFullFileSha256(buffer);
      addedArtifactCount++;
    }
  }

  if (blockingFailures.length > 0) {
    return {
      valid: false,
      firstFailure: {
        valid: false,
        reason: blockingFailures[0].reason,
        detail: blockingFailures[0].detail,
      },
      dirtyFiles,
      verifiedShaMap: {},
      noOp: false,
    };
  }

  return {
    valid: true,
    dirtyFiles,
    verifiedShaMap,
    noOp: dirtyFiles.length === 0 && addedArtifactCount === 0,
  };
}

/**
 * Verifies a COMPLETED mutation contract's on-disk files against its committed
 * post-mutation `verified_sha256` snapshot (ADR-0006).
 */
export function verifyCommittedMutationSnapshot(
  workspaceRoot: string,
  verifiedShaMap: Record<string, string>
): {
  valid: boolean;
  firstFailure?: FingerprintVerificationResult;
  dirtyFiles: PointerDriftItem[];
} {
  const dirtyFiles: PointerDriftItem[] = [];
  for (const [rawPath, committedSha] of Object.entries(verifiedShaMap)) {
    if (rawPath.startsWith('__') && rawPath.endsWith('__')) {
      continue;
    }
    let absPath: string;
    try {
      absPath = assertSafePointerPath(workspaceRoot, rawPath);
    } catch (err) {
      dirtyFiles.push({
        path: rawPath,
        reason: 'SECURITY_REJECTED',
        detail: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      dirtyFiles.push({
        path: rawPath,
        reason: 'FILE_MISSING',
        detail: `Delivered file missing on disk: "${rawPath}"`,
      });
      continue;
    }

    const buffer = fs.readFileSync(absPath);
    const currentSha256 = computeFullFileSha256(buffer);
    if (currentSha256 !== committedSha) {
      dirtyFiles.push({
        path: rawPath,
        reason: 'CONTENT_CHANGED',
        detail: `Post-completion SHA-256 mismatch for "${rawPath}": expected committed ${committedSha.slice(0, 16)}..., got ${currentSha256.slice(0, 16)}...`,
      });
    }
  }

  if (dirtyFiles.length > 0) {
    return {
      valid: false,
      firstFailure: {
        valid: false,
        reason: dirtyFiles[0].reason,
        detail: dirtyFiles[0].detail,
      },
      dirtyFiles,
    };
  }

  return { valid: true, dirtyFiles: [] };
}

export function verifySingleRun(
  workspaceRoot: string,
  fingerprints: FileFingerprint[]
): FingerprintVerificationResult {
  for (const fp of fingerprints) {
    let absPath: string;
    try {
      // Worker-side defense-in-depth: re-verify security blacklist & workspace containment
      absPath = assertSafePointerPath(workspaceRoot, fp.path);
    } catch (err) {
      return {
        valid: false,
        reason: 'SECURITY_REJECTED',
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    // Step 1: Existence check
    if (!fs.existsSync(absPath)) {
      return {
        valid: false,
        reason: 'FILE_MISSING',
        detail: `File missing on worker disk: "${fp.path}"`,
      };
    }

    const stat = fs.statSync(absPath);

    // Step 2: Fast byte-size check
    if (stat.size !== fp.size) {
      return {
        valid: false,
        reason: 'SIZE_MISMATCH',
        detail: `File size changed for "${fp.path}": expected ${fp.size} bytes, got ${stat.size} bytes`,
      };
    }

    // Step 3: Full-file SHA-256 verification (never rely on mtime_ms to reject, and always hash full file)
    const buffer = fs.readFileSync(absPath);
    const currentSha256 = computeFullFileSha256(buffer);
    if (currentSha256 !== fp.sha256) {
      return {
        valid: false,
        reason: 'CONTENT_CHANGED',
        detail: `File content SHA-256 mismatch for "${fp.path}": expected ${fp.sha256.slice(0, 16)}..., got ${currentSha256.slice(0, 16)}...`,
      };
    }
  }

  return { valid: true };
}

function sleepAsync(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Verifies all file fingerprints asynchronously (FC-203).
 * If a content/size/existence mismatch is detected on the first read,
 * yields to the event loop for `retryDelayMs` (default 150ms) without blocking
 * timers or I/O, then re-checks once to rule out transient IDE buffer flushes.
 */
export async function verifyFingerprintsWithRetry(
  workspaceRoot: string,
  fingerprints: FileFingerprint[],
  retryDelayMs: number = 150
): Promise<FingerprintVerificationResult> {
  const firstCheck = verifySingleRun(workspaceRoot, fingerprints);
  if (firstCheck.valid || firstCheck.reason === 'SECURITY_REJECTED') {
    return firstCheck;
  }

  await sleepAsync(retryDelayMs);
  return verifySingleRun(workspaceRoot, fingerprints);
}
