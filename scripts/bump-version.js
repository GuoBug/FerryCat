#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const targetVersion = process.argv[2]?.trim().replace(/^v/, '');

if (!targetVersion || !/^\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$/.test(targetVersion)) {
  console.error('Usage: node scripts/bump-version.js <semver-version>');
  console.error('Example: node scripts/bump-version.js 0.4.0');
  process.exit(1);
}

console.log(`Bumping FerryCat version to v${targetVersion}...`);

// 1. package.json
const pkgPath = path.join(rootDir, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const oldVersion = pkg.version;
pkg.version = targetVersion;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
console.log(`✓ Updated package.json (${oldVersion} -> ${targetVersion})`);

// 1b. package-lock.json
const lockPath = path.join(rootDir, 'package-lock.json');
if (fs.existsSync(lockPath)) {
  const lockJson = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lockJson.version = targetVersion;
  if (lockJson.packages && lockJson.packages['']) {
    lockJson.packages[''].version = targetVersion;
  }
  fs.writeFileSync(lockPath, JSON.stringify(lockJson, null, 2) + '\n', 'utf8');
  console.log(`✓ Updated package-lock.json (${targetVersion})`);
}

// 2. server.json
const serverJsonPath = path.join(rootDir, 'server.json');
if (fs.existsSync(serverJsonPath)) {
  const serverJson = JSON.parse(fs.readFileSync(serverJsonPath, 'utf8'));
  serverJson.version = targetVersion;
  if (Array.isArray(serverJson.packages)) {
    for (const p of serverJson.packages) {
      p.version = targetVersion;
    }
  }
  fs.writeFileSync(serverJsonPath, JSON.stringify(serverJson, null, 2) + '\n', 'utf8');
  console.log(`✓ Updated server.json (${targetVersion})`);
}

// 3. src/index.ts & src/cli.ts fallback versions
for (const relSrc of ['src/index.ts', 'src/cli.ts']) {
  const srcPath = path.join(rootDir, relSrc);
  if (fs.existsSync(srcPath)) {
    let content = fs.readFileSync(srcPath, 'utf8');
    content = content.replace(/return pkg\.version \?\? '[^']+';/g, `return pkg.version ?? '${targetVersion}';`);
    content = content.replace(/(\}\s*catch\s*\{\s*return\s*)'[^']+';/g, `$1'${targetVersion}';`);
    fs.writeFileSync(srcPath, content, 'utf8');
    console.log(`✓ Updated fallback version in ${relSrc} (${targetVersion})`);
  }
}

// 4. test/run-all.ts
const testPath = path.join(rootDir, 'test', 'run-all.ts');
if (fs.existsSync(testPath)) {
  let testContent = fs.readFileSync(testPath, 'utf8');
  testContent = testContent.replace(/FerryCat CLI v\d+\.\d+\.\d+/g, `FerryCat CLI v${targetVersion}`);
  testContent = testContent.replace(/assert\.strictEqual\(verRes\.stdout\.trim\(\), '\d+\.\d+\.\d+'\);/g, `assert.strictEqual(verRes.stdout.trim(), '${targetVersion}');`);
  fs.writeFileSync(testPath, testContent, 'utf8');
  console.log(`✓ Synchronized version check assertions in test/run-all.ts`);
}

console.log(`\n🎉 Successfully bumped all files to v${targetVersion}!`);
console.log(`Next steps:`);
console.log(`  1. npm run build && npm test`);
console.log(`  2. git commit -am "release: v${targetVersion}"`);
console.log(`  3. git tag v${targetVersion} && git push origin main --tags`);
