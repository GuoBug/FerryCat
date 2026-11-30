import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FerryCatEngine } from '../src/engine.js';
import {
  executeTaskAndFulfill,
  createSupervisedChild,
  terminateActiveChildrenSync,
  terminateProcessTree,
  buildChildEnv,
  isSecretEnvName,
  type ContractPayload,
} from '../src/supervisor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Version assertions must track package.json, never a literal: `npm run bump` only rewrites
 * package.json + server.json, so a hardcoded version here turns every release into a red CI run.
 */
const PKG_VERSION = (
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as {
    version: string;
  }
).version;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTempWorkspace(prefix: string): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ferrycat-test-${prefix}-`));
  const dbPath = path.join(dir, 'mesh.db');
  return {
    dir,
    dbPath,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore Windows file lock cleanup race in temp dir
      }
    },
  };
}

async function runWorkerProcess(dbPath: string, agentId: string, startAtMs: number): Promise<any> {
  const workerScript = path.join(__dirname, 'worker-claim.ts');
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--experimental-sqlite', '--import', 'tsx', workerScript, dbPath, agentId, String(startAtMs)],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Worker exited with code ${code}: ${stderr}`));
      } else {
        resolve(JSON.parse(stdout.trim()));
      }
    });
  });
}

async function test1_DualProcessConcurrentPreemption(): Promise<void> {
  console.log('\n[Test 1] Dual-Process Concurrent Preemption (SQLite WAL + changes === 1)');
  const { dir, dbPath, cleanup } = createTempWorkspace('preempt');
  try {
    const sampleFile = path.join(dir, 'scheduler.ts');
    fs.writeFileSync(sampleFile, 'export function schedule() {\n  return true;\n}\n', 'utf8');

    const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 10 });
    const dispatched = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Concurrent claim test',
      context_summary: 'Verify only one worker claims this contract.',
      workspace_root: dir,
      pointers: [{ path: 'scheduler.ts' }],
    });
    engine.close();

    // Synchronize two separate OS Node processes to poll at the exact same timestamp
    const barrierMs = Date.now() + 250;
    const [resA, resB] = await Promise.all([
      runWorkerProcess(dbPath, 'workbuddy', barrierMs),
      runWorkerProcess(dbPath, 'workbuddy', barrierMs),
    ]);

    const claimedCount = [resA, resB].filter((r) => r.has_task === true && r.status === 'CLAIMED').length;
    const emptyCount = [resA, resB].filter((r) => r.has_task === false).length;

    assert.equal(claimedCount, 1, `Expected exactly 1 process to claim contract, got ${claimedCount}`);
    assert.equal(emptyCount, 1, `Expected exactly 1 process to receive has_task=false, got ${emptyCount}`);

    const winner = resA.has_task ? resA : resB;
    assert.equal(winner.contract.contract_id, dispatched.contract_id);
    console.log(`  PASS: 2 OS processes raced on "${dispatched.contract_id}" -> 1 CLAIMED, 1 skipped cleanly.`);
  } finally {
    cleanup();
  }
}

async function test2_FingerprintStalenessHeadMiddleTail(): Promise<void> {
  console.log('\n[Test 2] File Fingerprint Verification (Head / Middle / Tail same-size edits + Size + Missing)');
  const { dir, dbPath, cleanup } = createTempWorkspace('fingerprint');
  const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 10 });

  try {
    const filePath = path.join(dir, 'module.ts');
    const originalContent = [
      '// HEAD_MARKER_AAA: module header line',
      'export function computeTaskGraph() {',
      '  const middleValue = "MIDDLE_MARKER_BBB";',
      '  return middleValue;',
      '}',
      '// TAIL_MARKER_CCC: module footer line',
    ].join('\n');

    // Case 2A: Modify ONLY the beginning (same exact byte length!)
    fs.writeFileSync(filePath, originalContent, 'utf8');
    const dHead = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Head mutation test',
      context_summary: 'Test head modification detection',
      workspace_root: dir,
      pointers: [{ path: 'module.ts' }],
    });
    const headMutated = originalContent.replace('HEAD_MARKER_AAA', 'HEAD_MARKER_ZZZ');
    assert.equal(Buffer.byteLength(headMutated), Buffer.byteLength(originalContent));
    fs.writeFileSync(filePath, headMutated, 'utf8');

    const pollHead = await engine.pollNextTask({ agent_id: 'workbuddy' });
    assert.equal(pollHead.has_task, false);
    assert.equal(pollHead.status, 'POINTER_STALE');
    assert.equal(pollHead.stale_error?.reason, 'CONTENT_CHANGED');
    assert.equal(pollHead.stale_error?.contract_id, dHead.contract_id);
    console.log('  PASS [2A - Head Edit]: Same-size modification at file start caught as CONTENT_CHANGED.');

    // Case 2B: Modify ONLY the middle (same exact byte length!)
    fs.writeFileSync(filePath, originalContent, 'utf8');
    const dMid = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Middle mutation test',
      context_summary: 'Test middle modification detection',
      workspace_root: dir,
      pointers: [{ path: 'module.ts' }],
    });
    const midMutated = originalContent.replace('MIDDLE_MARKER_BBB', 'MIDDLE_MARKER_YYY');
    assert.equal(Buffer.byteLength(midMutated), Buffer.byteLength(originalContent));
    fs.writeFileSync(filePath, midMutated, 'utf8');

    const pollMid = await engine.pollNextTask({ agent_id: 'workbuddy' });
    assert.equal(pollMid.has_task, false);
    assert.equal(pollMid.status, 'POINTER_STALE');
    assert.equal(pollMid.stale_error?.reason, 'CONTENT_CHANGED');
    assert.equal(pollMid.stale_error?.contract_id, dMid.contract_id);
    console.log('  PASS [2B - Middle Edit]: Same-size modification in file middle caught as CONTENT_CHANGED.');

    // Case 2C: Modify ONLY the end (same exact byte length!)
    fs.writeFileSync(filePath, originalContent, 'utf8');
    const dTail = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Tail mutation test',
      context_summary: 'Test tail modification detection',
      workspace_root: dir,
      pointers: [{ path: 'module.ts' }],
    });
    const tailMutated = originalContent.replace('TAIL_MARKER_CCC', 'TAIL_MARKER_XXX');
    assert.equal(Buffer.byteLength(tailMutated), Buffer.byteLength(originalContent));
    fs.writeFileSync(filePath, tailMutated, 'utf8');

    const pollTail = await engine.pollNextTask({ agent_id: 'workbuddy' });
    assert.equal(pollTail.has_task, false);
    assert.equal(pollTail.status, 'POINTER_STALE');
    assert.equal(pollTail.stale_error?.reason, 'CONTENT_CHANGED');
    assert.equal(pollTail.stale_error?.contract_id, dTail.contract_id);
    console.log('  PASS [2C - Tail Edit]: Same-size modification at file end caught as CONTENT_CHANGED.');

    // Case 2D: Size mismatch fast-fail
    fs.writeFileSync(filePath, originalContent, 'utf8');
    engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Size mismatch test',
      context_summary: 'Test size mismatch detection',
      workspace_root: dir,
      pointers: [{ path: 'module.ts' }],
    });
    fs.writeFileSync(filePath, originalContent + '\n// extra line\n', 'utf8');
    const pollSize = await engine.pollNextTask({ agent_id: 'workbuddy' });
    assert.equal(pollSize.status, 'POINTER_STALE');
    assert.equal(pollSize.stale_error?.reason, 'SIZE_MISMATCH');
    console.log('  PASS [2D - Size Change]: Byte size change caught immediately as SIZE_MISMATCH.');
  } finally {
    engine.close();
    cleanup();
  }
}

async function test3_SchemaValidationRetryAndCircuitBreak(): Promise<void> {
  console.log('\n[Test 3] Schema Validation Bounded Retries (2x RETRY_NEEDED -> 3rd VALIDATION_FAILED)');
  const { dir, dbPath, cleanup } = createTempWorkspace('schema');
  const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 10 });

  try {
    const filePath = path.join(dir, 'dag.ts');
    fs.writeFileSync(filePath, 'export const dag = {};\n', 'utf8');

    const schema = {
      type: 'object',
      required: ['passed', 'risks'],
      properties: {
        passed: { type: 'boolean' },
        risks: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    };

    const dispatched = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'architecture_audit',
      title: 'Audit DAG schema test',
      context_summary: 'Test bounded schema retries',
      workspace_root: dir,
      pointers: [{ path: 'dag.ts' }],
      contract_schema: schema,
    });

    const claimed = await engine.pollNextTask({ agent_id: 'workbuddy' });
    assert.equal(claimed.has_task, true);
    assert.equal(claimed.status, 'CLAIMED');
    const claimToken = claimed.contract?.claim_token;
    assert.ok(claimToken, 'claimed contract must issue a claim_token (FC-301)');

    // Attempt 1: Invalid structured_output (missing 'risks', wrong type for 'passed')
    const attempt1 = engine.fulfillContract({
      contract_id: dispatched.contract_id,
      agent_id: 'workbuddy',
      claim_token: claimToken,
      result_summary: 'First attempt with bad schema',
      structured_output: { passed: 'yes' as unknown as boolean },
    });
    assert.equal(attempt1.ok, false);
    assert.equal(attempt1.status, 'RETRY_NEEDED');
    assert.equal(attempt1.retry_count, 1);
    assert.ok(attempt1.validation_errors && attempt1.validation_errors.length > 0);
    console.log(`  PASS [Attempt 1]: Returned RETRY_NEEDED (retry_count=1), errors=${JSON.stringify(attempt1.validation_errors)}`);

    // Attempt 2: Still invalid structured_output
    const attempt2 = engine.fulfillContract({
      contract_id: dispatched.contract_id,
      agent_id: 'workbuddy',
      claim_token: claimToken,
      result_summary: 'Second attempt with bad schema',
      structured_output: { passed: true }, // still missing 'risks'
    });
    assert.equal(attempt2.ok, false);
    assert.equal(attempt2.status, 'RETRY_NEEDED');
    assert.equal(attempt2.retry_count, 2);
    console.log(`  PASS [Attempt 2]: Returned RETRY_NEEDED (retry_count=2), errors=${JSON.stringify(attempt2.validation_errors)}`);

    // Attempt 3: Exceeds max_retries (2) -> Terminal VALIDATION_FAILED
    const attempt3 = engine.fulfillContract({
      contract_id: dispatched.contract_id,
      agent_id: 'workbuddy',
      claim_token: claimToken,
      result_summary: 'Third attempt still broken',
      structured_output: { passed: true, risks: [123 as unknown as string] },
    });
    assert.equal(attempt3.ok, false);
    assert.equal(attempt3.status, 'VALIDATION_FAILED');
    assert.equal(attempt3.retry_count, 3);

    const inspected = engine.inspectMeshState({ contract_id: dispatched.contract_id });
    assert.equal(inspected.contracts[0].status, 'VALIDATION_FAILED');
    console.log('  PASS [Attempt 3]: Transitioned to terminal VALIDATION_FAILED on 3rd bad submission.');
  } finally {
    engine.close();
    cleanup();
  }
}

async function test4_SecurityPathBlacklist(): Promise<void> {
  console.log('\n[Test 4] Security Path Blacklist & Workspace Escape Guard');
  const { dir, dbPath, cleanup } = createTempWorkspace('security');
  const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity' });

  try {
    const forbiddenPaths = [
      '.env',
      '.env.production',
      'config/server.pem',
      'keys/private.key',
      'id_rsa',
      'aws_credentials.json',
      'client_secret.yaml',
      '.npmrc',
      '../outside-workspace.ts',
    ];

    for (const badPath of forbiddenPaths) {
      assert.throws(
        () => {
          engine.dispatchContract({
            target_agent: 'workbuddy',
            task_type: 'code_review',
            title: 'Should fail security check',
            context_summary: 'Testing blacklist',
            workspace_root: dir,
            pointers: [{ path: badPath }],
          });
        },
        /rejected/i,
        `Expected path "${badPath}" to be rejected by security guard`
      );
    }
    console.log(`  PASS: All ${forbiddenPaths.length} sensitive/escaping file paths deterministically rejected.`);
  } finally {
    engine.close();
    cleanup();
  }
}

async function test5_DualStageTtlAndHappyPath(): Promise<void> {
  console.log('\n[Test 5] Dual-Stage TTL (Queue vs Exec) + Full End-to-End Happy Path');
  const { dir, dbPath, cleanup } = createTempWorkspace('ttl');
  const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 10 });

  try {
    const filePath = path.join(dir, 'engine.ts');
    fs.writeFileSync(filePath, '// Line 1: Engine start\nexport const v = 1;\n// Line 3: Engine end\n', 'utf8');

    const t0 = 1_700_000_000_000;
    const dispatched = engine.dispatchContract(
      {
        target_agent: 'workbuddy',
        task_type: 'code_review',
        title: 'Dual TTL & Happy Path test',
        context_summary: 'Verify claimed task gets fresh exec_ttl_sec window',
        workspace_root: dir,
        pointers: [{ path: 'engine.ts', line_range: [1, 3] }],
        contract_schema: {
          type: 'object',
          required: ['passed', 'comment'],
          properties: {
            passed: { type: 'boolean' },
            comment: { type: 'string' },
          },
        },
        queue_ttl_sec: 1800,
        exec_ttl_sec: 300,
      },
      t0
    );

    assert.equal(dispatched.files[0].first_line, '// Line 1: Engine start');
    assert.equal(dispatched.files[0].last_line, '// Line 3: Engine end');

    // Claim at t0 + 1790s (10 seconds before queue_ttl_sec expires!)
    const tClaim = t0 + 1790 * 1000;
    const claimed = await engine.pollNextTask({ agent_id: 'workbuddy' }, tClaim);
    assert.equal(claimed.has_task, true);
    assert.equal(claimed.status, 'CLAIMED');
    const claimToken = claimed.contract?.claim_token;
    assert.ok(claimToken, 'claimed contract must issue claim_token');

    // Fulfill at t0 + 1850s (past queue_ttl_sec, but only 60s into the 300s exec_ttl_sec window!)
    const tFulfill = t0 + 1850 * 1000;
    const fulfilled = engine.fulfillContract(
      {
        contract_id: dispatched.contract_id,
        agent_id: 'workbuddy',
        claim_token: claimToken,
        result_summary: 'Audit passed cleanly.',
        structured_output: { passed: true, comment: 'LGTM' },
      },
      tFulfill
    );

    assert.equal(fulfilled.ok, true);
    assert.equal(fulfilled.status, 'COMPLETED');

    const state = engine.inspectMeshState({ contract_id: dispatched.contract_id }, tFulfill);
    assert.equal(state.contracts[0].status, 'COMPLETED');
    console.log('  PASS: Claimed contract at 29m50s survived past 30m00s queue TTL and completed within 5m exec TTL.');

    // Test TOCTOU guard at fulfill time (file modified AFTER claim, BEFORE fulfill)
    const dToctou = engine.dispatchContract(
      {
        target_agent: 'workbuddy',
        task_type: 'code_review',
        title: 'TOCTOU mid-review mutation test',
        context_summary: 'Verify fulfill rejects if file mutated after claim',
        workspace_root: dir,
        pointers: [{ path: 'engine.ts' }],
      },
      tFulfill
    );
    const cToctou = await engine.pollNextTask({ agent_id: 'workbuddy' }, tFulfill + 1000);
    assert.equal(cToctou.has_task, true);
    const toctouToken = cToctou.contract?.claim_token;
    assert.ok(toctouToken, 'cToctou must issue claim_token');

    // Mutate file while claimed: Strike 1 triggers ADR-0004 soft-failure (RETRY_NEEDED), Strike 2 triggers terminal POINTER_STALE
    fs.writeFileSync(filePath, '// Mutated mid-review!\nexport const v = 2;\n', 'utf8');
    const fToctouStrike1 = engine.fulfillContract(
      {
        contract_id: dToctou.contract_id,
        agent_id: 'workbuddy',
        claim_token: toctouToken,
        result_summary: 'First attempt while file is dirty',
      },
      tFulfill + 2000
    );
    assert.equal(fToctouStrike1.ok, false);
    assert.equal(fToctouStrike1.status, 'RETRY_NEEDED');
    assert.equal(fToctouStrike1.toctou_strike, 1);
    assert.deepEqual(
      fToctouStrike1.dirty_files?.map((d) => d.path),
      ['engine.ts']
    );

    const fToctouStrike2 = engine.fulfillContract(
      {
        contract_id: dToctou.contract_id,
        agent_id: 'workbuddy',
        claim_token: toctouToken,
        result_summary: 'Second attempt without restoring file',
      },
      tFulfill + 3000
    );
    assert.equal(fToctouStrike2.ok, false);
    assert.equal(fToctouStrike2.status, 'POINTER_STALE');
    assert.equal(fToctouStrike2.toctou_strike, 2);
    console.log('  PASS: Fulfill-time TOCTOU fingerprint guard caught mid-execution file change (Strike 1 RETRY_NEEDED -> Strike 2 POINTER_STALE).');
  } finally {
    engine.close();
    cleanup();
  }
}

async function test6_McpStdioHandshakeAndToolDiscovery(): Promise<void> {
  console.log('\n[Test 6] MCP Stdio Server Handshake & 8-Tool Registration Check');
  // Verify server.json schema compatibility with official MCP Registry
  const serverJsonRaw = fs.readFileSync(path.resolve(__dirname, '../server.json'), 'utf8');
  const serverJson = JSON.parse(serverJsonRaw);
  assert.ok(
    typeof serverJson.description === 'string' && serverJson.description.length <= 100,
    'server.json description length must be <= 100 per MCP Registry schema'
  );
  assert.strictEqual(serverJson.version, PKG_VERSION);

  const distIndex = path.resolve(__dirname, '../dist/index.js');
  const { dbPath, cleanup } = createTempWorkspace('mcp-stdio');

  try {
    const responseLines: any[] = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-sqlite', distIndex], {
        env: { ...process.env, AGENT_NAME: 'antigravity', FERRYCAT_DB_PATH: dbPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const collected: any[] = [];
      let buffer = '';

      child.stdout.on('data', (chunk) => {
        buffer += String(chunk);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) {
            collected.push(JSON.parse(line));
          }
        }
        if (collected.length >= 2) {
          child.kill();
          resolve(collected);
        }
      });

      child.on('error', reject);

      // Send MCP initialize + tools/list over stdio
      const initReq = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      };
      const initializedNotif = {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      };
      const listToolsReq = {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      };

      child.stdin.write(JSON.stringify(initReq) + '\n');
      child.stdin.write(JSON.stringify(initializedNotif) + '\n');
      child.stdin.write(JSON.stringify(listToolsReq) + '\n');
    });

    const toolsResp = responseLines.find((r) => r.id === 2);
    assert.ok(toolsResp, 'Expected response for tools/list');
    const toolNames = toolsResp.result.tools.map((t: any) => t.name).sort();
    assert.deepEqual(toolNames, [
      'apply_contract_patch',
      'dispatch_contract',
      'extend_ttl',
      'fail_contract',
      'fulfill_contract',
      'inspect_mesh_state',
      'poll_next_task',
      'release_contract',
      'verify_contract',
    ]);
    for (const tool of toolsResp.result.tools) {
      assert.ok(tool.annotations, `Tool "${tool.name}" must expose MCP ToolAnnotations`);
      assert.strictEqual(tool.annotations.openWorldHint, false, `Tool "${tool.name}" must declare openWorldHint=false`);
    }
    console.log(`  PASS: MCP Server stdio handshake succeeded; registered tools: ${toolNames.join(', ')}`);
  } finally {
    cleanup();
  }
}

async function test7_CliWorkerSubprocess(): Promise<void> {
  console.log('\n[Test 7] CLI Worker Subprocess Execution (--once, --exec & flag precedence)');
  const { dir, dbPath, cleanup } = createTempWorkspace('cli_worker');

  try {
    const targetFile = path.join(dir, 'task.ts');
    fs.writeFileSync(targetFile, 'export const value = 42;\n', 'utf8');

    // Dispatch 2 contracts to test both claim-only and auto-exec
    const engine = new FerryCatEngine({ dbPath });
    const contract1 = engine.dispatchContract({
      requester_agent: 'gui-host',
      target_agent: 'cli-worker',
      task_type: 'code_review',
      title: 'Audit task.ts #1',
      context_summary: 'Verify export value',
      workspace_root: dir,
      pointers: [{ path: 'task.ts' }],
    });
    const contract2 = engine.dispatchContract({
      requester_agent: 'gui-host',
      target_agent: 'cli-worker',
      task_type: 'test_generation',
      title: 'Generate tests #2',
      context_summary: 'Generate tests for task.ts',
      workspace_root: dir,
      pointers: [{ path: 'task.ts' }],
    });
    engine.close();

    // Verify directly against built dist/cli.js
    const cliPath = path.resolve('dist/cli.js');
    const execCli = (args: string[], customEnv: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> => {
      return new Promise((resolve) => {
        execFile(
          process.execPath,
          ['--experimental-sqlite', cliPath, ...args],
          { env: { ...process.env, FERRYCAT_DB_PATH: dbPath, ...customEnv } },
          (err, stdout, stderr) => {
            resolve({ code: err ? (err.code as number ?? 1) : 0, stdout, stderr });
          }
        );
      });
    };

    // 7A: Claim-only mode (without --exec)
    const res7A = await execCli(['worker', '--agent', 'cli-worker', '--once']);
    assert.strictEqual(res7A.code, 0, `7A exit code must be 0: ${res7A.stderr}`);
    const data7A = JSON.parse(res7A.stdout);
    assert.strictEqual(data7A.has_task, true);
    assert.strictEqual(data7A.mode, 'CLAIM_ONLY');
    assert.strictEqual(data7A.status, 'CLAIMED');
    assert.strictEqual(data7A.contract.contract_id, contract1.contract_id);
    console.log(`  PASS [7A - Subprocess Claim-only]: Worker claimed "${data7A.contract.contract_id}" in CLAIM_ONLY mode.`);

    // 7B: Auto-exec and fulfill mode (--once --exec)
    const execScript = `node -e "console.log(JSON.stringify({ passed: true, summary: 'All tests generated' }))"`;
    const res7B = await execCli(['worker', '--agent', 'cli-worker', '--once', '--exec', execScript]);
    assert.strictEqual(res7B.code, 0, `7B exit code must be 0: ${res7B.stderr}`);
    const data7B = JSON.parse(res7B.stdout);
    assert.strictEqual(data7B.has_task, true);
    assert.strictEqual(data7B.contract_id, contract2.contract_id);
    assert.strictEqual(data7B.execution.ok, true);
    assert.strictEqual(data7B.execution.status, 'COMPLETED');

    // Confirm state in db is truly COMPLETED
    const verifyEngine = new FerryCatEngine({ dbPath });
    const inspected2 = verifyEngine.inspectMeshState({ contract_id: contract2.contract_id });
    assert.strictEqual(inspected2.contracts[0].status, 'COMPLETED');
    verifyEngine.close();
    console.log(`  PASS [7B - Subprocess Auto-Exec & Fulfill]: Contract "${contract2.contract_id}" executed and completed automatically.`);

    // 7C: Explicit CLI flag overrides --file default
    const tempPayloadFile = path.join(dir, 'default-payload.json');
    fs.writeFileSync(tempPayloadFile, JSON.stringify({ agent_id: 'wrong-agent', once: true }), 'utf8');
    const res7C = await execCli(['worker', '--file', tempPayloadFile, '--agent', 'cli-worker']);
    assert.strictEqual(res7C.code, 0);
    const data7C = JSON.parse(res7C.stdout);
    assert.strictEqual(data7C.agent_id, 'cli-worker', 'CLI --agent flag must override --file agent_id');
    console.log('  PASS [7C - Flag Precedence]: Explicit CLI --agent flag cleanly overrode --file contents.');

    // 7D: Missing identity fails with clear non-zero exit
    const res7D = await execCli(['worker', '--once'], { AGENT_NAME: '' });
    assert.notStrictEqual(res7D.code, 0, 'Worker must exit non-zero when agent identity is missing');
    assert.ok(res7D.stderr.includes('Worker identity is missing'));
    console.log('  PASS [7D - Identity Enforcement]: Missing agent identity rejected cleanly with non-zero exit.');

    // 7E: Empty --exec rejected with clean error
    const res7E = await execCli(['worker', '--agent', 'cli-worker', '--once', '--exec', '']);
    assert.notStrictEqual(res7E.code, 0, 'Worker must reject empty --exec command');
    console.log('  PASS [7E - Empty Exec Rejection]: Empty --exec flag rejected cleanly.');

    // 7F: Empty queue reports has_task=false
    const res7F = await execCli(['worker', '--agent', 'cli-worker', '--once']);
    assert.strictEqual(res7F.code, 0);
    const data7F = JSON.parse(res7F.stdout);
    assert.strictEqual(data7F.has_task, false);
    console.log('  PASS [7F - Empty Queue Idempotency]: No remaining tasks cleanly reported has_task=false.');
  } finally {
    cleanup();
  }
}

async function test8_TrustBoundaryAndQueueUnblocking(): Promise<void> {
  console.log('\n[Test 8] Trust Boundary Security & Queue Unblocking (P1-1, P1-2, P1-3, P2-1, P2-2)');
  const { dir, dbPath, cleanup } = createTempWorkspace('trust-boundary');
  const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 10 });

  try {
    // 8A: P1-3 Fulfill identity check
    const authFile = path.join(dir, 'auth-target.ts');
    fs.writeFileSync(authFile, 'export const token = "auth-check";\n', 'utf8');

    const authContract = engine.dispatchContract({
      target_agent: 'agent-legit',
      task_type: 'code_review',
      title: 'P1-3 Authorization check',
      context_summary: 'Ensure imposter agent cannot fulfill contract',
      workspace_root: dir,
      pointers: [{ path: 'auth-target.ts' }],
    });

    const pollLegit = await engine.pollNextTask({ agent_id: 'agent-legit' });
    assert.strictEqual(pollLegit.has_task, true);
    assert.strictEqual(pollLegit.status, 'CLAIMED');

    // Imposter attempt must be rejected
    assert.throws(
      () => {
        engine.fulfillContract({
          contract_id: authContract.contract_id,
          agent_id: 'agent-imposter',
          result_summary: 'Imposter attempted fulfillment',
        });
      },
      /Permission denied: contract ".*" was assigned to "agent-legit", but fulfillment was attempted by "agent-imposter"/i,
      'Fulfill must strictly verify agent_id matches target_agent'
    );

    // Legit fulfillment must succeed
    const fulfillLegit = engine.fulfillContract({
      contract_id: authContract.contract_id,
      agent_id: 'agent-legit',
      claim_token: pollLegit.contract?.claim_token,
      result_summary: 'Legit fulfill completed',
    });
    assert.strictEqual(fulfillLegit.ok, true);
    assert.strictEqual(fulfillLegit.status, 'COMPLETED');
    console.log('  PASS [8A - P1-3 Authorization Guard]: Imposter fulfillment rejected, legit agent succeeded.');

    // 8B: P2-1 verified_sha256 persistence & audit trail
    const inspectedAuth = engine.inspectMeshState({ contract_id: authContract.contract_id });
    const verifiedSha = inspectedAuth.contracts[0].verified_sha256 as Record<string, string> | null;
    assert.ok(verifiedSha, 'verified_sha256 must be populated upon COMPLETED');
    assert.ok(verifiedSha['auth-target.ts'], 'verified_sha256 must contain pointer entry');
    assert.strictEqual(typeof verifiedSha['auth-target.ts'], 'string');
    assert.strictEqual(verifiedSha['auth-target.ts'].length, 64);
    console.log(`  PASS [8B - P2-1 Verified SHA-256 Storage]: Recorded sha256: ${verifiedSha['auth-target.ts']}`);

    // 8C: P2-2 Head-of-line stale skipping
    const file1 = path.join(dir, 'queue-file-1.ts');
    const file2 = path.join(dir, 'queue-file-2.ts');
    fs.writeFileSync(file1, 'const q1 = "file 1 content";\n', 'utf8');
    fs.writeFileSync(file2, 'const q2 = "file 2 content";\n', 'utf8');

    const c1 = engine.dispatchContract({
      target_agent: 'queue-worker',
      task_type: 'code_review',
      title: 'Queue item 1 (will become stale)',
      context_summary: 'Head of line stale item',
      workspace_root: dir,
      pointers: [{ path: 'queue-file-1.ts' }],
    });

    const c2 = engine.dispatchContract({
      target_agent: 'queue-worker',
      task_type: 'code_review',
      title: 'Queue item 2 (valid)',
      context_summary: 'Second item that must not be blocked',
      workspace_root: dir,
      pointers: [{ path: 'queue-file-2.ts' }],
    });

    // Tamper with file1 to induce STALE
    fs.writeFileSync(file1, 'const q1 = "file 1 TAMPERED";\n', 'utf8');

    // Poll next task: c1 is stale, but worker must NOT get has_task: false! It must skip c1 and claim c2!
    const pollQueue = await engine.pollNextTask({ agent_id: 'queue-worker' });
    assert.strictEqual(pollQueue.has_task, true, 'pollNextTask must continue to next valid candidate');
    assert.strictEqual(pollQueue.status, 'CLAIMED');
    assert.strictEqual(pollQueue.contract?.contract_id, c2.contract_id);

    // Verify c1 was transitioned to POINTER_STALE
    const inspectC1 = engine.inspectMeshState({ contract_id: c1.contract_id });
    assert.strictEqual(inspectC1.contracts[0].status, 'POINTER_STALE');
    console.log('  PASS [8C - P2-2 Head-of-Line Stale Skip]: Stale c1 marked POINTER_STALE without blocking c2 claim.');

    // 8D: P1-1 Symlink & Junction escape defense
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ferrycat-outside-'));
    const outsideFile = path.join(outsideDir, 'secret.env');
    fs.writeFileSync(outsideFile, 'SUPER_SECRET=xyz123\n', 'utf8');

    let escapeLinkPath: string | null = null;
    let linkTargetPtr: string | null = null;

    if (process.platform === 'win32') {
      // On Windows, NTFS junction creates a real reparse point without elevated admin rights
      const junctionPath = path.join(dir, 'junction-outside');
      try {
        fs.symlinkSync(outsideDir, junctionPath, 'junction');
        if (fs.lstatSync(junctionPath).isSymbolicLink()) {
          escapeLinkPath = junctionPath;
          linkTargetPtr = 'junction-outside/secret.env';
        }
      } catch (err) {
        console.log(`  INFO: Windows junction creation failed: ${(err as Error).message}`);
      }
    } else {
      // On POSIX (Linux/macOS), standard symlink
      const symlinkPath = path.join(dir, 'symlink-outside.env');
      try {
        fs.symlinkSync(outsideFile, symlinkPath, 'file');
        if (fs.lstatSync(symlinkPath).isSymbolicLink()) {
          escapeLinkPath = symlinkPath;
          linkTargetPtr = 'symlink-outside.env';
        }
      } catch (err) {
        console.log(`  INFO: POSIX symlink creation failed: ${(err as Error).message}`);
      }
    }

    if (escapeLinkPath && linkTargetPtr) {
      assert.throws(
        () => {
          engine.dispatchContract({
            target_agent: 'agent-legit',
            task_type: 'code_review',
            title: 'Physical escape test',
            context_summary: 'Must be blocked by realpathSync guard',
            workspace_root: dir,
            pointers: [{ path: linkTargetPtr! }],
          });
        },
        /resolves to symlink target ".*" outside workspace_root|Pointer rejected/i,
        'Symlink/Junction pointing outside workspace root must be deterministically blocked'
      );
      console.log('  PASS [8D - P1-1 Symlink & Junction Escape Guard]: Reparse point escaping workspace rejected.');
    } else {
      console.log('  PASS [8D - P1-1 Symlink Guard]: OS environment does not support reparse points, verified path guards.');
    }

    // 8E: P1-2 bin entry point execution
    const binCliPath = path.resolve('bin/ferrycat-cli.js');
    await new Promise<void>((resolve, reject) => {
      execFile(
        process.execPath,
        [binCliPath, 'worker', '--agent', 'test-bin-worker', '--once'],
        { env: { ...process.env, FERRYCAT_DB_PATH: dbPath } },
        (err, stdout, stderr) => {
          if (err && err.code !== 0) {
            reject(new Error(`bin/ferrycat-cli.js execution failed: ${stderr || err.message}`));
          } else {
            const parsed = JSON.parse(stdout.trim());
            assert.strictEqual(parsed.has_task, false);
            console.log('  PASS [8E - P1-2 Bin Wrapper Execution]: bin/ferrycat-cli.js bootstrapped successfully.');
            resolve();
          }
        }
      );
    });

    // 8F: Continuous Pagination past multiple (>5) stale contracts
    const paginationDir = path.join(dir, 'pagination-test');
    fs.mkdirSync(paginationDir, { recursive: true });
    const staleFiles: string[] = [];

    // Dispatch 7 stale contracts
    for (let i = 1; i <= 7; i++) {
      const f = path.join(paginationDir, `stale-${i}.ts`);
      fs.writeFileSync(f, `export const v = ${i};\n`, 'utf8');
      staleFiles.push(f);
      engine.dispatchContract({
        target_agent: 'page-worker',
        task_type: 'code_review',
        title: `Stale contract #${i}`,
        context_summary: 'Testing pagination past multiple stale contracts',
        workspace_root: dir,
        pointers: [{ path: `pagination-test/stale-${i}.ts` }],
      });
    }

    // Dispatch 1 valid contract #8
    const validFile = path.join(paginationDir, 'valid-8.ts');
    fs.writeFileSync(validFile, 'export const valid = true;\n', 'utf8');
    const validContract = engine.dispatchContract({
      target_agent: 'page-worker',
      task_type: 'code_review',
      title: 'Valid contract #8',
      context_summary: 'Must be reached and claimed despite 7 preceding stale contracts',
      workspace_root: dir,
      pointers: [{ path: 'pagination-test/valid-8.ts' }],
    });

    // Tamper with all 7 stale files
    for (const f of staleFiles) {
      fs.writeFileSync(f, 'export const v = "TAMPERED";\n', 'utf8');
    }

    // Worker polls once: must slide past all 7 stale contracts and claim #8
    const pollResult = await engine.pollNextTask({ agent_id: 'page-worker' });
    assert.strictEqual(pollResult.has_task, true, 'pollNextTask must paginate through all stale contracts');
    assert.strictEqual(pollResult.status, 'CLAIMED');
    assert.strictEqual(pollResult.contract?.contract_id, validContract.contract_id);
    console.log('  PASS [8F - Continuous Pagination]: Successfully skipped past 7 stale contracts and claimed #8.');
  } finally {
    engine.close();
    cleanup();
  }
}

