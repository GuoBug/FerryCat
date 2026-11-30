#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { classifyThrownErrorRemediation, expandTilde, FerryCatEngine } from './engine.js';
import { FerryCatDaemon } from './daemon.js';
import { runDemo } from './demo.js';
import { runInit } from './init.js';
import {
  executeTaskAndFulfill,
  terminateActiveChildrenSync,
  type ContractPayload,
  type ExecSpec,
} from './supervisor.js';
import {
  ApplyContractPatchSchema,
  DispatchContractSchema,
  ExtendTtlSchema,
  FailContractSchema,
  FulfillContractSchema,
  InspectMeshStateSchema,
  PollNextTaskSchema,
  PruneContractsSchema,
  ReleaseContractSchema,
  VerifyContractSchema,
  WorkerCommandSchema,
} from './schemas.js';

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

const GLOBAL_HELP = `FerryCat CLI v${PKG_VERSION}
Contract-driven cross-host AI agent handoff & review bus over MCP and SQLite WAL.

Usage:
  ferrycat-cli <command> [options] [json_payload | -]

Commands:
  dispatch    Dispatch a new contract locking full-file SHA-256 pointers
  poll        Atomically claim the oldest SUBMITTED contract for an agent
  verify      Read-only pre-flight check of on-disk pointer files against baseline (ADR-0004)
  fulfill     Submit execution or review results (with 1-strike TOCTOU soft-failure buffer)
  apply       Verify baseline SHA-256 lock and atomically apply a proposal patch (ADR-0007)
  release     Return a CLAIMED contract you hold back to the queue tail (max 3 releases)
  extend      Heartbeat renewal of execution window for a CLAIMED contract (max 5 extensions)
  fail        Explicitly mark a CLAIMED contract you hold as terminal FAILED with reason
  inspect     Query contracts (renders concise table by default; pass --json for raw JSON)
  prune       Reclaim storage on old terminal contracts (--older-than, --strip-blobs, --vacuum)
  worker      Run background watcher, single-shot claim, or automated script execution
  daemon      Run multi-tenant production daemon with CAS micro-lease and declarative handlers (ADR-0005)
  demo        Zero-config sandbox walkthrough of the full contract lifecycle (no MCP setup needed)
  init        Detect installed MCP hosts (Antigravity, WorkBuddy, Cursor, VS Code, ...) and add FerryCat to them

Common Options:
  --agent <id>              Agent identity (overrides AGENT_NAME env var)
  --id <contract_id>        Target contract ID (for verify/fulfill/apply/release/extend/fail/inspect)
  --file <path | ->         Read JSON payload from file path, or "-" for stdin pipe
  --help, -h                Show global help or subcommand help (e.g., ferrycat-cli worker --help)
  --version, -v             Print FerryCat version

Examples:
  # 1. Inspect pending or recent contracts for "workbuddy" as a table
  ferrycat-cli inspect --target workbuddy

  # 2. Dispatch a contract via stdin pipe (no temporary file needed)
  cat payload.json | ferrycat-cli dispatch --agent antigravity -

  # 3. Pre-flight verify pointer files before fulfilling (ADR-0004)
  ferrycat-cli verify --id fc_1792754417178_48cca09f --agent workbuddy

  # 4. Run worker in explicit mode (watch | claim | exec) with quote-free --exec-file
  ferrycat-cli worker --agent workbuddy --mode=exec --once --exec-file ./scripts/review.js`;

