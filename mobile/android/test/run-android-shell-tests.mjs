import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAndroidApk } from '../../../scripts/build-mobile-android.mjs';
import {
  resolveToolchain,
  verifyAndroidPackage,
  verifyManifestXmlTree,
  writeZipArchive,
} from '../../../scripts/verify-android-package.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function runChecked(exe, args, options = {}) {
  const res = spawnSync(exe, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: options.env || process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  const out = `${res.stdout || ''}${res.stderr || ''}`.trim();
  if (res.status !== 0) {
    throw new Error(`Command failed (${path.basename(exe)} ${args.join(' ')}):\n${out}`);
  }
  return out;
}

function testJavaSecurityGuards(tools) {
  console.log('[test] 1/4 Compiling & running SecurityGuardsTest.java on JVM...');
  const tempClasses = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-guards-test-'));
  try {
    const guardsSrc = path.join(REPO_ROOT, 'mobile', 'android', 'src', 'local', 'folio', 'mobile', 'SecurityGuards.java');
    const s3SignerSrc = path.join(REPO_ROOT, 'mobile', 'android', 'src', 'local', 'folio', 'mobile', 'S3Signer.java');
    const testSrc = path.join(__dirname, 'SecurityGuardsTest.java');
    runChecked(tools.javacExe, ['--release', '8', '-encoding', 'UTF-8', '-d', tempClasses, guardsSrc, s3SignerSrc, testSrc]);
    const output = runChecked(tools.javaExe, ['-cp', tempClasses, 'local.folio.mobile.SecurityGuardsTest']);
    assert(output.includes('SECURITY_GUARDS_JAVA_TESTS_PASSED'), `Unexpected Java test output: ${output}`);
    console.log(`       ${output}`);
  } finally {
    fs.rmSync(tempClasses, { recursive: true, force: true });
  }
}

function testZipAndVerifierRejections() {
  console.log('[test] 2/4 Testing verifyAndroidPackage negative security/structure guards...');
  // Compressed resources.arsc MUST fail with -124 error
  const badCompressedApk = writeZipArchive([
    { name: 'AndroidManifest.xml', data: Buffer.from('manifest'), compression: 'DEFLATE' },
    { name: 'classes.dex', data: Buffer.from('dex'), compression: 'DEFLATE' },
    { name: 'resources.arsc', data: Buffer.from('resource-table-data-that-compresses-well'.repeat(10)), compression: 'DEFLATE' },
    { name: 'assets/web/index.html', data: Buffer.from('<!doctype html>'), compression: 'DEFLATE' },
  ]);
  assert.throws(
    () => verifyAndroidPackage(badCompressedApk, { skipToolChecks: true }),
    /INSTALL_PARSE_FAILED_RESOURCES_ARSC_COMPRESSED/,
    'Expected compressed resources.arsc to be rejected'
  );

  // Backslash entry names MUST be rejected by writeZipArchive
  assert.throws(
    () => writeZipArchive([{ name: 'assets/web\\index.html', data: Buffer.from('x'), compression: 'DEFLATE' }]),
    /backslash/,
    'Expected Windows backslash path to be rejected'
  );

  // Missing <queries> in manifest MUST fail verifyManifestXmlTree
  assert.throws(
    () => verifyManifestXmlTree('A: package="local.folio.mobile"'),
    /minSdkVersion|queries|allowBackup/,
    'Expected incomplete manifest to be rejected'
  );
  console.log('       All negative package checks passed.');
}