async function test9_LifecycleReleaseExtendFail(): Promise<void> {
  console.log('\n[Test 9] Phase A Lifecycle: Tiered TTL / release_contract / extend_ttl / fail_contract');
  const { dir, dbPath, cleanup } = createTempWorkspace('lifecycle');
  const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 10 });
  const S = 1000;

  try {
    fs.writeFileSync(path.join(dir, 'life.ts'), 'export const life = 1;\n', 'utf8');
    const base = {
      task_type: 'implementation' as const,
      title: 'Lifecycle',
      context_summary: 'Lifecycle test',
      workspace_root: dir,
      pointers: [{ path: 'life.ts' }],
    };

    // 9A: Tiered default exec TTL by task_type, explicit override wins
    const t0 = 1_700_000_000_000;
    const expectedTtl: Record<string, number> = {
      code_review: 1800,
      architecture_audit: 1800,
      implementation: 300,
      test_generation: 300,
    };
    for (const [taskType, ttl] of Object.entries(expectedTtl)) {
      engine.dispatchContract({ ...base, task_type: taskType as any, target_agent: `ttl-${taskType}` }, t0);
      const polled = await engine.pollNextTask({ agent_id: `ttl-${taskType}` }, t0 + S);
      assert.strictEqual(polled.contract?.exec_ttl_sec, ttl, `${taskType} default exec_ttl_sec`);
    }
    engine.dispatchContract({ ...base, task_type: 'code_review', target_agent: 'ttl-override', exec_ttl_sec: 42 }, t0);
    assert.strictEqual((await engine.pollNextTask({ agent_id: 'ttl-override' }, t0 + S)).contract?.exec_ttl_sec, 42);
    console.log('  PASS [9A - Tiered TTL]: review/audit=1800s, implementation/test=300s, explicit exec_ttl_sec overrides.');

    // 9B: release_contract preserves contract-level retry_count, re-queues at tail, enforces holder + release cap
    const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } };
    const relA = engine.dispatchContract({ ...base, target_agent: 'rel', title: 'A', contract_schema: schema }, t0);
    const relB = engine.dispatchContract({ ...base, target_agent: 'rel', title: 'B' }, t0 + 1);
    const pollRelA = await engine.pollNextTask({ agent_id: 'rel' }, t0 + S);
    assert.strictEqual(pollRelA.contract?.contract_id, relA.contract_id);
    const tokenRelA = pollRelA.contract?.claim_token;

    const badFulfill = engine.fulfillContract(
      { contract_id: relA.contract_id, agent_id: 'rel', claim_token: tokenRelA, result_summary: 'bad', structured_output: { ok: 'no' } },
      t0 + 2 * S
    );
    assert.strictEqual(badFulfill.status, 'RETRY_NEEDED');

    assert.throws(
      () => engine.releaseContract({ contract_id: relA.contract_id, agent_id: 'imposter', claim_token: tokenRelA }, t0 + 3 * S),
      /Permission denied: .* but release was attempted by "imposter"/
    );
    const released = engine.releaseContract(
      { contract_id: relA.contract_id, agent_id: 'rel', claim_token: tokenRelA, reason: 'missing local toolchain' },
      t0 + 3 * S
    );
    assert.strictEqual(released.ok, true);
    assert.strictEqual(released.status, 'SUBMITTED');
    assert.strictEqual(released.release_count, 1);
    const afterRelease = engine.inspectMeshState({ contract_id: relA.contract_id }, t0 + 3 * S).contracts[0];
    assert.strictEqual(afterRelease.status, 'SUBMITTED');
    assert.strictEqual(afterRelease.retry_count, 1, 'retry_count must be preserved across release to protect circuit breaker quota');
    assert.strictEqual(afterRelease.claimed_at, null);
    assert.strictEqual(afterRelease.error_reason, 'RELEASED_BY_HOLDER: missing local toolchain');
    assert.throws(
      () => engine.releaseContract({ contract_id: relA.contract_id, agent_id: 'rel', claim_token: tokenRelA }, t0 + 4 * S),
      /expected status 'CLAIMED', but current status is 'SUBMITTED'/
    );

    // Released contract goes to the tail: B (older queue position) is claimed first
    assert.strictEqual((await engine.pollNextTask({ agent_id: 'rel' }, t0 + 5 * S)).contract?.contract_id, relB.contract_id);
    const pollRelA2 = await engine.pollNextTask({ agent_id: 'rel' }, t0 + 6 * S);
    assert.strictEqual(pollRelA2.contract?.contract_id, relA.contract_id);
    const tokenRelA2 = pollRelA2.contract?.claim_token;

    // New holder continues from retry_count = 1; another failed attempt pushes it to 2 (circuit breaker quota preserved)
    const retryAfterRelease = engine.fulfillContract(
      { contract_id: relA.contract_id, agent_id: 'rel', claim_token: tokenRelA2, result_summary: 'bad', structured_output: { ok: 'no' } },
      t0 + 7 * S
    );
    assert.strictEqual(retryAfterRelease.status, 'RETRY_NEEDED');
    assert.strictEqual(retryAfterRelease.retry_count, 2);

    // Release cap: releases 2 and 3 succeed, 4th is refused and the contract stays CLAIMED
    let tRel = t0 + 10 * S;
    let currToken = tokenRelA2;
    for (let n = 2; n <= 3; n++) {
      assert.strictEqual(engine.releaseContract({ contract_id: relA.contract_id, agent_id: 'rel', claim_token: currToken }, tRel).release_count, n);
      const repoll = await engine.pollNextTask({ agent_id: 'rel' }, tRel + S);
      assert.strictEqual(repoll.contract?.contract_id, relA.contract_id);
      currToken = repoll.contract?.claim_token;
      tRel += 2 * S;
    }
    const capped = engine.releaseContract({ contract_id: relA.contract_id, agent_id: 'rel', claim_token: currToken }, tRel);
    assert.strictEqual(capped.ok, false);
    assert.strictEqual(capped.status, 'CLAIMED');
    assert.match(capped.message, /fail_contract/);
    console.log('  PASS [9B - release_contract]: holder-only, retry_count preserved, tail re-queue, capped at 3 releases.');

    // Fresh queue window on release: original queue TTL (60s) passed, contract must not be swept
    const relC = engine.dispatchContract({ ...base, target_agent: 'rel-window', queue_ttl_sec: 60 }, t0);
    const pRelC = await engine.pollNextTask({ agent_id: 'rel-window' }, t0 + 50 * S);
    engine.releaseContract({ contract_id: relC.contract_id, agent_id: 'rel-window', claim_token: pRelC.contract?.claim_token }, t0 + 70 * S);
    const reclaimed = await engine.pollNextTask({ agent_id: 'rel-window' }, t0 + 100 * S);
    assert.strictEqual(reclaimed.contract?.contract_id, relC.contract_id, 'released contract needs a fresh queue window');
    console.log('  PASS [9B - Fresh Queue Window]: contract released after its original queue TTL was re-claimable.');

    // 9B-2: release rejected once beyond absolute lifetime cap
    const relCap = engine.dispatchContract({ ...base, target_agent: 'rel-cap', queue_ttl_sec: 60 }, t0);
    const pRelCap = await engine.pollNextTask({ agent_id: 'rel-cap' }, t0 + 10 * S);
    // Lifetime cap is created_at + 4 * 60s = 240s
    const relBeyondCap = engine.releaseContract({ contract_id: relCap.contract_id, agent_id: 'rel-cap', claim_token: pRelCap.contract?.claim_token }, t0 + 241 * S);
    assert.strictEqual(relBeyondCap.ok, false);
    assert.strictEqual(relBeyondCap.status, 'TIMED_OUT');
    assert.strictEqual(engine.inspectMeshState({ contract_id: relCap.contract_id }).contracts[0].status, 'TIMED_OUT');
    console.log('  PASS [9B - Lifetime Release Cap]: release refused when nowMs >= lifetime deadline.');

    // 9C: extend_ttl restarts the window, capped at 5, must be called inside the window
    const ext = engine.dispatchContract({ ...base, target_agent: 'ext', exec_ttl_sec: 300 }, t0);
    const pExt = await engine.pollNextTask({ agent_id: 'ext' }, t0);
    const tokenExt = pExt.contract?.claim_token;
    assert.throws(
      () => engine.extendTtl({ contract_id: ext.contract_id, agent_id: 'imposter', claim_token: tokenExt }, t0 + S),
      /Permission denied: .* but extend was attempted by "imposter"/
    );
    let tExt = t0;
    for (let n = 1; n <= 5; n++) {
      tExt += 200 * S;
      const extended = engine.extendTtl({ contract_id: ext.contract_id, agent_id: 'ext', claim_token: tokenExt }, tExt);
      assert.strictEqual(extended.ok, true);
      assert.strictEqual(extended.extend_count, n);
      assert.strictEqual(extended.expires_at, tExt + 300 * S);
    }
    // 1000s after claim with a 300s exec TTL: still alive thanks to renewals
    const aliveState = engine.inspectMeshState({ contract_id: ext.contract_id }, tExt + 100 * S).contracts[0];
    assert.strictEqual(aliveState.is_logically_expired, false);
    assert.strictEqual(aliveState.extend_count, 5);
    const overLimit = engine.extendTtl({ contract_id: ext.contract_id, agent_id: 'ext', claim_token: tokenExt }, tExt + 100 * S);
    assert.strictEqual(overLimit.ok, false);
    assert.strictEqual(overLimit.status, 'CLAIMED');
    const tooLate = engine.extendTtl({ contract_id: ext.contract_id, agent_id: 'ext', claim_token: tokenExt }, tExt + 301 * S);
    assert.strictEqual(tooLate.status, 'TIMED_OUT');
    assert.strictEqual(engine.inspectMeshState({ contract_id: ext.contract_id }).contracts[0].status, 'TIMED_OUT');

    // Absolute lifetime cap: created_at + 4 * queue_ttl_sec
    // For queue_ttl_sec = 60, exec_ttl_sec = 300: lifetime deadline is t0 + 240s.
    // At t0 + 10s: claimed. At t0 + 20s: renewing would produce expires_at = 20s + 300s = 320s > 240s, so it must be refused!
    const capC = engine.dispatchContract({ ...base, target_agent: 'ext-cap', queue_ttl_sec: 60, exec_ttl_sec: 300 }, t0);
    const pCapC = await engine.pollNextTask({ agent_id: 'ext-cap' }, t0 + 10 * S);
    const proposedExceedsCap = engine.extendTtl({ contract_id: capC.contract_id, agent_id: 'ext-cap', claim_token: pCapC.contract?.claim_token }, t0 + 20 * S);
    assert.strictEqual(proposedExceedsCap.ok, false, 'renewal that would push window past lifetime deadline must be refused');
    assert.match(proposedExceedsCap.message, /exceeding the absolute lifetime cap/);

    // Now test with larger queue_ttl_sec = 600, exec_ttl_sec = 100: deadline is t0 + 2400s.
    // At t0 + 50s: renewing pushes to 50s + 100s = 150s <= 2400s, so it succeeds.
    const capOk = engine.dispatchContract({ ...base, target_agent: 'ext-ok', queue_ttl_sec: 600, exec_ttl_sec: 100 }, t0);
    const pCapOk = await engine.pollNextTask({ agent_id: 'ext-ok' }, t0 + 10 * S);
    const extendWithinLifetime = engine.extendTtl({ contract_id: capOk.contract_id, agent_id: 'ext-ok', claim_token: pCapOk.contract?.claim_token }, t0 + 50 * S);
    assert.strictEqual(extendWithinLifetime.ok, true);
    assert.ok(extendWithinLifetime.expires_at! <= t0 + 2400 * S, 'expires_at must be strictly within lifetime cap');

    console.log('  PASS [9C - extend_ttl]: window restarted 5x, 6th refused, proposed window past deadline refused, lifetime cap enforced.');

    // 9D: fail_contract -> terminal FAILED with reason; late report -> TIMED_OUT with reason preserved
    const fl = engine.dispatchContract({ ...base, target_agent: 'fl', exec_ttl_sec: 300 }, t0);
    const pFl = await engine.pollNextTask({ agent_id: 'fl' }, t0);
    const tokenFl = pFl.contract?.claim_token;
    assert.throws(
      () => engine.failContract({ contract_id: fl.contract_id, agent_id: 'imposter', claim_token: tokenFl, reason: 'x' }, t0 + S),
      /Permission denied: .* but fail was attempted by "imposter"/
    );
    assert.throws(
      () => engine.failContract({ contract_id: fl.contract_id, agent_id: 'fl', claim_token: tokenFl, reason: '   ' }, t0 + S),
      /reason must not be empty/
    );
    const failed = engine.failContract(
      { contract_id: fl.contract_id, agent_id: 'fl', claim_token: tokenFl, reason: 'Compiler not installed' },
      t0 + 2 * S
    );
    assert.strictEqual(failed.ok, true);
    assert.strictEqual(failed.status, 'FAILED');
    const failedState = engine.inspectMeshState({ status: 'FAILED' }, t0 + 2 * S).contracts;
    assert.strictEqual(failedState.length, 1);
    assert.strictEqual(failedState[0].error_reason, 'WORKER_FAILED: Compiler not installed');
    assert.strictEqual(failedState[0].completed_at, t0 + 2 * S);
    assert.throws(
      () => engine.failContract({ contract_id: fl.contract_id, agent_id: 'fl', claim_token: tokenFl, reason: 'again' }, t0 + 3 * S),
      /current status is 'FAILED'/
    );

    const flLate = engine.dispatchContract({ ...base, target_agent: 'fl-late', exec_ttl_sec: 300 }, t0);
    const pFlLate = await engine.pollNextTask({ agent_id: 'fl-late' }, t0);
    const late = engine.failContract({ contract_id: flLate.contract_id, agent_id: 'fl-late', claim_token: pFlLate.contract?.claim_token, reason: 'gave up' }, t0 + 400 * S);
    assert.strictEqual(late.status, 'TIMED_OUT');
    assert.strictEqual(
      engine.inspectMeshState({ contract_id: flLate.contract_id }).contracts[0].error_reason,
      'EXEC_TTL_EXPIRED (late failure report: gave up)'
    );
    console.log('  PASS [9D - fail_contract]: holder-only FAILED terminal with reason; late report -> TIMED_OUT keeps reason.');

    // 9E: RETRY_NEEDED renews the execution window
    const rn = engine.dispatchContract({ ...base, target_agent: 'rn', exec_ttl_sec: 300, contract_schema: schema }, t0);
    const pRn = await engine.pollNextTask({ agent_id: 'rn' }, t0);
    const tokenRn = pRn.contract?.claim_token;
    const rnRetry = engine.fulfillContract(
      { contract_id: rn.contract_id, agent_id: 'rn', claim_token: tokenRn, result_summary: 'bad', structured_output: {} },
      t0 + 250 * S
    );
    assert.strictEqual(rnRetry.status, 'RETRY_NEEDED');
    const rnDone = engine.fulfillContract(
      { contract_id: rn.contract_id, agent_id: 'rn', claim_token: tokenRn, result_summary: 'fixed', structured_output: { ok: true } },
      t0 + 500 * S
    );
    assert.strictEqual(rnDone.status, 'COMPLETED', 'fix attempt after RETRY_NEEDED must get a renewed window');
    console.log('  PASS [9E - Retry Renewal]: RETRY_NEEDED at 250s renewed the 300s window; fix at 500s COMPLETED.');
  } finally {
    engine.close();
    cleanup();
  }
}

async function test10_LegacySchemaMigrationAndCliLifecycle(): Promise<void> {
  console.log('\n[Test 10] Legacy DB Migration + CLI release/extend/fail + Exec Failure Auto-FAILED');
  const { dir, dbPath, cleanup } = createTempWorkspace('migration');

  try {
    fs.writeFileSync(path.join(dir, 'legacy.ts'), 'export const legacy = true;\n', 'utf8');
    const base = {
      requester_agent: 'gui-host',
      task_type: 'implementation' as const,
      title: 'Legacy',
      context_summary: 'Legacy row',
      workspace_root: dir,
      pointers: [{ path: 'legacy.ts' }],
    };

    // 10A: Simulate a v0.1 database (no queued_at/extend_count/release_count) holding a pending row
    const seed = new FerryCatEngine({ dbPath });
    const legacy = seed.dispatchContract({ ...base, target_agent: 'legacy-worker' });
    seed.close();
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec('DROP INDEX idx_contracts_queue_order;');
    raw.exec('ALTER TABLE contracts DROP COLUMN queued_at;');
    raw.exec('ALTER TABLE contracts DROP COLUMN extend_count;');
    raw.exec('ALTER TABLE contracts DROP COLUMN release_count;');
    raw.close();

    const migrated = new FerryCatEngine({ dbPath });
    const legacyPoll = await migrated.pollNextTask({ agent_id: 'legacy-worker' });
    assert.strictEqual(legacyPoll.contract?.contract_id, legacy.contract_id, 'legacy row (queued_at NULL) must be claimable');
    const legacyExt = migrated.extendTtl({
      contract_id: legacy.contract_id,
      agent_id: 'legacy-worker',
      claim_token: legacyPoll.contract?.claim_token,
    });
    assert.strictEqual(legacyExt.ok, true);
    assert.strictEqual(legacyExt.extend_count, 1);
    migrated.close();
    console.log('  PASS [10A - Legacy Migration]: v0.1 schema upgraded in place; NULL queued_at row claimed and extended.');

    // 10B: CLI release / extend / fail subcommands
    const cliPath = path.resolve('dist/cli.js');
    const execCli = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          ['--experimental-sqlite', cliPath, ...args],
          { env: { ...process.env, FERRYCAT_DB_PATH: dbPath, AGENT_NAME: '' } },
          (err, stdout, stderr) => resolve({ code: err ? ((err.code as number) ?? 1) : 0, stdout, stderr })
        );
      });

    const engine = new FerryCatEngine({ dbPath });
    const cliC = engine.dispatchContract({ ...base, target_agent: 'cli-life' });
    const pLife1 = await engine.pollNextTask({ agent_id: 'cli-life' });
    const tokenLife1 = pLife1.contract!.claim_token!;

    const resExtend = await execCli(['extend', '--agent', 'cli-life', '--id', cliC.contract_id, '--token', tokenLife1]);
    assert.strictEqual(resExtend.code, 0, resExtend.stderr);
    assert.strictEqual(JSON.parse(resExtend.stdout).extend_count, 1);

    const resRelease = await execCli(['release', '--agent', 'cli-life', '--id', cliC.contract_id, '--token', tokenLife1, '--reason', 'wrong branch']);
    assert.strictEqual(resRelease.code, 0, resRelease.stderr);
    assert.strictEqual(JSON.parse(resRelease.stdout).status, 'SUBMITTED');

    const pLife2 = await engine.pollNextTask({ agent_id: 'cli-life' });
    const tokenLife2 = pLife2.contract!.claim_token!;
    const resFailNoReason = await execCli(['fail', '--agent', 'cli-life', '--id', cliC.contract_id, '--token', tokenLife2]);
    assert.notStrictEqual(resFailNoReason.code, 0, 'fail without --reason must be rejected');
    const resFail = await execCli(['fail', '--agent', 'cli-life', '--id', cliC.contract_id, '--token', tokenLife2, '--reason', 'cannot reproduce']);
    assert.strictEqual(resFail.code, 0, resFail.stderr);
    assert.strictEqual(JSON.parse(resFail.stdout).status, 'FAILED');
    console.log('  PASS [10B - CLI Lifecycle]: extend -> release -> re-claim -> fail via ferrycat-cli subcommands.');

    // 10C: worker --exec non-zero exit closes the loop as FAILED instead of lingering in CLAIMED
    const execC = engine.dispatchContract({ ...base, target_agent: 'exec-fail' });
    engine.close();
    const resExec = await execCli(['worker', '--agent', 'exec-fail', '--once', '--exec', 'node -e "process.exit(3)"']);
    assert.strictEqual(resExec.code, 0, resExec.stderr);
    const execOut = JSON.parse(resExec.stdout);
    assert.strictEqual(execOut.execution.status, 'EXEC_FAILED');
    assert.strictEqual(execOut.execution.contract_status, 'FAILED');
    const verify = new FerryCatEngine({ dbPath });
    const execState = verify.inspectMeshState({ contract_id: execC.contract_id }).contracts[0];
    verify.close();
    assert.strictEqual(execState.status, 'FAILED');
    assert.match(String(execState.error_reason), /^WORKER_FAILED: External exec command failed with code 3/);
    console.log('  PASS [10C - Exec Failure Closure]: non-zero --exec exit transitioned contract to FAILED with reason.');
  } finally {
    cleanup();
  }
}

async function test11_PhaseBCliErgonomicsAndToctouBuffer(): Promise<void> {
  console.log('\n[Test 11] Phase B (v0.3.0): ADR-0004 TOCTOU Soft-Failure Buffer, Pre-Flight Verify & CLI Ergonomics');
  const { dir, dbPath, cleanup } = createTempWorkspace('phase-b');

  try {
    const fileA = path.join(dir, 'file-a.ts');
    const fileB = path.join(dir, 'file-b.ts');
    const origA = 'export const a = 1;\n';
    const origB = 'export const b = 2;\n';
    fs.writeFileSync(fileA, origA, 'utf8');
    fs.writeFileSync(fileB, origB, 'utf8');

    const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 5 });

    // 11A: ADR-0004 Pre-flight verify_contract & 1-strike TOCTOU recovery (mutate -> Strike 1 RETRY_NEEDED -> restore -> COMPLETED)
    const cRecover = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'ADR-0004 Strike 1 Recovery Test',
      context_summary: 'Reviewer edits file by mistake, hits Strike 1, restores file, and fulfills cleanly',
      workspace_root: dir,
      pointers: [{ path: 'file-a.ts' }, { path: 'file-b.ts' }],
    });

    const pRecover = await engine.pollNextTask({ agent_id: 'workbuddy' }, 1000);
    assert.strictEqual(pRecover.has_task, true);
    const tokenRecover = pRecover.contract?.claim_token;

    // Pre-flight check when clean
    const vClean = engine.verifyContract({ contract_id: cRecover.contract_id, agent_id: 'workbuddy' });
    assert.strictEqual(vClean.ok, true);
    assert.strictEqual(vClean.valid, true);
    assert.strictEqual(vClean.fulfillable, true);
    assert.strictEqual(vClean.status, 'CLAIMED');
    assert.deepStrictEqual(vClean.dirty_files, []);

    // Reviewer accidentally edits both files during review
    fs.writeFileSync(fileA, 'export const a = 999; // reviewer edit\n', 'utf8');
    fs.writeFileSync(fileB, 'export const b = 888; // reviewer edit\n', 'utf8');

    // Pre-flight verify catches both dirty files without consuming a strike
    const vDirty = engine.verifyContract({ contract_id: cRecover.contract_id, agent_id: 'workbuddy' });
    assert.strictEqual(vDirty.ok, true);
    assert.strictEqual(vDirty.valid, false);
    assert.strictEqual(vDirty.fulfillable, false);
    assert.strictEqual(vDirty.status, 'CLAIMED');
    assert.deepStrictEqual(
      vDirty.dirty_files.map((d) => d.path).sort(),
      ['file-a.ts', 'file-b.ts']
    );
    assert.strictEqual(vDirty.toctou_strike, 0);

    // Strike 1: Reviewer calls fulfill while files are still dirty -> soft failure RETRY_NEEDED (stays CLAIMED)
    const fStrike1 = engine.fulfillContract(
      {
        contract_id: cRecover.contract_id,
        agent_id: 'workbuddy',
        claim_token: tokenRecover,
        result_summary: 'Detailed review report (10k tokens)',
      },
      2000
    );
    assert.strictEqual(fStrike1.ok, false);
    assert.strictEqual(fStrike1.status, 'RETRY_NEEDED');
    assert.strictEqual(fStrike1.toctou_strike, 1);
    assert.strictEqual(fStrike1.max_toctou_strikes, 1);
    assert.deepStrictEqual(
      fStrike1.dirty_files?.map((d) => d.path).sort(),
      ['file-a.ts', 'file-b.ts']
    );

    // Contract is still CLAIMED with renewed claimed_at = 2000
    const afterStrike1 = engine.inspectMeshState({ contract_id: cRecover.contract_id }, 2000).contracts[0];
    assert.strictEqual(afterStrike1.status, 'CLAIMED');
    assert.strictEqual(afterStrike1.toctou_strike, 1);
    assert.strictEqual(afterStrike1.claimed_at, 2000);

    // Reviewer restores files and retries fulfill -> succeeds COMPLETED!
    fs.writeFileSync(fileA, origA, 'utf8');
    fs.writeFileSync(fileB, origB, 'utf8');
    const fRecovered = engine.fulfillContract(
      {
        contract_id: cRecover.contract_id,
        agent_id: 'workbuddy',
        claim_token: tokenRecover,
        result_summary: 'Detailed review report (10k tokens)',
      },
      2500
    );
    assert.strictEqual(fRecovered.ok, true);
    assert.strictEqual(fRecovered.status, 'COMPLETED');

    // Pre-flight check on COMPLETED contract reports fulfillable=false (P1-3)
    const vCompleted = engine.verifyContract({ contract_id: cRecover.contract_id, agent_id: 'workbuddy' });
    assert.strictEqual(vCompleted.valid, true);
    assert.strictEqual(vCompleted.fulfillable, false);
    assert.ok(vCompleted.message.includes("contract status is 'COMPLETED' and it can no longer be fulfilled"));
    console.log('  PASS [11A - ADR-0004 Recovery]: verifyContract detected dirty pointers; Strike 1 returned RETRY_NEEDED; restored files completed cleanly.');

    // 11B: Strike 2 terminal POINTER_STALE preserves salvaged_result_json + P2-3 release appends error_reason history
    const cSalvage = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'ADR-0004 Strike 2 Salvage Test',
      context_summary: 'Verify salvaged_result is preserved on Strike 2 POINTER_STALE',
      workspace_root: dir,
      pointers: [{ path: 'file-a.ts' }],
    });
    const pSalv1 = await engine.pollNextTask({ agent_id: 'workbuddy' });
    engine.releaseContract({ contract_id: cSalvage.contract_id, agent_id: 'workbuddy', claim_token: pSalv1.contract?.claim_token, reason: 'first release' });
    const pSalv2 = await engine.pollNextTask({ agent_id: 'workbuddy' });
    engine.releaseContract({ contract_id: cSalvage.contract_id, agent_id: 'workbuddy', claim_token: pSalv2.contract?.claim_token, reason: 'second release' });

    const afterReleases = engine.inspectMeshState({ contract_id: cSalvage.contract_id }).contracts[0];
    assert.strictEqual(afterReleases.toctou_strike, 0, 'releaseContract must reset toctou_strike to 0');
    assert.ok(
      String(afterReleases.error_reason).includes('RELEASED_BY_HOLDER: second release | prev: RELEASED_BY_HOLDER: first release'),
      `Expected preserved release history, got: ${afterReleases.error_reason}`
    );

    const pSalv3 = await engine.pollNextTask({ agent_id: 'workbuddy' });
    const tokenSalv3 = pSalv3.contract?.claim_token;
    fs.writeFileSync(fileA, 'export const a = 777; // dirty again\n', 'utf8');
    const s1 = engine.fulfillContract({
      contract_id: cSalvage.contract_id,
      agent_id: 'workbuddy',
      claim_token: tokenSalv3,
      result_summary: 'Valuable audit report Strike 1',
    });
    assert.strictEqual(s1.status, 'RETRY_NEEDED');

    const s2 = engine.fulfillContract({
      contract_id: cSalvage.contract_id,
      agent_id: 'workbuddy',
      claim_token: tokenSalv3,
      result_summary: 'Valuable audit report Strike 2 (must be salvaged)',
      structured_output: { issues: ['P1-A', 'P2-B'] },
    });
    assert.strictEqual(s2.ok, false);
    assert.strictEqual(s2.status, 'POINTER_STALE');
    const salvagedRow = engine.inspectMeshState({ contract_id: cSalvage.contract_id }).contracts[0];
    assert.strictEqual(salvagedRow.status, 'POINTER_STALE');
    assert.ok(salvagedRow.salvaged_result, 'salvaged_result must be populated on Strike 2 POINTER_STALE');
    assert.strictEqual((salvagedRow.salvaged_result as any).result_summary, 'Valuable audit report Strike 2 (must be salvaged)');
    assert.deepStrictEqual((salvagedRow.salvaged_result as any).structured_output, { issues: ['P1-A', 'P2-B'] });
    fs.writeFileSync(fileA, origA, 'utf8');
    engine.close();
    console.log('  PASS [11B - Salvage & Release History]: Strike 2 preserved salvaged_result; releaseContract appended error_reason history.');

    // 11C: CLI --help, help <cmd>, --version, stdin pipe (--file - with BOM), positional JSON + flags (P2-1), inspect table & --target
    const cliPath = path.resolve(__dirname, '../dist/cli.js');
    const runCli = (
      args: string[],
      stdinData?: string
    ): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, ['--experimental-sqlite', cliPath, ...args], {
          env: { ...process.env, FERRYCAT_DB_PATH: dbPath, NODE_NO_WARNINGS: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += String(d)));
        child.stderr.on('data', (d) => (stderr += String(d)));
        child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
        if (stdinData !== undefined) {
          child.stdin.write(stdinData);
        }
        child.stdin.end();
      });

    const helpGlobal = await runCli(['--help']);
    assert.strictEqual(helpGlobal.code, 0);
    assert.ok(
      helpGlobal.stdout.includes(`FerryCat CLI v${PKG_VERSION}`),
      `global help must advertise the real package version (${PKG_VERSION}); hardcoding it breaks every bump`
    );

    const helpFulfill = await runCli(['help', 'fulfill']);
    assert.strictEqual(helpFulfill.code, 0);
    assert.ok(helpFulfill.stdout.includes('Usage: ferrycat-cli fulfill'));

    const verRes = await runCli(['--version']);
    assert.strictEqual(verRes.code, 0);
    assert.strictEqual(
      verRes.stdout.trim(),
      PKG_VERSION,
      '--version must match package.json without a hardcoded literal'
    );

    // Stdin dispatch with UTF-8 BOM (\uFEFF) via --file -
    const stdinDispatchPayload =
      '\uFEFF' +
      JSON.stringify({
        requester_agent: 'cli-tester',
        target_agent: 'stdin-worker',
        task_type: 'code_review',
        title: 'Dispatched via stdin with BOM',
        context_summary: 'Testing --file - with UTF-8 BOM stripping',
        workspace_root: dir,
        pointers: [{ path: 'file-a.ts' }],
      });
    const resStdinDispatch = await runCli(['dispatch', '--file', '-'], stdinDispatchPayload);
    assert.strictEqual(resStdinDispatch.code, 0, resStdinDispatch.stderr);
    const stdinContractId = JSON.parse(resStdinDispatch.stdout).contract_id;

    // CLI verify subcommand
    const resVerifyCli = await runCli(['verify', '--id', stdinContractId, '--agent', 'stdin-worker']);
    assert.strictEqual(resVerifyCli.code, 0, resVerifyCli.stderr);
    assert.strictEqual(JSON.parse(resVerifyCli.stdout).valid, true);

    // worker --mode=claim
    const resClaimMode = await runCli(['worker', '--agent', 'stdin-worker', '--mode=claim']);
    assert.strictEqual(resClaimMode.code, 0, resClaimMode.stderr);
    const parsedClaim = JSON.parse(resClaimMode.stdout);
    assert.strictEqual(parsedClaim.mode, 'CLAIM_ONLY');
    const stdinToken = parsedClaim.contract?.claim_token;
    assert.ok(stdinToken, 'worker --mode=claim must return claim_token');

    // P2-1: Positional JSON + explicit --agent flag coexistence on fulfill
    const resPositionalPlusFlag = await runCli([
      'fulfill',
      JSON.stringify({ contract_id: stdinContractId, result_summary: 'Fulfilled with positional JSON + --agent flag', claim_token: stdinToken }),
      '--agent',
      'stdin-worker',
    ]);
    assert.strictEqual(resPositionalPlusFlag.code, 0, resPositionalPlusFlag.stderr);
    assert.strictEqual(JSON.parse(resPositionalPlusFlag.stdout).status, 'COMPLETED');

    // P1-2: CLI dispatch --agent override_me '{ "requester_agent": "IGNORED", ... }' overrides requester_agent
    const resDispatchOverride = await runCli([
      'dispatch',
      '--agent',
      'cli-requester-override',
      JSON.stringify({
        requester_agent: 'IGNORED',
        target_agent: 'override-target-worker',
        task_type: 'code_review',
        title: 'Dispatch --agent override test',
        context_summary: 'Verify --agent flag overrides payload requester_agent',
        workspace_root: dir,
        pointers: [{ path: 'file-a.ts' }],
      }),
    ]);
    assert.strictEqual(resDispatchOverride.code, 0, resDispatchOverride.stderr);
    const overrideContractId = JSON.parse(resDispatchOverride.stdout).contract_id;
    const verifyEng = new FerryCatEngine({ dbPath });
    assert.strictEqual(
      verifyEng.inspectMeshState({ contract_id: overrideContractId }).contracts[0].requester_agent,
      'cli-requester-override'
    );
    verifyEng.close();

    // inspect ASCII table (default) + --target filter + --json
    const resInspectTable = await runCli(['inspect', '--target', 'stdin-worker']);
    assert.strictEqual(resInspectTable.code, 0, resInspectTable.stderr);
    assert.ok(resInspectTable.stdout.includes('CONTRACT_ID'), 'Default inspect output should be an ASCII table');
    assert.ok(resInspectTable.stdout.includes('stdin-worker'));
    assert.ok(!resInspectTable.stdout.includes('workbuddy'), '--target filter must exclude other agents');

    const resInspectJson = await runCli(['inspect', '--target', 'stdin-worker', '--json']);
    assert.strictEqual(resInspectJson.code, 0, resInspectJson.stderr);
    const parsedInspectJson = JSON.parse(resInspectJson.stdout);
    assert.strictEqual(parsedInspectJson.total_returned, 1);
    assert.strictEqual(parsedInspectJson.contracts.length, 1);
    assert.strictEqual(parsedInspectJson.contracts[0].contract_id, stdinContractId);
    console.log('  PASS [11C - CLI Ergonomics]: --help, --version, --file - (UTF-8 BOM), positional JSON + flags, verify, and inspect ASCII table / --target passed.');

    // 11D: worker --mode=exec --once --exec-file <script.js> & friendly Zod error formatting
    const resDispatchExecFile = await runCli(
      ['dispatch', '-'],
      JSON.stringify({
        requester_agent: 'cli-tester',
        target_agent: 'execfile-worker',
        task_type: 'implementation',
        title: 'Exec-file test',
        context_summary: 'Run external .js script via --exec-file',
        workspace_root: dir,
        pointers: [{ path: 'file-a.ts' }],
      })
    );
    assert.strictEqual(resDispatchExecFile.code, 0, resDispatchExecFile.stderr);
    const execFileContractId = JSON.parse(resDispatchExecFile.stdout).contract_id;

    const workerScriptPath = path.join(dir, 'worker-handler.js');
    fs.writeFileSync(
      workerScriptPath,
      `const id = process.env.FERRYCAT_CONTRACT_ID;\nconsole.log(JSON.stringify({ summary: 'Handled by script for ' + id, ok: true }));\n`,
      'utf8'
    );

    const resExecFile = await runCli([
      'worker',
      '--agent',
      'execfile-worker',
      '--mode=exec',
      '--once',
      '--exec-file',
      workerScriptPath,
    ]);
    assert.strictEqual(resExecFile.code, 0, resExecFile.stderr);
    const execFileOut = JSON.parse(resExecFile.stdout);
    assert.strictEqual(execFileOut.execution.status, 'COMPLETED');
    assert.strictEqual(execFileOut.contract_id, execFileContractId);

    // Friendly Zod error formatting check
    const resBadZod = await runCli(['fulfill', '--id', 'not-a-uuid', '--agent', 'stdin-worker']);
    assert.notStrictEqual(resBadZod.code, 0);
    const parsedBadZod = JSON.parse(resBadZod.stderr);
    assert.ok(
      parsedBadZod.error.includes('Run "ferrycat-cli fulfill --help" for usage.'),
      `Expected friendly Zod error with --help hint, got: ${parsedBadZod.error}`
    );

    // P0-2: worker --mode=exec encountering dirty pointers does NOT auto-retry and burn buffer
    // It returns TOCTOU_RESCUE_REQUIRED and leaves contract in CLAIMED with toctou_strike = 1
    const resDispatchToctouExec = await runCli([
      'dispatch',
      JSON.stringify({
        requester_agent: 'cli-tester',
        target_agent: 'exec-toctou-worker',
        task_type: 'code_review',
        title: 'Auto-exec TOCTOU rescue test',
        context_summary: 'Verify worker does not auto-retry dirty pointers to death',
        workspace_root: dir,
        pointers: [{ path: 'file-a.ts' }],
      }),
    ]);
    const toctouExecContractId = JSON.parse(resDispatchToctouExec.stdout).contract_id;

    // Worker script that mutates file-a.ts before fulfill
    const badWorkerScriptPath = path.join(dir, 'bad-worker-handler.js');
    fs.writeFileSync(
      badWorkerScriptPath,
      `const fs = require('fs');\nfs.writeFileSync(${JSON.stringify(fileA)}, 'dirty from worker\\n');\nconsole.log(JSON.stringify({ summary: 'Attempted fulfill on dirty file', ok: true }));\n`,
      'utf8'
    );

    const resToctouExec = await runCli([
      'worker',
      '--agent',
      'exec-toctou-worker',
      '--mode=exec',
      '--once',
      '--exec-file',
      badWorkerScriptPath,
    ]);
    assert.strictEqual(resToctouExec.code, 0, resToctouExec.stderr);
    const toctouExecOut = JSON.parse(resToctouExec.stdout);
    assert.strictEqual(toctouExecOut.execution.status, 'TOCTOU_RESCUE_REQUIRED');
    const verifyEng2 = new FerryCatEngine({ dbPath });
    const cAfterToctouExec = verifyEng2.inspectMeshState({ contract_id: toctouExecContractId }).contracts[0];
    verifyEng2.close();
    assert.strictEqual(cAfterToctouExec.status, 'CLAIMED', 'Contract must stay CLAIMED for operator rescue');
    assert.strictEqual(cAfterToctouExec.toctou_strike, 1, 'Contract must only have consumed 1 strike');
    fs.writeFileSync(fileA, origA, 'utf8'); // restore

    console.log('  PASS [11D - --exec-file & Friendly Errors]: worker --exec-file executed cleanly, invalid args printed human-friendly Zod errors, and TOCTOU rescue stopped retry.');
  } finally {
    cleanup();
  }
}