const SUBCOMMAND_HELP: Record<string, string> = {
  dispatch: `Usage: ferrycat-cli dispatch [--agent <requester>] [--write-mode <direct|proposal>] [--patch-file <path>] [--file <path|->] ['{...}']

Dispatches a new contract and computes full-file SHA-256 fingerprints for all pointer files.

Options:
  --agent <id>                  Requester agent identifier (overrides requester_agent in payload)
  --write-mode <direct|proposal> Mutation fulfillment mode for implementation/test_generation (default: direct, ADR-0007)
  --patch-file <path>           Optional unified git diff file path to attach as self-contained git_patch (FC-202)
  --file <path | ->             JSON payload file path, or "-" to read from stdin

Examples:
  ferrycat-cli dispatch --file dispatch.json
  ferrycat-cli dispatch --file dispatch.json --write-mode proposal
  ferrycat-cli dispatch --file dispatch.json --patch-file changes.patch
  cat dispatch.json | ferrycat-cli dispatch --agent antigravity -`,

  poll: `Usage: ferrycat-cli poll [--agent <worker_id>]

Atomically claims the oldest SUBMITTED contract assigned to this worker agent and verifies disk fingerprints.

Options:
  --agent <id>        Worker agent identifier (defaults to AGENT_NAME env var)

Examples:
  ferrycat-cli poll --agent workbuddy`,

  verify: `Usage: ferrycat-cli verify --id <contract_id> [--agent <caller_id>] [--token <claim_token>]

Read-only pre-flight and post-completion check (ADR-0004 / ADR-0006 / ADR-0007): verifies whether
on-disk pointer files match the contract's dispatched SHA-256 baseline or committed post-mutation
snapshot without mutating any database state.

Options:
  --id <contract_id>    Contract ID to verify (required)
  --agent <id>          Optional caller agent identifier
  --token <claim_token> Optional exclusive lease token

Examples:
  ferrycat-cli verify --id fc_1792754417178_48cca09f --agent workbuddy`,

  fulfill: `Usage: ferrycat-cli fulfill [--id <contract_id>] [--agent <worker_id>] [--token <claim_token>] [--summary <text>] [--proposed-patch-file <path>] [--file <path|->] ['{...}']

Submits execution or review results for a CLAIMED contract. Enforces Dual-Track TOCTOU fingerprint
verification (ADR-0004 / ADR-0006 / ADR-0007) and Ajv JSON Schema validation.

Options:
  --id <contract_id>            Contract ID to fulfill
  --agent <id>                  Holder worker agent identifier
  --token <claim_token>         Exclusive lease token returned by poll (or FERRYCAT_CLAIM_TOKEN env)
  --summary <text>              Result summary text (can be used directly when structured_output is not needed)
  --proposed-patch-file <path>  Unified diff file path for write_mode="proposal" contracts (ADR-0007)
  --file <path | ->             JSON payload file path, or "-" to read from stdin

Examples:
  ferrycat-cli fulfill --id fc_123 --agent workbuddy --token <token> --summary "Audit passed cleanly."
  ferrycat-cli fulfill --id fc_123 --agent workbuddy --token <token> --summary "Proposed fix" --proposed-patch-file fix.patch
  cat fulfill.json | ferrycat-cli fulfill --agent workbuddy -`,

  apply: `Usage: ferrycat-cli apply --id <contract_id> [--agent <requester_id>] [--dry-run] [--export-patch <file> [--force]] [--file <path|->] ['{...}']

Verifies the cryptographic dispatch baseline SHA-256 lock and atomically applies a COMPLETED
contract's proposed_patch via git apply (ADR-0007). Refuses with PROPOSAL_CONFLICT if any baseline
file drifted on disk (zero fuzzy merging, zero overwrites).

Pass --export-patch <file> (REQ-CLI-08) to safely export the stored proposed_patch to a local file
without mutating workspace pointers (even when the contract hit PROPOSAL_CONFLICT or ALREADY_APPLIED).

Options:
  --id <contract_id>      Proposal contract ID to apply or export (required)
  --agent <id>            Optional requester agent identifier for authorization & audit attribution
  --dry-run               Verify baseline SHA-256 lock and run "git apply --check" without writing to disk
  --export-patch <file>   Safely export proposed_patch to <file> (blocks sensitive paths & overwrites unless --force)
  --force                 Allow --export-patch to overwrite an existing non-sensitive regular file
  --file <path | ->       JSON payload file path, or "-" to read from stdin

Examples:
  ferrycat-cli apply --id fc_123 --dry-run
  ferrycat-cli apply --id fc_123 --agent antigravity
  ferrycat-cli apply --id fc_123 --export-patch ./pending.patch`,

  release: `Usage: ferrycat-cli release --id <contract_id> [--agent <worker_id>] [--token <claim_token>] [--reason <text>]

Hands a CLAIMED contract back to the queue tail as SUBMITTED with a fresh queue window.
Preserves contract-level retry_count; RESETS holder-level extend_count AND toctou_strike to 0.
This is holder-level quota isolation (ADR-0004 §4.3): the next holder must not inherit a strike
consumed by a previous holder. Max 3 releases.

Options:
  --id <contract_id>    CLAIMED contract ID to release (required)
  --agent <id>          Current holder agent identifier
  --token <claim_token> Exclusive lease token returned by poll (or FERRYCAT_CLAIM_TOKEN env)
  --reason <text>       Optional reason for releasing the contract

Examples:
  ferrycat-cli release --id fc_123 --agent workbuddy --token <token> --reason "wrong local branch"`,

  extend: `Usage: ferrycat-cli extend --id <contract_id> [--agent <worker_id>] [--token <claim_token>]

Heartbeat renewal: resets claimed_at to now, restarting the contract's exec_ttl_sec window.
Max 5 extensions per holder, bounded by created_at + 4 * queue_ttl_sec.

Options:
  --id <contract_id>    CLAIMED contract ID to renew (required)
  --agent <id>          Current holder agent identifier
  --token <claim_token> Exclusive lease token returned by poll (or FERRYCAT_CLAIM_TOKEN env)

Examples:
  ferrycat-cli extend --id fc_123 --agent workbuddy --token <token>`,

  fail: `Usage: ferrycat-cli fail --id <contract_id> [--agent <worker_id>] [--token <claim_token>] --reason <text>

Explicitly transitions a CLAIMED contract to terminal FAILED state with an error reason.

Options:
  --id <contract_id>    CLAIMED contract ID to fail (required)
  --agent <id>          Current holder agent identifier
  --token <claim_token> Exclusive lease token returned by poll (or FERRYCAT_CLAIM_TOKEN env)
  --reason <text>       Mandatory explanation of why the task cannot be completed

Examples:
  ferrycat-cli fail --id fc_123 --agent workbuddy --token <token> --reason "Missing compiler toolchain"`,

  inspect: `Usage: ferrycat-cli inspect [--id <contract_id>] [--target <agent>] [--status <status>] [--limit <n>] [--include-patch] [--format <table|json>] [--json] [--table]

Read-only inspection of mesh contracts. Renders a concise table by default; pass --json for full JSON output.

Options:
  --id <contract_id>      Inspect a specific contract ID
  --target <agent>        Filter contracts assigned to target_agent
  --status <status>       SUBMITTED | CLAIMED | COMPLETED | POINTER_STALE | VALIDATION_FAILED | TIMED_OUT | FAILED | ACTIVE | ALL
  --limit <n>             Max records to return (1..100, default: 10)
  --include-patch         Include raw git_patch and proposed_patch strings in JSON output
  --format <table|json>   Output format (default: table)
  --json                  Shorthand for --format=json (full raw JSON payload)
  --table                 Shorthand for --format=table

Examples:
  ferrycat-cli inspect --target workbuddy --status ACTIVE
  ferrycat-cli inspect --id fc_123 --json`,

  prune: `Usage: ferrycat-cli prune [--older-than <duration>] [--status <STATUS[,STATUS]>] [--strip-blobs] [--vacuum] [--dry-run]

Reclaims SQLite storage on historical terminal contracts (REQ-OPS-01).
Safety redline: NEVER touches active contracts (SUBMITTED or CLAIMED) or daemon_locks leases.

Options:
  --older-than <duration>  Age threshold using ms | s | m | h | d | w units, or "0" (default: 14d)
  --status <list>          Optional comma-separated terminal statuses:
                           COMPLETED | POINTER_STALE | VALIDATION_FAILED | TIMED_OUT | FAILED
  --strip-blobs            Clear git_patch / proposed_patch / salvaged_result_json while retaining row metadata & SHA-256 hashes
  --vacuum                 Run WAL TRUNCATE checkpoint + SQLite VACUUM after pruning
  --dry-run                Preview matched contract count and reclaimable blob bytes without mutating mesh.db

Examples:
  ferrycat-cli prune --older-than 14d --dry-run
  ferrycat-cli prune --older-than 7d --strip-blobs --vacuum
  ferrycat-cli prune --older-than 30d --status COMPLETED,FAILED --vacuum`,

  worker: `Usage: ferrycat-cli worker [--agent <id>] [--mode <watch|claim|exec>] [--once] [--interval <ms>] [--exec <cmd>] [--exec-file <script>] [--isolation <none|worktree>] [--pass-env <NAME>] [--delivery <auto|envelope>]

Runs the FerryCat CLI worker in watcher, single-claim, or automated execution mode.

Options:
  --agent <id>              Worker agent identifier (defaults to AGENT_NAME env var)
  --mode <watch|claim|exec> Explicit worker mode:
                              watch: persistent non-claiming notifier loop (default when no --once/--exec)
                              claim: single-shot claim and exit (equivalent to --once without --exec)
                              exec:  auto-claim and run --exec or --exec-file
  --once                    Run a single poll cycle and exit immediately
  --interval <ms>           Polling interval in milliseconds for persistent loop (>= 100, default: 1000)
  --exec-file <script>      Recommended: script file (.js/.mjs/.cjs/.ts/.ps1/.sh) executed directly via execFile without shell interpolation
  --exec <cmd>              Shell command to run on claim (UNSAFE: executes via system shell, contract JSON piped via stdin)
  --isolation <none|worktree>
                            ADR-0008 execution isolation mode:
                              none:     execute against workspace_root directly (default)
                              worktree: execute inside an ephemeral detached git worktree under os.tmpdir()
  --pass-env <NAME>         Forward an extra host env var into the child (repeatable)
  --delivery <auto|envelope>
                            How child stdout becomes the deliverable (REQ-ENG-04):
                              auto:     {"ferrycat_delivery":{...}} envelope, or a JSON object with
                                        result_summary / structured_output, or plain text (default)
                              envelope: only the ferrycat_delivery envelope is accepted; anything
                                        else marks the contract FAILED (stdout is salvaged)

Delivery envelope (one stdout line, other lines are treated as logs):
  {"ferrycat_delivery":{"result_summary":"...","structured_output":{...}}}

Examples:
  ferrycat-cli worker --agent workbuddy --mode=watch
  ferrycat-cli worker --agent workbuddy --mode=claim
  ferrycat-cli worker --agent workbuddy --mode=exec --once --exec-file ./worker-handler.js
  ferrycat-cli worker --agent workbuddy --mode=exec --exec-file ./handler.js --delivery envelope`,

  daemon: `Usage: ferrycat-cli daemon [--config <path>] [--agent <id>] [--once] [--status] [--lease-ttl <sec>] [--interval <ms>]

Runs the FerryCat production daemon (ADR-0005). Coordinates background workers using short-transaction
CAS leases on the daemon_locks table and executes declarative scripts defined in ferrycat.config.json.

Options:
  --config <path>           Path to ferrycat.config.json (defaults to ./ferrycat.config.json or ~/.ferrycat/config.json)
  --agent <id>              Optional target agent filter (overrides config defaults)
  --once                    Run a single dispatch cycle and exit
  --status                  Print lease ownership and write-ahead journal health (journal_degraded,
                            last_journal_error, journal_path, entries) as JSON, then exit. Read-only.
  --lease-ttl <sec>         Daemon CAS lease TTL in seconds (default: 30)
  --interval <ms>           Poll interval in milliseconds (default: 1000)
  --no-notify               Disable console notices

Examples:
  ferrycat-cli daemon --config ./ferrycat.config.json
  ferrycat-cli daemon --agent workbuddy --once
  ferrycat-cli daemon --status`,

  demo: `Usage: ferrycat-cli demo [--proposal] [--json] [--keep] [--no-color]

Runs a complete contract lifecycle inside an isolated temporary sandbox. Nothing outside the
sandbox is read or written: no MCP configuration, no daemon, no existing mesh.db.

Default mode runs a 4-step read-only code_review handoff (ADR-0004). Pass --proposal to run a
5-step zero-write patch proposal -> dry-run baseline lock -> atomic git apply walkthrough (ADR-0007).

Options:
  --proposal                Run the ADR-0007 write_mode="proposal" + git apply walkthrough (5 steps)
  --json                    Emit the structured demo result instead of the terminal story
  --keep                    Keep the sandbox directory and print its path for manual inspection
  --no-color                Disable ANSI colors (auto-disabled when not a TTY or NO_COLOR is set)

Examples:
  ferrycat-cli demo
  ferrycat-cli demo --proposal
  ferrycat-cli demo --json
  ferrycat-cli demo --keep`,

  init: `Usage: ferrycat-cli init [--client <id>]... [--agent <name>] [--role <full|requester|worker>] [--config-path <file>] [--local] [--yes] [--dry-run] [--force] [--list] [--server-name <key>] [--json]

Detects locally installed MCP hosts and merges a "ferrycat" stdio server entry
({"command":"npx","args":["-y","ferrycat"],"env":{"AGENT_NAME":"<host>"}}) into each host's
MCP config file. Each host gets its own AGENT_NAME so contracts can be routed between them.
Optionally pass --role to inject FERRYCAT_ROLE (ADR-0007) and trim exposed MCP tools per host.

Supported hosts (--client ids):
  antigravity     ~/.gemini/antigravity/mcp_config.json
  workbuddy       ~/.workbuddy/.mcp.json (or ~/.workbuddy/mcp.json if already present)
  cursor          ~/.cursor/mcp.json
  vscode          <AppData>/Code/User/mcp.json        ("servers" format, type: stdio)
  windsurf        ~/.codeium/windsurf/mcp_config.json
  claude-desktop  <AppData>/Claude/claude_desktop_config.json
  claude-code     ./.mcp.json (project scope, current directory)

Safety:
  - Unparseable configs (comments / broken JSON) are never rewritten; the snippet is printed instead.
  - An existing, different "ferrycat" entry is kept unless --force is given.
  - Existing files are backed up as <file>.ferrycat-bak-<timestamp> before writing.
  - In a non-interactive shell without --yes, init only prints the plan (dry run).

Options:
  --client <id>         Only configure these hosts (repeatable or comma-separated). Hosts that
                        are not detected are configured only when named explicitly.
  --agent <name>        Override AGENT_NAME for all selected hosts (default: the host id)
  --role <role>         Inject FERRYCAT_ROLE ("full", "requester", or "worker") into server env (ADR-0007)
  --config-path <file>  Override target config file path (requires a single --client)
  --local               Point at this checkout's local dist/index.js instead of npx -y ferrycat
  --yes, -y             Apply without per-host confirmation
  --dry-run             Show what would change without writing
  --force               Replace an existing, different "ferrycat" entry
  --list                Only print detection results
  --server-name <key>   MCP server key to write (default: ferrycat)
  --json                Emit the structured result

Examples:
  ferrycat-cli init
  ferrycat-cli init --list
  ferrycat-cli init --client antigravity --role requester --yes
  ferrycat-cli init --client workbuddy --role worker --yes
  ferrycat-cli init --client cursor --agent cursor-reviewer --dry-run`,
};