function testContractCoverageAndRedlines() {
  console.log('[test] 3/4 Auditing 18 FolioNative actions, 6 events, and security redlines...');
  const contractsSrc = fs.readFileSync(path.join(REPO_ROOT, 'mobile', 'shared', 'contracts.ts'), 'utf8');
  const mainActivitySrc = fs.readFileSync(
    path.join(REPO_ROOT, 'mobile', 'android', 'src', 'local', 'folio', 'mobile', 'MainActivity.java'),
    'utf8'
  );
  const aiBridgeSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'mobile', 'android', 'src', 'local', 'folio', 'mobile', 'AiStreamBridge.java'),
    'utf8'
  );
  const manifestSrc = fs.readFileSync(path.join(REPO_ROOT, 'mobile', 'android', 'AndroidManifest.xml'), 'utf8');
  const netCfgSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'mobile', 'android', 'res', 'xml', 'network_security_config.xml'),
    'utf8'
  );

  const expectedActions = [
    'appearance',
    'copyText',
    'getDeviceInfo',
    'webdavStatus',
    'webdavConnect',
    'webdavDisconnect',
    'webdavRequest',
    'siyuanGetConfig',
    'siyuanConfigure',
    'siyuanRequest',
    'siyuanUploadAsset',
    'siyuanOpenApp',
    'siyuanOpenBlock',
    'aiGetConfig',
    'aiConfigure',
    'aiTestConnection',
    'aiStreamStart',
    'aiStreamCancel',
  ];
  for (const action of expectedActions) {
    assert(contractsSrc.includes(`${action}:`), `Action missing in contracts.ts: ${action}`);
    assert(mainActivitySrc.includes(`case "${action}":`), `Action missing in MainActivity.java: ${action}`);
  }

  // Gemini key must ONLY be sent in x-goog-api-key header, never in URL query
  assert(aiBridgeSrc.includes('.header("x-goog-api-key", apiKey)'), 'Gemini must use x-goog-api-key header');
  assert(!aiBridgeSrc.includes('?key=') && !aiBridgeSrc.includes('&key='), 'Gemini API key must never be appended to URL');

  // Manifest & network security redlines
  assert(manifestSrc.includes('package="local.folio.mobile"'), 'Package name must be local.folio.mobile');
  assert(manifestSrc.includes('android:allowBackup="false"'), 'allowBackup must be false');
  assert(!manifestSrc.includes('usesCleartextTraffic="true"'), 'Global usesCleartextTraffic=true is forbidden');
  assert(netCfgSrc.includes('<base-config cleartextTrafficPermitted="false"'), 'base-config must forbid cleartext HTTP');

  // Zero Antigravity OAuth or agy -p references
  const allJavaFiles = fs
    .readdirSync(path.join(REPO_ROOT, 'mobile', 'android', 'src', 'local', 'folio', 'mobile'))
    .map((f) => fs.readFileSync(path.join(REPO_ROOT, 'mobile', 'android', 'src', 'local', 'folio', 'mobile', f), 'utf8'))
    .join('\n');
  assert(!allJavaFiles.includes('agy -p') && !allJavaFiles.includes('acp_token.json'), 'Antigravity safety violation');
  console.log('       All 18 actions & redline audits passed.');
}

async function testFullApkBuildAndVerify() {
  console.log('[test] 4/4 Running full zero-Gradle APK build + sign + verify with placeholder web bundle...');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-apk-e2e-'));
  const tempWebDir = path.join(tempRoot, 'web');
  const tempOutDir = path.join(tempRoot, 'out');
  try {
    fs.mkdirSync(path.join(tempWebDir, 'assets', 'nested'), { recursive: true });
    fs.writeFileSync(
      path.join(tempWebDir, 'index.html'),
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Folio</title><link rel="stylesheet" href="./assets/app.css"></head><body><div id="root">Folio Placeholder</div><script type="module" src="./assets/app.js"></script></body></html>',
      'utf8'
    );
    fs.writeFileSync(path.join(tempWebDir, 'assets', 'app.js'), 'console.log("Folio placeholder");\n', 'utf8');
    fs.writeFileSync(path.join(tempWebDir, 'assets', 'app.css'), 'body{background:#F9F8F5;color:#37352F;}\n', 'utf8');
    fs.writeFileSync(path.join(tempWebDir, 'assets', 'nested', 'mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n', 'utf8');

    const result = await buildAndroidApk({
      skipWebBuild: true,
      webDir: tempWebDir,
      outputDir: tempOutDir,
    });

    assert(fs.existsSync(result.apkPath), 'Signed APK was not written');
    assert(fs.existsSync(result.buildJsonPath), 'android-build.json was not written');
    assert.equal(result.verification.passed, true);
    assert.equal(result.verification.resourcesArsc.method, 0);
    assert.equal(result.verification.resourcesArsc.aligned4, true);
    assert.equal(result.verification.zipalignVerified, true);
    assert.equal(result.verification.signatureVerified, true);
    assert.equal(result.verification.webAssetsCount, 4);
    assert.equal(result.verification.manifest.packageName, 'local.folio.mobile');
    assert.equal(result.verification.manifest.queriesSiYuanPackage, true);
    assert.equal(result.verification.manifest.queriesSiYuanScheme, true);

    // Also verify invoking verify-android-package.mjs via CLI exits 0
    const cliOut = runChecked(process.execPath, [
      path.join(REPO_ROOT, 'scripts', 'verify-android-package.mjs'),
      result.apkPath,
      '--web-dir',
      tempWebDir,
    ]);
    assert(cliOut.includes('ANDROID_PACKAGE_VERIFIED'), `CLI verifier unexpected output: ${cliOut}`);
    console.log(`       Full APK built & verified: ${path.basename(result.apkPath)} (${result.verification.apkBytes} bytes, sha256=${result.verification.apkSha256.slice(0, 12)}...)`);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  const tools = resolveToolchain();
  testJavaSecurityGuards(tools);
  testZipAndVerifierRejections();
  testContractCoverageAndRedlines();
  await testFullApkBuildAndVerify();
  console.log('ALL_ANDROID_SHELL_TESTS_PASSED');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exitCode = 1;
});