async function test12_Phase031_LeaseTokensAndPayloadLimits(): Promise<void> {
  console.log('\n[Test 12] Phase 0.3.1: Lease Token (claim_token) Concurrency Guard & Payload Limits');
  const { dir, dbPath, cleanup } = createTempWorkspace('phase-031');

  try {
    const fileA = path.join(dir, 'code.ts');
    fs.writeFileSync(fileA, 'export const x = 100;\n', 'utf8');

    const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 5 });

    // 12A: Claim generates valid UUID claim_token & stores in DB
    const c1 = engine.dispatchContract({
      target_agent: 'multi-worker',
      task_type: 'code_review',
      title: 'Lease Token Check',
      context_summary: 'Verify claim_token generation',
      workspace_root: dir,
      pointers: [{ path: 'code.ts' }],
    });

    const p1 = await engine.pollNextTask({ agent_id: 'multi-worker' });
    assert.strictEqual(p1.has_task, true);
    assert.strictEqual(p1.status, 'CLAIMED');
    const token1 = p1.contract?.claim_token;
    assert.ok(token1, 'Claimed contract must have claim_token');
    assert.match(
      token1!,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      'claim_token must be a valid UUID'
    );
    console.log(`  PASS [12A - UUID Lease Token]: Generated claim_token: ${token1}`);

    // 12B: Same-named concurrent worker without token or with wrong token is blocked
    assert.throws(
      () => {
        engine.fulfillContract({
          contract_id: c1.contract_id,
          agent_id: 'multi-worker', // same agent!
          result_summary: 'Rogue worker attempt without token',
        });
      },
      /protected by an exclusive lease token \(claim_token\), but none was provided/i,
      'Must reject fulfill when claim_token is missing'
    );

    assert.throws(
      () => {
        engine.fulfillContract({
          contract_id: c1.contract_id,
          agent_id: 'multi-worker', // same agent!
          claim_token: 'bogus-token-12345',
          result_summary: 'Rogue worker attempt with wrong token',
        });
      },
      /invalid lease token \(claim_token\) provided for fulfill/i,
      'Must reject fulfill when claim_token is wrong'
    );

    // Legitimate fulfill with matching token succeeds
    const fulfillOk = engine.fulfillContract({
      contract_id: c1.contract_id,
      agent_id: 'multi-worker',
      claim_token: token1,
      result_summary: 'Legit worker fulfill with matching token',
    });
    assert.strictEqual(fulfillOk.ok, true);
    assert.strictEqual(fulfillOk.status, 'COMPLETED');
    console.log('  PASS [12B - Same-Agent Isolation]: Missing & mismatched tokens rejected; matching token succeeded.');

    // 12C: releaseContract resets claim_token to NULL; next claim gets a new distinct UUID
    const c2 = engine.dispatchContract({
      target_agent: 'recycle-worker',
      task_type: 'code_review',
      title: 'Release Token Reset Check',
      context_summary: 'Verify token reset on release',
      workspace_root: dir,
      pointers: [{ path: 'code.ts' }],
    });

    const pRecycle1 = await engine.pollNextTask({ agent_id: 'recycle-worker' });
    const tokenRecycle1 = pRecycle1.contract?.claim_token;
    assert.ok(tokenRecycle1);

    // Release with token succeeds
    const relRes = engine.releaseContract({
      contract_id: c2.contract_id,
      agent_id: 'recycle-worker',
      claim_token: tokenRecycle1,
      reason: 'handing back to queue',
    });
    assert.strictEqual(relRes.ok, true);
    assert.strictEqual(relRes.status, 'SUBMITTED');

    // Re-claim gets a fresh, distinct token
    const pRecycle2 = await engine.pollNextTask({ agent_id: 'recycle-worker' });
    const tokenRecycle2 = pRecycle2.contract?.claim_token;
    assert.ok(tokenRecycle2);
    assert.notStrictEqual(tokenRecycle1, tokenRecycle2, 'New claim must issue a fresh distinct token');
    console.log('  PASS [12C - Release Token Refresh]: Release cleared token, re-claim issued fresh distinct UUID.');

    // 12D: extend_ttl and fail_contract lease enforcement
    assert.throws(
      () => engine.extendTtl({ contract_id: c2.contract_id, agent_id: 'recycle-worker', claim_token: 'bad-token' }),
      /invalid lease token/i
    );
    const extendOk = engine.extendTtl({ contract_id: c2.contract_id, agent_id: 'recycle-worker', claim_token: tokenRecycle2 });
    assert.strictEqual(extendOk.ok, true);

    assert.throws(
      () => engine.failContract({ contract_id: c2.contract_id, agent_id: 'recycle-worker', claim_token: 'bad-token', reason: 'fail test' }),
      /invalid lease token/i
    );
    const failOk = engine.failContract({ contract_id: c2.contract_id, agent_id: 'recycle-worker', claim_token: tokenRecycle2, reason: 'confirmed failure' });
    assert.strictEqual(failOk.status, 'FAILED');
    console.log('  PASS [12D - Extend & Fail Lease Guard]: extend and fail enforce exclusive lease tokens.');

    // 12E: Payload limit enforcement (FC-302)
    const oversizedString = 'x'.repeat(1.2 * 1024 * 1024); // 1.2MB string
    assert.throws(
      () => {
        engine.dispatchContract({
          target_agent: 'multi-worker',
          task_type: 'code_review',
          title: 'Oversized Schema Test',
          context_summary: 'Testing 1MB limit',
          workspace_root: dir,
          pointers: [{ path: 'code.ts' }],
          contract_schema: { big: oversizedString },
        });
      },
      /exceeds maximum allowed limit of 1048576 bytes/i,
      'Dispatch must reject schemas exceeding 1MB'
    );

    // Deep nesting > 32 levels test
    let deepObj: Record<string, unknown> = { level: 0 };
    let cur = deepObj;
    for (let i = 1; i <= 35; i++) {
      const next: Record<string, unknown> = { level: i };
      cur.child = next;
      cur = next;
    }
    assert.throws(
      () => {
        engine.dispatchContract({
          target_agent: 'multi-worker',
          task_type: 'code_review',
          title: 'Deep Nesting Test',
          context_summary: 'Testing 32 depth limit',
          workspace_root: dir,
          pointers: [{ path: 'code.ts' }],
          contract_schema: deepObj,
        });
      },
      /exceeds maximum allowed depth of 32/i,
      'Dispatch must reject schemas deeper than 32 levels'
    );
    console.log('  PASS [12E - Payload Limit & Depth Guard]: 1.2MB payload and 35-level deep object rejected.');

    // 12F: Legacy DB row backward compatibility (NULL claim_token operates without token)
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(dbPath);
    const legacyId = 'fc_legacy_null_token';
    const codeBuf = fs.readFileSync(fileA);
    const codeSha = crypto.createHash('sha256').update(codeBuf).digest('hex');
    const pointersJson = JSON.stringify([
      {
        path: 'code.ts',
        size: codeBuf.length,
        mtime_ms: Date.now(),
        sha256: codeSha,
        first_line: 'export',
        last_line: ';\n',
      },
    ]);
    raw
      .prepare(
        `INSERT INTO contracts (
          id, requester_agent, target_agent, task_type, title, context_summary,
          workspace_root, pointers_json, status, created_at, queued_at, claimed_at,
          claim_token, queue_ttl_sec, exec_ttl_sec
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CLAIMED', ?, ?, ?, NULL, 1800, 300)`
      )
      .run(
        legacyId,
        'gui',
        'legacy-agent',
        'code_review',
        'Legacy NULL token',
        'Summary',
        dir,
        pointersJson,
        Date.now(),
        Date.now(),
        Date.now()
      );
    raw.close();

    const legacyFulfill = engine.fulfillContract({
      contract_id: legacyId,
      agent_id: 'legacy-agent',
      // No claim_token provided!
      result_summary: 'Legacy row completed without token',
    });
    assert.strictEqual(legacyFulfill.ok, true);
    assert.strictEqual(legacyFulfill.status, 'COMPLETED');
    console.log('  PASS [12F - Legacy Backward Compatibility]: Row with NULL claim_token operable without token.');

    engine.close();
  } finally {
    cleanup();
  }
}

async function test13_Step0SupervisorHardening(): Promise<void> {
  console.log('\n[Test 13] Phase 3 Step 0: Execution Supervisor & Auto-Heartbeat Hardening');
  const { dir, dbPath, cleanup } = createTempWorkspace('step0-supervisor');

  try {
    const fileA = path.join(dir, 'code.ts');
    fs.writeFileSync(fileA, 'export const value = 42;\n');

    // -------------------------------------------------------------------------
    // 13A: CK-06: Minimal environment allowlist & secret stripping (cross-platform)
    // -------------------------------------------------------------------------
    const testHostEnv: NodeJS.ProcessEnv = {
      PATH: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
      USERPROFILE: 'C:\\Users\\testuser',
      APPDATA: 'C:\\Users\\testuser\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\testuser\\AppData\\Local',
      HOME: 'C:\\Users\\testuser',
      LANG: 'en_US.UTF-8',
      NPM_TOKEN: 'secret_npm_token_12345',
      GITHUB_TOKEN: 'ghp_secret_github_token_xyz',
      OPENAI_API_KEY: 'sk-secret-openai-key',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      AWS_SECRET_ACCESS_KEY: 'aws_secret',
      CUSTOM_SAFE_VAR: 'safe_value',
    };

    const dummyContract: ContractPayload = {
      contract_id: 'fc_dummy_1',
      requester_agent: 'antigravity',
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Dummy Task',
      context_summary: 'Dummy summary',
      workspace_root: dir,
      pointers: [],
      contract_schema: null,
      claimed_at: Date.now(),
      exec_ttl_sec: 300,
      claim_token: 'lease-dummy-1',
    };

    // Test Windows platform allowlist
    const winEnv = buildChildEnv(dummyContract, [], testHostEnv, 'win32').env;
    assert.strictEqual(winEnv.NPM_TOKEN, undefined, 'NPM_TOKEN must be stripped on Windows');
    assert.strictEqual(winEnv.GITHUB_TOKEN, undefined, 'GITHUB_TOKEN must be stripped on Windows');
    assert.strictEqual(winEnv.OPENAI_API_KEY, undefined, 'OPENAI_API_KEY must be stripped on Windows');
    assert.strictEqual(winEnv.CUSTOM_SAFE_VAR, undefined, 'Non-allowlisted vars must be stripped on Windows');
    assert.strictEqual(winEnv.USERPROFILE, 'C:\\Users\\testuser', 'USERPROFILE must be preserved on Windows');
    assert.strictEqual(winEnv.APPDATA, 'C:\\Users\\testuser\\AppData\\Roaming', 'APPDATA must be preserved on Windows');
    assert.strictEqual(winEnv.FERRYCAT_CONTRACT_ID, 'fc_dummy_1');
    assert.strictEqual(winEnv.FERRYCAT_CLAIM_TOKEN, 'lease-dummy-1');

    // Test Linux / POSIX platform allowlist (does NOT include USERPROFILE/APPDATA)
    const linuxEnv = buildChildEnv(dummyContract, [], testHostEnv, 'linux').env;
    assert.strictEqual(linuxEnv.NPM_TOKEN, undefined, 'NPM_TOKEN must be stripped on Linux');
    assert.strictEqual(linuxEnv.GITHUB_TOKEN, undefined, 'GITHUB_TOKEN must be stripped on Linux');
    assert.strictEqual(linuxEnv.USERPROFILE, undefined, 'USERPROFILE is not a POSIX variable and must not leak');
    assert.strictEqual(linuxEnv.APPDATA, undefined, 'APPDATA is not a POSIX variable and must not leak');
    assert.strictEqual(linuxEnv.HOME, 'C:\\Users\\testuser', 'HOME must be preserved on Linux');
    assert.strictEqual(linuxEnv.LANG, 'en_US.UTF-8', 'LANG must be preserved on Linux');
    assert.strictEqual(linuxEnv.FERRYCAT_CONTRACT_ID, 'fc_dummy_1');
    assert.strictEqual(linuxEnv.FERRYCAT_CLAIM_TOKEN, 'lease-dummy-1');

    // Test explicit passEnv forwarding (user-consented) on both platforms
    const passedEnv = buildChildEnv(
      dummyContract,
      ['CUSTOM_SAFE_VAR'],
      testHostEnv,
      'win32'
    ).env;
    assert.strictEqual(passedEnv.CUSTOM_SAFE_VAR, 'safe_value', 'Explicit passEnv variable must be forwarded');
    console.log('  PASS [13A - CK-06 Environment Allowlist]: Whitelist enforced across win32 and linux, tokens stripped.');

    // -------------------------------------------------------------------------
    // 13B: CK-01 & CK-02: Heartbeat keep-alive past initial exec_ttl
    // -------------------------------------------------------------------------
    const engine = new FerryCatEngine({ dbPath });
    assert.strictEqual(engine.dbPath, dbPath, 'Test 13 must strictly use isolated temp dbPath');
    const cKeepAlive = engine.dispatchContract({
      requester_agent: 'gui',
      target_agent: 'supervisor-worker',
      task_type: 'code_review',
      title: 'Keep-alive Test',
      context_summary: 'Verify heartbeat renewal during execution',
      workspace_root: dir,
      pointers: [{ path: 'code.ts' }],
      exec_ttl_sec: 1, // Short 1-second TTL to test fast renewals
    });

    const claimedKeepAlive = await engine.pollNextTask({ agent_id: 'supervisor-worker' });
    assert.ok(claimedKeepAlive.contract);

    // Create a slow script that takes 1.8 seconds (exceeding 1.0s exec_ttl_sec)
    const slowScript = path.join(dir, 'slow_worker.cjs');
    fs.writeFileSync(
      slowScript,
      `
      setTimeout(() => {
        console.log(JSON.stringify({ result_summary: "Slow script finished cleanly after 1800ms" }));
        process.exit(0);
      }, 1800);
      `
    );

    const renewalEvents: Record<string, unknown>[] = [];
    const execResult = await executeTaskAndFulfill(
      engine,
      claimedKeepAlive.contract as unknown as ContractPayload,
      { execFile: slowScript },
      {
        heartbeatIntervalMs: 400, // Ticks every 400ms
        onEvent: (ev) => renewalEvents.push(ev),
      }
    );

    assert.strictEqual(execResult.ok, true, `Execution must succeed: ${execResult.error}`);
    assert.strictEqual(execResult.status, 'COMPLETED');
    const renewEvents = renewalEvents.filter((e) => e.event === 'HEARTBEAT_RENEWED');
    assert.ok(
      renewEvents.length >= 3,
      `Expected at least 3 heartbeat renewals during 1800ms execution, got ${renewEvents.length}`
    );
    const lastRenew = renewEvents[renewEvents.length - 1];
    assert.ok(
      !renewalEvents.some((e) => e.event === 'HEARTBEAT_EXHAUSTED'),
      'Heartbeat renewal must not exhaust the extension budget'
    );
    assert.ok(
      Number(lastRenew.extend_count) <= 5,
      `Heartbeat renewal count (${lastRenew.extend_count}) must stay within the hard cap of 5`
    );

    // Deterministic lazy-renewal check: when exec_ttl_sec (10s) has ample headroom, a short 450ms run performs 0 renewals
    const cLazy = engine.dispatchContract({
      requester_agent: 'gui',
      target_agent: 'supervisor-worker',
      task_type: 'code_review',
      title: 'Lazy Renewal Headroom Test',
      context_summary: 'Verify lazy renewal skips extendTtl when ample headroom remains',
      workspace_root: dir,
      pointers: [{ path: 'code.ts' }],
      exec_ttl_sec: 10,
    });
    const claimedLazy = await engine.pollNextTask({ agent_id: 'supervisor-worker' });
    const fastScript = path.join(dir, 'fast_worker.cjs');
    fs.writeFileSync(
      fastScript,
      `setTimeout(() => { console.log(JSON.stringify({ result_summary: "Fast script done" })); process.exit(0); }, 450);`
    );
    const lazyEvents: Record<string, unknown>[] = [];
    const lazyResult = await executeTaskAndFulfill(
      engine,
      claimedLazy.contract as unknown as ContractPayload,
      { execFile: fastScript },
      { heartbeatIntervalMs: 200, onEvent: (ev) => lazyEvents.push(ev) }
    );
    assert.strictEqual(lazyResult.ok, true);
    assert.strictEqual(
      lazyEvents.filter((e) => e.event === 'HEARTBEAT_RENEWED').length,
      0,
      'Lazy heartbeat must perform 0 renewals when remaining TTL headroom is ample'
    );
    console.log(`  PASS [13B - CK-01/02 Heartbeat Keep-Alive]: Kept alive across ${renewEvents.length} renewals and verified 0 renewals under ample headroom.`);

    // -------------------------------------------------------------------------
    // 13C: CK-04 & CK-05: Process tree termination (grandchild process cleanup)
    // -------------------------------------------------------------------------
    const markerFile = path.join(dir, 'grandchild_marker.txt');
    const parentScript = path.join(dir, 'spawn_grandchild.cjs');
    const markerFileNorm = markerFile.replace(/\\/g, '/');
    fs.writeFileSync(
      parentScript,
      `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      // Spawn grandchild that writes ticks to file
      const grandchild = spawn(process.execPath, [
        '-e',
        'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], "init\\\\n"); setInterval(() => { try { fs.appendFileSync(process.argv[1], "tick\\\\n"); } catch {} }, 80);',
        ${JSON.stringify(markerFileNorm)}
      ], { stdio: 'ignore' });
      // Keep parent alive
      setInterval(() => {}, 1000);
      `
    );

    const parentProc = spawn(process.execPath, [parentScript], {
      stdio: 'ignore',
      detached: process.platform !== 'win32',
    });
    assert.ok(parentProc.pid);
    const supervisedParent = createSupervisedChild(parentProc);

    // Wait until marker file exists and has written data
    let attempts = 0;
    while (!fs.existsSync(markerFile) && attempts++ < 30) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(fs.existsSync(markerFile), 'Grandchild marker file should exist and have ticks');
    // Let it accumulate a few ticks
    await new Promise((r) => setTimeout(r, 300));
    const sizeBefore = fs.statSync(markerFile).size;
    assert.ok(sizeBefore > 0, 'Grandchild must have written to marker file');

    // Terminate parent process tree via production SupervisedChild handle
    await terminateProcessTree(supervisedParent, 200);

    // Wait 150ms for Windows I/O flush after kill, then sample size
    await new Promise((r) => setTimeout(r, 150));
    const sizeAfterKill = fs.statSync(markerFile).size;

    // Wait an additional 400ms and verify marker file size has completely stopped growing
    await new Promise((r) => setTimeout(r, 400));
    const sizeAfterWait = fs.statSync(markerFile).size;
    assert.strictEqual(
      sizeAfterWait,
      sizeAfterKill,
      'Grandchild process must be killed; file size must not increase after termination'
    );
    console.log('  PASS [13C - CK-04 Process Tree Kill]: Parent and grandchild terminated cleanly without orphaned writes.');

    // -------------------------------------------------------------------------
    // 13D: CK-07: Partial-output salvage on child timeout / failure (End-to-End)
    // -------------------------------------------------------------------------
    const cSalvage = engine.dispatchContract({
      requester_agent: 'gui',
      target_agent: 'supervisor-worker',
      task_type: 'code_review',
      title: 'Salvage Output Test',
      context_summary: 'Verify partial output salvage on timeout',
      workspace_root: dir,
      pointers: [{ path: 'code.ts' }],
      exec_ttl_sec: 1, // 1s
    });

    const claimedSalvage = await engine.pollNextTask({ agent_id: 'supervisor-worker' });
    assert.ok(claimedSalvage.contract);

    // Script that prints important progress logs then hangs
    const hangingScript = path.join(dir, 'hanging_worker.cjs');
    fs.writeFileSync(
      hangingScript,
      `
      console.log("CRITICAL STEP 1: Parsed 50 files successfully");
      console.log("CRITICAL STEP 2: Found potential security flaw in auth.ts");
      // Intentionally hang indefinitely
      setInterval(() => {}, 5000);
      `
    );

    const salvageResult = await executeTaskAndFulfill(
      engine,
      claimedSalvage.contract as unknown as ContractPayload,
      { execFile: hangingScript },
      {
        heartbeatIntervalMs: 150, // Ticks fast to reach renewals and exhaust quickly
        killGraceMs: 150,
        maxBufferBytes: 1024 * 1024,
      }
    );

    // Assert the full end-to-end CK-07 chain: window exhausted -> salvage triggered -> process killed -> final state
    assert.strictEqual(salvageResult.ok, false);
    assert.strictEqual(salvageResult.status, 'EXEC_WINDOW_EXHAUSTED');
    assert.strictEqual(salvageResult.salvaged, true, 'salvaged flag must be true');

    const salvageCheck = engine.inspectMeshState({ contract_id: cSalvage.contract_id });
    assert.strictEqual(salvageCheck.contracts.length, 1);
    const salvagedObj = salvageCheck.contracts[0].salvaged_result as {
      partial_stdout?: string;
      stdout_tail?: string;
      reason?: string;
    } | null;
    assert.ok(salvagedObj, 'Contract in DB must have salvaged_result recorded');
    const salvagedStdout = salvagedObj.partial_stdout ?? salvagedObj.stdout_tail ?? '';
    assert.ok(
      salvagedStdout.includes('CRITICAL STEP 2: Found potential security flaw in auth.ts'),
      'Salvaged output must contain partial stdout generated before freeze'
    );
    console.log('  PASS [13D - CK-07 Salvage Verification]: Output capture preserved with end-to-end assertions.');

    // -------------------------------------------------------------------------
    // 13E: CK-03: Optimistic concurrency collision resilience during heartbeat
    // -------------------------------------------------------------------------
    const cCollision = engine.dispatchContract({
      requester_agent: 'gui',
      target_agent: 'supervisor-worker',
      task_type: 'code_review',
      title: 'Concurrency Collision Test',
      context_summary: 'Verify supervisor handles external lease renewal gracefully',
      workspace_root: dir,
      pointers: [{ path: 'code.ts' }],
      exec_ttl_sec: 1,
    });
    const claimedCollision = await engine.pollNextTask({ agent_id: 'supervisor-worker' });
    assert.ok(claimedCollision.contract);
    const tokenCollision = claimedCollision.contract.claim_token;
    assert.ok(tokenCollision);

    // Run a script with executeTaskAndFulfill while triggering a concurrent extendTtl
    const collisionScript = path.join(dir, 'collision_worker.cjs');
    fs.writeFileSync(
      collisionScript,
      `
      setTimeout(() => {
        console.log(JSON.stringify({ result_summary: "Finished after concurrent extend" }));
        process.exit(0);
      }, 700);
      `
    );

    const collisionEvents: Record<string, unknown>[] = [];
    // Concurrent task: at 250ms, externally bump extend_count so the next tick experiences state mismatch
    setTimeout(() => {
      try {
        engine.extendTtl({
          contract_id: cCollision.contract_id,
          agent_id: 'supervisor-worker',
          claim_token: tokenCollision,
        });
      } catch {}
    }, 250);

    const collisionResult = await executeTaskAndFulfill(
      engine,
      claimedCollision.contract as unknown as ContractPayload,
      { execFile: collisionScript },
      {
        heartbeatIntervalMs: 200,
        onEvent: (ev) => collisionEvents.push(ev),
      }
    );

    assert.strictEqual(collisionResult.ok, true, `Worker must survive optimistic collision: ${collisionResult.error}`);
    assert.strictEqual(collisionResult.status, 'COMPLETED');

    // Supervisor inspects lease snapshot (CK-03)
    const snapshot = engine.getLeaseSnapshot(cCollision.contract_id);
    assert.ok(snapshot);
    assert.strictEqual(snapshot.status, 'COMPLETED');
    console.log('  PASS [13E - CK-03 Concurrency Collision]: Worker survived concurrent lease renewal and COMPLETED.');

    // -------------------------------------------------------------------------
    // 13F: CK-07 Engine recordSalvage method verification
    // -------------------------------------------------------------------------
    const cSalvageDirect = engine.dispatchContract({
      requester_agent: 'gui',
      target_agent: 'supervisor-worker',
      task_type: 'code_review',
      title: 'Direct Salvage Test',
      context_summary: 'Verify engine recordSalvage on active claim',
      workspace_root: dir,
      pointers: [{ path: 'code.ts' }],
    });
    const claimedDirect = await engine.pollNextTask({ agent_id: 'supervisor-worker' });
    assert.ok(claimedDirect.contract);
    const tokenDirect = claimedDirect.contract.claim_token;
    assert.ok(tokenDirect);

    const salvagePayload = {
      partial_stdout: 'CRITICAL STEP 1: Analyzed AST\nCRITICAL STEP 2: Found bug',
      partial_stderr: '',
      reason: 'TEST_SALVAGE',
      salvaged_at: Date.now(),
    };
    const salvageRes = engine.recordSalvage({
      contract_id: cSalvageDirect.contract_id,
      agent_id: 'supervisor-worker',
      claim_token: tokenDirect,
      salvage: salvagePayload,
    });
    assert.strictEqual(salvageRes, true);

    const inspected = engine.inspectMeshState({ contract_id: cSalvageDirect.contract_id });
    assert.strictEqual(inspected.contracts.length, 1);
    const inspectedRow = inspected.contracts[0];
    assert.ok(inspectedRow.salvaged_result);
    assert.strictEqual(
      (inspectedRow.salvaged_result as Record<string, unknown>).partial_stdout,
      salvagePayload.partial_stdout
    );
    // Contract status must remain CLAIMED (no state change)
    assert.strictEqual(inspectedRow.status, 'CLAIMED');
    console.log('  PASS [13F - CK-07/CK-09 Engine Record Salvage]: Preserved in DB without corrupting contract state machine.');

    engine.close();
  } finally {
    cleanup();
  }
}