function stripBom(content: string): string {
  return content.replace(/^\uFEFF/, '');
}

function parseJsonPayload(raw: string, sourceLabel: string): Record<string, unknown> {
  const cleaned = stripBom(raw).trim();
  if (!cleaned) {
    throw new Error(`Empty JSON payload from ${sourceLabel}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${sourceLabel}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Payload from ${sourceLabel} must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function readStdinSync(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (err) {
    throw new Error(
      `Failed to read payload from stdin: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function readPipedStdinWithTimeout(timeoutMs: number = 60): Promise<string> {
  if (process.stdin.isTTY) {
    return '';
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => finish();
    const onError = () => finish();

    const timer = setTimeout(() => {
      if (chunks.length === 0) {
        finish();
      }
    }, timeoutMs);

    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    process.stdin.resume();
  });
}

function normalizeArgvTokens(tokens: string[]): string[] {
  const expanded: string[] = [];
  for (const token of tokens) {
    if (token.startsWith('--') && token.includes('=')) {
      const eqIdx = token.indexOf('=');
      expanded.push(token.slice(0, eqIdx), token.slice(eqIdx + 1));
    } else {
      expanded.push(token);
    }
  }
  return expanded;
}

function requireFlagValue(flag: string, value: string | undefined): string {
  if (value === undefined || (value.startsWith('--') && value !== '-')) {
    throw new Error(`Missing value for CLI flag "${flag}".`);
  }
  return value;
}

function parseDurationMs(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '0') return 0;
  const match = trimmed.match(/^(\d+)(ms|s|m|h|d|w)$/);
  if (!match) {
    throw new Error(
      `Invalid --older-than duration "${raw}": expected "<number><ms|s|m|h|d|w>" (e.g. "14d", "24h", "30m", "0s").`
    );
  }
  const amount = Number(match[1]);
  const unit = match[2];
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    w: 7 * 24 * 60 * 60 * 1000,
  };
  return amount * multipliers[unit];
}

