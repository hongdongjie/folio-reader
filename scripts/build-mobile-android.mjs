import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseZipEntries,
  readZipEntryBuffer,
  resolveToolchain,
  sha256Buffer,
  verifyAndroidPackage,
  walkFiles,
  writeZipArchive,
} from './verify-android-package.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const ANDROID_SOURCE_DIR = path.join(REPO_ROOT, 'mobile', 'android');

function getExternalBaseDir() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'Folio');
  }
  return path.join(os.homedir(), '.local', 'share', 'Folio');
}

function isPathInside(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function runCommand(exe, args, options = {}) {
  const res = spawnSync(exe, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: options.env || process.env,
    maxBuffer: 32 * 1024 * 1024,
  });
  const combined = `${res.stdout || ''}${res.stderr || ''}`.trim();
  if (res.status !== 0) {
    throw new Error(
      `Command failed (${path.basename(exe)} ${args.join(' ')}):\n${combined || res.error?.message || `exit ${res.status}`}`
    );
  }
  return combined;
}

function tryReadGitCommit() {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

async function ensureDependencies(depsManifest, depsDir) {
  fs.mkdirSync(depsDir, { recursive: true });
  const jarPaths = [];

  for (const dep of depsManifest) {
    assert(dep.file && dep.url && /^[0-9a-f]{64}$/.test(dep.sha256), `Invalid dependency entry: ${JSON.stringify(dep)}`);
    const targetFile = path.join(depsDir, dep.file);
    let valid = false;
    if (fs.existsSync(targetFile)) {
      const currentSha = sha256Buffer(fs.readFileSync(targetFile));
      if (currentSha === dep.sha256) {
        valid = true;
      } else {
        fs.unlinkSync(targetFile);
      }
    }

    if (!valid) {
      console.log(`[android-build] Downloading ${dep.file} ...`);
      const response = await fetch(dep.url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) {
        throw new Error(`Failed to download ${dep.file}: HTTP ${response.status}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const actualSha = sha256Buffer(bytes);
      if (actualSha !== dep.sha256) {
        throw new Error(`SHA-256 mismatch for ${dep.file}: expected ${dep.sha256}, got ${actualSha}`);
      }
      const tempFile = `${targetFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tempFile, bytes);
      fs.renameSync(tempFile, targetFile);
    }

    const finalSha = sha256Buffer(fs.readFileSync(targetFile));
    assert.equal(finalSha, dep.sha256, `Cached dependency checksum mismatch: ${dep.file}`);
    jarPaths.push(targetFile);
  }

  return jarPaths;
}

function ensureSigningKeystore(signingDir, tools) {
  assert(
    !isPathInside(REPO_ROOT, signingDir),
    `Signing directory MUST reside outside the git repository: ${signingDir}`
  );
  fs.mkdirSync(signingDir, { recursive: true });

  const keystorePath = path.join(signingDir, 'folio-mobile.p12');
  const passPath = path.join(signingDir, 'folio-mobile.pass');

  if (!fs.existsSync(keystorePath)) {
    console.log(`[android-build] Generating 3072-bit RSA PKCS12 keystore at ${keystorePath}`);
    const password = crypto.randomBytes(32).toString('base64');
    fs.writeFileSync(passPath, password, { encoding: 'utf8', mode: 0o600 });
    runCommand(
      tools.keytoolExe,
      [
        '-genkeypair',
        '-keystore', keystorePath,
        '-storetype', 'PKCS12',
        '-storepass:file', passPath,
        '-keypass:file', passPath,
        '-alias', 'folio-mobile',
        '-keyalg', 'RSA',
        '-keysize', '3072',
        '-validity', '10000',
        '-dname', 'CN=Folio Mobile Local, O=Folio',
      ],
      { env: { ...process.env, JAVA_HOME: tools.javaHome } }
    );
  } else {
    assert(fs.existsSync(passPath), `Keystore exists but password file is missing: ${passPath}`);
  }

  return { keystorePath, passPath };
}

function parseManifestMetadata(manifestXml) {
  const packageName = manifestXml.match(/package="([^"]+)"/)?.[1];
  const versionName = manifestXml.match(/android:versionName="([0-9.]+(?:-[0-9A-Za-z.]+)?)"/)?.[1];
  const versionCodeStr = manifestXml.match(/android:versionCode="([0-9]+)"/)?.[1];
  assert.equal(packageName, 'local.folio.mobile', `Expected package local.folio.mobile, got ${packageName}`);
  assert(versionName, 'AndroidManifest.xml is missing android:versionName');
  assert(versionCodeStr, 'AndroidManifest.xml is missing android:versionCode');
  return {
    packageName,
    versionName,
    versionCode: Number.parseInt(versionCodeStr, 10),
  };
}

function assertToolchainReady(tools) {
  const required = [
    ['javac', tools.javacExe],
    ['java', tools.javaExe],
    ['keytool', tools.keytoolExe],
    ['aapt2', tools.aapt2Exe],
    ['zipalign', tools.zipalignExe],
    ['d8.jar', tools.d8Jar],
    ['apksigner.jar', tools.apksignerJar],
    ['android.jar', tools.androidJar],
  ];
  for (const [label, filePath] of required) {
    assert(fs.existsSync(filePath), `Required Android build tool (${label}) not found at: ${filePath}`);
  }
}

export async function buildAndroidApk(options = {}) {
  const skipWebBuild = Boolean(options.skipWebBuild);
  const keepStage = Boolean(options.keepStage);
  const webDir = path.resolve(options.webDir || path.join(REPO_ROOT, 'dist', 'mobile-web'));
  const outputDir = path.resolve(options.outputDir || path.join(REPO_ROOT, 'dist', 'mobile'));
  const tools = resolveToolchain({ sdkDir: options.sdkDir, javaHome: options.javaHome });
  assertToolchainReady(tools);

  const externalBase = getExternalBaseDir();
  const cacheRoot = path.resolve(
    options.cacheDir || process.env.FOLIO_MOBILE_CACHE_DIR || path.join(externalBase, 'mobile-build-cache')
  );
  const depsDir = path.join(cacheRoot, 'android-deps');
  const signingDir = path.resolve(
    options.signingDir || process.env.FOLIO_SIGNING_DIR || path.join(externalBase, 'mobile-signing')
  );

  // Step 1: Optionally build mobile web bundle first
  if (!skipWebBuild) {
    console.log('[android-build] Building mobile web bundle (npm run mobile:build:web)...');
    if (process.platform === 'win32') {
      runCommand('cmd.exe', ['/d', '/s', '/c', 'npm run mobile:build:web'], { cwd: REPO_ROOT });
    } else {
      runCommand('npm', ['run', 'mobile:build:web'], { cwd: REPO_ROOT });
    }
  }

  assert(fs.existsSync(webDir) && fs.statSync(webDir).isDirectory(), `Web build directory not found: ${webDir}`);
  assert(fs.existsSync(path.join(webDir, 'index.html')), `Web build directory is missing index.html: ${webDir}`);

  // Step 2: Load manifest metadata and locked Java dependencies
  const manifestPath = path.join(ANDROID_SOURCE_DIR, 'AndroidManifest.xml');
  const manifestMeta = parseManifestMetadata(fs.readFileSync(manifestPath, 'utf8'));
  const depsManifest = JSON.parse(fs.readFileSync(path.join(ANDROID_SOURCE_DIR, 'dependencies.json'), 'utf8'));
  const depJars = await ensureDependencies(depsManifest, depsDir);

  // Step 3: Stage isolated build directory outside the repository
  fs.mkdirSync(cacheRoot, { recursive: true });
  const stageDir = path.join(cacheRoot, `stage-${process.pid}-${Date.now()}`);
  const classesDir = path.join(stageDir, 'classes');
  const dexDir = path.join(stageDir, 'dex');
  const resStageDir = path.join(stageDir, 'res');
  fs.mkdirSync(classesDir, { recursive: true });
  fs.mkdirSync(dexDir, { recursive: true });

  const envWithJava = { ...process.env, JAVA_HOME: tools.javaHome };

  try {
    // Step 4: Compile Java sources (--release 8 for minSdk 26 compatibility)
    const javaFiles = walkFiles(path.join(ANDROID_SOURCE_DIR, 'src')).filter((f) => f.endsWith('.java'));
    assert(javaFiles.length > 0, 'No Java sources found under mobile/android/src');

    console.log(`[android-build] Compiling ${javaFiles.length} Java source files...`);
    runCommand(
      tools.javacExe,
      [
        '--release', '8',
        '-encoding', 'UTF-8',
        '-classpath', [tools.androidJar, ...depJars].join(path.delimiter),
        '-d', classesDir,
        ...javaFiles,
      ],
      { cwd: stageDir, env: envWithJava }
    );

    // Step 5: Convert classes + locked JAR dependencies to Dalvik bytecode (DEX) via d8
    const classFiles = walkFiles(classesDir).filter((f) => f.endsWith('.class'));
    assert(classFiles.length > 0, 'javac produced no .class files');

    console.log(`[android-build] Dexing ${classFiles.length} classes + ${depJars.length} JARs via d8...`);
    runCommand(
      tools.javaExe,
      [
        '-cp', tools.d8Jar,
        'com.android.tools.r8.D8',
        '--min-api', '26',
        '--lib', tools.androidJar,
        '--output', dexDir,
        ...classFiles,
        ...depJars,
      ],
      { cwd: stageDir, env: envWithJava }
    );

    // Step 6: Compile resources & link base APK via aapt2
    fs.cpSync(path.join(ANDROID_SOURCE_DIR, 'res'), resStageDir, { recursive: true });
    fs.copyFileSync(manifestPath, path.join(stageDir, 'AndroidManifest.xml'));

    console.log('[android-build] Compiling and linking resources via aapt2...');
    runCommand(tools.aapt2Exe, ['compile', '--dir', 'res', '-o', 'res.zip'], { cwd: stageDir, env: envWithJava });
    const rawApkPath = path.join(stageDir, 'raw.apk');
    runCommand(
      tools.aapt2Exe,
      ['link', '-I', tools.androidJar, '--manifest', 'AndroidManifest.xml', '-R', 'res.zip', '-o', rawApkPath],
      { cwd: stageDir, env: envWithJava }
    );

    // Step 7: Repack APK deterministically with forward-slash assets/web/** and uncompressed resources.arsc
    const rawApkBytes = fs.readFileSync(rawApkPath);
    const aaptEntries = parseZipEntries(rawApkBytes);
    assert(aaptEntries.has('resources.arsc'), 'aapt2 link output is missing resources.arsc');

    const packedItems = [];
    for (const [entryName, entry] of aaptEntries.entries()) {
      const data = readZipEntryBuffer(rawApkBytes, entry);
      packedItems.push({
        name: entryName,
        data,
        // Android 11+ rejects compressed resources.arsc with INSTALL_PARSE_FAILED_RESOURCES_ARSC_COMPRESSED (-124).
        compression: entryName === 'resources.arsc' ? 'STORE' : 'DEFLATE',
      });
    }

    const dexFiles = fs.readdirSync(dexDir).filter((f) => /^classes\d*\.dex$/.test(f)).sort();
    assert(dexFiles.includes('classes.dex'), 'd8 output is missing classes.dex');
    for (const dexFile of dexFiles) {
      packedItems.push({
        name: dexFile,
        data: fs.readFileSync(path.join(dexDir, dexFile)),
        compression: 'DEFLATE',
      });
    }

    const provenanceSources = {};
    for (const srcFile of walkFiles(ANDROID_SOURCE_DIR)) {
      const rel = path.relative(REPO_ROOT, srcFile).split(path.sep).join('/');
      provenanceSources[rel] = sha256Buffer(fs.readFileSync(srcFile));
    }
    for (const scriptFile of [__filename, path.join(__dirname, 'verify-android-package.mjs')]) {
      const rel = path.relative(REPO_ROOT, scriptFile).split(path.sep).join('/');
      provenanceSources[rel] = sha256Buffer(fs.readFileSync(scriptFile));
    }

    const webSourceFiles = walkFiles(webDir);
    const webAssetHashes = {};
    for (const webFile of webSourceFiles) {
      const relPosix = path.relative(webDir, webFile).split(path.sep).join('/');
      const zipPath = `assets/web/${relPosix}`;
      const content = fs.readFileSync(webFile);
      webAssetHashes[zipPath] = sha256Buffer(content);
      packedItems.push({
        name: zipPath,
        data: content,
        compression: 'DEFLATE',
      });
    }

    const gitCommit = tryReadGitCommit();
    const provenance = {
      packageName: manifestMeta.packageName,
      version: manifestMeta.versionName,
      versionCode: manifestMeta.versionCode,
      builtAt: new Date().toISOString(),
      gitCommit,
      dependencies: depsManifest,
      webAssetsCount: webSourceFiles.length,
      webAssets: webAssetHashes,
      sources: provenanceSources,
    };

    packedItems.push({
      name: 'assets/build-provenance.json',
      data: Buffer.from(JSON.stringify(provenance, null, 2), 'utf8'),
      compression: 'DEFLATE',
    });

    const repackedApkPath = path.join(stageDir, 'repacked.apk');
    fs.writeFileSync(repackedApkPath, writeZipArchive(packedItems));

    // Step 8: 4-byte zipalign (-p -f 4)
    const alignedApkPath = path.join(stageDir, 'aligned.apk');
    console.log('[android-build] Aligning APK via zipalign -p -f 4...');
    runCommand(tools.zipalignExe, ['-p', '-f', '4', repackedApkPath, alignedApkPath], {
      cwd: stageDir,
      env: envWithJava,
    });

    // Step 9: Sign with external PKCS12 keystore via apksigner
    const { keystorePath, passPath } = ensureSigningKeystore(signingDir, tools);
    fs.mkdirSync(outputDir, { recursive: true });
    const finalApkName = `Folio-Mobile-${manifestMeta.versionName}.apk`;
    const finalApkPath = path.join(outputDir, finalApkName);

    console.log(`[android-build] Signing APK -> ${finalApkPath}`);
    runCommand(
      tools.javaExe,
      [
        '-jar', tools.apksignerJar,
        'sign',
        '--ks', keystorePath,
        '--ks-pass', `file:${passPath}`,
        '--out', finalApkPath,
        alignedApkPath,
      ],
      { cwd: stageDir, env: envWithJava }
    );

    // Step 10: Run comprehensive package, alignment, signature, manifest, and web-asset verification
    console.log('[android-build] Verifying final signed APK...');
    const verification = verifyAndroidPackage(finalApkPath, {
      webDir,
      sdkDir: tools.sdkDir,
      javaHome: tools.javaHome,
    });

    const buildRecord = {
      ...provenance,
      apkFile: finalApkName,
      apkSha256: verification.apkSha256,
      apkBytes: verification.apkBytes,
      verification,
    };
    const buildJsonPath = path.join(outputDir, 'android-build.json');
    fs.writeFileSync(buildJsonPath, JSON.stringify(buildRecord, null, 2), 'utf8');

    console.log(`ANDROID_APK_VERIFIED ${finalApkPath}`);
    return { apkPath: finalApkPath, buildJsonPath, verification };
  } finally {
    if (!keepStage) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

function parseCliArgs(argv) {
  const opts = {
    skipWebBuild: false,
    webDir: null,
    outputDir: null,
    sdkDir: null,
    javaHome: null,
    keepStage: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-web-build') {
      opts.skipWebBuild = true;
    } else if (arg === '--web-dir') {
      opts.webDir = argv[++i];
    } else if (arg === '--output-dir') {
      opts.outputDir = argv[++i];
    } else if (arg === '--sdk') {
      opts.sdkDir = argv[++i];
    } else if (arg === '--java-home') {
      opts.javaHome = argv[++i];
    } else if (arg === '--keep-stage') {
      opts.keepStage = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  buildAndroidApk(parseCliArgs(process.argv.slice(2))).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