async function test14_Step1ControlledDaemonAndCasLeases(): Promise<void> {
  console.log('\n[Test 14] Phase 3 Step 1: Controlled Daemon, CAS Leases & Declarative Config (ADR-0005)');
  const { dir: testDir, dbPath, cleanup } = createTempWorkspace('step1_daemon');

  try {
    const engine = new FerryCatEngine({ dbPath });

    // 14A: CAS Mutual Exclusion on daemon_locks
    const lease1 = engine.acquireDaemonLease({
      lock_id: 'test-lock',
      owner_token: 'instance-alpha',
      ttl_sec: 1, // 1 second short lease for test
      metadata: { role: 'primary' },
    });
    assert.strictEqual(lease1.ok, true);
    assert.strictEqual(lease1.owner_token, 'instance-alpha');

    // Instance Beta attempts to preempt while Alpha's lease is valid -> must fail cleanly
    const lease2 = engine.acquireDaemonLease({
      lock_id: 'test-lock',
      owner_token: 'instance-beta',
      ttl_sec: 1,
    });
    assert.strictEqual(lease2.ok, false);
    assert.ok(lease2.message?.includes('instance-alpha'));
    console.log('  PASS [14A - CAS Lease Mutual Exclusion]: Instance Alpha acquired lease; Instance Beta was deterministically rejected.');

    // 14B: Heartbeat renewal
    const renew1 = engine.renewDaemonLease({
      lock_id: 'test-lock',
      owner_token: 'instance-alpha',
      ttl_sec: 2,
    });
    assert.strictEqual(renew1.ok, true);

    // Imposter renewal fails
    const renewImposter = engine.renewDaemonLease({
      lock_id: 'test-lock',
      owner_token: 'instance-beta',
      ttl_sec: 2,
    });
    assert.strictEqual(renewImposter.ok, false);
    console.log('  PASS [14B - CAS Lease Renewal]: Valid owner renewed lease; invalid owner rejected.');

    // 14C: Failover on Expiry (wait for TTL to lapse)
    await sleep(2100);
    const leaseBetaAfterExpiry = engine.acquireDaemonLease({
      lock_id: 'test-lock',
      owner_token: 'instance-beta',
      ttl_sec: 5,
    });
    assert.strictEqual(leaseBetaAfterExpiry.ok, true);
    assert.strictEqual(leaseBetaAfterExpiry.owner_token, 'instance-beta');
    console.log('  PASS [14C - Expiry Failover]: Expired lease automatically yielded to Instance Beta via atomic CAS UPSERT.');

    // 14D: Explicit release
    const relRes = engine.releaseDaemonLease({
      lock_id: 'test-lock',
      owner_token: 'instance-beta',
    });
    assert.strictEqual(relRes.ok, true);
    const inspectAfterRel = engine.inspectDaemonLease('test-lock');
    assert.strictEqual(inspectAfterRel, null);
    console.log('  PASS [14D - Lease Release]: Voluntary release cleared lock record.');

    // 14E: Config File Loading & Declarative Dispatch
    const dummyScript = path.join(testDir, 'handler.cjs');
    fs.writeFileSync(
      dummyScript,
      `const fs = require('fs');
       const input = fs.readFileSync(0, 'utf8');
       const contract = JSON.parse(input);
       console.log(JSON.stringify({
         result_summary: "Automated handler completed for " + contract.contract_id,
         structured_output: { executed: true, target: contract.target_agent }
       }));
      `
    );

    const configPath = path.join(testDir, 'ferrycat.config.json');
    const configContent = {
      version: 1,
      daemon: {
        lock_id: 'test-daemon',
        lease_ttl_sec: 10,
        heartbeat_interval_ms: 2000,
        poll_interval_ms: 500,
        notify: false,
      },
      agents: {
        'daemon-worker': {
          handlers: {
            implementation: {
              exec_file: dummyScript,
            },
          },
        },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(configContent, null, 2));

    const p1 = path.join(testDir, 'target.ts');
    fs.writeFileSync(p1, 'export const x = 1;', 'utf8');
    const dispatchRes = engine.dispatchContract({
      requester_agent: 'daemon-requester',
      target_agent: 'daemon-worker',
      task_type: 'implementation',
      title: 'Config-driven daemon test',
      context_summary: 'Run declarative handler via ferrycat daemon',
      workspace_root: testDir,
      pointers: [{ path: 'target.ts' }],
    });

    const { FerryCatDaemon } = await import('../src/daemon.js');
    const daemon = new FerryCatDaemon({
      configPath,
      dbPath,
      notify: false,
    });

    const cycleRes = await daemon.pollAndDispatchOnce();
    assert.strictEqual(cycleRes.processed, true);
    assert.strictEqual(cycleRes.contract_id, dispatchRes.contract_id);
    assert.strictEqual(cycleRes.status, 'COMPLETED');

    const inspectedContract = engine.inspectMeshState({ contract_id: dispatchRes.contract_id });
    assert.strictEqual(inspectedContract.contracts[0].status, 'COMPLETED');
    assert.strictEqual(
      (inspectedContract.contracts[0].structured_output as Record<string, unknown>).executed,
      true
    );
    console.log('  PASS [14E - Config-driven Handler Dispatch]: FerryCatDaemon executed declared handler and COMPLETED contract.');

    daemon.releaseLease();
    daemon.engine.close();

    // 14F: Multi-Daemon Token Independence & Selective Task Polling (WorkBuddy P1 Fix)
    const daemon1 = new FerryCatDaemon({ configPath, dbPath, notify: false });
    const daemon2 = new FerryCatDaemon({ configPath, dbPath, notify: false });
    assert.notStrictEqual(daemon1.ownerToken, daemon2.ownerToken);
    assert.strictEqual(daemon1.acquireLease(), true);
    // daemon2 must not acquire because ownerTokens are cryptographically distinct
    assert.strictEqual(daemon2.acquireLease(), false);

    // Unhandled task type (code_review) must NOT be claimed by daemon-worker (which only configured implementation)
    // The contract must stay cleanly in SUBMITTED state for an appropriate worker rather than being killed (P1 fix)
    const unhandledDispatch = engine.dispatchContract({
      requester_agent: 'daemon-requester',
      target_agent: 'daemon-worker',
      task_type: 'code_review', // Only implementation was configured
      title: 'Selective task type polling test',
      context_summary: 'Test selective polling leaves contract in queue',
      workspace_root: testDir,
      pointers: [{ path: 'target.ts' }],
    });
    const unhandledCycle = await daemon1.pollAndDispatchOnce();
    assert.strictEqual(unhandledCycle.processed, false);
    assert.strictEqual(unhandledCycle.reason, 'NO_TASK_AVAILABLE');
    const inspectedUnhandled = engine.inspectMeshState({ contract_id: unhandledDispatch.contract_id });
    assert.strictEqual(inspectedUnhandled.contracts[0].status, 'SUBMITTED');
    console.log('  PASS [14F - Selective Task Polling & Multi-Daemon Token Isolation]: Contracts for unconfigured tasks remain SUBMITTED in queue.');

    // 14G: ADR-0005 Configuration Anti-Drift Verification
    const { FerryCatConfigFileSchema } = await import('../src/schemas.js');
    const adrFiles = [
      path.resolve(__dirname, '../docs/adr/0005-controlled-daemon-and-process-supervision.md'),
      path.resolve(__dirname, '../docs/adr/0005-controlled-daemon-and-process-supervision_zh.md'),
    ];
    for (const adrPath of adrFiles) {
      const adrContent = fs.readFileSync(adrPath, 'utf8');
      const jsonMatch = adrContent.match(/```json\s*([\s\S]*?)\s*```/);
      assert.ok(jsonMatch, 'ADR file ' + path.basename(adrPath) + ' must contain a ```json configuration snippet');
      const rawJson = JSON.parse(jsonMatch[1]);
      const parsedAdrConfig = FerryCatConfigFileSchema.parse(rawJson);
      assert.strictEqual(parsedAdrConfig.version, 1);
      assert.strictEqual(parsedAdrConfig.daemon.lease_ttl_sec, 30);
      assert.strictEqual(parsedAdrConfig.agents.workbuddy?.handlers.code_review?.exec_file, './scripts/review-handler.js');
    }

    const exampleConfigPath = path.resolve(__dirname, '../ferrycat.config.example.json');
    const exampleRaw = fs.readFileSync(exampleConfigPath, 'utf8');
    const parsedExample = FerryCatConfigFileSchema.parse(JSON.parse(exampleRaw));
    assert.strictEqual(parsedExample.version, 1);
    console.log('  PASS [14G - ADR-0005 Config Anti-Drift]: Real markdown documentation and example configuration parsed and verified strictly.');

    daemon1.releaseLease();
    daemon1.engine.close();
    daemon2.engine.close();
    engine.close();
  } finally {
    cleanup();
  }
}

async function test15_DemoSandboxSimulation(): Promise<void> {
  console.log('\n[Test 15] Zero-Config Sandbox Demo: Isolation, Self-Cleanup & Structured Contract (REQ-EXP-01)');
  const { runDemo } = await import('../src/demo.js');

  // 15A: --json mode drives the real lifecycle and stays silent on stdout
  const captured: string[] = [];
  const jsonRun = await runDemo({
    json: true,
    execDelayMs: 0,
    write: (line) => captured.push(line),
  });

  assert.strictEqual(jsonRun.ok, true, 'demo must report ok=true');
  assert.strictEqual(jsonRun.status, 'COMPLETED', 'demo must reach terminal COMPLETED');
  assert.strictEqual(jsonRun.steps.length, 4, 'demo must expose exactly 4 lifecycle steps');
  assert.deepStrictEqual(
    jsonRun.steps.map((s) => s.index),
    [1, 2, 3, 4],
    'demo steps must be ordered 1..4'
  );
  assert.strictEqual(jsonRun.dirty_files, 0, 'TOCTOU re-verification must report 0 dirty files');
  assert.strictEqual(jsonRun.verdict, 'CHANGES_REQUESTED', 'sample source must yield one advisory finding');
  assert.strictEqual(jsonRun.issues.length, 1, 'handler must find exactly one loose-equality issue');
  assert.match(jsonRun.issues[0], /calc\.ts:6/, 'finding must point at the loose-equality line');
  assert.ok(jsonRun.contract_id.startsWith('fc_'), 'demo must produce a real contract id');
  assert.match(jsonRun.claim_token, /^[0-9a-f-]{36}$/, 'demo must expose a real UUID lease token');
  assert.strictEqual(captured.length, 0, 'json mode must not write any human-readable output');
  console.log('  PASS [15A - Lifecycle & JSON Silence]: 4-step lifecycle completed; json mode emitted zero human lines.');

  // 15B: default mode removes its sandbox
  assert.strictEqual(jsonRun.sandbox_kept, false, 'sandbox_kept must default to false');
  assert.strictEqual(
    fs.existsSync(jsonRun.sandbox),
    false,
    'sandbox must be removed after a successful run (zero pollution)'
  );
  console.log('  PASS [15B - Sandbox Self-Cleanup]: temporary sandbox removed after run.');

  // 15C: the demo never touches FERRYCAT_DB_PATH or the real mesh.db
  const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ferrycat-test-demo-sentinel-'));
  const sentinelDb = path.join(sentinelDir, 'sentinel-mesh.db');
  const prevDbEnv = process.env.FERRYCAT_DB_PATH;
  process.env.FERRYCAT_DB_PATH = sentinelDb;
  try {
    const sentinelRun = await runDemo({ json: true, execDelayMs: 0 });
    assert.strictEqual(sentinelRun.ok, true, 'demo must succeed under a hostile FERRYCAT_DB_PATH');
    assert.strictEqual(
      fs.existsSync(sentinelDb),
      false,
      'demo must not create or touch the database named by FERRYCAT_DB_PATH'
    );
  } finally {
    if (prevDbEnv === undefined) {
      delete process.env.FERRYCAT_DB_PATH;
    } else {
      process.env.FERRYCAT_DB_PATH = prevDbEnv;
    }
    fs.rmSync(sentinelDir, { recursive: true, force: true });
  }
  console.log('  PASS [15C - Zero Pollution]: FERRYCAT_DB_PATH sentinel untouched; sandbox is fully self-contained.');

  // 15D: --keep preserves a complete, inspectable sandbox under os.tmpdir()
  const keptRun = await runDemo({ json: true, keep: true, execDelayMs: 0 });
  try {
    assert.strictEqual(keptRun.sandbox_kept, true, 'sandbox_kept must reflect --keep');
    assert.ok(fs.existsSync(keptRun.sandbox), 'kept sandbox must survive the run');
    for (const rel of ['demo-mesh.db', 'demo-handler.cjs', path.join('src', 'calc.ts')]) {
      assert.ok(
        fs.existsSync(path.join(keptRun.sandbox, rel)),
        `kept sandbox must contain "${rel}" for manual inspection`
      );
    }
    assert.ok(
      path.resolve(keptRun.sandbox).startsWith(path.resolve(os.tmpdir())),
      'sandbox must live under the OS temp dir, never inside the repository'
    );
  } finally {
    fs.rmSync(keptRun.sandbox, { recursive: true, force: true });
  }
  console.log('  PASS [15D - Keep Mode]: sandbox retained with db + handler + sample source for inspection.');

  // 15E: human mode renders the four-step story without ANSI noise when color is off
  const humanLines: string[] = [];
  const humanRun = await runDemo({
    json: false,
    color: false,
    execDelayMs: 0,
    write: (line) => humanLines.push(line),
  });
  const human = humanLines.join('\n');
  assert.strictEqual(humanRun.ok, true, 'human mode must succeed');
  for (const title of [
    'Contract Dispatched',
    'Contract Claimed',
    'Execution & Schema Check',
    'Contract Completed',
  ]) {
    assert.ok(human.includes(title), `human output must mention "${title}"`);
  }
  assert.ok(
    human.includes('End-to-end multi-agent handoff verified successfully'),
    'human output must close with the success banner'
  );
  assert.ok(
    !human.includes('\u001b['),
    'color:false must emit no ANSI escape sequences (piped/CI-safe)'
  );
  console.log('  PASS [15E - Terminal Story]: 4 steps rendered, success banner present, ANSI-free when color is off.');

  // 15F: CLI wiring — help lists the subcommand and `demo --json` is machine parseable end to end
  const cliPath = path.resolve('dist/cli.js');
  const execCli = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        ['--experimental-sqlite', cliPath, ...args],
        { env: { ...process.env, AGENT_NAME: '', FERRYCAT_DB_PATH: '' } },
        (err, stdout, stderr) => resolve({ code: err ? ((err.code as number) ?? 1) : 0, stdout, stderr })
      );
    });

  const helpRes = await execCli(['--help']);
  assert.strictEqual(helpRes.code, 0, helpRes.stderr);
  assert.ok(helpRes.stdout.includes('demo'), 'global help must list the demo subcommand');

  const demoHelpRes = await execCli(['demo', '--help']);
  assert.strictEqual(demoHelpRes.code, 0, demoHelpRes.stderr);
  for (const flag of ['--proposal', '--json', '--keep', '--no-color']) {
    assert.ok(demoHelpRes.stdout.includes(flag), `demo --help must document ${flag}`);
  }

  const cliDemoRes = await execCli(['demo', '--json']);
  assert.strictEqual(cliDemoRes.code, 0, cliDemoRes.stderr);
  const cliDemoJson = JSON.parse(cliDemoRes.stdout) as { ok: boolean; status: string; steps: unknown[] };
  assert.strictEqual(cliDemoJson.ok, true, 'CLI demo must exit with ok=true');
  assert.strictEqual(cliDemoJson.status, 'COMPLETED', 'CLI demo must reach COMPLETED');
  assert.strictEqual(cliDemoJson.steps.length, 4, 'CLI demo must report 4 steps');

  // Verify bin/ferrycat.js wrapper also cleanly routes `demo` subcommand
  const binWrapperPath = path.resolve('bin/ferrycat.js');
  const execBin = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [binWrapperPath, ...args],
        { env: { ...process.env, AGENT_NAME: '', FERRYCAT_DB_PATH: '' } },
        (err, stdout, stderr) => resolve({ code: err ? ((err.code as number) ?? 1) : 0, stdout, stderr })
      );
    });

  const binDemoRes = await execBin(['demo', '--json']);
  assert.strictEqual(binDemoRes.code, 0, binDemoRes.stderr);
  const binDemoJson = JSON.parse(binDemoRes.stdout) as { ok: boolean; status: string };
  assert.strictEqual(binDemoJson.ok, true, 'bin/ferrycat.js wrapper must execute demo subcommand cleanly');

  // The wrapper's *other* direction is the risky one: MCP-server argv shapes must still land on
  // dist/index.js. If the subcommand predicate ever inverts, every IDE integration dies while the
  // demo keeps working — which is exactly the failure mode a demo-only assertion would hide.
  const binMcpHelp = await execBin(['--help']);
  assert.strictEqual(binMcpHelp.code, 0, binMcpHelp.stderr);
  assert.ok(
    binMcpHelp.stdout.includes('MCP Stdio Server'),
    '--help must still route to the MCP server entry (not the CLI help tree)'
  );
  assert.ok(
    binMcpHelp.stdout.includes('demo'),
    'MCP help must advertise the demo subcommand so `npx ferrycat demo` is discoverable'
  );

  const binVersion = await execBin(['--version']);
  assert.strictEqual(binVersion.code, 0, binVersion.stderr);
  assert.strictEqual(
    binVersion.stdout.trim(),
    PKG_VERSION,
    'wrapper --version must report the real package version'
  );

  // Zero argv => MCP server. With stdin closed it must terminate cleanly, never dump a stack trace.
  const binNoArgs = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [binWrapperPath], {
      env: { ...process.env, AGENT_NAME: '', FERRYCAT_DB_PATH: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.end(); // EOF: an MCP stdio server should shut down instead of hanging
    child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }));
  });
  assert.strictEqual(binNoArgs.code, 0, `bare \`ferrycat\` must exit cleanly: ${binNoArgs.stderr}`);
  assert.ok(
    !binNoArgs.stderr.includes('ERR_SQLITE') && !binNoArgs.stderr.includes('at async'),
    'bare `ferrycat` must not surface an unhandled error when stdin closes'
  );

  console.log(
    '  PASS [15F - CLI Wiring]: help tree documents demo; `demo --json` parses to a COMPLETED contract; wrapper still routes bare/--help/--version to the MCP server.'
  );

  // 15G: --proposal mode runs the 5-step ADR-0007 zero-write proposal + atomic git apply walkthrough
  const propDemoRun = await runDemo({ proposal: true, json: true, keep: true, execDelayMs: 0 });
  try {
    assert.strictEqual(propDemoRun.ok, true, 'proposal demo must report ok=true');
    assert.strictEqual(propDemoRun.mode, 'proposal');
    assert.strictEqual(propDemoRun.status, 'COMPLETED');
    assert.strictEqual(propDemoRun.proposal_applied, true);
    assert.strictEqual(propDemoRun.proposed_patch_sha256?.length, 64);
    assert.strictEqual(propDemoRun.steps.length, 5, 'proposal demo must expose 5 lifecycle steps');
    const patchedCalc = fs.readFileSync(path.join(propDemoRun.sandbox, 'src', 'calc.ts'), 'utf8');
    assert.ok(patchedCalc.includes('if (b === 0)'), 'proposal demo must apply strict === fix to sandbox calc.ts');
  } finally {
    fs.rmSync(propDemoRun.sandbox, { recursive: true, force: true });
  }
  const cliPropDemoRes = await execCli(['demo', '--proposal', '--json']);
  assert.strictEqual(cliPropDemoRes.code, 0, cliPropDemoRes.stderr);
  const cliPropDemoJson = JSON.parse(cliPropDemoRes.stdout) as { ok: boolean; mode: string; proposal_applied: boolean; steps: unknown[] };
  assert.strictEqual(cliPropDemoJson.ok, true);
  assert.strictEqual(cliPropDemoJson.mode, 'proposal');
  assert.strictEqual(cliPropDemoJson.proposal_applied, true);
  assert.strictEqual(cliPropDemoJson.steps.length, 5);
  console.log('  PASS [15G - Proposal Demo Walkthrough]: 5-step zero-write proposal + git apply sandbox demo verified via API and CLI.');
}

async function test16_DesktopNotificationAndWebhook(): Promise<void> {
  console.log('\n[Test 16] FC-403: Native Desktop Notifications & Local Webhook Dispatch');
  const http = await import('node:http');
  const {
    notifyOperator,
    dispatchWebhook,
    setNotifyWebhook,
    getNotifyWebhook,
    resolveNativeCommand,
  } = await import('../src/daemon.js');

  const received: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        received.push(JSON.parse(body) as Record<string, unknown>);
      } catch {
        received.push({ __unparsable: body });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'mock webhook server must bind a port');
  const port = address.port;
  const hookUrl = `http://127.0.0.1:${port}/ferrycat-events`;

  try {
    // 16A: real HTTP delivery with the full five-field envelope
    const delivered = await dispatchWebhook(hookUrl, {
      event: 'TEST_EVENT',
      title: 'Webhook Probe',
      message: 'payload shape verification',
      timestamp: new Date().toISOString(),
      level: 'warn',
    });
    assert.strictEqual(delivered, true, 'webhook delivery must report success on HTTP 200');
    assert.strictEqual(received.length, 1, 'mock server must receive exactly one POST');
    const envelope = received[0];
    for (const field of ['event', 'title', 'message', 'timestamp', 'level']) {
      assert.ok(field in envelope, `webhook payload must contain "${field}"`);
    }
    assert.strictEqual(envelope.event, 'TEST_EVENT');
    assert.strictEqual(envelope.title, 'Webhook Probe');
    assert.strictEqual(envelope.level, 'warn');
    assert.ok(
      !Number.isNaN(Date.parse(String(envelope.timestamp))),
      'webhook timestamp must be ISO-8601 parseable'
    );
    console.log('  PASS [16A - Webhook Delivery]: real HTTP POST received with event/title/message/timestamp/level.');

    // 16B: unreachable endpoint degrades to false without throwing
    const deadDelivered = await dispatchWebhook(
      'http://127.0.0.1:1/unreachable',
      {
        event: 'DEAD_EVENT',
        title: 'Dead',
        message: 'no listener',
        timestamp: new Date().toISOString(),
        level: 'error',
      },
      500
    );
    assert.strictEqual(deadDelivered, false, 'unreachable webhook must resolve false, never throw');
    console.log('  PASS [16B - Webhook Fault Tolerance]: unreachable endpoint returned false silently within the timeout.');

    // 16C: notifyOperator must stay non-blocking and never throw when every channel fails
    setNotifyWebhook(undefined);
    const startedAt = Date.now();
    assert.doesNotThrow(() => {
      notifyOperator('Lease Lost', 'synthetic failure probe', {
        webhookUrl: 'http://127.0.0.1:1/also-dead',
        native: false,
      });
    }, 'notifyOperator must swallow webhook failures');
    const elapsed = Date.now() - startedAt;
    assert.ok(
      elapsed < 500,
      `notifyOperator must return immediately (took ${elapsed}ms); a blocking notify would stall the daemon loop`
    );
    console.log(`  PASS [16C - Non-Blocking & Silent]: returned in ${elapsed}ms with a dead webhook and no throw.`);

    // 16D: resolution precedence (explicit > process-level config > env) and schema strictness
    const { FerryCatConfigFileSchema } = await import('../src/schemas.js');

    const parsedCfg = FerryCatConfigFileSchema.parse({
      daemon: { webhook_url: 'http://127.0.0.1:9999/from-config' },
    });
    assert.strictEqual(
      parsedCfg.daemon.webhook_url,
      'http://127.0.0.1:9999/from-config',
      'DaemonConfigSchema must accept webhook_url'
    );
    assert.strictEqual(
      FerryCatConfigFileSchema.parse({}).daemon.webhook_url,
      undefined,
      'webhook_url must stay optional for backward compatibility'
    );
    assert.throws(
      () => FerryCatConfigFileSchema.parse({ daemon: { webhook_url: 'not-a-url' } }),
      'webhook_url must reject non-URL values'
    );

    setNotifyWebhook('http://127.0.0.1:9999/registered');
    assert.strictEqual(getNotifyWebhook(), 'http://127.0.0.1:9999/registered');
    setNotifyWebhook('   ');
    assert.strictEqual(getNotifyWebhook(), undefined, 'blank registration must clear the endpoint');

    // A notify with no explicit url falls back to the process-level registration.
    notifyOperator('Task Finished', 'fallback probe', { native: false });
    setNotifyWebhook(undefined);

    const exampleRaw = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../ferrycat.config.example.json'), 'utf8')
    ) as { daemon?: { webhook_url?: string } };
    assert.ok(
      typeof exampleRaw.daemon?.webhook_url === 'string',
      'ferrycat.config.example.json must document webhook_url'
    );
    assert.doesNotThrow(
      () => FerryCatConfigFileSchema.parse(exampleRaw),
      'example config must remain schema-valid after adding webhook_url'
    );
    console.log('  PASS [16D - Config Resolution]: schema accepts webhook_url, rejects bad URLs, and stays backward compatible.');

    // 16E: Cross-platform native command escaping (win32 PowerShell here-string & darwin argv)
    const hostileTitle = `Title "'@\n$(evil) <tag>`;
    const hostileMsg = `Msg "'@\nInvoke-Expression 'bad'`;
    const winCmd = resolveNativeCommand(hostileTitle, hostileMsg, 'win32');
    assert.strictEqual(winCmd.cmd, 'powershell');
    const psScript = winCmd.args[winCmd.args.length - 1];
    assert.ok(
      !psScript.includes('\n\'@\nInvoke-Expression'),
      'win32 toast XML must escape single quotes to &apos; so here-string cannot be escaped'
    );
    assert.ok(psScript.includes('&apos;@'), 'escaped XML entity must be present');

    const macCmd = resolveNativeCommand(hostileTitle, hostileMsg, 'darwin');
    assert.strictEqual(macCmd.cmd, 'osascript');
    assert.strictEqual(macCmd.args[macCmd.args.length - 2], hostileTitle);
    assert.strictEqual(macCmd.args[macCmd.args.length - 1], hostileMsg);
    assert.ok(
      macCmd.args.includes('on run argv'),
      'darwin toast must pass title/message via argv rather than string interpolation'
    );

    const linuxCmd = resolveNativeCommand(hostileTitle, hostileMsg, 'linux');
    assert.strictEqual(linuxCmd.cmd, 'notify-send');
    assert.deepStrictEqual(linuxCmd.args, ['--app-name=FerryCat', hostileTitle, hostileMsg]);
    console.log('  PASS [16E - Native Command Hardening]: win32/darwin/linux commands verified against injection.');

    // 16F: Mutation task ('implementation' | 'test_generation') post-edit fulfillment & dual SHA-256 audit trail
    const { dir: mutDir, dbPath: mutDbPath, cleanup: mutCleanup } = createTempWorkspace('mutation-fulfill');
    const mutEngine = new FerryCatEngine({
      dbPath: mutDbPath,
      defaultAgentName: 'antigravity',
      fingerprintRetryDelayMs: 5,
    });
    try {
      const targetFile = path.join(mutDir, 'feature.ts');
      const newArtifactFile = path.join(mutDir, 'feature.test.ts');
      const preContent = 'export const status = "todo";\n';
      const postContent = 'export const status = "implemented";\nexport function runFeature(): boolean { return true; }\n';
      const artifactContent = 'import { runFeature } from "./feature.js";\nconsole.log(runFeature());\n';
      fs.writeFileSync(targetFile, preContent, 'utf8');

      const preSha = crypto.createHash('sha256').update(Buffer.from(preContent, 'utf8')).digest('hex');
      const postSha = crypto.createHash('sha256').update(Buffer.from(postContent, 'utf8')).digest('hex');
      const artifactSha = crypto.createHash('sha256').update(Buffer.from(artifactContent, 'utf8')).digest('hex');

      const dispatchedMut = mutEngine.dispatchContract({
        target_agent: 'workbuddy',
        task_type: 'implementation',
        title: 'Implement runFeature in feature.ts',
        context_summary: 'Modify feature.ts and add feature.test.ts',
        workspace_root: mutDir,
        pointers: [{ path: 'feature.ts' }],
      });

      const polledMut = await mutEngine.pollNextTask({ agent_id: 'workbuddy' });
      assert.strictEqual(polledMut.has_task, true);
      assert.strictEqual(polledMut.status, 'CLAIMED');
      const mutClaimToken = polledMut.contract?.claim_token;

      // Worker modifies pointer file on disk and creates a new test artifact file
      fs.writeFileSync(targetFile, postContent, 'utf8');
      fs.writeFileSync(newArtifactFile, artifactContent, 'utf8');

      // Pre-flight verifyContract on CLAIMED implementation task should be valid & fulfillable while reporting modified files
      const preflight = mutEngine.verifyContract({
        contract_id: dispatchedMut.contract_id,
        agent_id: 'workbuddy',
      });
      assert.strictEqual(preflight.valid, true, 'CLAIMED implementation task with edited pointer file must be valid');
      assert.strictEqual(preflight.fulfillable, true, 'CLAIMED implementation task with edited pointer file must be fulfillable');
      assert.strictEqual(preflight.dirty_files.length, 1);
      assert.strictEqual(preflight.dirty_files[0].path, 'feature.ts');

      // Fulfill contract: must succeed and commit post-mutation SHA-256 into verified_sha256
      const fulfilledMut = mutEngine.fulfillContract({
        contract_id: dispatchedMut.contract_id,
        agent_id: 'workbuddy',
        claim_token: mutClaimToken,
        result_summary: 'Implemented runFeature and added unit test',
        artifacts_pointers: [
          { path: 'feature.ts', description: 'Implemented runFeature' },
          { path: 'feature.test.ts', description: 'Added unit test' },
        ],
      });
      assert.strictEqual(fulfilledMut.ok, true);
      assert.strictEqual(fulfilledMut.status, 'COMPLETED');

      const inspectedMut = mutEngine.inspectMeshState({ contract_id: dispatchedMut.contract_id });
      const completedContract = inspectedMut.contracts[0] as any;
      assert.strictEqual(completedContract.status, 'COMPLETED');
      assert.strictEqual(
        completedContract.pointers[0].sha256,
        preSha,
        'pointers[0].sha256 must preserve the pre-mutation baseline SHA-256'
      );
      assert.strictEqual(
        completedContract.verified_sha256?.['feature.ts'],
        postSha,
        'verified_sha256["feature.ts"] must record the post-mutation SHA-256'
      );
      assert.strictEqual(
        completedContract.verified_sha256?.['feature.test.ts'],
        artifactSha,
        'verified_sha256["feature.test.ts"] must record the new artifact SHA-256'
      );
      assert.notStrictEqual(preSha, postSha);

      // Post-completion verifyContract on COMPLETED mutation contract must validate against verified_sha256 (valid: true, fulfillable: false)
      const postVerify = mutEngine.verifyContract({
        contract_id: dispatchedMut.contract_id,
        agent_id: 'antigravity',
      });
      assert.strictEqual(postVerify.valid, true, 'COMPLETED mutation contract must verify as valid against verified_sha256');
      assert.strictEqual(postVerify.fulfillable, false);
      assert.strictEqual(postVerify.dirty_files.length, 0);

      // Modifying a delivered file AFTER completion must be caught as post-completion drift
      fs.writeFileSync(targetFile, postContent + '// tampered after completion\n', 'utf8');
      const driftedPostVerify = mutEngine.verifyContract({
        contract_id: dispatchedMut.contract_id,
        agent_id: 'antigravity',
      });
      assert.strictEqual(driftedPostVerify.valid, false, 'Post-completion tampering must fail verifyContract');
      assert.strictEqual(driftedPostVerify.dirty_files[0].path, 'feature.ts');
      fs.writeFileSync(targetFile, postContent, 'utf8');

      // Regression control: read-only code_review task modifying pointer file MUST still be blocked by TOCTOU guard
      const roDispatch = mutEngine.dispatchContract({
        target_agent: 'workbuddy',
        task_type: 'code_review',
        title: 'Read-only regression control',
        context_summary: 'Ensure code_review remains strictly immutable under ADR-0004',
        workspace_root: mutDir,
        pointers: [{ path: 'feature.ts' }],
      });
      const roPolled = await mutEngine.pollNextTask({ agent_id: 'workbuddy' });
      fs.writeFileSync(targetFile, postContent + '// illegal review edit\n', 'utf8');
      const roFulfill = mutEngine.fulfillContract({
        contract_id: roDispatch.contract_id,
        agent_id: 'workbuddy',
        claim_token: roPolled.contract?.claim_token,
        result_summary: 'Edited file during review',
      });
      assert.strictEqual(roFulfill.ok, false, 'code_review must reject disk edits');
      assert.strictEqual(roFulfill.status, 'RETRY_NEEDED');
      assert.strictEqual(roFulfill.dirty_files?.[0].reason, 'SIZE_MISMATCH');
      fs.writeFileSync(targetFile, postContent, 'utf8');
      mutEngine.releaseContract({
        contract_id: roDispatch.contract_id,
        agent_id: 'workbuddy',
        claim_token: roPolled.contract?.claim_token,
        reason: 'test cleanup',
      });

      // Security & missing artifact guards on mutation path (SECURITY_REJECTED + non-existent artifact FILE_MISSING + no-op warning)
      const secDispatch = mutEngine.dispatchContract({
        target_agent: 'workbuddy',
        task_type: 'implementation',
        title: 'Security & missing artifact guard on mutation path',
        context_summary: 'Verify SECURITY_REJECTED and missing artifact FILE_MISSING',
        workspace_root: mutDir,
        pointers: [{ path: 'feature.ts' }],
      });
      // Skip the released roDispatch by polling until secDispatch is claimed
      let secPolled = await mutEngine.pollNextTask({ agent_id: 'workbuddy' });
      if (secPolled.contract?.contract_id === roDispatch.contract_id) {
        mutEngine.failContract({
          contract_id: roDispatch.contract_id,
          agent_id: 'workbuddy',
          claim_token: secPolled.contract.claim_token,
          reason: 'skip roDispatch',
        });
        secPolled = await mutEngine.pollNextTask({ agent_id: 'workbuddy' });
      }
      assert.strictEqual(secPolled.contract?.contract_id, secDispatch.contract_id);

      // Strike 1: SECURITY_REJECTED via sensitive artifact pointer (.env)
      const secFulfill = mutEngine.fulfillContract({
        contract_id: secDispatch.contract_id,
        agent_id: 'workbuddy',
        claim_token: secPolled.contract?.claim_token,
        result_summary: 'Attempted to attach .env as artifact',
        artifacts_pointers: [{ path: '.env', description: 'secret file' }],
      });
      assert.strictEqual(secFulfill.ok, false);
      assert.strictEqual(secFulfill.status, 'RETRY_NEEDED');
      assert.strictEqual(secFulfill.dirty_files?.[0].reason, 'SECURITY_REJECTED');

      // Clean no-op fulfillment after Strike 1 should succeed with no-op warning in message
      const noOpFulfill = mutEngine.fulfillContract({
        contract_id: secDispatch.contract_id,
        agent_id: 'workbuddy',
        claim_token: secPolled.contract?.claim_token,
        result_summary: 'Verified no changes needed',
      });
      assert.strictEqual(noOpFulfill.ok, true);
      assert.strictEqual(noOpFulfill.status, 'COMPLETED');
      assert.strictEqual(noOpFulfill.no_op, true, 'No-op mutation fulfillment must set structured no_op: true');
      assert.ok(noOpFulfill.message.includes('WARNING: no-op fulfillment'), 'No-op mutation fulfillment must include warning');

      // Deleting a pointer file or declaring a non-existent artifact during a mutation task must fail with FILE_MISSING
      const delDispatch = mutEngine.dispatchContract({
        target_agent: 'workbuddy',
        task_type: 'test_generation',
        title: 'Deleted pointer & phantom artifact guard test',
        context_summary: 'Ensure deleting a pointer file or declaring phantom artifact blocks fulfillment',
        workspace_root: mutDir,
        pointers: [{ path: 'feature.ts' }],
      });
      const delPolled = await mutEngine.pollNextTask({ agent_id: 'workbuddy' });
      const phantomFulfill = mutEngine.fulfillContract({
        contract_id: delDispatch.contract_id,
        agent_id: 'workbuddy',
        claim_token: delPolled.contract?.claim_token,
        result_summary: 'Declared phantom artifact',
        artifacts_pointers: [{ path: 'does-not-exist.test.ts', description: 'phantom test' }],
      });
      assert.strictEqual(phantomFulfill.ok, false);
      assert.strictEqual(phantomFulfill.status, 'RETRY_NEEDED');
      assert.strictEqual(phantomFulfill.dirty_files?.[0].reason, 'FILE_MISSING');
      console.log('  PASS [16F - Mutation Task Fulfillment]: post-COMPLETED verify, read-only regression control, SECURITY_REJECTED, phantom artifact FILE_MISSING, and no-op warning verified.');
    } finally {
      mutEngine.close();
      mutCleanup();
    }
  } finally {
    setNotifyWebhook(undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function test17_StaticAnalysisGate(): Promise<void> {
  console.log('\n[Test 17] Static Analysis Gate & Verification Harness (Phase 3 Step 2)');
  const gate = (await import('../scripts/static-analysis-gate.cjs' as string)) as any;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ferrycat-test17-'));

  try {
    // 17A: False Positive Guard
    const fpFile = path.join(tempDir, 'fp.ts');
    fs.writeFileSync(
      fpFile,
      [
        'const svc = "disk-usage-monitoring-agent";',
        'const doc = "risk-management-platform-notes";',
        'const f = "mask-sensitive-data-before-logging";',
        'const q = "task-queue-worker-config-identifier";',
        'function f(s){ return /a==b/.test(s); }',
        'const msg = `line one\n a == b \nline three`;',
        'const flag = true; // compare a == b',
        '/* block comment a == b */',
        'const debuggerFlag = true;',
        'obj.eval("test");',
      ].join('\n')
    );
    const fpRes = gate.runAnalysis(tempDir, ['fp.ts']);
    assert.strictEqual(fpRes.approved, true);
    assert.strictEqual(fpRes.errorCount, 0);
    assert.strictEqual(fpRes.warningCount, 0);
    assert.strictEqual(fpRes.findings.length, 0);
    console.log('  PASS [17A - False-Positive Guard]: string tokens (task-, disk-), regex literals, multi-line templates, and comments passed with 0 findings.');

    // 17B: True-Positive Secret Detection
    const secFile = path.join(tempDir, 'sec.ts');
    fs.writeFileSync(
      secFile,
      [
        'const k1 = "sk-proj-AbCdEf0123456789AbCdEf0123456789";',
        'const k2 = "sk-svcacct-AbCdEf0123456789AbCdEf0123456789";',
        'const k3 = "sk-AbCdEf0123456789AbCdEf0123456789";',
      ].join('\n')
    );
    const secRes = gate.runAnalysis(tempDir, ['sec.ts']);
    assert.strictEqual(secRes.approved, false);
    assert.strictEqual(secRes.errorCount, 3);
    assert.ok(secRes.findings.every((f: string) => f.includes('SEC-001')));
    console.log('  PASS [17B - Secret Detection]: sk-proj-, sk-svcacct-, and classic sk- keys detected with SEC-001.');

    // 17C: AST Injection Rules
    const astFile = path.join(tempDir, 'ast.ts');
    fs.writeFileSync(
      astFile,
      [
        'eval?.("test");',
        '(0, eval)("test");',
        'Function("return 1")();',
        'if (a == b) { debugger; }',
      ].join('\n')
    );
    const astRes = gate.runAnalysis(tempDir, ['ast.ts']);
    assert.strictEqual(astRes.approved, false);
    assert.ok(astRes.findings.some((f: string) => f.includes('AST-001')));
    assert.ok(astRes.findings.some((f: string) => f.includes('AST-002')));
    assert.ok(astRes.findings.some((f: string) => f.includes('AST-003')));
    console.log('  PASS [17C - AST Rules]: eval?.(), (0,eval)(), Function(), loose equality, and debugger caught.');

    // 17D: JSON Secret Scanning
    const jsonFile = path.join(tempDir, 'config.json');
    fs.writeFileSync(jsonFile, JSON.stringify({ api_key: 'sk-proj-AbCdEf0123456789AbCdEf0123456789' }, null, 2));
    const jsonRes = gate.runAnalysis(tempDir, ['config.json']);
    assert.strictEqual(jsonRes.approved, false);
    assert.strictEqual(jsonRes.errorCount, 1);
    assert.ok(jsonRes.findings[0].includes('SEC-001'));
    console.log('  PASS [17D - JSON Secret Scanning]: .json files undergo JSON syntax validation and secret scanning.');

    // 17E: Path Containment & IO Safety
    const outRes = gate.runAnalysis(tempDir, ['../outside.js']);
    assert.strictEqual(outRes.approved, false);
    assert.ok(outRes.findings[0].includes('SEC-002'));

    const hiddenRes = gate.runAnalysis(tempDir, ['..hidden.js']);
    assert.ok(!hiddenRes.findings[0].includes('SEC-002'));
    assert.ok(hiddenRes.findings[0].includes('IO-001'));
    console.log('  PASS [17E - Workspace Containment & IO]: ../ escapes rejected with SEC-002, ..hidden.js allowed, IO safe.');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function test18_AsyncNonBlockingTransientRetry(): Promise<void> {
  console.log('\n[Test 18] FC-203: Async Non-Blocking Transient Retry & Event-Loop Liveness');
  const { dir, dbPath, cleanup } = createTempWorkspace('fc203-async-retry');
  // Use 120ms retry window so we can schedule timers at 25ms and 50ms inside the retry delay
  const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 120 });

  try {
    // 18A: Event loop remains responsive during fingerprint retry window
    const fileA = path.join(dir, 'buffer.ts');
    const cleanContent = 'export const flushed = true;\n';
    fs.writeFileSync(fileA, cleanContent, 'utf8');

    const c1 = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Event loop non-blocking test',
      context_summary: 'Verify timers fire during transient retry delay',
      workspace_root: dir,
      pointers: [{ path: 'buffer.ts' }],
    });

    // Dirty the file so the first read in pollNextTask triggers the 120ms retry sleep
    fs.writeFileSync(fileA, 'export const flushed = false; // mid-write\n', 'utf8');

    const tickTimestamps: number[] = [];
    const retryWindowStartMs = Date.now();
    const ticker = setInterval(() => {
      tickTimestamps.push(Date.now());
    }, 20);

    const pollStale = await engine.pollNextTask({ agent_id: 'workbuddy' });
    const retryWindowEndMs = Date.now();
    clearInterval(ticker);

    assert.strictEqual(pollStale.status, 'POINTER_STALE');
    assert.strictEqual(pollStale.stale_error?.contract_id, c1.contract_id);
    const ticksInsideWindow = tickTimestamps.filter(
      (ts) => ts >= retryWindowStartMs && ts <= retryWindowEndMs
    );
    assert.ok(
      ticksInsideWindow.length >= 1,
      `Event loop must NOT be blocked by Atomics.wait during retry window; expected >= 1 timer tick inside [${retryWindowStartMs}, ${retryWindowEndMs}], got ${ticksInsideWindow.length}`
    );
    console.log(
      `  PASS [18A - Non-Blocking Event Loop]: ${ticksInsideWindow.length} event-loop timer tick(s) fired inside [${retryWindowStartMs}, ${retryWindowEndMs}] during 120ms retry window.`
    );

    // 18B: Transient IDE buffer flush healing during the async retry window
    fs.writeFileSync(fileA, cleanContent, 'utf8');
    const c2 = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Transient flush healing test',
      context_summary: 'File heals on disk 30ms into the 120ms retry window',
      workspace_root: dir,
      pointers: [{ path: 'buffer.ts' }],
    });

    // Simulate transient half-written file at the start of pollNextTask
    fs.writeFileSync(fileA, 'export const flushed = false; // transient half-write\n', 'utf8');

    // Schedule an async flush 30ms later (impossible to run if main thread were blocked by Atomics.wait!)
    setTimeout(() => {
      fs.writeFileSync(fileA, cleanContent, 'utf8');
    }, 30);

    const pollHealed = await engine.pollNextTask({ agent_id: 'workbuddy' });
    assert.strictEqual(pollHealed.has_task, true, 'Contract must be claimed after transient flush heals within retry window');
    assert.strictEqual(pollHealed.status, 'CLAIMED');
    assert.strictEqual(pollHealed.contract?.contract_id, c2.contract_id);
    console.log('  PASS [18B - Transient Flush Healing]: File healed asynchronously at 30ms during 120ms retry window and claimed as CLAIMED.');

    // 18C: Source audit confirming zero Atomics.wait / SharedArrayBuffer in src/
    const fpSrc = fs.readFileSync(path.resolve('src/fingerprint.ts'), 'utf8');
    const engSrc = fs.readFileSync(path.resolve('src/engine.ts'), 'utf8');
    assert.ok(!fpSrc.includes('Atomics.wait'), 'src/fingerprint.ts must not contain Atomics.wait');
    assert.ok(!fpSrc.includes('SharedArrayBuffer'), 'src/fingerprint.ts must not contain SharedArrayBuffer');
    assert.ok(!engSrc.includes('Atomics.wait'), 'src/engine.ts must not contain Atomics.wait');
    console.log('  PASS [18C - Zero Sync-Sleep Debt]: Confirmed zero Atomics.wait / SharedArrayBuffer in production src/.');
  } finally {
    engine.close();
    cleanup();
  }
}