interface ParsedCliArgs {
  command: string;
  helpRequested: boolean;
  versionRequested: boolean;
  helpTopic?: string;
  format: 'table' | 'json';
  explicitFormat: boolean;
  hasExplicitPayloadSource: boolean;
  data: Record<string, unknown>;
}

function parseArgs(argv: string[]): ParsedCliArgs {
  const rawTokens = normalizeArgvTokens(argv.slice(2));

  if (rawTokens.includes('--version') || rawTokens.includes('-v') || rawTokens[0] === 'version') {
    return {
      command: 'version',
      helpRequested: false,
      versionRequested: true,
      format: 'table',
      explicitFormat: false,
      hasExplicitPayloadSource: false,
      data: {},
    };
  }

  if (rawTokens.length === 0 || rawTokens[0] === 'help') {
    const topic = rawTokens[0] === 'help' ? rawTokens[1] : undefined;
    return {
      command: 'help',
      helpRequested: true,
      versionRequested: false,
      helpTopic: topic,
      format: 'table',
      explicitFormat: false,
      hasExplicitPayloadSource: false,
      data: {},
    };
  }

  if (rawTokens.includes('--help') || rawTokens.includes('-h')) {
    const firstNonFlag = rawTokens.find((t) => !t.startsWith('-'));
    return {
      command: 'help',
      helpRequested: true,
      versionRequested: false,
      helpTopic: firstNonFlag,
      format: 'table',
      explicitFormat: false,
      hasExplicitPayloadSource: false,
      data: {},
    };
  }

  const command = rawTokens[0];
  const rest = rawTokens.slice(1);

  let filePayload: Record<string, unknown> = {};
  let positionalPayload: Record<string, unknown> = {};
  const flagOverrides: Record<string, unknown> = {};
  let format: 'table' | 'json' = 'table';
  let explicitFormat = false;
  let hasExplicitPayloadSource = false;

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--file') {
      const filePath = requireFlagValue('--file', rest[++i]);
      hasExplicitPayloadSource = true;
      if (filePath === '-') {
        filePayload = parseJsonPayload(readStdinSync(), 'stdin (--file -)');
      } else {
        const resolved = path.resolve(expandTilde(filePath));
        if (!fs.existsSync(resolved)) {
          throw new Error(`Payload file not found: "${filePath}" (resolved: "${resolved}").`);
        }
        filePayload = parseJsonPayload(fs.readFileSync(resolved, 'utf8'), `--file "${filePath}"`);
      }
    } else if (token === '--agent') {
      const agentVal = requireFlagValue('--agent', rest[++i]);
      flagOverrides.agent_id = agentVal;
      if (command === 'dispatch') {
        flagOverrides.requester_agent = agentVal;
      }
    } else if (token === '--target') {
      flagOverrides.target_agent = requireFlagValue('--target', rest[++i]);
    } else if (token === '--id') {
      flagOverrides.contract_id = requireFlagValue('--id', rest[++i]);
    } else if (token === '--token' || token === '--claim-token') {
      flagOverrides.claim_token = requireFlagValue(token, rest[++i]);
    } else if (token === '--status') {
      // Tri-purpose: `inspect --status <STATUS>`, `prune --status <S1,S2>`, or `daemon --status` boolean.
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        if (command === 'prune') {
          const existing = (flagOverrides.statuses as string[] | undefined) ?? [];
          existing.push(
            ...next
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          );
          flagOverrides.statuses = existing;
        } else {
          flagOverrides.status = next;
        }
        i += 1;
      } else {
        flagOverrides.status = true;
      }
    } else if (token === '--export-patch') {
      const expPath = requireFlagValue('--export-patch', rest[++i]).trim();
      if (!expPath) {
        throw new Error('Invalid --export-patch value: file path cannot be empty.');
      }
      flagOverrides.export_patch_path = expPath;
    } else if (token === '--older-than') {
      flagOverrides.older_than_ms = parseDurationMs(requireFlagValue('--older-than', rest[++i]));
    } else if (token === '--strip-blobs') {
      flagOverrides.strip_blobs = true;
    } else if (token === '--vacuum') {
      flagOverrides.vacuum = true;
    } else if (token === '--isolation') {
      const isoVal = requireFlagValue('--isolation', rest[++i]).trim();
      if (isoVal !== 'none' && isoVal !== 'worktree') {
        throw new Error(`Invalid --isolation "${isoVal}": expected "none" or "worktree" (ADR-0008).`);
      }
      flagOverrides.isolation = isoVal;
    } else if (token === '--reason') {
      flagOverrides.reason = requireFlagValue('--reason', rest[++i]);
    } else if (token === '--summary') {
      flagOverrides.result_summary = requireFlagValue('--summary', rest[++i]);
    } else if (token === '--patch-file') {
      const patchPath = requireFlagValue('--patch-file', rest[++i]);
      const resolvedPatch = path.resolve(expandTilde(patchPath));
      if (!fs.existsSync(resolvedPatch)) {
        throw new Error(`Patch file not found: "${patchPath}" (resolved: "${resolvedPatch}").`);
      }
      flagOverrides.git_patch = fs.readFileSync(resolvedPatch, 'utf8');
    } else if (token === '--proposed-patch-file') {
      const patchPath = requireFlagValue('--proposed-patch-file', rest[++i]);
      const resolvedPatch = path.resolve(expandTilde(patchPath));
      if (!fs.existsSync(resolvedPatch)) {
        throw new Error(
          `Proposed patch file not found: "${patchPath}" (resolved: "${resolvedPatch}").`
        );
      }
      flagOverrides.proposed_patch = fs.readFileSync(resolvedPatch, 'utf8');
    } else if (token === '--write-mode') {
      const wm = requireFlagValue('--write-mode', rest[++i]).trim();
      if (wm !== 'direct' && wm !== 'proposal') {
        throw new Error(`Invalid --write-mode "${wm}": expected "direct" or "proposal".`);
      }
      flagOverrides.write_mode = wm;
    } else if (token === '--include-patch') {
      flagOverrides.include_patch = true;
    } else if (token === '--limit') {
      const rawLimit = requireFlagValue('--limit', rest[++i]);
      const num = Number(rawLimit);
      if (!Number.isInteger(num)) {
        throw new Error(`Invalid --limit "${rawLimit}": must be an integer.`);
      }
      flagOverrides.limit = num;
    } else if (token === '--once') {
      flagOverrides.once = true;
    } else if (token === '--keep') {
      flagOverrides.keep = true;
    } else if (token === '--proposal') {
      flagOverrides.proposal = true;
    } else if (token === '--role') {
      const roleVal = requireFlagValue('--role', rest[++i]).trim();
      if (roleVal !== 'full' && roleVal !== 'requester' && roleVal !== 'worker') {
        throw new Error(
          `Invalid --role "${roleVal}": expected one of "full", "requester", or "worker" (ADR-0007).`
        );
      }
      flagOverrides.role = roleVal;
    } else if (token === '--no-color') {
      flagOverrides.color = false;
    } else if (token === '--interval') {
      const rawInterval = requireFlagValue('--interval', rest[++i]);
      const num = Number(rawInterval);
      if (!Number.isInteger(num) || num < 100) {
        throw new Error(`Invalid --interval "${rawInterval}": must be an integer >= 100.`);
      }
      flagOverrides.interval_ms = num;
    } else if (token === '--mode') {
      const modeVal = requireFlagValue('--mode', rest[++i]).trim();
      if (modeVal !== 'watch' && modeVal !== 'claim' && modeVal !== 'exec') {
        throw new Error(
          `Invalid --mode "${modeVal}": expected one of "watch", "claim", or "exec".`
        );
      }
      flagOverrides.mode = modeVal;
    } else if (token === '--exec') {
      const cmd = requireFlagValue('--exec', rest[++i]).trim();
      if (!cmd) {
        throw new Error('Invalid --exec value: command cannot be empty.');
      }
      flagOverrides.exec = cmd;
    } else if (token === '--exec-file') {
      const scriptPath = requireFlagValue('--exec-file', rest[++i]).trim();
      if (!scriptPath) {
        throw new Error('Invalid --exec-file value: script path cannot be empty.');
      }
      flagOverrides.exec_file = scriptPath;
    } else if (token === '--client') {
      const clientId = requireFlagValue('--client', rest[++i]).trim();
      const existing = (flagOverrides.clients as string[] | undefined) ?? [];
      existing.push(...clientId.split(',').map((c) => c.trim()).filter(Boolean));
      flagOverrides.clients = existing;
    } else if (token === '--server-name') {
      flagOverrides.server_name = requireFlagValue('--server-name', rest[++i]).trim();
    } else if (token === '--config-path') {
      flagOverrides.config_path = requireFlagValue('--config-path', rest[++i]).trim();
    } else if (token === '--local') {
      flagOverrides.local = true;
    } else if (token === '--yes' || token === '-y') {
      flagOverrides.yes = true;
    } else if (token === '--dry-run') {
      flagOverrides.dry_run = true;
    } else if (token === '--force') {
      flagOverrides.force = true;
    } else if (token === '--list') {
      flagOverrides.list = true;
    } else if (token === '--delivery') {
      const mode = requireFlagValue('--delivery', rest[++i]).trim();
      if (mode !== 'auto' && mode !== 'envelope') {
        throw new Error(`Invalid --delivery "${mode}": expected "auto" or "envelope".`);
      }
      flagOverrides.delivery = mode;
    } else if (token === '--pass-env') {
      const varName = requireFlagValue('--pass-env', rest[++i]).trim();
      if (!varName) {
        throw new Error('Invalid --pass-env value: variable name cannot be empty.');
      }
      const existing = (flagOverrides.pass_env as string[] | undefined) ?? [];
      existing.push(varName);
      flagOverrides.pass_env = existing;
    } else if (token === '--config' || token === '-c') {
      flagOverrides.config = requireFlagValue(token, rest[++i]);
    } else if (token === '--lease-ttl') {
      const ttl = Number(requireFlagValue('--lease-ttl', rest[++i]));
      if (!Number.isInteger(ttl) || ttl < 5) {
        throw new Error('Invalid --lease-ttl: must be an integer >= 5 seconds.');
      }
      flagOverrides.lease_ttl_sec = ttl;
    } else if (token === '--no-notify') {
      flagOverrides.notify = false;
    } else if (token === '--format') {
      const fmt = requireFlagValue('--format', rest[++i]).trim().toLowerCase();
      if (fmt !== 'table' && fmt !== 'json') {
        throw new Error(`Invalid --format "${fmt}": expected "table" or "json".`);
      }
      format = fmt;
      explicitFormat = true;
    } else if (token === '--json') {
      format = 'json';
      explicitFormat = true;
    } else if (token === '--table') {
      format = 'table';
      explicitFormat = true;
    } else if (token === '-') {
      hasExplicitPayloadSource = true;
      positionalPayload = parseJsonPayload(readStdinSync(), 'stdin (-)');
    } else if (!token.startsWith('-')) {
      const trimmed = stripBom(token).trim();
      if (trimmed.startsWith('{')) {
        hasExplicitPayloadSource = true;
        positionalPayload = parseJsonPayload(trimmed, 'positional JSON argument');
      } else {
        throw new Error(
          `Unknown positional argument "${token}". Expected a JSON object or "-". Run "ferrycat-cli --help" for usage.`
        );
      }
    } else {
      throw new Error(
        `Unknown CLI argument: "${token}". Run "ferrycat-cli ${command} --help" for supported options.`
      );
    }
  }

  // Merge in strict precedence order: --file < positional JSON < explicit CLI flags
  const data: Record<string, unknown> = {
    ...filePayload,
    ...positionalPayload,
    ...flagOverrides,
  };

  if (!data.claim_token && process.env.FERRYCAT_CLAIM_TOKEN) {
    const envToken = process.env.FERRYCAT_CLAIM_TOKEN.trim();
    if (envToken) {
      data.claim_token = envToken;
    }
  }

  return {
    command,
    helpRequested: false,
    versionRequested: false,
    format,
    explicitFormat,
    hasExplicitPayloadSource,
    data,
  };
}

