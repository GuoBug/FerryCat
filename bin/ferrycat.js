#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 5)) {
  console.error(
    `FerryCat requires Node.js >= 22.5.0 (current: ${process.version}). Please upgrade Node.js.`
  );
  process.exit(1);
}

const CLI_SUBCOMMANDS = new Set([
  'demo',
  'init',
  'dispatch',
  'poll',
  'verify',
  'fulfill',
  'apply',
  'release',
  'extend',
  'fail',
  'inspect',
  'prune',
  'worker',
  'daemon',
]);

const firstArg = process.argv[2];
const secondArg = process.argv[3];
const isCli =
  Boolean(firstArg && CLI_SUBCOMMANDS.has(firstArg)) ||
  Boolean(firstArg === 'help' && secondArg && CLI_SUBCOMMANDS.has(secondArg));
const targetPath = fileURLToPath(
  new URL(isCli ? '../dist/cli.js' : '../dist/index.js', import.meta.url)
);
const needsFlag = major === 22 && !process.execArgv.includes('--experimental-sqlite');

if (needsFlag) {
  const childEnv = { ...process.env };
  if (!childEnv.FERRYCAT_SHOW_NODE_WARNINGS) {
    childEnv.NODE_NO_WARNINGS = '1';
  }
  const child = spawn(
    process.execPath,
    ['--experimental-sqlite', ...process.execArgv, targetPath, ...process.argv.slice(2)],
    { stdio: 'inherit', env: childEnv }
  );

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
} else {
  await import(pathToFileURL(targetPath).href);
}