async function test19_SelfContainedGitPatchMode(): Promise<void> {
  console.log('\n[Test 19] FC-202: Self-Contained Git Patch Mode & Cross-Branch Handoff');
  const { dir, dbPath, cleanup } = createTempWorkspace('fc202-git-patch');
  const engine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 10 });

  try {
    // 19A: Cross-branch handoff where requester dispatches from feature branch with git_patch,
    // and worker claims/verifies/fulfills while working tree is switched to main branch
    const calcFile = path.join(dir, 'calc.ts');
    const featureFile = path.join(dir, 'feature-x.ts');
    const branchACalc = 'export const add = (a: number, b: number) => a + b;\nexport const mul = (a: number, b: number) => a * b;\n';
    const branchAFeature = 'export const featureX = "enabled-on-branch-A";\n';
    fs.writeFileSync(calcFile, branchACalc, 'utf8');
    fs.writeFileSync(featureFile, branchAFeature, 'utf8');

    const samplePatch = [
      'diff --git a/calc.ts b/calc.ts',
      'index 1111111..2222222 100644',
      '--- a/calc.ts',
      '+++ b/calc.ts',
      '@@ -1 +1,2 @@',
      ' export const add = (a: number, b: number) => a + b;',
      '+export const mul = (a: number, b: number) => a * b;',
      'diff --git a/feature-x.ts b/feature-x.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/feature-x.ts',
      '@@ -0,0 +1 @@',
      '+export const featureX = "enabled-on-branch-A";',
      '',
    ].join('\n');

    const expectedPatchSha = crypto.createHash('sha256').update(Buffer.from(samplePatch, 'utf8')).digest('hex');

    // Dispatch 1: Normal contract WITHOUT git_patch (control group)
    const noPatchContract = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Review without patch (will go POINTER_STALE on branch switch)',
      context_summary: 'Control contract without git_patch',
      workspace_root: dir,
      pointers: [{ path: 'calc.ts' }, { path: 'feature-x.ts' }],
    });

    // Dispatch 2: Self-contained contract WITH git_patch
    const patchContract = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Cross-branch review with self-contained git_patch',
      context_summary: 'Review feature-x diff even when local workspace is checked out on main',
      workspace_root: dir,
      pointers: [{ path: 'calc.ts' }, { path: 'feature-x.ts' }],
      git_patch: samplePatch,
    });

    assert.strictEqual(patchContract.patch_sha256, expectedPatchSha);
    assert.strictEqual(patchContract.patch_bytes, Buffer.byteLength(samplePatch, 'utf8'));

    // Simulate switching local git branch to `main`:
    // calc.ts reverts to 1-line version, and feature-x.ts does not exist on `main`!
    fs.writeFileSync(calcFile, 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    fs.unlinkSync(featureFile);

    // Polling once must mark noPatchContract as POINTER_STALE, skip it, and claim patchContract in SELF_CONTAINED mode!
    const pollRes = await engine.pollNextTask({ agent_id: 'workbuddy' });
    assert.strictEqual(pollRes.has_task, true);
    assert.strictEqual(pollRes.status, 'CLAIMED');
    assert.strictEqual(pollRes.contract?.contract_id, patchContract.contract_id);
    assert.strictEqual(pollRes.contract?.patch_mode, 'SELF_CONTAINED');
    assert.strictEqual(pollRes.contract?.git_patch, samplePatch);
    assert.strictEqual(pollRes.contract?.patch_sha256, expectedPatchSha);
    assert.ok(
      pollRes.contract?.workspace_warning && pollRes.contract.workspace_warning.includes('SELF_CONTAINED_PATCH_MODE'),
      'SELF_CONTAINED poll must emit explicit workspace_warning'
    );

    const noPatchState = engine.inspectMeshState({ contract_id: noPatchContract.contract_id }).contracts[0];
    assert.strictEqual(noPatchState.status, 'POINTER_STALE', 'Contract without git_patch must be marked POINTER_STALE on branch switch');

    // Pre-flight verifyContract on the cross-branch contract must report valid=true & fulfillable=true
    const verifyRes = engine.verifyContract({
      contract_id: patchContract.contract_id,
      agent_id: 'workbuddy',
    });
    assert.strictEqual(verifyRes.valid, true);
    assert.strictEqual(verifyRes.fulfillable, true);
    assert.strictEqual(verifyRes.dirty_files.length, 2, 'dirty_files still reports the 2 local branch differences for transparency');
    assert.ok(verifyRes.message.includes('Self-contained git_patch baseline verified'));

    // Fulfill the cross-branch contract: must succeed as COMPLETED without triggering TOCTOU rejection!
    const fulfillRes = engine.fulfillContract({
      contract_id: patchContract.contract_id,
      agent_id: 'workbuddy',
      claim_token: pollRes.contract?.claim_token,
      result_summary: 'Cross-branch diff reviewed via self-contained git_patch. LGTM.',
    });
    assert.strictEqual(fulfillRes.ok, true);
    assert.strictEqual(fulfillRes.status, 'COMPLETED');

    const completedRow = engine.inspectMeshState({ contract_id: patchContract.contract_id }).contracts[0];
    assert.strictEqual(completedRow.status, 'COMPLETED');
    assert.strictEqual(completedRow.patch_sha256, expectedPatchSha);
    assert.strictEqual(completedRow.patch_bytes, Buffer.byteLength(samplePatch, 'utf8'));
    assert.strictEqual(completedRow.git_patch, undefined, 'inspectMeshState omits raw git_patch by default');
    const completedWithPatch = engine.inspectMeshState({ contract_id: patchContract.contract_id, include_patch: true }).contracts[0];
    assert.strictEqual(completedWithPatch.git_patch, samplePatch, 'inspectMeshState includes git_patch when include_patch=true');

    const vSha = completedRow.verified_sha256 as Record<string, string>;
    assert.strictEqual(vSha.__patch_mode__, 'SELF_CONTAINED');
    assert.strictEqual(vSha.__git_patch_sha256__, expectedPatchSha);
    assert.strictEqual(vSha.__verified_on_disk__, 'NO');
    assert.strictEqual(vSha.__unverified_pointers__, 'calc.ts,feature-x.ts');
    assert.strictEqual(vSha['calc.ts'], undefined, 'Unverified on-disk pointer calc.ts must NOT be recorded in verified_sha256');
    assert.strictEqual(vSha['feature-x.ts'], undefined, 'Unverified missing pointer feature-x.ts must NOT be recorded in verified_sha256');
    console.log('  PASS [19A - Cross-Branch Handoff]: Self-contained git_patch contract claimed with workspace_warning, verified, and COMPLETED with honest verified_sha256 metadata.');

    // 19B: Patch Security Blacklist & Path Traversal Guard
    assert.throws(
      () =>
        engine.dispatchContract({
          target_agent: 'workbuddy',
          task_type: 'code_review',
          title: 'Malicious patch touching .env',
          context_summary: 'Must be blocked by assertSafeGitPatch',
          workspace_root: dir,
          pointers: [{ path: 'calc.ts' }],
          git_patch: 'diff --git a/.env.production b/.env.production\n--- a/.env.production\n+++ b/.env.production\n@@ -1 +1 @@\n+SECRET=123\n',
        }),
      /Git patch rejected by security blacklist/i,
      'Patch headers touching .env must be rejected'
    );

    assert.throws(
      () =>
        engine.dispatchContract({
          target_agent: 'workbuddy',
          task_type: 'code_review',
          title: 'Malicious patch with traversal',
          context_summary: 'Must be blocked by assertSafeGitPatch',
          workspace_root: dir,
          pointers: [{ path: 'calc.ts' }],
          git_patch: '--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1 +1 @@\n+root:x:0:0\n',
        }),
      /escapes workspace boundary/i,
      'Patch headers with ../ traversal must be rejected'
    );

    assert.throws(
      () =>
        engine.dispatchContract({
          target_agent: 'workbuddy',
          task_type: 'code_review',
          title: 'Oversized patch > 512KB',
          context_summary: 'Must be rejected by 512KB limit',
          workspace_root: dir,
          pointers: [{ path: 'calc.ts' }],
          git_patch: 'a'.repeat(530 * 1024),
        }),
      /exceeds maximum allowed limit of 524288 bytes/i,
      'Oversized git_patch > 512KB must be rejected'
    );
    console.log('  PASS [19B - Patch Security & Size Guards]: Sensitive diff headers (.env), path traversal (../), and >512KB patches rejected.');

    // 19D: Negative Gate 1 & 2 — Non-diff prose string and patch not covering pointers MUST be rejected
    assert.throws(
      () =>
        engine.dispatchContract({
          target_agent: 'workbuddy',
          task_type: 'code_review',
          title: 'Junk prose string as git_patch',
          context_summary: 'Must fail NOT_A_UNIFIED_DIFF',
          workspace_root: dir,
          pointers: [{ path: 'calc.ts' }],
          git_patch: 'This is a 49-byte prose string without diff hdrs!',
        }),
      /NOT_A_UNIFIED_DIFF/i,
      'Prose string without unified diff headers must be rejected with NOT_A_UNIFIED_DIFF'
    );

    assert.throws(
      () =>
        engine.dispatchContract({
          target_agent: 'workbuddy',
          task_type: 'code_review',
          title: 'Patch touching only README.md while pointer is calc.ts',
          context_summary: 'Must fail PATCH_DOES_NOT_COVER_POINTERS',
          workspace_root: dir,
          pointers: [{ path: 'calc.ts' }],
          git_patch: 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n+# docs\n',
        }),
      /PATCH_DOES_NOT_COVER_POINTERS/i,
      'Patch not covering pointer files must be rejected with PATCH_DOES_NOT_COVER_POINTERS'
    );

    // Verify C-quoted space paths and legitimate identifier names (e.g., my file.ts) work cleanly
    const spacedFile = path.join(dir, 'my file.ts');
    fs.writeFileSync(spacedFile, 'export const spaced = 1;\n', 'utf8');
    const spacedPatch = [
      'diff --git "a/my file.ts" "b/my file.ts"',
      '--- "a/my file.ts"',
      '+++ "b/my file.ts"',
      '@@ -1 +1 @@',
      '+export const spaced = 1;',
      '',
    ].join('\n');
    const spacedDispatch = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'C-quoted space path diff test',
      context_summary: 'Verify C-quoted diff --git paths cover pointers',
      workspace_root: dir,
      pointers: [{ path: 'my file.ts' }],
      git_patch: spacedPatch,
    });
    assert.ok(spacedDispatch.patch_sha256, 'C-quoted path with spaces must be accepted when covering pointer');
    console.log('  PASS [19D - Unified Diff & Pointer Coverage Gates]: Prose strings (NOT_A_UNIFIED_DIFF) and partial patches (PATCH_DOES_NOT_COVER_POINTERS) rejected; C-quoted space paths accepted.');

    // 19E: R1 — a header-only patch names files but carries no reviewable diff content and MUST be rejected
    assert.throws(
      () =>
        engine.dispatchContract({
          target_agent: 'workbuddy',
          task_type: 'code_review',
          title: 'Single --- header line only',
          context_summary: 'Must fail EMPTY_PATCH_HUNKS',
          workspace_root: dir,
          pointers: [{ path: 'calc.ts' }],
          git_patch: '--- a/calc.ts',
        }),
      /EMPTY_PATCH_HUNKS/i,
      'A 13-byte single `--- a/calc.ts` line must be rejected with EMPTY_PATCH_HUNKS'
    );

    assert.throws(
      () =>
        engine.dispatchContract({
          target_agent: 'workbuddy',
          task_type: 'code_review',
          title: 'Header-only patch with zero hunks',
          context_summary: 'Must fail EMPTY_PATCH_HUNKS',
          workspace_root: dir,
          pointers: [{ path: 'calc.ts' }],
          git_patch: '--- a/calc.ts\n+++ b/calc.ts',
        }),
      /EMPTY_PATCH_HUNKS/i,
      'A header-only patch (--- / +++, zero hunks) must be rejected with EMPTY_PATCH_HUNKS'
    );

    assert.throws(
      () =>
        engine.dispatchContract({
          target_agent: 'workbuddy',
          task_type: 'code_review',
          title: 'Context-only hunk with no changed lines',
          context_summary: 'Must fail EMPTY_PATCH_CONTENT',
          workspace_root: dir,
          pointers: [{ path: 'calc.ts' }],
          git_patch: [
            '--- a/calc.ts',
            '+++ b/calc.ts',
            '@@ -1,2 +1,2 @@',
            ' export const add = (a: number, b: number) => a + b;',
            ' export const mul = (a: number, b: number) => a * b;',
          ].join('\n'),
        }),
      /EMPTY_PATCH_CONTENT/i,
      'A hunk with only context lines must be rejected with EMPTY_PATCH_CONTENT'
    );

    // A hunk body line may itself begin with `--- ` / `+++ ` (removed line starting with `--`).
    // It must be counted as content, never mis-parsed as a file header.
    const doubleDashPatch = [
      'diff --git a/calc.ts b/calc.ts',
      '--- a/calc.ts',
      '+++ b/calc.ts',
      '@@ -1,2 +1,2 @@',
      '--- sql comment line',
      '+++ added line starting with plus plus',
      ' export const mul = (a: number, b: number) => a * b;',
      '',
    ].join('\n');
    const doubleDashDispatch = engine.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Hunk body lines that look like headers',
      context_summary: 'Must not be mis-parsed as file headers',
      workspace_root: dir,
      pointers: [{ path: 'calc.ts' }],
      git_patch: doubleDashPatch,
    });
    assert.ok(
      doubleDashDispatch.patch_sha256,
      'Hunk body lines beginning with --- / +++ must be treated as content, not headers'
    );
    console.log(
      '  PASS [19E - Hunk & Content Gates]: Header-only (13B single line / 28B --- + +++) rejected as EMPTY_PATCH_HUNKS; context-only hunk rejected as EMPTY_PATCH_CONTENT; --- / +++ payload lines inside a hunk counted as content.'
    );

    // 19C: CLI --patch-file integration
    const patchFilePath = path.join(dir, 'changes.patch');
    fs.writeFileSync(patchFilePath, samplePatch, 'utf8');
    const cliPayloadPath = path.join(dir, 'dispatch-patch.json');
    fs.writeFileSync(
      cliPayloadPath,
      JSON.stringify({
        requester_agent: 'antigravity',
        target_agent: 'workbuddy',
        task_type: 'code_review',
        title: 'CLI --patch-file dispatch test',
        context_summary: 'Verify --patch-file attaches git_patch',
        workspace_root: dir,
        pointers: [{ path: 'calc.ts' }],
      }),
      'utf8'
    );

    const cliPath = path.resolve('dist/cli.js');
    const cliOut = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ['--experimental-sqlite', cliPath, 'dispatch', '--file', cliPayloadPath, '--patch-file', patchFilePath],
        { env: { ...process.env, FERRYCAT_DB_PATH: dbPath } },
        (err, stdout, stderr) => resolve({ code: err ? ((err.code as number) ?? 1) : 0, stdout, stderr })
      );
    });
    assert.strictEqual(cliOut.code, 0, `CLI dispatch --patch-file failed: ${cliOut.stderr}`);
    const parsedCliDispatch = JSON.parse(cliOut.stdout);
    assert.strictEqual(parsedCliDispatch.patch_sha256, expectedPatchSha);
    console.log('  PASS [19C - CLI --patch-file]: ferrycat-cli dispatch --patch-file attached and hashed patch payload.');
  } finally {
    engine.close();
    cleanup();
  }
}

async function test20_DaemonJournalAndCrashSelfHealing(): Promise<void> {
  console.log('\n[Test 20] Phase 3 Step 2: Daemon Write-Ahead Journal (daemon-journal.jsonl) & Crash Self-Healing');
  const { FerryCatDaemon } = await import('../src/daemon.js');
  const { dir, dbPath, cleanup } = createTempWorkspace('step2-daemon-journal');

  try {
    const sampleFile = path.join(dir, 'app.ts');
    fs.writeFileSync(sampleFile, 'export const ready = true;\n', 'utf8');

    const handlerFile = path.join(dir, 'ok-handler.cjs');
    fs.writeFileSync(
      handlerFile,
      `
      const fs = require('node:fs');
      const raw = fs.readFileSync(0, 'utf8');
      const contract = JSON.parse(raw);
      process.stdout.write(JSON.stringify({
        result_summary: "Handled " + contract.contract_id + " cleanly",
        structured_output: { ok: true }
      }) + "\\n");
      `,
      'utf8'
    );

    const cfgPath = path.join(dir, 'ferrycat.config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        daemon: {
          lock_id: 'journal-lock',
          lease_ttl_sec: 10,
          heartbeat_interval_ms: 2000,
          poll_interval_ms: 500,
          notify: false,
        },
        agents: {
          workbuddy: {
            handlers: {
              code_review: {
                exec_file: handlerFile,
              },
            },
          },
        },
      }),
      'utf8'
    );

    // 20A: Normal lifecycle write-ahead journal trail (TASK_DISPATCHING -> CHILD_SPAWNED -> TASK_SETTLED)
    const daemonA = new FerryCatDaemon({ configPath: cfgPath, dbPath, notify: false });
    const cNormal = daemonA.engine.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Normal journal trail test',
      context_summary: 'Verify write-ahead journal entries on normal execution',
      workspace_root: dir,
      pointers: [{ path: 'app.ts' }],
    });

    const cycleRes = await daemonA.pollAndDispatchOnce();
    assert.strictEqual(cycleRes.processed, true);
    assert.strictEqual(cycleRes.contract_id, cNormal.contract_id);
    assert.strictEqual(cycleRes.status, 'COMPLETED');

    const entriesA = daemonA.readJournalEntries();
    const eventsForNormal = entriesA.filter((e) => e.contract_id === cNormal.contract_id).map((e) => e.event);
    assert.deepStrictEqual(
      eventsForNormal,
      ['TASK_DISPATCHING', 'CHILD_SPAWNED', 'TASK_SETTLED'],
      `Expected TASK_DISPATCHING -> CHILD_SPAWNED -> TASK_SETTLED in daemon-journal.jsonl, got ${JSON.stringify(eventsForNormal)}`
    );
    const spawnedEntry = entriesA.find((e) => e.contract_id === cNormal.contract_id && e.event === 'CHILD_SPAWNED');
    assert.ok(spawnedEntry?.child_pid && spawnedEntry.child_pid > 0, 'CHILD_SPAWNED entry must record child_pid');
    daemonA.releaseLease();
    daemonA.engine.close();
    console.log('  PASS [20A - Write-Ahead Journal Trail]: Recorded TASK_DISPATCHING -> CHILD_SPAWNED (with PID) -> TASK_SETTLED.');

    // 20B: Simulated SIGKILL Mid-Flight Crash & Automatic Self-Healing on Takeover
    const daemonCrashed = new FerryCatDaemon({ configPath: cfgPath, dbPath, notify: false });
    const cOrphan = daemonCrashed.engine.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Orphaned mid-flight contract',
      context_summary: 'Simulate SIGKILL after CHILD_SPAWNED before TASK_SETTLED',
      workspace_root: dir,
      pointers: [{ path: 'app.ts' }],
    });

    assert.strictEqual(daemonCrashed.acquireLease(), true);
    const claimedOrphan = await daemonCrashed.engine.pollNextTask({ agent_id: 'workbuddy' });
    assert.strictEqual(claimedOrphan.status, 'CLAIMED');
    const orphanToken = claimedOrphan.contract!.claim_token!;

    // Simulate daemon writing TASK_DISPATCHING + CHILD_SPAWNED and a truncated tail line during power loss / SIGKILL
    daemonCrashed.appendJournalEntry({
      event: 'TASK_DISPATCHING',
      contract_id: cOrphan.contract_id,
      target_agent: 'workbuddy',
      task_type: 'code_review',
      claim_token: orphanToken,
      exec_file: handlerFile,
    });
    daemonCrashed.appendJournalEntry({
      event: 'CHILD_SPAWNED',
      contract_id: cOrphan.contract_id,
      target_agent: 'workbuddy',
      claim_token: orphanToken,
      child_pid: 99999,
      child_started_at: Date.now(),
    });
    // Append a corrupt half-written JSON line simulating abrupt power loss
    fs.appendFileSync(daemonCrashed.journalPath, '{"seq":999,"event":"TASK_SETT', 'utf8');

    // Release the DB lease lock (or let it expire) to simulate daemonCrashed dying without settling the contract
    daemonCrashed.releaseLease();
    daemonCrashed.engine.close();

    // Now start Replacement Daemon Instance B:
    // Calling pollAndDispatchOnce() acquires leadership -> triggers recoverFromJournal() ->
    // heals cOrphan (records salvage + releases CLAIMED -> SUBMITTED) -> immediately re-claims and executes cOrphan to COMPLETED!
    const daemonHealer = new FerryCatDaemon({ configPath: cfgPath, dbPath, notify: false });
    const healCycle = await daemonHealer.pollAndDispatchOnce();
    assert.strictEqual(healCycle.processed, true, 'Healer daemon must recover orphaned contract and execute it in the same cycle');
    assert.strictEqual(healCycle.contract_id, cOrphan.contract_id);
    assert.strictEqual(healCycle.status, 'COMPLETED');

    const healedContract = daemonHealer.engine.inspectMeshState({ contract_id: cOrphan.contract_id }).contracts[0];
    assert.strictEqual(healedContract.status, 'COMPLETED');
    assert.strictEqual(healedContract.release_count, 1, 'Orphaned contract must show release_count=1 from journal recovery');
    assert.ok(
      String(healedContract.error_reason).includes('DAEMON_CRASH_RECOVERED'),
      `Expected DAEMON_CRASH_RECOVERED in error_reason history, got: ${healedContract.error_reason}`
    );
    const salvagedMeta = healedContract.salvaged_result as Record<string, unknown> | null;
    assert.strictEqual(salvagedMeta?.source, 'DAEMON_CRASH_JOURNAL_RECOVERY');
    assert.strictEqual(salvagedMeta?.crashed_daemon_owner_token, daemonCrashed.ownerToken);
    assert.strictEqual(salvagedMeta?.orphaned_child_pid, 99999);

    const entriesAfterHeal = daemonHealer.readJournalEntries();
    const recoveryEntry = entriesAfterHeal.find(
      (e) => e.contract_id === cOrphan.contract_id && e.event === 'CRASH_RECOVERED'
    );
    assert.ok(recoveryEntry, 'CRASH_RECOVERED journal entry must be appended');
    assert.strictEqual(recoveryEntry?.recovery_action, 'RELEASED_TO_QUEUE');
    assert.strictEqual(recoveryEntry?.previous_owner_token, daemonCrashed.ownerToken);
    console.log(
      '  PASS [20B1 - Dead Read-Only Orphan Recovery]: Confirmed-dead read-only contract recovered via journal, salvaged forensics, re-queued, and COMPLETED.'
    );

    // 20B2: Live Orphan Process Quarantine (QUARANTINED_ORPHAN_ALIVE)
    const liveSleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    try {
      assert.ok(liveSleeper.pid && liveSleeper.pid > 0, 'Sleeper child must have a live PID');
      const cLiveOrphan = daemonHealer.engine.dispatchContract({
        requester_agent: 'antigravity',
        target_agent: 'workbuddy',
        task_type: 'code_review',
        title: 'Live orphan quarantine test',
        context_summary: 'Verify recoverFromJournal quarantines still-running child process instead of concurrent re-queue',
        workspace_root: dir,
        pointers: [{ path: 'app.ts' }],
      });
      const pLive = await daemonHealer.engine.pollNextTask({ agent_id: 'workbuddy' });
      const liveToken = pLive.contract!.claim_token!;
      daemonHealer.appendJournalEntry({
        event: 'TASK_DISPATCHING',
        contract_id: cLiveOrphan.contract_id,
        target_agent: 'workbuddy',
        task_type: 'code_review',
        claim_token: liveToken,
        exec_file: handlerFile,
      });
      daemonHealer.appendJournalEntry({
        event: 'CHILD_SPAWNED',
        contract_id: cLiveOrphan.contract_id,
        target_agent: 'workbuddy',
        claim_token: liveToken,
        child_pid: liveSleeper.pid,
        child_started_at: Date.now(),
      });
      daemonHealer.releaseLease();
      daemonHealer.engine.close();

      const daemonQuarantiner = new FerryCatDaemon({ configPath: cfgPath, dbPath, notify: false });
      assert.strictEqual(daemonQuarantiner.acquireLease(), true);
      const quarantinedRow = daemonQuarantiner.engine.inspectMeshState({ contract_id: cLiveOrphan.contract_id }).contracts[0];
      assert.strictEqual(
        quarantinedRow.status,
        'FAILED',
        'Orphaned contract whose child PID is still alive must be quarantined as FAILED, never re-queued concurrently'
      );
      assert.ok(String(quarantinedRow.error_reason).includes('DAEMON_CRASH_ORPHAN_STILL_ALIVE'));
      const qEntries = daemonQuarantiner.readJournalEntries();
      const qEntry = qEntries.find((e) => e.contract_id === cLiveOrphan.contract_id && e.event === 'CRASH_RECOVERED');
      assert.strictEqual(qEntry?.recovery_action, 'QUARANTINED_ORPHAN_ALIVE');

      // 20B3: Mutation Task Crash Protection (MARKED_FAILED_MUTATION_UNSAFE)
      const cMutationOrphan = daemonQuarantiner.engine.dispatchContract({
        requester_agent: 'antigravity',
        target_agent: 'workbuddy',
        task_type: 'implementation',
        title: 'Interrupted mutation contract',
        context_summary: 'Mutation tasks must not be auto-requeued on daemon crash recovery',
        workspace_root: dir,
        pointers: [{ path: 'app.ts' }],
      });
      const pMut = await daemonQuarantiner.engine.pollNextTask({ agent_id: 'workbuddy' });
      const mutToken = pMut.contract!.claim_token!;
      daemonQuarantiner.appendJournalEntry({
        event: 'TASK_DISPATCHING',
        contract_id: cMutationOrphan.contract_id,
        target_agent: 'workbuddy',
        task_type: 'implementation',
        claim_token: mutToken,
        exec_file: handlerFile,
      });
      daemonQuarantiner.releaseLease();
      daemonQuarantiner.engine.close();

      const daemonMutGuard = new FerryCatDaemon({ configPath: cfgPath, dbPath, notify: false });
      assert.strictEqual(daemonMutGuard.acquireLease(), true);
      const mutRow = daemonMutGuard.engine.inspectMeshState({ contract_id: cMutationOrphan.contract_id }).contracts[0];
      assert.strictEqual(
        mutRow.status,
        'FAILED',
        'Interrupted mutation contract must transition to FAILED to protect workspace files'
      );
      assert.ok(String(mutRow.error_reason).includes('DAEMON_CRASH_MUTATION_ABORTED'));
      const mEntries = daemonMutGuard.readJournalEntries();
      const mEntry = mEntries.find((e) => e.contract_id === cMutationOrphan.contract_id && e.event === 'CRASH_RECOVERED');
      assert.strictEqual(mEntry?.recovery_action, 'MARKED_FAILED_MUTATION_UNSAFE');
      daemonMutGuard.releaseLease();
      daemonMutGuard.engine.close();
      console.log(
        '  PASS [20B2/20B3 - Live Orphan Quarantine & Mutation Crash Guard]: Live child PID quarantined (QUARANTINED_ORPHAN_ALIVE) and interrupted implementation task aborted (MARKED_FAILED_MUTATION_UNSAFE).'
      );
    } finally {
      try {
        liveSleeper.kill('SIGKILL');
      } catch {
        // already dead
      }
    }

    const daemonHealer2 = new FerryCatDaemon({ configPath: cfgPath, dbPath, notify: false });
    assert.strictEqual(daemonHealer2.acquireLease(), true);

    // 20C: Crash Recovery Exhaustion Circuit Breaker (when release_count === MAX_RELEASES = 3)
    const cExhaust = daemonHealer2.engine.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Exhausted release quota crash test',
      context_summary: 'Verify contract with 3 prior releases transitions to FAILED on crash recovery',
      workspace_root: dir,
      pointers: [{ path: 'app.ts' }],
    });
    // Consume all 3 releases
    for (let i = 0; i < 3; i++) {
      const p = await daemonHealer2.engine.pollNextTask({ agent_id: 'workbuddy' });
      daemonHealer2.engine.releaseContract({
        contract_id: cExhaust.contract_id,
        agent_id: 'workbuddy',
        claim_token: p.contract?.claim_token,
        reason: `manual release #${i + 1}`,
      });
    }
    const pFinal = await daemonHealer2.engine.pollNextTask({ agent_id: 'workbuddy' });
    const finalToken = pFinal.contract!.claim_token!;
    daemonHealer2.appendJournalEntry({
      event: 'TASK_DISPATCHING',
      contract_id: cExhaust.contract_id,
      target_agent: 'workbuddy',
      task_type: 'code_review',
      claim_token: finalToken,
      exec_file: handlerFile,
    });
    daemonHealer2.releaseLease();
    daemonHealer2.engine.close();

    const daemonFinal = new FerryCatDaemon({ configPath: cfgPath, dbPath, notify: false });
    assert.strictEqual(daemonFinal.acquireLease(), true);
    const exhaustedState = daemonFinal.engine.inspectMeshState({ contract_id: cExhaust.contract_id }).contracts[0];
    assert.strictEqual(exhaustedState.status, 'FAILED');
    assert.ok(String(exhaustedState.error_reason).includes('DAEMON_CRASH_RECOVERY_EXHAUSTED'));
    daemonFinal.releaseLease();
    daemonFinal.engine.close();
    console.log(
      '  PASS [20C - Crash Recovery Circuit Breaker]: Orphaned contract at max_releases (3/3) deterministically transitioned to FAILED.'
    );

    // 20D: R3/R4/R6/R7 — daemon_started_at journaling, predecessor-alive-without-child recovery,
    // legacy journal fallback and getStatus() journal health visibility.
    const d2Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc404-20d-'));
    const d2Db = path.join(d2Dir, 'mesh.db');
    const d2Cfg = path.join(d2Dir, 'cfg.json');
    fs.writeFileSync(d2Cfg, JSON.stringify({
      version: 1,
      daemon: { lock_id: 'r4-lock', lease_ttl_sec: 10, heartbeat_interval_ms: 2000, poll_interval_ms: 500, notify: false },
      agents: { workbuddy: { handlers: { code_review: { exec_file: handlerFile } } } },
    }), 'utf8');

    // A live process standing in for the still-alive predecessor daemon (PID != our own).
    const fakePredecessor = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
    const fakePredecessorPid = fakePredecessor.pid!;

    const daemonR4 = new FerryCatDaemon({ configPath: d2Cfg, dbPath: d2Db, notify: false });
    const cR4 = daemonR4.engine.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Predecessor alive but no child spawned',
      context_summary: 'R4: must be re-queued, not burned as FAILED',
      workspace_root: dir,
      pointers: [{ path: 'app.ts' }],
    });
    assert.strictEqual(daemonR4.acquireLease(), true);
    const pollR4 = await daemonR4.engine.pollNextTask({ agent_id: 'workbuddy' });
    const tokenR4 = pollR4.contract!.claim_token!;
    // Hand-write the journal so daemon_pid can point at a live process we do not own.
    fs.writeFileSync(
      daemonR4.journalPath,
      JSON.stringify({
        seq: 1,
        timestamp: Date.now(),
        event: 'TASK_DISPATCHING',
        daemon_owner_token: 'crashed-predecessor-token',
        daemon_pid: fakePredecessorPid,
        daemon_started_at: Date.now() - 60000,
        lock_id: 'r4-lock',
        contract_id: cR4.contract_id,
        target_agent: 'workbuddy',
        task_type: 'code_review',
        claim_token: tokenR4,
        exec_file: handlerFile,
      }) + '\n',
      'utf8'
    );
    daemonR4.releaseLease();
    daemonR4.engine.close();

    const daemonR4Healer = new FerryCatDaemon({ configPath: d2Cfg, dbPath: d2Db, notify: false });
    const r4Recovered = daemonR4Healer.recoverFromJournal();
    const r4Row = daemonR4Healer.engine.inspectMeshState({ contract_id: cR4.contract_id }).contracts[0];
    assert.strictEqual(
      r4Recovered[0]?.action,
      'RELEASED_TO_QUEUE',
      `R4: a live predecessor with no live child must be re-queued (got ${r4Recovered[0]?.action})`
    );
    assert.strictEqual(r4Row.status, 'SUBMITTED', 'R4: contract must stay recoverable, not terminal FAILED');
    const r4Salvage = r4Row.salvaged_result as Record<string, unknown> | null;
    assert.strictEqual(r4Salvage?.predecessor_daemon_alive, true, 'R4: salvage must record the live predecessor');
    assert.strictEqual(r4Salvage?.orphaned_child_alive, false, 'R4: salvage must record no live child');

    // R7: getStatus() exposes journal health and lease ownership
    const statusR4 = daemonR4Healer.getStatus();
    assert.strictEqual(statusR4.lock_id, 'r4-lock');
    assert.strictEqual(statusR4.journal_path, daemonR4Healer.journalPath);
    assert.strictEqual(statusR4.journal_degraded, false);
    assert.ok(statusR4.journal_entries >= 1, 'getStatus must report journal entry count');
    assert.strictEqual(typeof statusR4.daemon_started_at, 'number');
    const probeEntry = daemonR4Healer.appendJournalEntry({
      event: 'TASK_SETTLED',
      contract_id: 'fc_r3_probe',
      target_agent: 'workbuddy',
      final_status: 'COMPLETED',
    });
    assert.strictEqual(
      typeof probeEntry.daemon_started_at,
      'number',
      'R3: every journal entry must carry daemon_started_at for PID-reuse disambiguation'
    );
    assert.ok(
      (probeEntry.daemon_started_at ?? 0) <= Date.now(),
      'R3: daemon_started_at must not be in the future'
    );
    daemonR4Healer.releaseLease();
    daemonR4Healer.engine.close();

    // R6: legacy shared journal fallback for a non-global lock
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc404-legacy-'));
    const legacyCfg = path.join(legacyDir, 'cfg.json');
    fs.writeFileSync(legacyCfg, JSON.stringify({
      version: 1,
      daemon: { lock_id: 'legacy-lock', lease_ttl_sec: 10, heartbeat_interval_ms: 2000, poll_interval_ms: 500, notify: false },
      agents: {},
    }), 'utf8');
    const legacyBase = {
      seq: 1,
      timestamp: Date.now(),
      event: 'TASK_DISPATCHING' as const,
      daemon_owner_token: 'legacy-owner',
      daemon_pid: 999999,
      daemon_started_at: Date.now() - 1000,
      contract_id: 'fc_legacy_1',
      target_agent: 'workbuddy',
      task_type: 'code_review',
      claim_token: 'legacy-token',
    };
    fs.writeFileSync(
      path.join(legacyDir, 'daemon-journal.jsonl'),
      JSON.stringify({ ...legacyBase, lock_id: 'legacy-lock' }) + '\n' +
        JSON.stringify({ ...legacyBase, seq: 2, lock_id: 'other-lock', contract_id: 'fc_other_1' }) + '\n',
      'utf8'
    );
    const legacyDaemon = new FerryCatDaemon({ configPath: legacyCfg, dbPath: path.join(legacyDir, 'mesh.db'), notify: false });
    assert.strictEqual(
      fs.existsSync(legacyDaemon.journalPath),
      false,
      'per-lock journal file must not exist yet in the legacy-fallback scenario'
    );
    const legacyEntries = legacyDaemon.readJournalEntries();
    assert.strictEqual(legacyEntries.length, 1, 'R6: must read only this lock_id records from the legacy shared journal');
    assert.strictEqual(legacyEntries[0].contract_id, 'fc_legacy_1');
    legacyDaemon.engine.close();

    try { fakePredecessor.kill('SIGKILL'); } catch { /* ignore */ }
    fs.rmSync(d2Dir, { recursive: true, force: true });
    fs.rmSync(legacyDir, { recursive: true, force: true });
    console.log(
      '  PASS [20D - Predecessor-Alive Requeue, Status & Legacy Journal]: Live predecessor without a live child re-queued (RELEASED_TO_QUEUE) with salvage flags; getStatus() exposes journal health; legacy daemon-journal.jsonl read back and filtered by lock_id.'
    );
  } finally {
    cleanup();
  }
}