function resolveWorkerIdentity(agentId?: string): string {
  const resolved = (agentId ?? process.env.AGENT_NAME ?? '').trim();
  if (!resolved) {
    throw new Error(
      'Worker identity is missing: please provide it via --agent <id> or set AGENT_NAME environment variable.'
    );
  }
  return resolved;
}

function interruptibleSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function runWorkerLoop(
  engine: FerryCatEngine,
  agentId: string | undefined,
  intervalMs: number,
  spec: ExecSpec
): Promise<void> {
  const resolvedAgent = resolveWorkerIdentity(agentId);
  const abortController = new AbortController();
  let running = true;
  let sigintCount = 0;
  let lastNotifiedIds = '';
  const hasExec = Boolean(spec.execCmd || spec.execFile);

  console.log(
    JSON.stringify({
      status: 'WORKER_STARTED',
      agent_id: resolvedAgent,
      interval_ms: intervalMs,
      mode: hasExec ? 'AUTO_EXEC_AND_FULFILL' : 'WATCHER_ONLY',
      exec_command: spec.execCmd ?? null,
      exec_file: spec.execFile ?? null,
      message: hasExec
        ? `FerryCat worker running in auto-claim & execute mode on agent "${resolvedAgent}"...`
        : `FerryCat worker running in watcher/notifier mode on agent "${resolvedAgent}" (will not claim without --exec / --exec-file)...`,
    })
  );

  const stopHandler = () => {
    sigintCount++;
    if (sigintCount >= 2) {
      terminateActiveChildrenSync();
      console.error(
        JSON.stringify({
          status: 'WORKER_FORCE_EXIT',
          message: 'Second interrupt received, terminated active child process trees and exiting immediately.',
        })
      );
      process.exit(130);
    }
    running = false;
    abortController.abort();
    console.log(
      JSON.stringify({
        status: 'WORKER_STOPPING',
        agent_id: resolvedAgent,
        message: 'Worker stopping gracefully on signal (send again to force)...',
      })
    );
  };

  process.on('SIGINT', stopHandler);
  process.on('SIGTERM', stopHandler);

  while (running) {
    try {
      if (hasExec) {
        const pollRes = await engine.pollNextTask({ agent_id: resolvedAgent });
        if (pollRes.has_task && pollRes.contract) {
          console.log(
            JSON.stringify({
              event: 'TASK_CLAIMED',
              contract_id: pollRes.contract.contract_id,
              task_type: pollRes.contract.task_type,
              title: pollRes.contract.title,
            })
          );

          const execRes = await executeTaskAndFulfill(
            engine,
            pollRes.contract as unknown as ContractPayload,
            spec
          );
          console.log(
            JSON.stringify({
              event: 'TASK_EXECUTION_COMPLETED',
              contract_id: pollRes.contract.contract_id,
              status: execRes.status,
              ok: execRes.ok,
              error: execRes.error ?? null,
              contract_status: execRes.contract_status ?? execRes.status,
            })
          );
        }
      } else {
        // Watcher-only mode: query SQLite filtered by target_agent directly
        const state = engine.inspectMeshState({
          status: 'SUBMITTED',
          target_agent: resolvedAgent,
          limit: 100,
        });
        const pendingForAgent = state.contracts;
        const currentIds = pendingForAgent
          .map((c) => String(c.contract_id))
          .sort()
          .join(',');

        if (pendingForAgent.length > 0 && currentIds !== lastNotifiedIds) {
          lastNotifiedIds = currentIds;
          console.log(
            JSON.stringify({
              event: 'PENDING_TASKS_DETECTED',
              agent_id: resolvedAgent,
              pending_count: pendingForAgent.length,
              pending_contracts: pendingForAgent.map((c) => ({
                contract_id: c.contract_id,
                title: c.title,
                created_at: c.created_at,
              })),
              message:
                'Pending tasks detected. Run with --mode=exec (--exec / --exec-file) for automated processing or claim explicitly via poll.',
            })
          );
        } else if (pendingForAgent.length === 0) {
          lastNotifiedIds = '';
        }
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'WORKER_CYCLE_ERROR',
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }

    if (running) {
      await interruptibleSleep(intervalMs, abortController.signal);
    }
  }
}

function formatDurationSec(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min}m${String(remSec).padStart(2, '0')}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h${String(remMin).padStart(2, '0')}m`;
}

function truncateCell(str: string, maxLen: number): string {
  const singleLine = str.replace(/\r?\n/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return singleLine.slice(0, Math.max(1, maxLen - 3)) + '...';
}

function formatInspectTable(
  state: { total_returned: number; contracts: Array<Record<string, unknown>> },
  singleContractView: boolean
): string {
  if (state.contracts.length === 0) {
    return 'No matching contracts found. (Pass --json for raw JSON output)';
  }

  const nowMs = Date.now();
  const rows = state.contracts.map((c) => {
    const id = String(c.contract_id ?? '');
    const rawStatus = String(c.status ?? '');
    const status = c.is_logically_expired ? `${rawStatus}*` : rawStatus;
    const route = `${c.requester_agent ?? '?'}->${c.target_agent ?? '?'}`;
    const type = String(c.task_type ?? '');
    const createdAt = Number(c.created_at ?? nowMs);
    const completedAt = c.completed_at ? Number(c.completed_at) : null;
    const elapsedMs = completedAt ? completedAt - createdAt : nowMs - createdAt;
    const elapsed = formatDurationSec(elapsedMs);
    const title = truncateCell(String(c.title ?? ''), 42);
    return { id, status, route, type, elapsed, title };
  });

  const headers = {
    id: 'CONTRACT_ID',
    status: 'STATUS',
    route: 'ROUTE',
    type: 'TASK_TYPE',
    elapsed: 'ELAPSED',
    title: 'TITLE',
  };

  const widths = {
    id: Math.max(headers.id.length, ...rows.map((r) => r.id.length)),
    status: Math.max(headers.status.length, ...rows.map((r) => r.status.length)),
    route: Math.max(headers.route.length, ...rows.map((r) => r.route.length)),
    type: Math.max(headers.type.length, ...rows.map((r) => r.type.length)),
    elapsed: Math.max(headers.elapsed.length, ...rows.map((r) => r.elapsed.length)),
    title: Math.max(headers.title.length, ...rows.map((r) => r.title.length)),
  };

  const pad = (val: string, len: number) => val.padEnd(len, ' ');
  const headerLine = [
    pad(headers.id, widths.id),
    pad(headers.status, widths.status),
    pad(headers.route, widths.route),
    pad(headers.type, widths.type),
    pad(headers.elapsed, widths.elapsed),
    headers.title,
  ].join('  ');

  const divider = [
    '-'.repeat(widths.id),
    '-'.repeat(widths.status),
    '-'.repeat(widths.route),
    '-'.repeat(widths.type),
    '-'.repeat(widths.elapsed),
    '-'.repeat(widths.title),
  ].join('  ');

  const bodyLines = rows.map((r) =>
    [
      pad(r.id, widths.id),
      pad(r.status, widths.status),
      pad(r.route, widths.route),
      pad(r.type, widths.type),
      pad(r.elapsed, widths.elapsed),
      r.title,
    ].join('  ')
  );

  const lines = [
    `FerryCat Mesh Contracts (${state.total_returned} returned):`,
    headerLine,
    divider,
    ...bodyLines,
  ];

  if (singleContractView && state.contracts.length === 1) {
    const c = state.contracts[0];
    lines.push('');
    lines.push(
      `Counters : retry=${c.retry_count}/${c.max_retries}  extend=${c.extend_count}  release=${c.release_count}  toctou_strike=${c.toctou_strike ?? 0}`
    );
    if (c.error_reason) {
      lines.push(`Error    : ${c.error_reason}`);
    }
    if (c.result_summary) {
      lines.push(`Result   : ${truncateCell(String(c.result_summary), 200)}`);
    }
    if (c.salvaged_result) {
      lines.push(`Salvaged : Preserved in salvaged_result (pass --json to inspect full payload)`);
    }
    if (c.write_mode === 'proposal') {
      const appliedInfo = c.proposal_applied_at
        ? `applied at ${new Date(Number(c.proposal_applied_at)).toISOString()}`
        : c.proposed_patch_sha256
          ? `ready to apply (${c.proposed_patch_bytes} bytes, sha256=${String(c.proposed_patch_sha256).slice(0, 12)}...)`
          : 'pending worker delivery';
      lines.push(`Proposal : write_mode=proposal (${appliedInfo})`);
    }
  }

  lines.push(`\nTip: pass --json (or --format=json) for full raw JSON output.`);
  return lines.join('\n');
}

function formatCliError(err: unknown, command: string): string {
  if (err instanceof ZodError) {
    const issues = err.issues.map((issue) => {
      const pathStr = issue.path.length > 0 ? issue.path.join('.') : '(payload)';
      return `missing/invalid "${pathStr}" (${issue.message})`;
    });
    const cmdHint = command && SUBCOMMAND_HELP[command] ? `${command} --help` : '--help';
    return `Validation failed for "${command || 'cli'}": ${issues.join('; ')}. Run "ferrycat-cli ${cmdHint}" for usage.`;
  }
  return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<void> {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseArgs(process.argv);
  } catch (err) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          error: formatCliError(err, process.argv[2] ?? ''),
          remediation: classifyThrownErrorRemediation(err),
        },
        null,
        2
      )
    );
    process.exitCode = 1;
    return;
  }

  if (parsed.versionRequested) {
    console.log(PKG_VERSION);
    return;
  }

  if (parsed.helpRequested) {
    const topic = parsed.helpTopic?.toLowerCase();
    if (topic && SUBCOMMAND_HELP[topic]) {
      console.log(SUBCOMMAND_HELP[topic]);
    } else {
      console.log(GLOBAL_HELP);
    }
    return;
  }

  const { command, data } = parsed;
  let engine: FerryCatEngine | undefined;

  try {
    // Auto-detect piped stdin for payload-consuming commands when neither --file nor positional JSON was passed
    if (
      (command === 'dispatch' || command === 'fulfill' || command === 'apply') &&
      !parsed.hasExplicitPayloadSource &&
      !process.stdin.isTTY
    ) {
      const piped = await readPipedStdinWithTimeout(60);
      if (piped.trim().length > 0) {
        const stdinObj = parseJsonPayload(piped, 'piped stdin');
        // Explicit CLI flags in `data` take precedence over piped stdin fields
        for (const [k, v] of Object.entries(stdinObj)) {
          if (data[k] === undefined) {
            data[k] = v;
          }
        }
      }
    }

    let output: unknown;

    switch (command) {
      case 'dispatch': {
        if (!data.requester_agent && data.agent_id) {
          data.requester_agent = data.agent_id;
        }
        engine = new FerryCatEngine();
        output = engine.dispatchContract(DispatchContractSchema.parse(data));
        console.log(JSON.stringify(output, null, 2));
        break;
      }
      case 'poll': {
        engine = new FerryCatEngine();
        output = await engine.pollNextTask(PollNextTaskSchema.parse(data));
        console.log(JSON.stringify(output, null, 2));
        break;
      }
      case 'verify': {
        engine = new FerryCatEngine();
        output = engine.verifyContract(VerifyContractSchema.parse(data));
        console.log(JSON.stringify(output, null, 2));
        break;
      }
      case 'fulfill': {
        engine = new FerryCatEngine();
        output = engine.fulfillContract(FulfillContractSchema.parse(data));
        console.log(JSON.stringify(output, null, 2));
        break;
      }
      case 'apply': {
        engine = new FerryCatEngine();
        if (typeof data.export_patch_path === 'string') {
          const parsedBase = ApplyContractPatchSchema.pick({
            contract_id: true,
            agent_id: true,
          }).parse({
            contract_id: data.contract_id,
            ...(data.agent_id !== undefined ? { agent_id: data.agent_id } : {}),
          });
          const expRes = engine.exportContractPatch({
            contract_id: parsedBase.contract_id,
            output_path: data.export_patch_path,
            force: Boolean(data.force || data.force_export),
            agent_id: parsedBase.agent_id,
          });
          output = expRes;
          console.log(JSON.stringify(expRes, null, 2));
          if (!expRes.ok) {
            process.exitCode = 1;
          }
        } else {
          const applyRes = engine.applyContractPatch(ApplyContractPatchSchema.parse(data));
          output = applyRes;
          console.log(JSON.stringify(applyRes, null, 2));
          if (!applyRes.ok) {
            process.exitCode = 1;
          }
        }
        break;
      }
      case 'prune': {
        engine = new FerryCatEngine();
        const pruneRes = engine.pruneContracts(PruneContractsSchema.parse(data));
        output = pruneRes;
        console.log(JSON.stringify(pruneRes, null, 2));
        break;
      }
      case 'inspect': {
        engine = new FerryCatEngine();
        const state = engine.inspectMeshState(InspectMeshStateSchema.parse(data));
        if (parsed.format === 'json') {
          console.log(JSON.stringify(state, null, 2));
        } else {
          console.log(formatInspectTable(state, Boolean(data.contract_id)));
        }
        break;
      }
      case 'release': {
        engine = new FerryCatEngine();
        output = engine.releaseContract(ReleaseContractSchema.parse(data));
        console.log(JSON.stringify(output, null, 2));
        break;
      }
      case 'extend': {
        engine = new FerryCatEngine();
        output = engine.extendTtl(ExtendTtlSchema.parse(data));
        console.log(JSON.stringify(output, null, 2));
        break;
      }
      case 'fail': {
        engine = new FerryCatEngine();
        output = engine.failContract(FailContractSchema.parse(data));
        console.log(JSON.stringify(output, null, 2));
        break;
      }
      case 'worker': {
        const validated = WorkerCommandSchema.parse(data);
        const resolvedAgent = resolveWorkerIdentity(validated.agent_id);

        if (validated.exec && validated.exec_file) {
          throw new Error('Cannot specify both --exec and --exec-file; please choose one.');
        }

        if (validated.exec) {
          console.error(
            '[FerryCat Security Notice] --exec executes commands via system shell with shell interpolation. For safer execution, prefer --exec-file <script>.'
          );
        }

        if (validated.exec_file) {
          const resolvedScript = path.resolve(expandTilde(validated.exec_file));
          if (!fs.existsSync(resolvedScript)) {
            throw new Error(
              `Worker --exec-file script does not exist: "${validated.exec_file}" (resolved: "${resolvedScript}").`
            );
          }
        }

        const hasExec = Boolean(validated.exec || validated.exec_file);

        // Normalize explicit --mode with backward-compatible --once / --exec flags
        let effectiveOnce = Boolean(validated.once);
        if (validated.mode === 'watch') {
          if (hasExec) {
            throw new Error(
              'Worker --mode=watch cannot be combined with --exec or --exec-file (use --mode=exec instead).'
            );
          }
          if (validated.once) {
            throw new Error(
              'Worker --mode=watch is for persistent monitoring and cannot be combined with --once (use --mode=claim instead).'
            );
          }
          effectiveOnce = false;
        } else if (validated.mode === 'claim') {
          if (hasExec) {
            throw new Error(
              'Worker --mode=claim cannot be combined with --exec or --exec-file (use --mode=exec instead).'
            );
          }
          effectiveOnce = true;
        } else if (validated.mode === 'exec') {
          if (!hasExec) {
            throw new Error(
              'Worker --mode=exec requires either --exec <cmd> or --exec-file <script>.'
            );
          }
        }

        const execSpec: ExecSpec = {
          execCmd: validated.exec,
          execFile: validated.exec_file,
          passEnv: validated.pass_env,
          delivery: validated.delivery,
          isolation: validated.isolation,
        };

        engine = new FerryCatEngine();

        if (effectiveOnce) {
          const pollRes = await engine.pollNextTask({ agent_id: resolvedAgent });
          if (!pollRes.has_task || !pollRes.contract) {
            // Preserve engine's specific poll status/message/stale_error (fixes G8)
            output = {
              has_task: false,
              agent_id: resolvedAgent,
              ...(pollRes.status ? { status: pollRes.status } : {}),
              ...(pollRes.stale_error ? { stale_error: pollRes.stale_error } : {}),
              ...(pollRes.remediation ? { remediation: pollRes.remediation } : {}),
              message: pollRes.message ?? `No pending contracts for agent "${resolvedAgent}".`,
            };
            console.log(JSON.stringify(output, null, 2));
          } else if (hasExec) {
            const execRes = await executeTaskAndFulfill(
              engine,
              pollRes.contract as unknown as ContractPayload,
              execSpec
            );
            output = {
              has_task: true,
              agent_id: resolvedAgent,
              contract_id: pollRes.contract.contract_id,
              execution: execRes,
            };
            console.log(JSON.stringify(output, null, 2));
          } else {
            output = {
              ...pollRes,
              mode: 'CLAIM_ONLY',
              notice:
                'Task claimed. Provide --exec <cmd> / --exec-file <script> to automatically execute and fulfill, or invoke fulfill subcommand.',
            };
            console.log(JSON.stringify(output, null, 2));
          }
        } else {
          await runWorkerLoop(
            engine,
            resolvedAgent,
            validated.interval_ms ?? 1000,
            execSpec
          );
        }
        break;
      }
      case 'daemon': {
        const configPath = data.config as string | undefined;
        const targetAgent = data.target_agent as string | undefined ?? data.agent_id as string | undefined;
        const once = Boolean(data.once);
        const wantStatus = Boolean(data.status);
        const leaseTtl = data.lease_ttl_sec ? Number(data.lease_ttl_sec) : undefined;
        const intervalMs = data.interval_ms ? Number(data.interval_ms) : undefined;
        const notify = data.notify !== false;

        const daemon = new FerryCatDaemon({
          configPath,
          targetAgent,
          leaseTtlSec: leaseTtl,
          pollIntervalMs: intervalMs,
          notify,
        });

        if (wantStatus) {
          // R7: read-only inspection of lease ownership + write-ahead journal health.
          const status = daemon.getStatus();
          daemon.engine.close();
          console.log(JSON.stringify({ ok: true, daemon_status: status }, null, 2));
        } else if (once) {
          const res = await daemon.pollAndDispatchOnce();
          const status = daemon.getStatus();
          daemon.releaseLease();
          daemon.engine.close();
          output = { ok: true, daemon_once: res, journal_degraded: status.journal_degraded };
          console.log(JSON.stringify(output, null, 2));
        } else {
          await daemon.start();
          // Keep active process alive until signal
          await new Promise(() => {});
        }
        break;
      }
      case 'init': {
        const serverName = data.server_name as string | undefined;
        if (serverName !== undefined && !/^[A-Za-z0-9_.-]{1,64}$/.test(serverName)) {
          throw new Error(`Invalid --server-name "${serverName}": use 1-64 chars of [A-Za-z0-9_.-].`);
        }
        const initResult = await runInit({
          clients: data.clients as string[] | undefined,
          agent: data.agent_id as string | undefined,
          role: data.role as 'full' | 'requester' | 'worker' | undefined,
          serverName,
          configPath: data.config_path as string | undefined,
          local: Boolean(data.local),
          yes: Boolean(data.yes),
          dryRun: Boolean(data.dry_run),
          force: Boolean(data.force),
          list: Boolean(data.list),
          json: parsed.format === 'json',
          interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        });
        if (parsed.format === 'json') {
          console.log(JSON.stringify(initResult, null, 2));
        }
        if (!initResult.ok) {
          process.exitCode = 1;
        }
        break;
      }
      case 'demo': {
        const demoResult = await runDemo({
          proposal: Boolean(data.proposal),
          json: parsed.format === 'json',
          keep: Boolean(data.keep),
          color: data.color as boolean | undefined,
        });
        if (parsed.format === 'json') {
          console.log(JSON.stringify(demoResult, null, 2));
        }
        if (!demoResult.ok) {
          process.exitCode = 1;
        }
        break;
      }
      default:
        throw new Error(
          `Unknown subcommand "${command}". Supported commands: dispatch, poll, verify, fulfill, apply, release, extend, fail, inspect, prune, worker, daemon, demo, init. Run "ferrycat-cli --help" for usage.`
        );
    }
  } catch (err) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          error: formatCliError(err, command),
          remediation: classifyThrownErrorRemediation(err),
        },
        null,
        2
      )
    );
    process.exitCode = 1;
  } finally {
    engine?.close();
  }
}

main().catch((err) => {
  console.error('Fatal CLI Error:', err);
  process.exitCode = 1;
});
