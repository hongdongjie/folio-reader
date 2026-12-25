import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const PREFERRED_BUILD_TOOLS_VERSION = process.env.ANDROID_BUILD_TOOLS_VERSION || '36.1.0';
const PREFERRED_ANDROID_PLATFORM = process.env.ANDROID_PLATFORM || 'android-36.1';

function detectDefaultAndroidSdk() {
  const fromEnv = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (fromEnv) return fromEnv;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Android', 'Sdk');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Android', 'sdk');
  }
  return path.join(os.homedir(), 'Android', 'Sdk');
}

function detectDefaultJavaHome() {
  const fromEnv = process.env.FOLIO_JAVA_HOME || process.env.JAVA_HOME;
  if (fromEnv) return fromEnv;

  const isWin = process.platform === 'win32';
  const ext = isWin ? '.exe' : '';
  const hasJavac = (dir) => Boolean(dir && fs.existsSync(path.join(dir, 'bin', `javac${ext}`)));

  const pathEntries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    if (fs.existsSync(path.join(entry, `javac${ext}`))) {
      const candidate = path.resolve(entry, '..');
      if (hasJavac(candidate)) return candidate;
    }
  }

  const candidates = [];
  if (isWin) {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    candidates.push(path.join(programFiles, 'Android', 'Android Studio', 'jbr'));
    for (const drive of ['C:', 'D:']) {
      candidates.push(path.join(`${drive}${path.sep}`, 'Android', 'Android Studio', 'jbr'));
      candidates.push(path.join(`${drive}${path.sep}`, 'Android Studio', 'jbr'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Android Studio.app/Contents/jbr/Contents/Home');
  } else {
    candidates.push('/opt/android-studio/jbr', '/usr/lib/jvm/default-java');
  }

  for (const candidate of candidates) {
    if (hasJavac(candidate)) return candidate;
  }
  return candidates[0] || '';
}

function pickInstalledSubdir(parentDir, preferredName) {
  const preferredPath = path.join(parentDir, preferredName);
  if (fs.existsSync(preferredPath)) return preferredPath;
  if (!fs.existsSync(parentDir)) return preferredPath;
  const dirs = fs
    .readdirSync(parentDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return dirs.length > 0 ? path.join(parentDir, dirs[0]) : preferredPath;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buffer) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  results.sort();
  return results;
}

export function resolveToolchain(options = {}) {
  const sdkDir = path.resolve(options.sdkDir || detectDefaultAndroidSdk());
  const javaHome = path.resolve(options.javaHome || detectDefaultJavaHome());
  const isWin = process.platform === 'win32';
  const ext = isWin ? '.exe' : '';
  const buildToolsDir = pickInstalledSubdir(path.join(sdkDir, 'build-tools'), PREFERRED_BUILD_TOOLS_VERSION);
  const platformDir = pickInstalledSubdir(path.join(sdkDir, 'platforms'), PREFERRED_ANDROID_PLATFORM);
  const androidJar = path.join(platformDir, 'android.jar');

  return {
    sdkDir,
    javaHome,
    buildToolsDir,
    androidJar,
    javacExe: path.join(javaHome, 'bin', `javac${ext}`),
    javaExe: path.join(javaHome, 'bin', `java${ext}`),
    keytoolExe: path.join(javaHome, 'bin', `keytool${ext}`),
    aapt2Exe: path.join(buildToolsDir, `aapt2${ext}`),
    zipalignExe: path.join(buildToolsDir, `zipalign${ext}`),
    d8Jar: path.join(buildToolsDir, 'lib', 'd8.jar'),
    apksignerJar: path.join(buildToolsDir, 'lib', 'apksigner.jar'),
  };
}

/**
 * Pure-Node ZIP central directory & local header parser for APK inspection.
 */
export function parseZipEntries(bytes) {
  assert(Buffer.isBuffer(bytes) && bytes.length >= 22, 'APK ZIP is incomplete');
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let at = bytes.length - 22; at >= minOffset; at--) {
    if (
      bytes.readUInt32LE(at) === 0x06054b50 &&
      at + 22 + bytes.readUInt16LE(at + 20) === bytes.length
    ) {
      eocdOffset = at;
      break;
    }
  }
  assert(eocdOffset >= 0, 'APK ZIP End-of-Central-Directory record is missing');
  assert.equal(bytes.readUInt16LE(eocdOffset + 4), 0, 'Multi-disk APK archive is unsupported');
  assert.equal(bytes.readUInt16LE(eocdOffset + 6), 0, 'Multi-disk central directory is unsupported');

  const count = bytes.readUInt16LE(eocdOffset + 10);
  let at = bytes.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  for (let index = 0; index < count; index++) {
    assert(at + 46 <= eocdOffset && bytes.readUInt32LE(at) === 0x02014b50, 'APK central directory entry is invalid');
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const entryCrc = bytes.readUInt32LE(at + 16);
    const compressedSize = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const localHeaderOffset = bytes.readUInt32LE(at + 42);

    assert(at + 46 + nameLength + extraLength + commentLength <= eocdOffset, 'APK central directory entry is truncated');
    const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);

    assert(
      localHeaderOffset + 30 <= bytes.length && bytes.readUInt32LE(localHeaderOffset) === 0x04034b50,
      `APK local file header is invalid: ${name}`
    );
    const localMethod = bytes.readUInt16LE(localHeaderOffset + 8);
    const localNameLength = bytes.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localHeaderOffset + 28);
    const localName = bytes.toString('utf8', localHeaderOffset + 30, localHeaderOffset + 30 + localNameLength);
    const dataOffset = localHeaderOffset + 30 + localNameLength + localExtraLength;

    assert.equal(localName, name, `APK filename mismatch between central and local header: ${name}`);
    assert.equal(localMethod, method, `APK compression method mismatch: ${name}`);
    assert(dataOffset + compressedSize <= bytes.length, `APK entry payload is truncated: ${name}`);
    assert(!entries.has(name), `APK contains duplicate entry: ${name}`);

    entries.set(name, {
      name,
      flags,
      method,
      crc32: entryCrc,
      offset: dataOffset,
      size,
      compressedSize,
      localHeaderOffset,
    });
    at += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

export function readZipEntryBuffer(bytes, entry) {
  const slice = bytes.subarray(entry.offset, entry.offset + entry.compressedSize);
  let output;
  if (entry.method === 0) {
    output = Buffer.from(slice);
  } else if (entry.method === 8) {
    output = zlib.inflateRawSync(slice);
  } else {
    throw new Error(`Unsupported ZIP compression method ${entry.method} for entry: ${entry.name}`);
  }
  assert.equal(output.length, entry.size, `Uncompressed size mismatch for entry: ${entry.name}`);
  assert.equal(crc32(output), entry.crc32, `CRC-32 mismatch for entry: ${entry.name}`);
  return output;
}

/**
 * Pure-Node deterministic ZIP archive writer (supports STORE=0 and DEFLATE=8).
 */
export function writeZipArchive(items) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of items) {
    const name = item.name;
    assert(typeof name === 'string' && name.length > 0, 'ZIP entry name must be non-empty');
    assert(!name.includes('\\'), `ZIP entry name must not contain backslash: ${name}`);
    assert(!name.startsWith('/'), `ZIP entry name must be relative: ${name}`);
    assert(!name.split('/').includes('..'), `ZIP entry name must not contain traversal: ${name}`);

    const rawData = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    const nameBuf = Buffer.from(name, 'utf8');
    const useStore = item.compression === 'STORE';
    const method = useStore ? 0 : 8;
    const payload = useStore ? rawData : zlib.deflateRawSync(rawData, { level: 9 });
    const entryCrc = crc32(rawData);
    const flags = 0x0800; // UTF-8 filename encoding

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(entryCrc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(entryCrc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, payload);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function runTool(exe, args, javaHome) {
  const res = spawnSync(exe, args, {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, JAVA_HOME: javaHome },
    maxBuffer: 16 * 1024 * 1024,
  });
  const combined = `${res.stdout || ''}${res.stderr || ''}`.trim();
  if (res.status !== 0) {
    throw new Error(`Command failed (${path.basename(exe)} ${args.join(' ')}): ${combined || res.error?.message || ''}`);
  }
  return combined;
}

export function verifyManifestXmlTree(xmlTree) {
  assert(
    /A:\s+package="local\.folio\.mobile"/.test(xmlTree),
    'AndroidManifest.xml package must be local.folio.mobile'
  );
  assert(
    /A:\s+http:\/\/schemas\.android\.com\/apk\/res\/android:minSdkVersion\(0x0101020c\)=26\b/.test(xmlTree),
    'AndroidManifest.xml minSdkVersion must be 26'
  );
  assert(
    /A:\s+http:\/\/schemas\.android\.com\/apk\/res\/android:targetSdkVersion\(0x01010270\)=35\b/.test(xmlTree),
    'AndroidManifest.xml targetSdkVersion must be 35'
  );
  assert(
    /A:\s+http:\/\/schemas\.android\.com\/apk\/res\/android:allowBackup\(0x01010280\)=false\b/.test(xmlTree),
    'AndroidManifest.xml must declare android:allowBackup="false"'
  );
  assert(
    /A:\s+http:\/\/schemas\.android\.com\/apk\/res\/android:networkSecurityConfig\(0x01010527\)=@0x[0-9a-fA-F]+/.test(xmlTree),
    'AndroidManifest.xml must declare android:networkSecurityConfig'
  );
  assert(
    /E:\s+queries\b/.test(xmlTree),
    'AndroidManifest.xml must declare <queries> block for Android 11-16 package visibility'
  );
  assert(
    /A:\s+http:\/\/schemas\.android\.com\/apk\/res\/android:name\(0x01010003\)="org\.b3log\.siyuan"/.test(xmlTree),
    'AndroidManifest.xml <queries> must include package org.b3log.siyuan'
  );
  assert(
    /A:\s+http:\/\/schemas\.android\.com\/apk\/res\/android:scheme\(0x01010027\)="siyuan"/.test(xmlTree),
    'AndroidManifest.xml <queries> must include intent data scheme "siyuan"'
  );
  return {
    packageName: 'local.folio.mobile',
    minSdkVersion: 26,
    targetSdkVersion: 35,
    allowBackup: false,
    hasNetworkSecurityConfig: true,
    queriesSiYuanPackage: true,
    queriesSiYuanScheme: true,
  };
}

/**
 * Full verification of a final signed Folio Mobile APK.
 */
export function verifyAndroidPackage(apkPathOrBytes, options = {}) {
  const isPath = typeof apkPathOrBytes === 'string';
  const apkPath = isPath ? path.resolve(apkPathOrBytes) : null;
  const bytes = isPath ? fs.readFileSync(apkPath) : apkPathOrBytes;

  const archive = parseZipEntries(bytes);

  // 1. Required core entries
  for (const required of ['AndroidManifest.xml', 'classes.dex', 'resources.arsc', 'assets/web/index.html']) {
    const entry = archive.get(required);
    assert(entry && entry.size > 0, `APK is missing required entry: ${required}`);
  }

  // 2. Android 11+ -124 guard: resources.arsc must be STORE (0) and 4-byte aligned
  const resources = archive.get('resources.arsc');
  assert.equal(
    resources.method,
    0,
    'INSTALL_PARSE_FAILED_RESOURCES_ARSC_COMPRESSED (-124): resources.arsc must be stored uncompressed (method 0)'
  );
  assert.equal(
    resources.offset % 4,
    0,
    'INSTALL_PARSE_FAILED_RESOURCES_ARSC_COMPRESSED (-124): resources.arsc data offset must be 4-byte aligned'
  );
  assert.equal(resources.size, resources.compressedSize, 'Stored resources.arsc size mismatch');

  // 3. Forward-slash only paths (never Windows backslashes)
  for (const name of archive.keys()) {
    assert(!name.includes('\\'), `APK entry contains Windows backslash separator: ${name}`);
    assert(!name.startsWith('/'), `APK entry starts with leading slash: ${name}`);
  }

  // 4. Web asset byte & SHA-256 verification against source webDir
  const webAssetsInApk = [...archive.keys()].filter((name) => name.startsWith('assets/web/')).sort();
  assert(webAssetsInApk.length > 0, 'APK contains no assets/web/* entries');

  const verifiedWebAssets = {};
  if (options.webDir) {
    const webDir = path.resolve(options.webDir);
    const sourceFiles = walkFiles(webDir);
    assert(sourceFiles.length > 0, `Source webDir is empty: ${webDir}`);

    const expectedNames = new Set();
    for (const srcFile of sourceFiles) {
      const relPosix = path.relative(webDir, srcFile).split(path.sep).join('/');
      const entryName = `assets/web/${relPosix}`;
      expectedNames.add(entryName);

      const entry = archive.get(entryName);
      assert(entry, `APK is missing packaged web asset: ${entryName}`);
      const packagedBytes = readZipEntryBuffer(bytes, entry);
      const sourceBytes = fs.readFileSync(srcFile);
      assert.equal(
        packagedBytes.length,
        sourceBytes.length,
        `Packaged web asset byte length mismatch: ${entryName}`
      );
      const packagedSha = sha256Buffer(packagedBytes);
      const sourceSha = sha256Buffer(sourceBytes);
      assert.equal(packagedSha, sourceSha, `Packaged web asset SHA-256 mismatch: ${entryName}`);
      verifiedWebAssets[entryName] = packagedSha;
    }

    for (const apkWebAsset of webAssetsInApk) {
      assert(expectedNames.has(apkWebAsset), `APK contains unexpected extra web asset: ${apkWebAsset}`);
    }
  } else {
    for (const entryName of webAssetsInApk) {
      const data = readZipEntryBuffer(bytes, archive.get(entryName));
      verifiedWebAssets[entryName] = sha256Buffer(data);
    }
  }

  // 5. External Android SDK tool verifications when given an APK file path
  let zipalignVerified = false;
  let signatureOutput = null;
  let manifestVerification = null;

  if (apkPath && !options.skipToolChecks) {
    const tools = resolveToolchain(options);
    assert(fs.existsSync(tools.zipalignExe), `zipalign not found: ${tools.zipalignExe}`);
    assert(fs.existsSync(tools.aapt2Exe), `aapt2 not found: ${tools.aapt2Exe}`);
    assert(fs.existsSync(tools.apksignerJar), `apksigner.jar not found: ${tools.apksignerJar}`);
    assert(fs.existsSync(tools.javaExe), `java not found: ${tools.javaExe}`);

    runTool(tools.zipalignExe, ['-c', '4', apkPath], tools.javaHome);
    zipalignVerified = true;

    signatureOutput = runTool(
      tools.javaExe,
      ['-jar', tools.apksignerJar, 'verify', '--verbose', '--print-certs', apkPath],
      tools.javaHome
    );

    const xmlTree = runTool(
      tools.aapt2Exe,
      ['dump', 'xmltree', apkPath, '--file', 'AndroidManifest.xml'],
      tools.javaHome
    );
    manifestVerification = verifyManifestXmlTree(xmlTree);
  }

  const dexFiles = [...archive.keys()].filter((name) => /^classes\d*\.dex$/.test(name)).sort();
  return {
    passed: true,
    apkSha256: sha256Buffer(bytes),
    apkBytes: bytes.length,
    resourcesArsc: {
      method: resources.method,
      offset: resources.offset,
      size: resources.size,
      aligned4: resources.offset % 4 === 0,
    },
    dexFiles,
    webAssetsCount: webAssetsInApk.length,
    zipalignVerified,
    manifest: manifestVerification,
    signatureVerified: Boolean(signatureOutput),
    signature: signatureOutput,
  };
}

function parseCliArgs(argv) {
  const opts = { apkPath: null, webDir: null, sdkDir: null, javaHome: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--web-dir') {
      opts.webDir = argv[++i];
    } else if (arg === '--sdk') {
      opts.sdkDir = argv[++i];
    } else if (arg === '--java-home') {
      opts.javaHome = argv[++i];
    } else if (!arg.startsWith('-') && !opts.apkPath) {
      opts.apkPath = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    assert(cli.apkPath, 'Usage: node scripts/verify-android-package.mjs <signed-apk> [--web-dir <dir>] [--sdk <path>] [--java-home <path>]');
    const summary = verifyAndroidPackage(cli.apkPath, {
      webDir: cli.webDir,
      sdkDir: cli.sdkDir,
      javaHome: cli.javaHome,
    });
    console.log(`ANDROID_PACKAGE_VERIFIED ${JSON.stringify(summary)}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