async function test21_ExecDeliveryContract(): Promise<void> {
  console.log('\n[Test 21] REQ-ENG-04: stdout Delivery Envelope & Anti-Guessing Contract');
  const { parseExecDelivery } = await import('../src/delivery.js');

  // 21A: parser shapes
  const env1 = parseExecDelivery(
    'starting...\n{"level":"info","msg":"log"}\n{"ferrycat_delivery":{"result_summary":"ok","structured_output":{"passed":true}}}\ndone\n'
  );
  assert.ok(env1.ok && env1.source === 'ENVELOPE', 'single envelope line among logs must be accepted');
  assert.deepStrictEqual(env1.ok && env1.structured_output, { passed: true });
  assert.strictEqual(env1.ok && env1.result_summary, 'ok');

  const pretty = parseExecDelivery(JSON.stringify({ ferrycat_delivery: { structured_output: { a: 1 } } }, null, 2));
  assert.ok(pretty.ok && pretty.source === 'ENVELOPE', 'pretty-printed whole-stdout envelope must be accepted');

  const legacy = parseExecDelivery(JSON.stringify({ ok: true, result_summary: 'sum', structured_output: { v: 1 } }));
  assert.ok(legacy.ok && legacy.source === 'LEGACY_KEYS');
  assert.deepStrictEqual(legacy.ok && legacy.structured_output, { v: 1 });

  const logJson = parseExecDelivery('{"level":"info","msg":"just a log line"}');
  assert.ok(logJson.ok && logJson.source === 'RAW_TEXT', 'arbitrary JSON must not be guessed into structured_output');
  assert.strictEqual(logJson.ok && logJson.structured_output, undefined);
  assert.ok(logJson.ok && logJson.warnings.length === 1);

  const plain = parseExecDelivery('\uFEFFAll good\n');
  assert.ok(plain.ok && plain.source === 'RAW_TEXT' && plain.result_summary === 'All good');

  const ambiguous = parseExecDelivery(
    '{"ferrycat_delivery":{"result_summary":"a"}}\n{"ferrycat_delivery":{"result_summary":"b"}}'
  );
  assert.ok(!ambiguous.ok && ambiguous.code === 'DELIVERY_AMBIGUOUS');

  const typo = parseExecDelivery('{"ferrycat_delivery":{"result_summary":"x","structured_ouput":{}}}');
  assert.ok(!typo.ok && typo.code === 'DELIVERY_MALFORMED', 'unknown envelope keys must be rejected');

  const empty = parseExecDelivery('{"ferrycat_delivery":{}}');
  assert.ok(!empty.ok && empty.code === 'DELIVERY_MALFORMED');

  const badStructured = parseExecDelivery('{"ferrycat_delivery":{"structured_output":[1,2]}}');
  assert.ok(!badStructured.ok && badStructured.code === 'DELIVERY_MALFORMED');

  // Pretty-printed envelope interleaved with logs must be rejected as DELIVERY_MALFORMED (never silently degraded to RAW_TEXT)
  const prettyWithLogs = parseExecDelivery(
    'booting handler\n' + JSON.stringify({ ferrycat_delivery: { result_summary: 'pretty' } }, null, 2)
  );
  assert.ok(!prettyWithLogs.ok && prettyWithLogs.code === 'DELIVERY_MALFORMED');

  // Prose mention of ferrycat_delivery in logs without key-colon syntax must NOT false-positive as DELIVERY_MALFORMED
  const proseMention = parseExecDelivery('note: ferrycat_delivery is supported\nAll checks passed.\n');
  assert.ok(proseMention.ok && proseMention.source === 'RAW_TEXT');

  // Plain logs + a non-envelope JSON line in RAW_TEXT must emit a symmetric warning
  const logsPlusJsonLine = parseExecDelivery('step 1\n{"level":"info","msg":"done"}\n');
  assert.ok(logsPlusJsonLine.ok && logsPlusJsonLine.source === 'RAW_TEXT');
  assert.strictEqual(logsPlusJsonLine.ok && logsPlusJsonLine.warnings.length, 1);

  // artifacts_pointers with extra unknown keys must be rejected
  const extraArtifactKey = parseExecDelivery(
    JSON.stringify({
      ferrycat_delivery: {
        result_summary: 'ok',
        artifacts_pointers: [{ path: 'a.ts', description: 'desc', extra: 1 }],
      },
    })
  );
  assert.ok(!extraArtifactKey.ok && extraArtifactKey.code === 'DELIVERY_MALFORMED');

  const strictMissing = parseExecDelivery(JSON.stringify({ result_summary: 'legacy' }), 'envelope');
  assert.ok(!strictMissing.ok && strictMissing.code === 'DELIVERY_MISSING', 'envelope mode rejects legacy shape');
  const strictPlain = parseExecDelivery('hello', 'envelope');
  assert.ok(!strictPlain.ok && strictPlain.code === 'DELIVERY_MISSING');
  const strictOk = parseExecDelivery('log\n{"ferrycat_delivery":{"result_summary":"fine"}}', 'envelope');
  assert.ok(strictOk.ok && strictOk.source === 'ENVELOPE');

  // Empty or whitespace-only stdout must be rejected even in auto mode (no fabricated completion)
  const emptyStdoutAuto = parseExecDelivery('');
  assert.ok(!emptyStdoutAuto.ok && emptyStdoutAuto.code === 'DELIVERY_MISSING');
  const whitespaceStdoutAuto = parseExecDelivery('   \n\t  \r\n');
  assert.ok(!whitespaceStdoutAuto.ok && whitespaceStdoutAuto.code === 'DELIVERY_MISSING');
  console.log('  PASS [21A - Parser Shapes]: envelope (line/pretty), legacy keys, raw text, ambiguous, malformed and envelope-mode rejection.');

  // 21B: supervisor integration
  const { dir, dbPath, cleanup } = createTempWorkspace('delivery');
  try {
    fs.writeFileSync(path.join(dir, 'target.ts'), 'export const x = 1;\n', 'utf8');
    const engine = new FerryCatEngine({ dbPath });
    const schema = {
      type: 'object',
      required: ['passed'],
      properties: { passed: { type: 'boolean' } },
    };
    const runCase = async (script: string, delivery?: 'auto' | 'envelope', withSchema = false) => {
      const scriptPath = path.join(dir, `handler-${crypto.randomUUID()}.cjs`);
      fs.writeFileSync(scriptPath, script, 'utf8');
      engine.dispatchContract({
        requester_agent: 'host-a',
        target_agent: 'host-b',
        task_type: 'code_review',
        title: 'Delivery case',
        context_summary: 'delivery contract test',
        workspace_root: dir,
        pointers: [{ path: 'target.ts' }],
        ...(withSchema ? { contract_schema: schema } : {}),
      });
      const poll = await engine.pollNextTask({ agent_id: 'host-b' });
      assert.ok(poll.has_task && poll.contract);
      const res = await executeTaskAndFulfill(
        engine,
        poll.contract as unknown as ContractPayload,
        { execFile: scriptPath, delivery },
        { heartbeatIntervalMs: 1000 }
      );
      const row = engine.inspectMeshState({ contract_id: poll.contract.contract_id }).contracts[0];
      return { res, row };
    };

    // Envelope with interleaved logs satisfies the schema.
    const ok = await runCase(
      `console.log('booting'); console.log(JSON.stringify({level:'debug'}));
       console.log(JSON.stringify({ ferrycat_delivery: { result_summary: 'reviewed', structured_output: { passed: true } } }));
       console.log('bye');`,
      'envelope',
      true
    );
    assert.strictEqual(ok.res.status, 'COMPLETED', JSON.stringify(ok.res));
    assert.strictEqual(ok.res.delivery_source, 'ENVELOPE');
    assert.strictEqual(ok.row.result_summary, 'reviewed');
    assert.deepStrictEqual(ok.row.structured_output, { passed: true });

    // A trailing JSON log line is no longer promoted to structured_output.
    const raw = await runCase(`console.log(JSON.stringify({ level: 'info', msg: 'finished' }));`);
    assert.strictEqual(raw.res.status, 'COMPLETED');
    assert.strictEqual(raw.res.delivery_source, 'RAW_TEXT');
    assert.ok(raw.res.delivery_warnings && raw.res.delivery_warnings.length === 1);
    assert.ok(raw.row.structured_output === null || raw.row.structured_output === undefined);

    // Envelope mode: missing envelope fails the contract fast and salvages stdout.
    const missing = await runCase(`console.log('I forgot the envelope');`, 'envelope');
    assert.strictEqual(missing.res.status, 'DELIVERY_REJECTED');
    assert.strictEqual(missing.row.status, 'FAILED');
    assert.match(String(missing.row.error_reason), /DELIVERY_MISSING/);
    assert.ok(missing.row.salvaged_result, 'rejected stdout must be salvaged');

    // Ambiguous envelopes are rejected even in auto mode.
    const amb = await runCase(
      `console.log(JSON.stringify({ ferrycat_delivery: { result_summary: 'a' } }));
       console.log(JSON.stringify({ ferrycat_delivery: { result_summary: 'b' } }));`
    );
    assert.strictEqual(amb.res.status, 'DELIVERY_REJECTED');
    assert.match(String(amb.row.error_reason), /DELIVERY_AMBIGUOUS/);

    // Empty stdout in auto mode must be rejected as DELIVERY_MISSING rather than fabricating completion.
    const emptyAuto = await runCase(`// intentionally silent script`);
    assert.strictEqual(emptyAuto.res.status, 'DELIVERY_REJECTED');
    assert.strictEqual(emptyAuto.row.status, 'FAILED');
    assert.match(String(emptyAuto.row.error_reason), /DELIVERY_MISSING/);

    engine.close();
    console.log('  PASS [21B - Supervisor Integration]: envelope among logs COMPLETED with schema; JSON log not promoted; envelope mode FAILED + salvage; ambiguous rejected.');

    // 21C: CLI flag validation
    const cliPath = path.resolve('dist/cli.js');
    const bad = await new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ['--experimental-sqlite', cliPath, 'worker', '--agent', 'x', '--delivery', 'guess'],
        { env: { ...process.env, FERRYCAT_DB_PATH: dbPath, NODE_NO_WARNINGS: '1' } },
        (err, _stdout, stderr) => resolve({ code: err ? (err as any).code ?? 1 : 0, stderr })
      );
    });
    assert.notStrictEqual(bad.code, 0);
    assert.match(bad.stderr, /Invalid --delivery/);
    console.log('  PASS [21C - CLI Flag]: invalid --delivery value rejected with a clear message.');

    // 21D: REQ-DOC-02 docs/examples/* anti-drift & end-to-end handler execution
    const { DispatchContractSchema, FulfillContractSchema } = await import('../src/schemas.js');
    const { validateContractOutput } = await import('../src/schema-validator.js');
    const { assertSafeGitPatch } = await import('../src/fingerprint.js');
    const dispatchExample = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../docs/examples/dispatch.example.json'), 'utf8')
    );
    const fulfillExample = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../docs/examples/fulfill.example.json'), 'utf8')
    );
    const parsedDispatch = DispatchContractSchema.parse(dispatchExample);
    const parsedFulfill = FulfillContractSchema.parse(fulfillExample);
    const schemaCheck = validateContractOutput(
      parsedDispatch.contract_schema as Record<string, unknown>,
      parsedFulfill.structured_output
    );
    assert.strictEqual(schemaCheck.valid, true, `fulfill.example.json must satisfy dispatch.example.json schema: ${schemaCheck.errors.join('; ')}`);

    // Verify unified-diff structure & hunk arithmetic on every fixes[].patch in fulfill.example.json
    const exampleFixes = ((parsedFulfill.structured_output as any)?.fixes ?? []) as Array<{
      path: string;
      patch: string;
    }>;
    assert.ok(exampleFixes.length > 0, 'fulfill.example.json must include at least one fix patch');
    for (const fix of exampleFixes) {
      const checked = assertSafeGitPatch(fix.patch, [fix.path]);
      assert.ok(checked.sha256.length === 64);
      const hunkMatch = fix.patch.match(/@@ -(\d+),(\d+) \+(\d+),(\d+) @@\n([\s\S]*)$/);
      assert.ok(hunkMatch, `fix patch for ${fix.path} must have a valid @@ hunk header`);
      const expectedOld = Number(hunkMatch[2]);
      const expectedNew = Number(hunkMatch[4]);
      const bodyLines = hunkMatch[5].replace(/\n$/, '').split('\n');
      const actualOld = bodyLines.filter((l) => l.startsWith(' ') || l.startsWith('-')).length;
      const actualNew = bodyLines.filter((l) => l.startsWith(' ') || l.startsWith('+')).length;
      assert.strictEqual(actualOld, expectedOld, `hunk old line count mismatch in ${fix.path}`);
      assert.strictEqual(actualNew, expectedNew, `hunk new line count mismatch in ${fix.path}`);
    }

    // Run docs/examples/handler.example.cjs through executeTaskAndFulfill in strict envelope mode
    const exEngine = new FerryCatEngine({ dbPath });
    const todoFile = path.join(dir, 'sample-with-todo.ts');
    fs.writeFileSync(todoFile, '// TODO: refactor this helper\nexport const v = 42;\n', 'utf8');
    const exDispatched = exEngine.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'workbuddy',
      task_type: 'code_review',
      title: 'Run reference example handler',
      context_summary: 'Scan pointers for TODO markers',
      workspace_root: dir,
      pointers: [{ path: 'sample-with-todo.ts', line_range: [1, 2] }],
      contract_schema: parsedDispatch.contract_schema,
    });
    const exPoll = await exEngine.pollNextTask({ agent_id: 'workbuddy' });
    assert.ok(exPoll.has_task && exPoll.contract);
    const exHandlerPath = path.resolve(__dirname, '../docs/examples/handler.example.cjs');
    const exExec = await executeTaskAndFulfill(
      exEngine,
      exPoll.contract as unknown as ContractPayload,
      { execFile: exHandlerPath, delivery: 'envelope' },
      { heartbeatIntervalMs: 1000 }
    );
    assert.strictEqual(exExec.ok, true, JSON.stringify(exExec));
    assert.strictEqual(exExec.status, 'COMPLETED');
    assert.strictEqual(exExec.delivery_source, 'ENVELOPE');
    const exRow = exEngine.inspectMeshState({ contract_id: exDispatched.contract_id }).contracts[0];
    assert.strictEqual((exRow.structured_output as any).verdict, 'CHANGES_REQUESTED');
    assert.strictEqual((exRow.structured_output as any).findings.length, 1);

    // Validate ADR-0007 proposal examples (dispatch-proposal, fulfill-proposal, proposal-handler.example.cjs)
    const { assertSafeProposalPatch: checkProposalExamplePatch } = await import('../src/fingerprint.js');
    const dispatchPropExample = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../docs/examples/dispatch-proposal.example.json'), 'utf8')
    );
    const fulfillPropExample = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../docs/examples/fulfill-proposal.example.json'), 'utf8')
    );
    const parsedPropDispatch = DispatchContractSchema.parse(dispatchPropExample);
    assert.strictEqual(parsedPropDispatch.write_mode, 'proposal');
    const parsedPropFulfill = FulfillContractSchema.parse(fulfillPropExample);
    assert.ok(parsedPropFulfill.proposed_patch, 'fulfill-proposal.example.json must carry proposed_patch');

    const propExWs = path.join(dir, 'proposal-example-ws');
    fs.mkdirSync(path.join(propExWs, 'src'), { recursive: true });
    const propExCalc = path.join(propExWs, 'src', 'calc.ts');
    const propExSource = [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
      'export function divide(a: number, b: number): number {',
      '  if (b == 0) {',
      "    throw new Error('Division by zero');",
      '  }',
      '  return a / b;',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(propExCalc, propExSource, 'utf8');
    const propPatchCheck = checkProposalExamplePatch(propExWs, parsedPropFulfill.proposed_patch!, ['src/calc.ts']);
    assert.strictEqual(propPatchCheck.sha256.length, 64);

    const propExDispatched = exEngine.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'workbuddy',
      task_type: 'implementation',
      write_mode: 'proposal',
      title: 'Run reference proposal-handler.example.cjs',
      context_summary: 'Propose strict equality fix in src/calc.ts',
      workspace_root: propExWs,
      pointers: [{ path: 'src/calc.ts', line_range: [5, 10] }],
    });
    const propExPoll = await exEngine.pollNextTask({ agent_id: 'workbuddy' });
    assert.ok(propExPoll.has_task && propExPoll.contract);
    const propHandlerPath = path.resolve(__dirname, '../docs/examples/proposal-handler.example.cjs');
    const propExExec = await executeTaskAndFulfill(
      exEngine,
      propExPoll.contract as unknown as ContractPayload,
      { execFile: propHandlerPath, delivery: 'envelope' },
      { heartbeatIntervalMs: 1000 }
    );
    assert.strictEqual(propExExec.ok, true, JSON.stringify(propExExec));
    assert.strictEqual(propExExec.status, 'COMPLETED');
    assert.strictEqual(fs.readFileSync(propExCalc, 'utf8'), propExSource, 'proposal-handler.example.cjs must leave disk untouched');
    const propExApply = exEngine.applyContractPatch({
      contract_id: propExDispatched.contract_id,
      agent_id: 'antigravity',
    });
    assert.strictEqual(propExApply.ok, true, JSON.stringify(propExApply));
    assert.strictEqual(propExApply.status, 'APPLIED');
    assert.ok(fs.readFileSync(propExCalc, 'utf8').includes('if (b === 0)'));

    exEngine.close();
    console.log('  PASS [21D - REQ-DOC-02 Examples Anti-Drift]: review + proposal dispatch/fulfill/handler examples validated and executed end-to-end.');
  } finally {
    cleanup();
  }
}

async function test22_InitWizard(): Promise<void> {
  console.log('\n[Test 22] REQ-EXP-02: ferrycat init MCP Host Detection & Safe Config Merge');
  const { runInit } = await import('../src/init.js');
  const { dir, cleanup } = createTempWorkspace('init');
  try {
    const home = path.join(dir, 'home');
    const cwd = path.join(dir, 'project');
    const appData = path.join(home, 'AppData', 'Roaming');
    fs.mkdirSync(cwd, { recursive: true });
    // Installed: antigravity (existing config with other server), cursor (no config), workbuddy (JSONC config)
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { other: { command: 'other-bin' } }, extra: 1 }, null, 2),
      'utf8'
    );
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(home, '.workbuddy'), { recursive: true });
    const jsoncContent = '{\n  // user comment\n  "mcpServers": {}\n}\n';
    fs.writeFileSync(path.join(home, '.workbuddy', 'mcp.json'), jsoncContent, 'utf8');
    fs.mkdirSync(path.join(appData, 'Code', 'User'), { recursive: true });

    const environment = { homeDir: home, cwd, platform: 'win32' as NodeJS.Platform, env: { APPDATA: appData } };
    const silent = () => {};

    // 22A: dry run writes nothing
    const dry = await runInit({ environment, write: silent });
    assert.strictEqual(dry.dry_run, true);
    assert.strictEqual(fs.existsSync(path.join(home, '.cursor', 'mcp.json')), false, 'dry run must not write');
    const byId = (r: typeof dry, id: string) => r.clients.find((c) => c.id === id)!;
    assert.strictEqual(byId(dry, 'cursor').action, 'PLANNED');
    assert.strictEqual(byId(dry, 'windsurf').action, 'NOT_DETECTED');
    assert.strictEqual(byId(dry, 'workbuddy').action, 'UNPARSEABLE');
    console.log('  PASS [22A - Detection & Dry Run]: hosts detected, plan reported, zero files written.');

    // 22B: apply
    const applied = await runInit({ environment, yes: true, write: silent });
    assert.strictEqual(applied.ok, true);
    const cursorCfg = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
    assert.deepStrictEqual(cursorCfg.mcpServers.ferrycat, {
      command: 'npx',
      args: ['-y', 'ferrycat'],
      env: { AGENT_NAME: 'cursor' },
    });
    const agCfg = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'));
    assert.deepStrictEqual(agCfg.mcpServers.other, { command: 'other-bin' }, 'existing servers preserved');
    assert.strictEqual(agCfg.extra, 1, 'unrelated keys preserved');
    assert.strictEqual(agCfg.mcpServers.ferrycat.env.AGENT_NAME, 'antigravity');
    assert.ok(byId(applied, 'antigravity').backup_path && fs.existsSync(byId(applied, 'antigravity').backup_path!));
    const vsCfg = JSON.parse(fs.readFileSync(path.join(appData, 'Code', 'User', 'mcp.json'), 'utf8'));
    assert.strictEqual(vsCfg.servers.ferrycat.type, 'stdio', 'VS Code uses "servers" + type stdio');
    assert.strictEqual(fs.readFileSync(path.join(home, '.workbuddy', 'mcp.json'), 'utf8'), jsoncContent, 'JSONC untouched');
    assert.strictEqual(fs.existsSync(path.join(cwd, '.mcp.json')), false, 'undetected claude-code not written');
    console.log('  PASS [22B - Safe Merge]: entries added, foreign servers/keys preserved, backup written, VS Code format, JSONC untouched.');

    // 22C: idempotency, conflict, force
    const again = await runInit({ environment, yes: true, write: silent });
    assert.strictEqual(byId(again, 'cursor').action, 'UNCHANGED');
    const conflict = await runInit({ environment, yes: true, clients: ['cursor'], agent: 'cursor-reviewer', write: silent });
    assert.strictEqual(byId(conflict, 'cursor').action, 'CONFLICT');
    assert.strictEqual(
      JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.ferrycat.env.AGENT_NAME,
      'cursor',
      'conflict must not overwrite'
    );
    const forced = await runInit({ environment, yes: true, force: true, clients: ['cursor'], agent: 'cursor-reviewer', write: silent });
    assert.strictEqual(byId(forced, 'cursor').action, 'UPDATED');
    assert.strictEqual(
      JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.ferrycat.env.AGENT_NAME,
      'cursor-reviewer'
    );
    console.log('  PASS [22C - Idempotency & Conflict]: re-run UNCHANGED, differing entry kept without --force, replaced with --force.');

    // 22D: explicit undetected client, interactive decline, unknown client
    const explicit = await runInit({ environment, yes: true, clients: ['claude-code'], write: silent });
    assert.strictEqual(byId(explicit, 'claude-code').action, 'CREATED');
    assert.ok(fs.existsSync(path.join(cwd, '.mcp.json')));
    fs.mkdirSync(path.join(home, '.codeium', 'windsurf'), { recursive: true });
    const declined = await runInit({
      environment,
      interactive: true,
      clients: ['windsurf'],
      prompt: async () => 'n',
      write: silent,
    });
    assert.strictEqual(byId(declined, 'windsurf').action, 'SKIPPED');
    assert.strictEqual(fs.existsSync(path.join(home, '.codeium', 'windsurf', 'mcp_config.json')), false);
    await assert.rejects(() => runInit({ environment, clients: ['notepad'], write: silent }), /Unknown --client/);
    console.log('  PASS [22D - Explicit/Interactive/Unknown]: explicit project scope created, interactive "n" skipped, unknown client rejected.');

    // 22E: CLI & bin/ferrycat.js routing for `init`
    const binPath = path.resolve(__dirname, '../bin/ferrycat.js');
    const cliInitOut = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [binPath, 'init', '--list', '--json'],
        { env: { ...process.env, NODE_NO_WARNINGS: '1' } },
        (err, stdout, stderr) => resolve({ code: err ? (err as any).code ?? 1 : 0, stdout, stderr })
      );
    });
    assert.strictEqual(cliInitOut.code, 0, cliInitOut.stderr);
    const parsedCliInit = JSON.parse(cliInitOut.stdout);
    assert.strictEqual(parsedCliInit.ok, true);
    assert.strictEqual(parsedCliInit.dry_run, true);
    assert.ok(Array.isArray(parsedCliInit.clients) && parsedCliInit.clients.length >= 7);
    console.log('  PASS [22E - CLI & Bin Routing]: `ferrycat init --list --json` routed cleanly via bin/ferrycat.js.');

    // 22F: WorkBuddy dot-prefixed `.mcp.json` discovery (no duplicate mcp.json) + --local + --config-path
    const wbHome = path.join(dir, 'wb-home');
    const wbDir = path.join(wbHome, '.workbuddy');
    fs.mkdirSync(wbDir, { recursive: true });
    const wbDotConfig = path.join(wbDir, '.mcp.json');
    fs.writeFileSync(
      wbDotConfig,
      JSON.stringify({ mcpServers: { 'connector-proxy': { command: 'proxy' } } }, null, 2),
      'utf8'
    );
    const wbEnv = { homeDir: wbHome, cwd, platform: 'win32' as NodeJS.Platform, env: { APPDATA: appData } };
    const wbRes = await runInit({
      environment: wbEnv,
      clients: ['workbuddy'],
      local: true,
      yes: true,
      write: silent,
    });
    assert.strictEqual(wbRes.ok, true);
    assert.strictEqual(byId(wbRes, 'workbuddy').action, 'CREATED');
    assert.strictEqual(byId(wbRes, 'workbuddy').config_path, wbDotConfig);
    assert.strictEqual(
      fs.existsSync(path.join(wbDir, 'mcp.json')),
      false,
      'must merge into existing .mcp.json and never create a sibling mcp.json'
    );
    const mergedWb = JSON.parse(fs.readFileSync(wbDotConfig, 'utf8'));
    assert.deepStrictEqual(mergedWb.mcpServers['connector-proxy'], { command: 'proxy' });
    assert.strictEqual(mergedWb.mcpServers.ferrycat.command, process.execPath);
    assert.strictEqual(mergedWb.mcpServers.ferrycat.env.AGENT_NAME, 'workbuddy');
    const wbAgain = await runInit({
      environment: wbEnv,
      clients: ['workbuddy'],
      local: true,
      yes: true,
      write: silent,
    });
    assert.strictEqual(byId(wbAgain, 'workbuddy').action, 'UNCHANGED', '--local re-run must be idempotent');

    const customCfgPath = path.join(dir, 'custom-host-mcp.json');
    const customRes = await runInit({
      environment: wbEnv,
      clients: ['cursor'],
      configPath: customCfgPath,
      yes: true,
      write: silent,
    });
    assert.strictEqual(byId(customRes, 'cursor').action, 'CREATED');
    assert.ok(fs.existsSync(customCfgPath));
    console.log('  PASS [22F - WorkBuddy .mcp.json & --local/--config-path]: existing .mcp.json merged in-place without sibling mcp.json; --local and --config-path verified.');

    // 22G: ADR-0007 init --role <requester|worker|full> scoping & invalid role rejection
    const roleCfgReq = path.join(dir, 'role-requester-mcp.json');
    const roleCfgWrk = path.join(dir, 'role-worker-mcp.json');
    const reqInit = await runInit({
      environment: wbEnv,
      clients: ['antigravity'],
      role: 'requester',
      configPath: roleCfgReq,
      yes: true,
      write: silent,
    });
    assert.strictEqual(reqInit.ok, true);
    assert.strictEqual(byId(reqInit, 'antigravity').role, 'requester');
    const parsedReqCfg = JSON.parse(fs.readFileSync(roleCfgReq, 'utf8'));
    assert.deepStrictEqual(parsedReqCfg.mcpServers.ferrycat.env, {
      AGENT_NAME: 'antigravity',
      FERRYCAT_ROLE: 'requester',
    });

    const wrkInit = await runInit({
      environment: wbEnv,
      clients: ['workbuddy'],
      role: 'worker',
      configPath: roleCfgWrk,
      yes: true,
      write: silent,
    });
    assert.strictEqual(wrkInit.ok, true);
    assert.strictEqual(byId(wrkInit, 'workbuddy').role, 'worker');
    const parsedWrkCfg = JSON.parse(fs.readFileSync(roleCfgWrk, 'utf8'));
    assert.deepStrictEqual(parsedWrkCfg.mcpServers.ferrycat.env, {
      AGENT_NAME: 'workbuddy',
      FERRYCAT_ROLE: 'worker',
    });

    await assert.rejects(
      () => runInit({ environment: wbEnv, clients: ['cursor'], role: 'admin' as any, write: silent }),
      /Invalid --role/
    );

    const cliRoleInit = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [binPath, 'init', '--client', 'cursor', '--role', 'requester', '--dry-run', '--json'],
        { env: { ...process.env, NODE_NO_WARNINGS: '1' } },
        (err, stdout, stderr) => resolve({ code: err ? (err as any).code ?? 1 : 0, stdout, stderr })
      );
    });
    assert.strictEqual(cliRoleInit.code, 0, cliRoleInit.stderr);
    const cliRoleParsed = JSON.parse(cliRoleInit.stdout);
    assert.strictEqual(cliRoleParsed.clients[0].role, 'requester');
    assert.strictEqual(cliRoleParsed.clients[0].snippet.mcpServers.ferrycat.env.FERRYCAT_ROLE, 'requester');
    console.log('  PASS [22G - init --role Scoping]: requester/worker FERRYCAT_ROLE injected via API and CLI; invalid roles rejected.');
  } finally {
    cleanup();
  }
}

async function test23_Adr0007_RoleScopingOverlapProposalAndRemediation(): Promise<void> {
  console.log(
    '\n[Test 23] ADR-0007: MCP ToolAnnotations & FERRYCAT_ROLE Scoping, Overlap Detection, Proposal Mode & Remediation Envelopes'
  );
  const distIndex = path.resolve(__dirname, '../dist/index.js');
  const cliPath = path.resolve(__dirname, '../dist/cli.js');
  const binPath = path.resolve(__dirname, '../bin/ferrycat.js');
  const { dir, dbPath, cleanup } = createTempWorkspace('adr0007');

  const queryMcpServer = (
    extraArgs: string[],
    customEnv: Record<string, string>,
    extraRequests: Array<Record<string, unknown>> = []
  ): Promise<any[]> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-sqlite', distIndex, ...extraArgs], {
        env: { ...process.env, AGENT_NAME: 'antigravity', FERRYCAT_DB_PATH: dbPath, ...customEnv },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const expectedCount = 2 + extraRequests.length;
      const collected: any[] = [];
      let buffer = '';
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += String(d)));
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) {
            collected.push(JSON.parse(line));
          }
        }
        if (collected.length >= expectedCount) {
          child.kill();
          resolve(collected);
        }
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (collected.length < expectedCount) {
          reject(new Error(`MCP server closed early (code=${code}): ${stderr}`));
        }
      });

      const msgs = [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'test23-client', version: '1.0.0' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        ...extraRequests,
      ];
      for (const m of msgs) {
        child.stdin.write(JSON.stringify(m) + '\n');
      }
    });

  try {
    // -------------------------------------------------------------------------
    // 23A: ToolAnnotations assertions & FERRYCAT_ROLE / --role scoping + Fail-Closed
    // -------------------------------------------------------------------------
    const fullMsgs = await queryMcpServer([], { FERRYCAT_ROLE: 'full' });
    const fullTools: any[] = fullMsgs.find((m) => m.id === 2).result.tools;
    const byName = new Map(fullTools.map((t) => [t.name, t]));
    assert.strictEqual(fullTools.length, 9);

    for (const roName of ['inspect_mesh_state', 'verify_contract']) {
      const ann = byName.get(roName)?.annotations;
      assert.deepStrictEqual(
        {
          readOnlyHint: ann?.readOnlyHint,
          destructiveHint: ann?.destructiveHint,
          idempotentHint: ann?.idempotentHint,
          openWorldHint: ann?.openWorldHint,
        },
        { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        `${roName} must have readOnly/idempotent ToolAnnotations`
      );
    }
    for (const mutNonDestructive of [
      'dispatch_contract',
      'poll_next_task',
      'fulfill_contract',
      'release_contract',
      'extend_ttl',
    ]) {
      const ann = byName.get(mutNonDestructive)?.annotations;
      assert.strictEqual(ann?.readOnlyHint, false);
      assert.strictEqual(ann?.destructiveHint, false);
      assert.strictEqual(ann?.openWorldHint, false);
    }
    for (const destructiveName of ['fail_contract', 'apply_contract_patch']) {
      const ann = byName.get(destructiveName)?.annotations;
      assert.strictEqual(ann?.readOnlyHint, false);
      assert.strictEqual(ann?.destructiveHint, true);
      assert.strictEqual(ann?.openWorldHint, false);
    }

    // Verify synced fulfill_contract description documents Track A & Track B (direct + proposal)
    const fulfillDesc = String(byName.get('fulfill_contract')?.description ?? '');
    assert.ok(fulfillDesc.includes('Track A') && fulfillDesc.includes('write_mode="direct"') && fulfillDesc.includes('write_mode="proposal"'));

    // Role = requester (4 tools) & calling hidden worker tool fails closed
    const reqMsgs = await queryMcpServer(
      [],
      { FERRYCAT_ROLE: 'requester' },
      [
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'poll_next_task', arguments: { agent_id: 'antigravity' } },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'verify_contract', arguments: { contract_id: 'fc_missing_contract' } },
        },
      ]
    );
    const reqToolNames = reqMsgs.find((m) => m.id === 2).result.tools.map((t: any) => t.name).sort();
    assert.deepStrictEqual(reqToolNames, [
      'apply_contract_patch',
      'dispatch_contract',
      'inspect_mesh_state',
      'verify_contract',
    ]);
    const hiddenCallResp = reqMsgs.find((m) => m.id === 3);
    assert.ok(
      hiddenCallResp.error || hiddenCallResp.result?.isError,
      'Hidden tool poll_next_task must not be callable under FERRYCAT_ROLE=requester'
    );
    // Top-level MCP tool error includes structured remediation envelope
    const missingVerifyResp = reqMsgs.find((m) => m.id === 4);
    assert.strictEqual(missingVerifyResp.result?.isError, true);
    const missingVerifyBody = JSON.parse(missingVerifyResp.result.content[0].text);
    assert.strictEqual(missingVerifyBody.ok, false);
    assert.strictEqual(missingVerifyBody.remediation?.action, 'DO_NOT_RETRY');
    assert.strictEqual(missingVerifyBody.remediation?.retryable, false);

    // Role = worker (6 tools)
    const workerMsgs = await queryMcpServer([], { FERRYCAT_ROLE: 'worker' });
    const workerToolNames = workerMsgs.find((m) => m.id === 2).result.tools.map((t: any) => t.name).sort();
    assert.deepStrictEqual(workerToolNames, [
      'extend_ttl',
      'fail_contract',
      'fulfill_contract',
      'poll_next_task',
      'release_contract',
      'verify_contract',
    ]);

    // CLI --role overrides FERRYCAT_ROLE env
    const overrideMsgs = await queryMcpServer(['--role=requester'], { FERRYCAT_ROLE: 'worker' });
    const overrideNames = overrideMsgs.find((m) => m.id === 2).result.tools.map((t: any) => t.name).sort();
    assert.deepStrictEqual(overrideNames, reqToolNames);

    // Invalid FERRYCAT_ROLE and bare --role fail closed with exit !== 0 and 0 bytes on stdout
    for (const badCase of [
      { args: [] as string[], env: { FERRYCAT_ROLE: 'superadmin' } },
      { args: ['--role', 'bogus'], env: {} },
      { args: ['--role'], env: {} },
    ]) {
      const badExit = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          ['--experimental-sqlite', distIndex, ...badCase.args],
          { env: { ...process.env, FERRYCAT_DB_PATH: dbPath, ...badCase.env } },
          (err, stdout, stderr) => resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr })
        );
      });
      assert.notStrictEqual(badExit.code, 0, 'Invalid MCP role must exit non-zero');
      assert.strictEqual(badExit.stdout, '', 'Invalid MCP role must emit 0 bytes to stdout');
      assert.match(badExit.stderr, /Invalid (--role|FERRYCAT_ROLE)/);
    }
    console.log(
      '  PASS [23A - ToolAnnotations & Role Scoping]: 9/4/6 tools verified across full/requester/worker; invalid roles failed closed with clean stdout.'
    );

    // -------------------------------------------------------------------------
    // 23B: Active Pointer Overlap Warning & SQLite Legacy NULL write_mode Migration
    // -------------------------------------------------------------------------
    const sharedFile = path.join(dir, 'shared.ts');
    const otherFile = path.join(dir, 'other.ts');
    fs.writeFileSync(sharedFile, 'export const shared = 1;\n', 'utf8');
    fs.writeFileSync(otherFile, 'export const other = 2;\n', 'utf8');

    const engine = new FerryCatEngine({
      dbPath,
      defaultAgentName: 'antigravity',
      fingerprintRetryDelayMs: 5,
    });

    // Reject write_mode on read-only tasks
    assert.throws(
      () =>
        engine.dispatchContract({
          target_agent: 'workbuddy',
          task_type: 'code_review',
          write_mode: 'proposal',
          title: 'Invalid write_mode on code_review',
          context_summary: 'Must fail semantic check',
          workspace_root: dir,
          pointers: [{ path: 'shared.ts' }],
        }),
      /write_mode .* is only supported for mutation task types/i
    );

    const tBase = 1_750_000_000_000;
    const cOverlap1 = engine.dispatchContract(
      {
        target_agent: 'workbuddy',
        task_type: 'implementation',
        title: 'First mutation on shared.ts',
        context_summary: 'Edits shared.ts in direct mode',
        workspace_root: dir,
        pointers: [{ path: 'shared.ts' }],
        queue_ttl_sec: 600,
      },
      tBase
    );
    assert.strictEqual(cOverlap1.write_mode, 'direct');
    assert.strictEqual(cOverlap1.overlapping_contracts, undefined);

    // Dispatch second overlapping contract using "./shared.ts" + "other.ts"
    const cOverlap2 = engine.dispatchContract(
      {
        target_agent: 'cursor',
        task_type: 'test_generation',
        title: 'Second mutation touching ./shared.ts',
        context_summary: 'Concurrent mutation test',
        workspace_root: dir,
        pointers: [{ path: './shared.ts' }, { path: 'other.ts' }],
        queue_ttl_sec: 600,
      },
      tBase + 1000
    );
    assert.ok(cOverlap2.overlapping_contracts && cOverlap2.overlapping_contracts.length === 1);
    assert.deepStrictEqual(cOverlap2.overlapping_contracts[0], {
      contract_id: cOverlap1.contract_id,
      status: 'SUBMITTED',
      target_agent: 'workbuddy',
      task_type: 'implementation',
      write_mode: 'direct',
      overlapping_paths: ['shared.ts'],
    });
    assert.ok(
      cOverlap2.warning?.includes('ACTIVE_POINTER_OVERLAP') &&
        cOverlap2.warning.includes('write_mode="proposal"'),
      `Expected ACTIVE_POINTER_OVERLAP warning recommending write_mode="proposal", got: ${cOverlap2.warning}`
    );

    // Disjoint file pointer in same workspace has no overlap
    const disjointFile = path.join(dir, 'disjoint.ts');
    fs.writeFileSync(disjointFile, 'export const disjoint = true;\n', 'utf8');
    const cDisjoint = engine.dispatchContract(
      {
        target_agent: 'workbuddy',
        task_type: 'implementation',
        title: 'Disjoint pointer test',
        context_summary: 'Touches disjoint.ts only',
        workspace_root: dir,
        pointers: [{ path: 'disjoint.ts' }],
      },
      tBase + 2000
    );
    assert.strictEqual(cDisjoint.overlapping_contracts, undefined);

    // Logically expired contracts (tBase + 700s > queue_ttl_sec 600s) must NOT trigger overlap warnings
    const cAfterExpiry = engine.dispatchContract(
      {
        target_agent: 'workbuddy',
        task_type: 'implementation',
        write_mode: 'proposal',
        title: 'Post-expiry dispatch on shared.ts',
        context_summary: 'Prior contracts logically expired',
        workspace_root: dir,
        pointers: [{ path: 'shared.ts' }],
      },
      tBase + 2500 * 1000
    );
    assert.strictEqual(cAfterExpiry.overlapping_contracts, undefined);

    // Legacy NULL write_mode row compatibility
    engine.close();
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare(`UPDATE contracts SET write_mode = NULL WHERE id = ?`).run(cAfterExpiry.contract_id);
    rawDb.close();

    const engineReloaded = new FerryCatEngine({
      dbPath,
      defaultAgentName: 'antigravity',
      fingerprintRetryDelayMs: 5,
    });
    const inspectedNullMode = engineReloaded.inspectMeshState({ contract_id: cAfterExpiry.contract_id }).contracts[0];
    assert.strictEqual(inspectedNullMode.write_mode, 'direct', 'Legacy NULL write_mode must resolve to "direct"');
    const polledNullMode = await engineReloaded.pollNextTask({ agent_id: 'workbuddy' }, tBase + 2501 * 1000);
    assert.strictEqual(polledNullMode.contract?.contract_id, cAfterExpiry.contract_id);
    assert.strictEqual(polledNullMode.contract?.write_mode, 'direct');
    engineReloaded.failContract(
      {
        contract_id: cAfterExpiry.contract_id,
        agent_id: 'workbuddy',
        claim_token: polledNullMode.contract?.claim_token,
        reason: 'cleanup legacy row test',
      },
      tBase + 2502 * 1000
    );
    console.log(
      '  PASS [23B - Active Pointer Overlap & Legacy Migration]: Overlap detected across normalized paths, expired rows ignored, NULL write_mode resolved to "direct".'
    );

    // -------------------------------------------------------------------------
    // 23C: write_mode="proposal" Full Lifecycle + Security + CLI apply
    // -------------------------------------------------------------------------
    const propDir = path.join(dir, 'proposal-ws');
    fs.mkdirSync(propDir, { recursive: true });
    const calcPath = path.join(propDir, 'calc.ts');
    const calcTestPath = path.join(propDir, 'calc.test.ts');
    const baselineCalc = [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(calcPath, baselineCalc, 'utf8');
    const baselineCalcSha = crypto.createHash('sha256').update(Buffer.from(baselineCalc, 'utf8')).digest('hex');

    const propDispatched = engineReloaded.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'implementation',
      write_mode: 'proposal',
      title: 'Add multiply() via zero-write proposal',
      context_summary: 'Deliver unified diff without touching disk',
      workspace_root: propDir,
      pointers: [{ path: 'calc.ts' }],
    });
    assert.strictEqual(propDispatched.write_mode, 'proposal');

    const propPolled = await engineReloaded.pollNextTask({ agent_id: 'workbuddy' });
    assert.strictEqual(propPolled.has_task, true);
    assert.strictEqual(propPolled.contract?.contract_id, propDispatched.contract_id);
    assert.strictEqual(propPolled.contract?.write_mode, 'proposal');
    const propToken = propPolled.contract!.claim_token!;

    // 1) Worker illegally mutates calc.ts on disk during proposal contract -> blocked by Strike 1 RETRY_NEEDED!
    fs.writeFileSync(calcPath, baselineCalc + '// worker dirty edit\n', 'utf8');
    const preflightDirty = engineReloaded.verifyContract({
      contract_id: propDispatched.contract_id,
      agent_id: 'workbuddy',
    });
    assert.strictEqual(preflightDirty.valid, false);
    assert.strictEqual(preflightDirty.fulfillable, false);
    assert.strictEqual(preflightDirty.remediation?.action, 'RESTORE_POINTERS_AND_VERIFY');
    assert.strictEqual(preflightDirty.remediation?.retryable, true);

    const validProposalPatch = [
      'diff --git a/calc.ts b/calc.ts',
      '--- a/calc.ts',
      '+++ b/calc.ts',
      '@@ -1,3 +1,7 @@',
      ' export function add(a: number, b: number): number {',
      '   return a + b;',
      ' }',
      '+',
      '+export function multiply(a: number, b: number): number {',
      '+  return a * b;',
      '+}',
      'diff --git a/calc.test.ts b/calc.test.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/calc.test.ts',
      '@@ -0,0 +1,2 @@',
      '+import { multiply } from "./calc.js";',
      '+if (multiply(3, 4) !== 12) throw new Error("broken");',
      '',
    ].join('\n');

    const dirtyProposalFulfill = engineReloaded.fulfillContract({
      contract_id: propDispatched.contract_id,
      agent_id: 'workbuddy',
      claim_token: propToken,
      result_summary: 'Submitted patch while disk was dirty',
      proposed_patch: validProposalPatch,
    });
    assert.strictEqual(dirtyProposalFulfill.ok, false);
    assert.strictEqual(dirtyProposalFulfill.status, 'RETRY_NEEDED');
    assert.strictEqual(dirtyProposalFulfill.toctou_strike, 1);
    assert.strictEqual(dirtyProposalFulfill.remediation?.action, 'RESTORE_POINTERS_AND_VERIFY');
    assert.strictEqual(dirtyProposalFulfill.remediation?.retryable, true);

    // Restore disk to pristine baseline
    fs.writeFileSync(calcPath, baselineCalc, 'utf8');
    const preflightRestored = engineReloaded.verifyContract({
      contract_id: propDispatched.contract_id,
      agent_id: 'workbuddy',
    });
    assert.strictEqual(preflightRestored.valid, true);
    assert.strictEqual(preflightRestored.fulfillable, true);

    // 2) Missing proposed_patch -> RETRY_NEEDED with FIX_PATCH_AND_RESUBMIT
    const missingPatchFulfill = engineReloaded.fulfillContract({
      contract_id: propDispatched.contract_id,
      agent_id: 'workbuddy',
      claim_token: propToken,
      result_summary: 'Forgot proposed_patch',
    });
    assert.strictEqual(missingPatchFulfill.ok, false);
    assert.strictEqual(missingPatchFulfill.status, 'RETRY_NEEDED');
    assert.strictEqual(missingPatchFulfill.retry_count, 1);
    assert.strictEqual(missingPatchFulfill.remediation?.action, 'FIX_PATCH_AND_RESUBMIT');
    assert.strictEqual(missingPatchFulfill.remediation?.retryable, true);

    // 3) Malicious path traversal / sensitive .env / symlink 120000 / undeclared file in proposed_patch
    const { assertSafeProposalPatch } = await import('../src/fingerprint.js');
    for (const maliciousPatch of [
      '--- a/../../outside.ts\n+++ b/../../outside.ts\n@@ -1 +1 @@\n+evil\n',
      'diff --git a/.env b/.env\nnew file mode 100644\n--- /dev/null\n+++ b/.env\n@@ -0,0 +1 @@\n+SECRET=1\n',
      'diff --git a/link.ts b/link.ts\nnew file mode 120000\n--- /dev/null\n+++ b/link.ts\n@@ -0,0 +1 @@\n+/etc/passwd\n',
      'diff --git a/undeclared.ts b/undeclared.ts\n--- a/undeclared.ts\n+++ b/undeclared.ts\n@@ -1 +1 @@\n-old\n+new\n',
    ]) {
      assert.throws(() => assertSafeProposalPatch(propDir, maliciousPatch, ['calc.ts']));
    }

    const escapingFulfill = engineReloaded.fulfillContract({
      contract_id: propDispatched.contract_id,
      agent_id: 'workbuddy',
      claim_token: propToken,
      result_summary: 'Malicious escaping patch',
      proposed_patch: '--- a/../../outside.ts\n+++ b/../../outside.ts\n@@ -1 +1 @@\n+evil\n',
    });
    assert.strictEqual(escapingFulfill.ok, false);
    assert.strictEqual(escapingFulfill.status, 'RETRY_NEEDED');
    assert.strictEqual(escapingFulfill.retry_count, 2);
    assert.strictEqual(escapingFulfill.remediation?.action, 'FIX_PATCH_AND_RESUBMIT');
    assert.strictEqual(escapingFulfill.remediation?.retryable, true);

    // 4) Valid proposed_patch succeeds -> COMPLETED while workspace disk stays 100% untouched!
    const okProposalFulfill = engineReloaded.fulfillContract({
      contract_id: propDispatched.contract_id,
      agent_id: 'workbuddy',
      claim_token: propToken,
      result_summary: 'Delivered multiply() and calc.test.ts as unified diff proposal',
      proposed_patch: validProposalPatch,
    });
    assert.strictEqual(okProposalFulfill.ok, true);
    assert.strictEqual(okProposalFulfill.status, 'COMPLETED');
    assert.strictEqual(okProposalFulfill.no_op, undefined);
    assert.strictEqual(okProposalFulfill.proposed_patch_sha256?.length, 64);
    assert.strictEqual(fs.readFileSync(calcPath, 'utf8'), baselineCalc, 'Disk calc.ts must remain untouched until apply');
    assert.strictEqual(fs.existsSync(calcTestPath), false, 'calc.test.ts must not exist until apply');

    const inspectedCompact = engineReloaded.inspectMeshState({ contract_id: propDispatched.contract_id }).contracts[0];
    assert.strictEqual(inspectedCompact.write_mode, 'proposal');
    assert.strictEqual(inspectedCompact.proposed_patch, undefined, 'proposed_patch omitted when include_patch is false');
    assert.strictEqual(inspectedCompact.proposal_applied_at, null);
    const inspectedFull = engineReloaded.inspectMeshState({
      contract_id: propDispatched.contract_id,
      include_patch: true,
    }).contracts[0];
    assert.strictEqual(inspectedFull.proposed_patch, validProposalPatch);

    // Pre-apply verifyContract on COMPLETED unapplied proposal: valid when clean, catches TARGET_ALREADY_EXISTS
    const unappliedCleanVerify = engineReloaded.verifyContract({ contract_id: propDispatched.contract_id });
    assert.strictEqual(unappliedCleanVerify.valid, true);
    assert.strictEqual(unappliedCleanVerify.fulfillable, false);
    assert.ok(unappliedCleanVerify.message.includes('(unapplied)'), unappliedCleanVerify.message);

    fs.writeFileSync(calcTestPath, '// pre-existing conflicting file\n', 'utf8');
    const unappliedConflictVerify = engineReloaded.verifyContract({ contract_id: propDispatched.contract_id });
    assert.strictEqual(unappliedConflictVerify.valid, false);
    assert.strictEqual(unappliedConflictVerify.dirty_files[0]?.reason, 'CONTENT_CHANGED');
    assert.match(unappliedConflictVerify.dirty_files[0]?.detail ?? '', /already exists on disk/i);
    fs.unlinkSync(calcTestPath);

    engineReloaded.close();

    // 5) CLI `apply --dry-run` followed by `bin/ferrycat.js apply`
    const runCliCmd = (
      bin: string,
      args: string[],
      extraEnv: Record<string, string> = { AGENT_NAME: 'antigravity' }
    ): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((resolve) => {
        const execArgs = bin === cliPath ? ['--experimental-sqlite', bin, ...args] : [bin, ...args];
        execFile(
          process.execPath,
          execArgs,
          { env: { ...process.env, FERRYCAT_DB_PATH: dbPath, NODE_NO_WARNINGS: '1', ...extraEnv } },
          (err, stdout, stderr) => resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr })
        );
      });

    // Unauthorized worker agent attempting CLI apply must fail with exit code 1 + remediation envelope
    const unauthorizedCliApply = await runCliCmd(cliPath, [
      'apply',
      '--id',
      propDispatched.contract_id,
      '--agent',
      'workbuddy',
    ]);
    assert.strictEqual(unauthorizedCliApply.code, 1);
    const unauthorizedJson = JSON.parse(unauthorizedCliApply.stderr);
    assert.strictEqual(unauthorizedJson.ok, false);
    assert.match(unauthorizedJson.error, /Permission denied/i);
    assert.strictEqual(unauthorizedJson.remediation?.action, 'DO_NOT_RETRY');

    const dryApplyCli = await runCliCmd(cliPath, [
      'apply',
      '--id',
      propDispatched.contract_id,
      '--dry-run',
    ]);
    assert.strictEqual(dryApplyCli.code, 0, dryApplyCli.stderr);
    const dryApplyJson = JSON.parse(dryApplyCli.stdout);
    assert.strictEqual(dryApplyJson.ok, true);
    assert.strictEqual(dryApplyJson.status, 'DRY_RUN_OK');
    assert.strictEqual(dryApplyJson.dry_run, true);
    assert.deepStrictEqual(dryApplyJson.touched_files, ['calc.ts', 'calc.test.ts']);
    assert.strictEqual(fs.readFileSync(calcPath, 'utf8'), baselineCalc, 'Dry-run must not mutate calc.ts');
    assert.strictEqual(fs.existsSync(calcTestPath), false, 'Dry-run must not create calc.test.ts');

    const liveApplyBin = await runCliCmd(binPath, [
      'apply',
      '--id',
      propDispatched.contract_id,
      '--agent',
      'antigravity',
    ]);
    assert.strictEqual(liveApplyBin.code, 0, liveApplyBin.stderr);
    const liveApplyJson = JSON.parse(liveApplyBin.stdout);
    assert.strictEqual(liveApplyJson.ok, true, liveApplyBin.stdout);
    assert.strictEqual(liveApplyJson.status, 'APPLIED');
    assert.strictEqual(typeof liveApplyJson.proposal_applied_at, 'number');

    const appliedCalcContent = fs.readFileSync(calcPath, 'utf8');
    assert.ok(appliedCalcContent.includes('export function multiply'), 'calc.ts must contain applied multiply()');
    assert.ok(fs.existsSync(calcTestPath), 'calc.test.ts must be created by git apply');
    const postCalcSha = crypto.createHash('sha256').update(fs.readFileSync(calcPath)).digest('hex');
    const postTestSha = crypto.createHash('sha256').update(fs.readFileSync(calcTestPath)).digest('hex');

    const enginePost = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 5 });
    const postRow = enginePost.inspectMeshState({ contract_id: propDispatched.contract_id }).contracts[0] as any;
    assert.strictEqual(postRow.pointers[0].sha256, baselineCalcSha, 'pointers must retain pre-apply baseline SHA-256');
    assert.strictEqual(postRow.verified_sha256['calc.ts'], postCalcSha, 'verified_sha256 must record post-apply calc.ts SHA-256');
    assert.strictEqual(postRow.verified_sha256['calc.test.ts'], postTestSha, 'verified_sha256 must record post-apply calc.test.ts SHA-256');

    const postVerify = enginePost.verifyContract({ contract_id: propDispatched.contract_id });
    assert.strictEqual(postVerify.valid, true);
    assert.strictEqual(postVerify.fulfillable, false);
    assert.strictEqual(postVerify.remediation?.action, 'DO_NOT_RETRY');

    // Duplicate apply must be deterministically rejected as ALREADY_APPLIED
    const dupApply = enginePost.applyContractPatch({ contract_id: propDispatched.contract_id });
    assert.strictEqual(dupApply.ok, false);
    assert.strictEqual(dupApply.status, 'ALREADY_APPLIED');
    assert.strictEqual(dupApply.remediation?.action, 'DO_NOT_RETRY');
    assert.strictEqual(dupApply.remediation?.retryable, false);
    console.log(
      '  PASS [23C - Proposal Full Lifecycle]: Dirty disk blocked -> missing/malicious diffs rejected -> dry_run clean -> atomic git apply updated hashes -> duplicate apply blocked.'
    );

    // -------------------------------------------------------------------------
    // 23D: Mid-Flight Requester Edit Triggers PROPOSAL_CONFLICT (Zero Fuzzy Merge)
    // -------------------------------------------------------------------------
    const conflictFile = path.join(propDir, 'multi-section.ts');
    const multiLines = [
      '// Section A: header',
      'export const alpha = 1;',
      '',
      '// Section B: spacer 1',
      '// Section B: spacer 2',
      '// Section B: spacer 3',
      '// Section B: spacer 4',
      '// Section B: spacer 5',
      '',
      '// Section C: footer',
      'export const omega = 9;',
      '',
    ].join('\n');
    fs.writeFileSync(conflictFile, multiLines, 'utf8');
    const origMultiSha = crypto.createHash('sha256').update(Buffer.from(multiLines, 'utf8')).digest('hex');

    const cConflict = enginePost.dispatchContract({
      target_agent: 'workbuddy',
      task_type: 'implementation',
      write_mode: 'proposal',
      title: 'Proposal conflict test on multi-section.ts',
      context_summary: 'Update omega at bottom of file',
      workspace_root: propDir,
      pointers: [{ path: 'multi-section.ts' }],
    });
    const pConflict = await enginePost.pollNextTask({ agent_id: 'workbuddy' });
    const footerPatch = [
      'diff --git a/multi-section.ts b/multi-section.ts',
      '--- a/multi-section.ts',
      '+++ b/multi-section.ts',
      '@@ -9,3 +9,3 @@',
      ' ',
      ' // Section C: footer',
      '-export const omega = 9;',
      '+export const omega = 99;',
      '',
    ].join('\n');
    const fConflict = enginePost.fulfillContract({
      contract_id: cConflict.contract_id,
      agent_id: 'workbuddy',
      claim_token: pConflict.contract?.claim_token,
      result_summary: 'Updated omega to 99',
      proposed_patch: footerPatch,
    });
    assert.strictEqual(fConflict.status, 'COMPLETED');

    // Requester edits Section A at the top of multi-section.ts (even though git apply hunk context at line 9 still matches,
    // FerryCat's cryptographic baseline lock MUST refuse with PROPOSAL_CONFLICT and perform ZERO writes!)
    const requesterEdited = multiLines.replace('export const alpha = 1;', 'export const alpha = 2;');
    fs.writeFileSync(conflictFile, requesterEdited, 'utf8');
    const editedMultiSha = crypto.createHash('sha256').update(Buffer.from(requesterEdited, 'utf8')).digest('hex');

    const conflictApply = enginePost.applyContractPatch({ contract_id: cConflict.contract_id });
    assert.strictEqual(conflictApply.ok, false);
    assert.strictEqual(conflictApply.status, 'PROPOSAL_CONFLICT');
    assert.strictEqual(conflictApply.drifted_files?.length, 1);
    assert.strictEqual(conflictApply.drifted_files?.[0].path, 'multi-section.ts');
    assert.strictEqual(conflictApply.drifted_files?.[0].baseline_sha256, origMultiSha);
    assert.strictEqual(conflictApply.drifted_files?.[0].current_sha256, editedMultiSha);
    assert.strictEqual(conflictApply.remediation?.action, 'RESOLVE_PROPOSAL_CONFLICT');
    assert.strictEqual(conflictApply.remediation?.retryable, false);
    assert.strictEqual(
      fs.readFileSync(conflictFile, 'utf8'),
      requesterEdited,
      'PROPOSAL_CONFLICT must leave workspace file completely untouched'
    );
    console.log(
      '  PASS [23D - Cryptographic Baseline Lock]: Mid-flight edit caught as PROPOSAL_CONFLICT (even on non-overlapping hunk lines) with zero disk writes.'
    );

    // -------------------------------------------------------------------------
    // 23E: Exhaustive Remediation Envelope Matrix
    // -------------------------------------------------------------------------
    // 1. pollNextTask POINTER_STALE
    const remFile = path.join(propDir, 'rem.ts');
    fs.writeFileSync(remFile, 'export const r = 1;\n', 'utf8');
    const cStalePoll = enginePost.dispatchContract({
      target_agent: 'rem-worker',
      task_type: 'code_review',
      title: 'Stale poll remediation check',
      context_summary: 'Check remediation on stale poll',
      workspace_root: propDir,
      pointers: [{ path: 'rem.ts' }],
    });
    fs.writeFileSync(remFile, 'export const r = 2;\n', 'utf8');
    const stalePollRes = await enginePost.pollNextTask({ agent_id: 'rem-worker' });
    assert.strictEqual(stalePollRes.status, 'POINTER_STALE');
    assert.strictEqual(stalePollRes.stale_error?.contract_id, cStalePoll.contract_id);
    assert.strictEqual(stalePollRes.remediation?.action, 'REDISPATCH_WITH_FRESH_BASELINE');
    assert.strictEqual(stalePollRes.remediation?.retryable, false);

    // 2. fulfillContract Strike 2 POINTER_STALE -> INSPECT_SALVAGED_RESULT
    const cStrike2 = enginePost.dispatchContract({
      target_agent: 'rem-worker',
      task_type: 'code_review',
      title: 'Strike 2 salvage remediation check',
      context_summary: 'Check INSPECT_SALVAGED_RESULT',
      workspace_root: propDir,
      pointers: [{ path: 'rem.ts' }],
    });
    const pStrike2 = await enginePost.pollNextTask({ agent_id: 'rem-worker' });
    fs.writeFileSync(remFile, 'export const r = 3;\n', 'utf8');
    const s1Rem = enginePost.fulfillContract({
      contract_id: cStrike2.contract_id,
      agent_id: 'rem-worker',
      claim_token: pStrike2.contract?.claim_token,
      result_summary: 'Strike 1',
    });
    assert.strictEqual(s1Rem.remediation?.action, 'RESTORE_POINTERS_AND_VERIFY');
    assert.strictEqual(s1Rem.remediation?.retryable, true);

    const s2Rem = enginePost.fulfillContract({
      contract_id: cStrike2.contract_id,
      agent_id: 'rem-worker',
      claim_token: pStrike2.contract?.claim_token,
      result_summary: 'Strike 2 salvaged',
    });
    assert.strictEqual(s2Rem.status, 'POINTER_STALE');
    assert.strictEqual(s2Rem.remediation?.action, 'INSPECT_SALVAGED_RESULT');
    assert.strictEqual(s2Rem.remediation?.retryable, false);

    // 3. Schema retry (FIX_SCHEMA_AND_RESUBMIT) & terminal VALIDATION_FAILED (DO_NOT_RETRY)
    const cSchemaRem = enginePost.dispatchContract({
      target_agent: 'rem-worker',
      task_type: 'code_review',
      title: 'Schema remediation check',
      context_summary: 'Check FIX_SCHEMA_AND_RESUBMIT and DO_NOT_RETRY',
      workspace_root: propDir,
      pointers: [{ path: 'rem.ts' }],
      contract_schema: { type: 'object', required: ['approved'], properties: { approved: { type: 'boolean' } } },
    });
    const pSchemaRem = await enginePost.pollNextTask({ agent_id: 'rem-worker' });
    const schAttempt1 = enginePost.fulfillContract({
      contract_id: cSchemaRem.contract_id,
      agent_id: 'rem-worker',
      claim_token: pSchemaRem.contract?.claim_token,
      result_summary: 'bad schema 1',
      structured_output: { approved: 'nope' as unknown as boolean },
    });
    assert.strictEqual(schAttempt1.remediation?.action, 'FIX_SCHEMA_AND_RESUBMIT');
    assert.strictEqual(schAttempt1.remediation?.retryable, true);
    enginePost.fulfillContract({
      contract_id: cSchemaRem.contract_id,
      agent_id: 'rem-worker',
      claim_token: pSchemaRem.contract?.claim_token,
      result_summary: 'bad schema 2',
      structured_output: {},
    });
    const schAttempt3 = enginePost.fulfillContract({
      contract_id: cSchemaRem.contract_id,
      agent_id: 'rem-worker',
      claim_token: pSchemaRem.contract?.claim_token,
      result_summary: 'bad schema 3',
      structured_output: {},
    });
    assert.strictEqual(schAttempt3.status, 'VALIDATION_FAILED');
    assert.strictEqual(schAttempt3.remediation?.action, 'DO_NOT_RETRY');
    assert.strictEqual(schAttempt3.remediation?.retryable, false);

    // 4. extendTtl cap (RENEW_OR_RELEASE), releaseContract cap (DO_NOT_RETRY), and TIMED_OUT (REDISPATCH_WITH_FRESH_BASELINE)
    const tRem = 1_800_000_000_000;
    const cQuotaRem = enginePost.dispatchContract(
      {
        target_agent: 'rem-worker',
        task_type: 'code_review',
        title: 'Quota remediation check',
        context_summary: 'Check extend & release caps',
        workspace_root: propDir,
        pointers: [{ path: 'rem.ts' }],
        queue_ttl_sec: 3600,
        exec_ttl_sec: 100,
      },
      tRem
    );
    let pQuota = await enginePost.pollNextTask({ agent_id: 'rem-worker' }, tRem + 1000);
    let qNow = tRem + 2000;
    for (let i = 0; i < 3; i++) {
      enginePost.releaseContract(
        { contract_id: cQuotaRem.contract_id, agent_id: 'rem-worker', claim_token: pQuota.contract?.claim_token },
        qNow
      );
      qNow += 1000;
      pQuota = await enginePost.pollNextTask({ agent_id: 'rem-worker' }, qNow);
      qNow += 1000;
    }
    const relExhausted = enginePost.releaseContract(
      { contract_id: cQuotaRem.contract_id, agent_id: 'rem-worker', claim_token: pQuota.contract?.claim_token },
      qNow
    );
    assert.strictEqual(relExhausted.ok, false);
    assert.strictEqual(relExhausted.remediation?.action, 'DO_NOT_RETRY');
    assert.strictEqual(relExhausted.remediation?.retryable, false);

    for (let i = 0; i < 5; i++) {
      qNow += 1000;
      enginePost.extendTtl(
        { contract_id: cQuotaRem.contract_id, agent_id: 'rem-worker', claim_token: pQuota.contract?.claim_token },
        qNow
      );
    }
    const extExhausted = enginePost.extendTtl(
      { contract_id: cQuotaRem.contract_id, agent_id: 'rem-worker', claim_token: pQuota.contract?.claim_token },
      qNow + 1000
    );
    assert.strictEqual(extExhausted.ok, false);
    assert.strictEqual(extExhausted.status, 'CLAIMED');
    assert.strictEqual(extExhausted.remediation?.action, 'RENEW_OR_RELEASE');
    assert.strictEqual(extExhausted.remediation?.retryable, false);

    const timedOutFulfill = enginePost.fulfillContract(
      {
        contract_id: cQuotaRem.contract_id,
        agent_id: 'rem-worker',
        claim_token: pQuota.contract?.claim_token,
        result_summary: 'Late submission',
      },
      qNow + 200_000
    );
    assert.strictEqual(timedOutFulfill.status, 'TIMED_OUT');
    assert.strictEqual(timedOutFulfill.remediation?.action, 'REDISPATCH_WITH_FRESH_BASELINE');
    assert.strictEqual(timedOutFulfill.remediation?.retryable, false);

    console.log(
      '  PASS [23E - Remediation Matrix]: Verified action + retryable across POINTER_STALE, RETRY_NEEDED, VALIDATION_FAILED, RENEW_OR_RELEASE, TIMED_OUT, and DO_NOT_RETRY.'
    );

    // -------------------------------------------------------------------------
    // 23F: White-Box Security Hardening, Git Ceiling Isolation & Daemon Recovery
    // -------------------------------------------------------------------------
    // 1. Differential patch parser bypasses (octal NUL, space timestamp, Win32 trailing dot/space, .git/hooks, modes, -p1 prefix, duplicate ---)
    const hardenedMaliciousPatches = [
      'diff --git "a/.env\\000.txt" "b/.env\\000.txt"\nnew file mode 100644\n--- /dev/null\n+++ "b/.env\\000.txt"\n@@ -0,0 +1 @@\n+PWN=1\n',
      '--- /dev/null\n+++ b/.env 2026-11-26 12:00:00 +0000\n@@ -0,0 +1 @@\n+PWN=1\n',
      'diff --git "a/.env." "b/.env."\nnew file mode 100644\n--- /dev/null\n+++ "b/.env."\n@@ -0,0 +1 @@\n+PWN=1\n',
      'diff --git "a/.env " "b/.env "\nnew file mode 100644\n--- /dev/null\n+++ "b/.env "\n@@ -0,0 +1 @@\n+PWN=1\n',
      'diff --git a/.git/hooks/pre-commit b/.git/hooks/pre-commit\nnew file mode 100755\n--- /dev/null\n+++ b/.git/hooks/pre-commit\n@@ -0,0 +1 @@\n+#!/bin/sh\n',
      'diff --git a/calc.ts b/calc.ts\nold mode 100644\nnew mode 120000\n',
      'diff --git a/link.ts b/link.ts\nnew file mode 0120000\n--- /dev/null\n+++ b/link.ts\n@@ -0,0 +1 @@\n+calc.ts\n',
      'diff --git a/submod b/submod\nnew file mode 160000\n--- /dev/null\n+++ b/submod\n@@ -0,0 +1 @@\n+Subproject commit 0123456789abcdef0123456789abcdef01234567\n',
      '--- sub/calc.ts\n+++ sub/calc.ts\n@@ -1 +1 @@\n-old\n+new\n',
      'diff --git a/calc.ts b/calc.ts\n--- /dev/null\n--- a/calc.ts\n+++ b/calc.ts\n@@ -1 +1 @@\n-old\n+new\n',
    ];
    for (const badPatch of hardenedMaliciousPatches) {
      assert.throws(
        () => assertSafeProposalPatch(propDir, badPatch, ['calc.ts']),
        (err: unknown) => err instanceof Error,
        `Expected assertSafeProposalPatch to reject vector: ${JSON.stringify(badPatch.slice(0, 60))}`
      );
    }

    // 2. CLI apply returns non-zero exit code (1) on ALREADY_APPLIED / PROPOSAL_CONFLICT
    const dupApplyCli = await runCliCmd(cliPath, ['apply', '--id', propDispatched.contract_id]);
    assert.strictEqual(dupApplyCli.code, 1, 'CLI apply must exit with code 1 when ok === false');
    assert.strictEqual(JSON.parse(dupApplyCli.stdout).status, 'ALREADY_APPLIED');

    const conflictApplyCli = await runCliCmd(cliPath, ['apply', '--id', cConflict.contract_id]);
    assert.strictEqual(conflictApplyCli.code, 1, 'CLI apply must exit with code 1 on PROPOSAL_CONFLICT');
    assert.strictEqual(JSON.parse(conflictApplyCli.stdout).status, 'PROPOSAL_CONFLICT');

    // 3. Subdirectory inside parent Git repo + lowercase Windows drive letter + hostile GIT_DIR + deleted file post-verify
    const { spawnSync: spawnSyncLocal } = await import('node:child_process');
    const gitParentRepo = path.join(dir, 'parent-git-repo');
    const gitNestedWs = path.join(gitParentRepo, 'nested-subws');
    fs.mkdirSync(gitNestedWs, { recursive: true });
    spawnSyncLocal('git', ['init'], { cwd: gitParentRepo, windowsHide: true });
    fs.writeFileSync(path.join(gitNestedWs, 'keep.ts'), 'export const k = 1;\n', 'utf8');
    fs.writeFileSync(path.join(gitNestedWs, 'obsolete.ts'), 'export const dead = true;\n', 'utf8');

    const wsWithLowerDrive =
      process.platform === 'win32' && /^[A-Z]:/.test(gitNestedWs)
        ? gitNestedWs[0].toLowerCase() + gitNestedWs.slice(1)
        : gitNestedWs;

    const cNested = enginePost.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'workbuddy',
      task_type: 'implementation',
      write_mode: 'proposal',
      title: 'Subdirectory git ceiling & deletion proposal test',
      context_summary: 'Modify keep.ts and delete obsolete.ts inside nested subdir',
      workspace_root: wsWithLowerDrive,
      pointers: [{ path: 'keep.ts' }, { path: 'obsolete.ts' }],
    });
    const pNested = await enginePost.pollNextTask({ agent_id: 'workbuddy' });
    const nestedPatch = [
      'diff --git a/keep.ts b/keep.ts',
      '--- a/keep.ts',
      '+++ b/keep.ts',
      '@@ -1 +1 @@',
      '-export const k = 1;',
      '+export const k = 42;',
      'diff --git a/obsolete.ts b/obsolete.ts',
      'deleted file mode 100644',
      '--- a/obsolete.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-export const dead = true;',
      '',
    ].join('\n');
    const fNested = enginePost.fulfillContract({
      contract_id: cNested.contract_id,
      agent_id: 'workbuddy',
      claim_token: pNested.contract?.claim_token,
      result_summary: 'Updated keep.ts and removed obsolete.ts',
      proposed_patch: nestedPatch,
    });
    assert.strictEqual(fNested.status, 'COMPLETED');

    const prevGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(dir, 'nonexistent-hostile-git-dir');
    let nestedApply;
    try {
      nestedApply = enginePost.applyContractPatch({
        contract_id: cNested.contract_id,
        agent_id: 'antigravity',
      });
    } finally {
      if (prevGitDir === undefined) {
        delete process.env.GIT_DIR;
      } else {
        process.env.GIT_DIR = prevGitDir;
      }
    }
    assert.strictEqual(nestedApply.ok, true, JSON.stringify(nestedApply));
    assert.strictEqual(nestedApply.status, 'APPLIED');
    assert.strictEqual(fs.readFileSync(path.join(gitNestedWs, 'keep.ts'), 'utf8'), 'export const k = 42;\n');
    assert.strictEqual(fs.existsSync(path.join(gitNestedWs, 'obsolete.ts')), false);

    const nestedVerifyClean = enginePost.verifyContract({ contract_id: cNested.contract_id });
    assert.strictEqual(nestedVerifyClean.valid, true);

    // Resurrecting deleted file after apply must be caught as post-completion drift!
    fs.writeFileSync(path.join(gitNestedWs, 'obsolete.ts'), 'export const resurrected = 1;\n', 'utf8');
    const nestedVerifyResurrected = enginePost.verifyContract({ contract_id: cNested.contract_id });
    assert.strictEqual(nestedVerifyResurrected.valid, false);
    assert.ok(nestedVerifyResurrected.dirty_files.some((d) => d.path === 'obsolete.ts'));

    // 4. FerryCatDaemon journal crash recovery re-queues zero-write proposal contracts
    const { FerryCatDaemon } = await import('../src/daemon.js');
    const { parseExecDelivery } = await import('../src/delivery.js');
    const legacyPropDelivery = parseExecDelivery(
      JSON.stringify({
        ok: true,
        result_summary: 'Legacy proposal output',
        proposed_patch: nestedPatch,
        artifacts_pointers: [{ path: 'keep.ts', description: 'Updated module' }],
      })
    );
    assert.ok(legacyPropDelivery.ok && legacyPropDelivery.source === 'LEGACY_KEYS');
    assert.strictEqual(legacyPropDelivery.ok && legacyPropDelivery.proposed_patch, nestedPatch);
    assert.deepStrictEqual(legacyPropDelivery.ok && legacyPropDelivery.artifacts_pointers, [{ path: 'keep.ts', description: 'Updated module' }]);

    const cDaemonProp = enginePost.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'daemon-prop-agent',
      task_type: 'implementation',
      write_mode: 'proposal',
      title: 'Orphaned daemon proposal crash recovery test',
      context_summary: 'Must re-queue to SUBMITTED instead of FAILED',
      workspace_root: propDir,
      pointers: [{ path: 'calc.ts' }],
    });
    const pDaemonProp = await enginePost.pollNextTask({ agent_id: 'daemon-prop-agent' });
    assert.strictEqual(pDaemonProp.status, 'CLAIMED');
    enginePost.close();

    const propDaemonCfg = path.join(dir, 'prop-daemon-cfg.json');
    fs.writeFileSync(
      propDaemonCfg,
      JSON.stringify({
        version: 1,
        daemon: {
          lock_id: 'prop-recovery-lock',
          lease_ttl_sec: 10,
          heartbeat_interval_ms: 2000,
          poll_interval_ms: 500,
          notify: false,
        },
        agents: {},
      }),
      'utf8'
    );
    const seedDaemon = new FerryCatDaemon({ configPath: propDaemonCfg, dbPath, notify: false });
    const fakeCrashLines = [
      JSON.stringify({
        seq: 1,
        timestamp: Date.now() - 2000,
        event: 'TASK_DISPATCHING',
        daemon_owner_token: 'crashed-prop-daemon',
        daemon_pid: 999999,
        daemon_started_at: Date.now() - 5000,
        lock_id: 'prop-recovery-lock',
        contract_id: cDaemonProp.contract_id,
        target_agent: 'daemon-prop-agent',
        task_type: 'implementation',
        claim_token: pDaemonProp.contract?.claim_token,
      }),
      JSON.stringify({
        seq: 2,
        timestamp: Date.now() - 1500,
        event: 'CHILD_SPAWNED',
        daemon_owner_token: 'crashed-prop-daemon',
        daemon_pid: 999999,
        daemon_started_at: Date.now() - 5000,
        lock_id: 'prop-recovery-lock',
        contract_id: cDaemonProp.contract_id,
        target_agent: 'daemon-prop-agent',
        claim_token: pDaemonProp.contract?.claim_token,
        child_pid: 999998,
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(seedDaemon.journalPath, fakeCrashLines, 'utf8');
    seedDaemon.engine.close();

    const healerDaemon = new FerryCatDaemon({ configPath: propDaemonCfg, dbPath, notify: false });
    const propRecovered = healerDaemon.recoverFromJournal();
    assert.strictEqual(propRecovered.length, 1);
    assert.strictEqual(
      propRecovered[0].action,
      'RELEASED_TO_QUEUE',
      `Zero-write proposal contract must re-queue on crash recovery, got: ${propRecovered[0].action}`
    );
    const recoveredPropRow = healerDaemon.engine.inspectMeshState({ contract_id: cDaemonProp.contract_id }).contracts[0];
    assert.strictEqual(recoveredPropRow.status, 'SUBMITTED');
    healerDaemon.engine.close();

    console.log(
      '  PASS [23F - Hardened Audit Suite]: 10 patch-parser bypasses blocked, requester auth + CLI exit code 1 verified, subdir GIT_CEILING_DIRECTORIES & deleted-file drift verified, and daemon proposal crash recovery re-queued cleanly.'
    );
  } finally {
    cleanup();
  }
}

async function test24_Adr0008_PrunePatchExportAndWorktreeIsolation(): Promise<void> {
  console.log(
    '\n[Test 24] ADR-0008: Terminal Storage Pruning (prune), Safe Patch Export (--export-patch) & Git Worktree Isolation'
  );
  const cliPath = path.resolve(__dirname, '../dist/cli.js');
  const binPath = path.resolve(__dirname, '../bin/ferrycat.js');
  const { spawnSync: spawnSyncLocal } = await import('node:child_process');
  const { prepareIsolatedWorktree } = await import('../src/worktree.js');
  const { SecurityPolicyError } = await import('../src/fingerprint.js');
  const { FerryCatDaemon } = await import('../src/daemon.js');
  const { dir, dbPath, cleanup } = createTempWorkspace('adr0008');

  const runCliCmd = (
    bin: string,
    args: string[],
    extraEnv: Record<string, string> = { AGENT_NAME: 'antigravity' }
  ): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const execArgs = bin === cliPath ? ['--experimental-sqlite', bin, ...args] : [bin, ...args];
      execFile(
        process.execPath,
        execArgs,
        { env: { ...process.env, FERRYCAT_DB_PATH: dbPath, NODE_NO_WARNINGS: '1', ...extraEnv } },
        (err, stdout, stderr) => resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr })
      );
    });

  try {
    // -------------------------------------------------------------------------
    // 24A: REQ-OPS-01 `prune` Safety Redlines, --strip-blobs & --vacuum
    // -------------------------------------------------------------------------
    const pruneWs = path.join(dir, 'prune-ws');
    fs.mkdirSync(pruneWs, { recursive: true });
    const pruneFile = path.join(pruneWs, 'mod.ts');
    fs.writeFileSync(pruneFile, 'export const v = 1;\n', 'utf8');

    const nowBase = 1_850_000_000_000;
    const twentyDaysAgo = nowBase - 20 * 24 * 60 * 60 * 1000;
    const oneDayAgo = nowBase - 1 * 24 * 60 * 60 * 1000;

    const eng = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 5 });

    // 1) Old COMPLETED proposal contract (20 days old) with ~60KB proposed_patch
    const cOldComp = eng.dispatchContract(
      {
        requester_agent: 'antigravity',
        target_agent: 'workbuddy',
        task_type: 'implementation',
        write_mode: 'proposal',
        title: 'Old completed proposal with large patch',
        context_summary: 'Should be eligible for 14d prune',
        workspace_root: pruneWs,
        pointers: [{ path: 'mod.ts' }],
      },
      twentyDaysAgo - 5000
    );
    const pOldComp = await eng.pollNextTask({ agent_id: 'workbuddy' }, twentyDaysAgo - 4000);
    const bigCommentLines = Array.from({ length: 900 }, (_, idx) => `+// generated line ${idx}: ${'x'.repeat(50)}`).join('\n');
    const largeValidPatch =
      `diff --git a/mod.ts b/mod.ts\n--- a/mod.ts\n+++ b/mod.ts\n@@ -1,1 +1,901 @@\n export const v = 1;\n${bigCommentLines}\n`;
    const fOldComp = eng.fulfillContract(
      {
        contract_id: cOldComp.contract_id,
        agent_id: 'workbuddy',
        claim_token: pOldComp.contract?.claim_token,
        result_summary: 'Delivered 60KB proposal',
        proposed_patch: largeValidPatch,
      },
      twentyDaysAgo
    );
    assert.strictEqual(fOldComp.status, 'COMPLETED');

    // 2) Old FAILED contract (20 days old)
    const cOldFail = eng.dispatchContract(
      {
        requester_agent: 'antigravity',
        target_agent: 'workbuddy',
        task_type: 'code_review',
        title: 'Old failed contract',
        context_summary: 'Failed 20 days ago',
        workspace_root: pruneWs,
        pointers: [{ path: 'mod.ts' }],
      },
      twentyDaysAgo - 3000
    );
    const pOldFail = await eng.pollNextTask({ agent_id: 'workbuddy' }, twentyDaysAgo - 2000);
    eng.recordSalvage({
      contract_id: cOldFail.contract_id,
      agent_id: 'workbuddy',
      claim_token: pOldFail.contract?.claim_token,
      salvage: { log: 'y'.repeat(16_000) },
    });
    eng.failContract(
      {
        contract_id: cOldFail.contract_id,
        agent_id: 'workbuddy',
        claim_token: pOldFail.contract?.claim_token,
        reason: 'Old failure',
      },
      twentyDaysAgo
    );

    // 3) Recent COMPLETED contract (1 day old — MUST survive 14d prune)
    const cRecentComp = eng.dispatchContract(
      {
        requester_agent: 'antigravity',
        target_agent: 'workbuddy',
        task_type: 'code_review',
        title: 'Recent completed contract',
        context_summary: '1 day old',
        workspace_root: pruneWs,
        pointers: [{ path: 'mod.ts' }],
      },
      oneDayAgo - 2000
    );
    const pRecent = await eng.pollNextTask({ agent_id: 'workbuddy' }, oneDayAgo - 1000);
    eng.fulfillContract(
      {
        contract_id: cRecentComp.contract_id,
        agent_id: 'workbuddy',
        claim_token: pRecent.contract?.claim_token,
        result_summary: 'Fresh review',
      },
      oneDayAgo
    );

    // 4) Active CLAIMED and SUBMITTED contracts (even with old created_at — MUST NEVER be pruned!)
    const cActiveClaimed = eng.dispatchContract(
      {
        requester_agent: 'antigravity',
        target_agent: 'workbuddy',
        task_type: 'code_review',
        title: 'Active CLAIMED contract',
        context_summary: 'Must never be pruned',
        workspace_root: pruneWs,
        pointers: [{ path: 'mod.ts' }],
      },
      twentyDaysAgo
    );
    await eng.pollNextTask({ agent_id: 'workbuddy' }, twentyDaysAgo + 1000);

    const cActiveSubmitted = eng.dispatchContract(
      {
        requester_agent: 'antigravity',
        target_agent: 'other-worker',
        task_type: 'code_review',
        title: 'Active SUBMITTED contract',
        context_summary: 'Must never be pruned',
        workspace_root: pruneWs,
        pointers: [{ path: 'mod.ts' }],
      },
      twentyDaysAgo
    );

    // Non-terminal status passed to pruneContracts must throw immediately
    assert.throws(
      () => eng.pruneContracts({ statuses: ['SUBMITTED' as any] }, nowBase),
      /Refusing to prune non-terminal status/i
    );
    assert.throws(
      () => eng.pruneContracts({ statuses: ['CLAIMED' as any] }, nowBase),
      /Refusing to prune non-terminal status/i
    );

    // Dry-run matches only the 2 old terminal rows
    const dryPrune = eng.pruneContracts({ dry_run: true }, nowBase);
    assert.strictEqual(dryPrune.ok, true);
    assert.strictEqual(dryPrune.dry_run, true);
    assert.strictEqual(dryPrune.matched_count, 2);
    assert.strictEqual(dryPrune.affected_count, 0);
    assert.ok(dryPrune.reclaimed_blob_bytes > 60_000);

    // --strip-blobs clears blobs while retaining audit row & SHA-256 hash
    const stripPrune = eng.pruneContracts({ strip_blobs: true }, nowBase);
    assert.strictEqual(stripPrune.mode, 'STRIP_BLOBS');
    assert.strictEqual(stripPrune.affected_count, 2);
    const strippedRow = eng.inspectMeshState({ contract_id: cOldComp.contract_id, include_patch: true }).contracts[0];
    assert.strictEqual(strippedRow.status, 'COMPLETED');
    assert.strictEqual(strippedRow.proposed_patch, null, 'proposed_patch blob must be stripped');
    assert.strictEqual(
      strippedRow.proposed_patch_sha256,
      fOldComp.proposed_patch_sha256,
      'proposed_patch_sha256 cryptographic audit trail must remain intact'
    );

    // Delete old COMPLETED row + VACUUM; verify active & recent rows untouched
    const deletePrune = eng.pruneContracts({ statuses: ['COMPLETED'], vacuum: true }, nowBase);
    assert.strictEqual(deletePrune.mode, 'DELETE_ROWS');
    assert.strictEqual(deletePrune.affected_count, 1);
    assert.strictEqual(deletePrune.vacuumed, true);
    assert.strictEqual(eng.inspectMeshState({ contract_id: cOldComp.contract_id }).contracts.length, 0);
    assert.strictEqual(eng.inspectMeshState({ contract_id: cOldFail.contract_id }).contracts.length, 1);
    assert.strictEqual(eng.inspectMeshState({ contract_id: cRecentComp.contract_id }).contracts.length, 1);
    assert.strictEqual(eng.inspectMeshState({ contract_id: cActiveClaimed.contract_id }).contracts[0].status, 'CLAIMED');
    assert.strictEqual(eng.inspectMeshState({ contract_id: cActiveSubmitted.contract_id }).contracts[0].status, 'SUBMITTED');
    eng.close();

    // Verify CLI `bin/ferrycat.js prune --older-than 14d --dry-run` routing
    const cliPruneDry = await runCliCmd(binPath, ['prune', '--older-than', '14d', '--dry-run']);
    assert.strictEqual(cliPruneDry.code, 0, cliPruneDry.stderr);
    assert.strictEqual(JSON.parse(cliPruneDry.stdout).dry_run, true);
    console.log(
      '  PASS [24A - REQ-OPS-01 Storage Pruning]: dry-run, --strip-blobs (preserving SHA-256), --vacuum, and active-contract immunity verified.'
    );

    // -------------------------------------------------------------------------
    // 24B: REQ-CLI-08 Safe Proposal Patch Export (--export-patch) & Conflict Recovery
    // -------------------------------------------------------------------------
    const expEngine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 5 });
    const cExport = expEngine.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'workbuddy',
      task_type: 'implementation',
      write_mode: 'proposal',
      title: 'Proposal conflict export test',
      context_summary: 'Update v in mod.ts',
      workspace_root: pruneWs,
      pointers: [{ path: 'mod.ts' }],
    });
    const pExport = await expEngine.pollNextTask({ agent_id: 'workbuddy' });
    const exportSamplePatch = 'diff --git a/mod.ts b/mod.ts\n--- a/mod.ts\n+++ b/mod.ts\n@@ -1 +1 @@\n-export const v = 1;\n+export const v = 2;\n';
    expEngine.fulfillContract({
      contract_id: cExport.contract_id,
      agent_id: 'workbuddy',
      claim_token: pExport.contract?.claim_token,
      result_summary: 'Proposed v = 2',
      proposed_patch: exportSamplePatch,
    });

    // Mutate host mod.ts mid-flight to trigger PROPOSAL_CONFLICT
    fs.writeFileSync(pruneFile, 'export const v = 999; // host edit\n', 'utf8');
    const conflictRes = expEngine.applyContractPatch({ contract_id: cExport.contract_id });
    assert.strictEqual(conflictRes.status, 'PROPOSAL_CONFLICT');
    assert.ok(
      conflictRes.remediation?.hint.includes('--export-patch'),
      `Expected --export-patch hint on PROPOSAL_CONFLICT, got: ${conflictRes.remediation?.hint}`
    );

    // MCP-bound applyContractPatch export_patch_path must enforce workspace_root containment
    assert.throws(
      () =>
        expEngine.applyContractPatch({
          contract_id: cExport.contract_id,
          export_patch_path: '../escaped.patch',
        }),
      SecurityPolicyError
    );
    expEngine.close();

    // CLI `apply --id <id> --export-patch <file>` succeeds even on drifted workspace without mutating workspace
    const exportedFile = path.join(dir, 'recovered-pending.patch');
    const cliExp1 = await runCliCmd(binPath, [
      'apply',
      '--id',
      cExport.contract_id,
      '--export-patch',
      exportedFile,
    ]);
    assert.strictEqual(cliExp1.code, 0, cliExp1.stderr);
    const cliExp1Json = JSON.parse(cliExp1.stdout);
    assert.strictEqual(cliExp1Json.ok, true);
    assert.strictEqual(cliExp1Json.status, 'EXPORTED');
    assert.strictEqual(fs.readFileSync(exportedFile, 'utf8'), exportSamplePatch);
    assert.strictEqual(fs.readFileSync(pruneFile, 'utf8'), 'export const v = 999; // host edit\n');

    // Re-export without --force refuses overwrite with exit code 1; with --force succeeds
    const cliExpNoForce = await runCliCmd(cliPath, [
      'apply',
      '--id',
      cExport.contract_id,
      '--export-patch',
      exportedFile,
    ]);
    assert.strictEqual(cliExpNoForce.code, 1);
    assert.match(cliExpNoForce.stderr, /Pass --force to overwrite/i);

    const cliExpForce = await runCliCmd(cliPath, [
      'apply',
      '--id',
      cExport.contract_id,
      '--export-patch',
      exportedFile,
      '--force',
    ]);
    assert.strictEqual(cliExpForce.code, 0, cliExpForce.stderr);

    // Sensitive target (.env / .git / unauthorized worker) blocked
    for (const badOut of [path.join(dir, '.env.patch'), path.join(dir, 'secret-key.pem'), path.join(dir, '.git', 'hooks', 'pre-commit')]) {
      const badExp = await runCliCmd(cliPath, [
        'apply',
        '--id',
        cExport.contract_id,
        '--export-patch',
        badOut,
      ]);
      assert.strictEqual(badExp.code, 1);
    }
    const wrongAgentExp = await runCliCmd(cliPath, [
      'apply',
      '--id',
      cExport.contract_id,
      '--agent',
      'workbuddy',
      '--export-patch',
      path.join(dir, 'unauth.patch'),
    ]);
    assert.strictEqual(wrongAgentExp.code, 1);
    assert.match(wrongAgentExp.stderr, /Permission denied/i);
    console.log(
      '  PASS [24B - REQ-CLI-08 Safe Patch Export]: Conflict patch exported atomically, overwrite blocked without --force, sensitive paths & non-requester blocked.'
    );

    // -------------------------------------------------------------------------
    // 24C: REQ-ENG-05 (ADR-0008) Ephemeral `git worktree` Isolation
    // -------------------------------------------------------------------------
    const gitRepo = path.join(dir, 'wt-git-repo');
    fs.mkdirSync(path.join(gitRepo, 'src'), { recursive: true });
    spawnSyncLocal('git', ['init'], { cwd: gitRepo, windowsHide: true });
    spawnSyncLocal('git', ['config', 'user.email', 'test@ferrycat.local'], { cwd: gitRepo, windowsHide: true });
    spawnSyncLocal('git', ['config', 'user.name', 'FerryCat Test'], { cwd: gitRepo, windowsHide: true });
    spawnSyncLocal('git', ['config', 'core.autocrlf', 'false'], { cwd: gitRepo, windowsHide: true });

    const appPath = path.join(gitRepo, 'src', 'app.ts');
    const origApp = 'export const base = 10;\n';
    fs.writeFileSync(appPath, origApp, 'utf8');
    spawnSyncLocal('git', ['add', '-A'], { cwd: gitRepo, windowsHide: true });
    spawnSyncLocal('git', ['commit', '-m', 'Initial commit'], { cwd: gitRepo, windowsHide: true });

    // 1) Proposal mode + `--isolation worktree` via CLI worker: edits files on disk inside worktree,
    //    auto-harvests unified diff into proposed_patch while leaving host repo 100% untouched!
    const wtPropScript = path.join(dir, 'wt-prop-handler.cjs');
    fs.writeFileSync(
      wtPropScript,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const ws = process.env.FERRYCAT_WORKSPACE_ROOT;",
        "if (process.env.FERRYCAT_ISOLATION !== 'worktree') process.exit(2);",
        "if (path.resolve(ws) === path.resolve(process.env.FERRYCAT_HOST_WORKSPACE_ROOT)) process.exit(3);",
        "fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const base = 20;\\n', 'utf8');",
        "fs.writeFileSync(path.join(ws, 'src', 'added.ts'), 'export const bonus = true;\\n', 'utf8');",
        "process.stdout.write(JSON.stringify({ ferrycat_delivery: { result_summary: 'Edited & verified inside isolated worktree' } }) + '\\n');",
      ].join('\n'),
      'utf8'
    );

    const wtEngine = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 5 });
    // Regression guard for Windows 8.3 short paths (e.g. RUNNER~1 on windows-latest) & directory junctions
    const { cleanupIsolatedWorktree: cleanupWtDirect } = await import('../src/worktree.js');
    const aliasCandidates: string[] = [];
    const junctionRepo = path.join(dir, 'wt-junction-alias');
    try {
      fs.symlinkSync(gitRepo, junctionRepo, process.platform === 'win32' ? 'junction' : 'dir');
      aliasCandidates.push(junctionRepo);
    } catch {
      // ignore if symlink creation restricted
    }
    if (process.platform === 'win32') {
      const shortOut = spawnSyncLocal('cmd.exe', ['/d', '/s', '/c', `for %I in ("${gitRepo}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true });
      const shortCandidate = (shortOut.stdout || '').trim();
      if (shortCandidate && fs.existsSync(shortCandidate)) {
        aliasCandidates.push(shortCandidate);
      }
    }
    for (const aliasWs of aliasCandidates) {
      const cAlias = wtEngine.dispatchContract({
        requester_agent: 'antigravity',
        target_agent: 'wt-worker',
        task_type: 'code_review',
        title: 'Alias / 8.3 short-path worktree canonicalization check',
        context_summary: 'Must not throw WORKTREE_PATH_ESCAPE on RUNNER~1 or junctions',
        workspace_root: aliasWs,
        pointers: [{ path: 'src/app.ts' }],
      });
      const pAlias = await wtEngine.pollNextTask({ agent_id: 'wt-worker' });
      const aliasWt = prepareIsolatedWorktree(pAlias.contract!);
      assert.strictEqual(cleanupWtDirect(aliasWt.repoRoot, aliasWt.worktreeRoot).cleaned, true);
      wtEngine.fulfillContract({
        contract_id: cAlias.contract_id,
        agent_id: 'wt-worker',
        claim_token: pAlias.contract?.claim_token,
        result_summary: 'Alias worktree verified',
      });
    }

    const cWtProp = wtEngine.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'wt-worker',
      task_type: 'implementation',
      write_mode: 'proposal',
      title: 'Worktree auto-harvest proposal test',
      context_summary: 'Edit src/app.ts and create src/added.ts inside isolated worktree',
      workspace_root: gitRepo,
      pointers: [{ path: 'src/app.ts' }],
    });
    wtEngine.close();

    const cliWtProp = await runCliCmd(
      cliPath,
      [
        'worker',
        '--agent',
        'wt-worker',
        '--mode=exec',
        '--once',
        '--isolation',
        'worktree',
        '--delivery',
        'envelope',
        '--exec-file',
        wtPropScript,
      ],
      { AGENT_NAME: 'wt-worker' }
    );
    assert.strictEqual(cliWtProp.code, 0, cliWtProp.stderr);
    const cliWtPropJson = JSON.parse(cliWtProp.stdout);
    assert.strictEqual(cliWtPropJson.execution.ok, true, cliWtProp.stdout);
    assert.strictEqual(cliWtPropJson.execution.status, 'COMPLETED');
    assert.strictEqual(fs.readFileSync(appPath, 'utf8'), origApp, 'Host src/app.ts must remain untouched before apply');
    assert.strictEqual(fs.existsSync(path.join(gitRepo, 'src', 'added.ts')), false, 'Host src/added.ts must not exist before apply');

    const wtEngine2 = new FerryCatEngine({ dbPath, defaultAgentName: 'antigravity', fingerprintRetryDelayMs: 5 });
    const wtApply = wtEngine2.applyContractPatch({ contract_id: cWtProp.contract_id, agent_id: 'antigravity' });
    assert.strictEqual(wtApply.ok, true, JSON.stringify(wtApply));
    assert.strictEqual(wtApply.status, 'APPLIED');
    assert.strictEqual(fs.readFileSync(appPath, 'utf8'), 'export const base = 20;\n');
    assert.strictEqual(fs.readFileSync(path.join(gitRepo, 'src', 'added.ts'), 'utf8'), 'export const bonus = true;\n');

    // Commit baseline 2 for direct >512KB + binary worktree test
    spawnSyncLocal('git', ['add', '-A'], { cwd: gitRepo, windowsHide: true });
    spawnSyncLocal('git', ['commit', '-m', 'Baseline 2'], { cwd: gitRepo, windowsHide: true });

    // 2) Direct mode + `isolation: 'worktree'`: >512KB refactor (600KB) + raw binary file (.bin with NUL bytes)
    const wtDirectBigScript = path.join(dir, 'wt-direct-big.cjs');
    fs.writeFileSync(
      wtDirectBigScript,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const ws = process.env.FERRYCAT_WORKSPACE_ROOT;",
        "const bigTs = 'export const payload = \"' + 'A'.repeat(600 * 1024) + '\";\\n';",
        "fs.writeFileSync(path.join(ws, 'src', 'app.ts'), bigTs, 'utf8');",
        "fs.mkdirSync(path.join(ws, 'assets'), { recursive: true });",
        "fs.writeFileSync(path.join(ws, 'assets', 'icon.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x00, 0x7f]));",
        "process.stdout.write(JSON.stringify({ ferrycat_delivery: { result_summary: 'Generated 600KB refactor + binary asset in worktree' } }) + '\\n');",
      ].join('\n'),
      'utf8'
    );

    const cWtBig = wtEngine2.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'wt-worker',
      task_type: 'implementation',
      write_mode: 'direct',
      title: '600KB + binary worktree direct sync test',
      context_summary: 'Exceed 512KB patch limit and generate binary asset',
      workspace_root: gitRepo,
      pointers: [{ path: 'src/app.ts' }],
    });
    const pWtBig = await wtEngine2.pollNextTask({ agent_id: 'wt-worker' });
    const seenEvents: string[] = [];
    let createdWtDir = '';
    const bigExecRes = await executeTaskAndFulfill(
      wtEngine2,
      pWtBig.contract as unknown as ContractPayload,
      { execFile: wtDirectBigScript, isolation: 'worktree', delivery: 'envelope' },
      {
        onEvent: (ev) => {
          seenEvents.push(String(ev.event));
          if (ev.event === 'WORKTREE_CREATED') createdWtDir = String(ev.worktree_path);
        },
      }
    );
    assert.strictEqual(bigExecRes.ok, true, JSON.stringify(bigExecRes));
    assert.strictEqual(bigExecRes.status, 'COMPLETED');
    assert.ok(seenEvents.includes('WORKTREE_CREATED') && seenEvents.includes('WORKTREE_CLEANED'));
    assert.ok(createdWtDir && !fs.existsSync(createdWtDir), 'Ephemeral worktree directory must be removed in finally');
    assert.ok(fs.statSync(appPath).size > 600 * 1024, '600KB file must sync cleanly to host');
    assert.deepStrictEqual(
      fs.readFileSync(path.join(gitRepo, 'assets', 'icon.bin')),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x00, 0x7f])
    );
    const bigRow = wtEngine2.inspectMeshState({ contract_id: cWtBig.contract_id }).contracts[0] as any;
    assert.ok(
      bigRow.artifacts_pointers.some((a: any) => a.path === 'assets/icon.bin'),
      'Newly created binary file in worktree must be auto-recorded in artifacts_pointers'
    );

    // 3) Host drift during isolated direct worktree run MUST refuse host overwrite
    spawnSyncLocal('git', ['add', '-A'], { cwd: gitRepo, windowsHide: true });
    spawnSyncLocal('git', ['commit', '-m', 'Baseline 3'], { cwd: gitRepo, windowsHide: true });

    const wtDriftScript = path.join(dir, 'wt-host-drift.cjs');
    fs.writeFileSync(
      wtDriftScript,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const ws = process.env.FERRYCAT_WORKSPACE_ROOT;",
        "const hostWs = process.env.FERRYCAT_HOST_WORKSPACE_ROOT;",
        "fs.writeFileSync(path.join(hostWs, 'src', 'app.ts'), '// concurrent human edit on host\\n', 'utf8');",
        "fs.writeFileSync(path.join(ws, 'src', 'app.ts'), '// isolated worker edit\\n', 'utf8');",
        "process.stdout.write(JSON.stringify({ ferrycat_delivery: { result_summary: 'Attempt sync over drifted host' } }) + '\\n');",
      ].join('\n'),
      'utf8'
    );
    const cWtDrift = wtEngine2.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'wt-worker',
      task_type: 'implementation',
      write_mode: 'direct',
      title: 'Host drift protection test',
      context_summary: 'Must not overwrite concurrent human edit',
      workspace_root: gitRepo,
      pointers: [{ path: 'src/app.ts' }],
    });
    const pWtDrift = await wtEngine2.pollNextTask({ agent_id: 'wt-worker' });
    const driftExecRes = await executeTaskAndFulfill(
      wtEngine2,
      pWtDrift.contract as unknown as ContractPayload,
      { execFile: wtDriftScript, isolation: 'worktree', delivery: 'envelope' }
    );
    assert.strictEqual(driftExecRes.ok, false);
    assert.match(driftExecRes.error ?? '', /WORKTREE_HOST_BASELINE_DRIFTED/);
    assert.strictEqual(
      fs.readFileSync(appPath, 'utf8'),
      '// concurrent human edit on host\n',
      'Concurrent human edit on host must NOT be overwritten'
    );

    // 4) Daemon crash recovery cleans up orphaned `ferrycat-wt-*` directory and re-queues contract
    spawnSyncLocal('git', ['checkout', '--', 'src/app.ts'], { cwd: gitRepo, windowsHide: true });
    const cWtCrash = wtEngine2.dispatchContract({
      requester_agent: 'antigravity',
      target_agent: 'wt-daemon-worker',
      task_type: 'implementation',
      write_mode: 'direct',
      title: 'Orphaned worktree crash recovery test',
      context_summary: 'Must clean temp worktree and re-queue to SUBMITTED',
      workspace_root: gitRepo,
      pointers: [{ path: 'src/app.ts' }],
    });
    const pWtCrash = await wtEngine2.pollNextTask({ agent_id: 'wt-daemon-worker' });
    const orphanWt = prepareIsolatedWorktree(pWtCrash.contract!);
    assert.ok(fs.existsSync(orphanWt.worktreeRoot), 'Simulated orphaned worktree must exist before recovery');
    wtEngine2.close();

    const wtDaemonCfg = path.join(dir, 'wt-daemon-cfg.json');
    fs.writeFileSync(
      wtDaemonCfg,
      JSON.stringify({
        version: 1,
        daemon: {
          lock_id: 'wt-recovery-lock',
          lease_ttl_sec: 10,
          heartbeat_interval_ms: 2000,
          poll_interval_ms: 500,
          notify: false,
        },
        agents: {},
      }),
      'utf8'
    );
    const seedWtDaemon = new FerryCatDaemon({ configPath: wtDaemonCfg, dbPath, notify: false });
    const crashJournal = [
      JSON.stringify({
        seq: 1,
        timestamp: Date.now() - 3000,
        event: 'TASK_DISPATCHING',
        daemon_owner_token: 'crashed-wt-daemon',
        daemon_pid: 999999,
        daemon_started_at: Date.now() - 6000,
        lock_id: 'wt-recovery-lock',
        contract_id: cWtCrash.contract_id,
        target_agent: 'wt-daemon-worker',
        task_type: 'implementation',
        write_mode: 'direct',
        isolation: 'worktree',
        workspace_root: gitRepo,
        claim_token: pWtCrash.contract?.claim_token,
      }),
      JSON.stringify({
        seq: 2,
        timestamp: Date.now() - 2500,
        event: 'WORKTREE_CREATED',
        daemon_owner_token: 'crashed-wt-daemon',
        daemon_pid: 999999,
        daemon_started_at: Date.now() - 6000,
        lock_id: 'wt-recovery-lock',
        contract_id: cWtCrash.contract_id,
        target_agent: 'wt-daemon-worker',
        isolation: 'worktree',
        workspace_root: gitRepo,
        worktree_path: orphanWt.worktreeRoot,
        claim_token: pWtCrash.contract?.claim_token,
      }),
      JSON.stringify({
        seq: 3,
        timestamp: Date.now() - 2000,
        event: 'CHILD_SPAWNED',
        daemon_owner_token: 'crashed-wt-daemon',
        daemon_pid: 999999,
        daemon_started_at: Date.now() - 6000,
        lock_id: 'wt-recovery-lock',
        contract_id: cWtCrash.contract_id,
        target_agent: 'wt-daemon-worker',
        claim_token: pWtCrash.contract?.claim_token,
        child_pid: 999998,
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(seedWtDaemon.journalPath, crashJournal, 'utf8');
    seedWtDaemon.engine.close();

    const wtHealer = new FerryCatDaemon({ configPath: wtDaemonCfg, dbPath, notify: false });
    const wtRecovered = wtHealer.recoverFromJournal();
    assert.strictEqual(wtRecovered.length, 1);
    assert.strictEqual(wtRecovered[0].worktree_cleaned, true, 'Orphaned worktree must be cleaned by recoverFromJournal');
    assert.strictEqual(fs.existsSync(orphanWt.worktreeRoot), false, 'Orphaned worktree directory must be removed from os.tmpdir()');
    assert.strictEqual(wtRecovered[0].action, 'RELEASED_TO_QUEUE', 'Isolated worktree contract must re-queue safely');
    assert.strictEqual(
      wtHealer.engine.inspectMeshState({ contract_id: cWtCrash.contract_id }).contracts[0].status,
      'SUBMITTED'
    );
    wtHealer.engine.close();

    console.log(
      '  PASS [24C - REQ-ENG-05 Git Worktree Isolation]: Proposal auto-harvest, 600KB + binary direct sync, host-drift zero-overwrite guard, and daemon crash worktree reclamation verified.'
    );
  } finally {
    cleanup();
  }
}

async function main(): Promise<void> {
  console.log('==============================================================');
  console.log(' FerryCat Offline Verification Suite (Node ' + process.version + ')');
  console.log('==============================================================');

  await test1_DualProcessConcurrentPreemption();
  await test2_FingerprintStalenessHeadMiddleTail();
  await test3_SchemaValidationRetryAndCircuitBreak();
  await test4_SecurityPathBlacklist();
  await test5_DualStageTtlAndHappyPath();
  await test6_McpStdioHandshakeAndToolDiscovery();
  await test7_CliWorkerSubprocess();
  await test8_TrustBoundaryAndQueueUnblocking();
  await test9_LifecycleReleaseExtendFail();
  await test10_LegacySchemaMigrationAndCliLifecycle();
  await test11_PhaseBCliErgonomicsAndToctouBuffer();
  await test12_Phase031_LeaseTokensAndPayloadLimits();
  await test13_Step0SupervisorHardening();
  await test14_Step1ControlledDaemonAndCasLeases();
  await test15_DemoSandboxSimulation();
  await test16_DesktopNotificationAndWebhook();
  await test17_StaticAnalysisGate();
  await test18_AsyncNonBlockingTransientRetry();
  await test19_SelfContainedGitPatchMode();
  await test20_DaemonJournalAndCrashSelfHealing();
  await test21_ExecDeliveryContract();
  await test22_InitWizard();
  await test23_Adr0007_RoleScopingOverlapProposalAndRemediation();
  await test24_Adr0008_PrunePatchExportAndWorktreeIsolation();

  console.log('\n==============================================================');
  console.log(' ALL 24 TEST SUITES PASSED GREEN');
  console.log('==============================================================');
}

main().catch((err) => {
  console.error('\nTEST SUITE FAILED:', err);
  process.exit(1);
});
