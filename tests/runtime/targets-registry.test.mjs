import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInstall } from '../../src/hosts/install/installer.mjs';
import {
  discoverAllTargets,
  parseAppxRegistryOutput,
  resolveTarget,
  whichAllBinaries,
} from '../../src/runtime/targets/registry.mjs';
import {
  compareSemver,
  loadTargetsFile,
  parseSemver,
  saveTargetsFile,
} from '../../src/runtime/targets/version-cache.mjs';
import { FAKE_FILES, rmTree, writeNpmCmdShim } from '../helpers/windows.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-targets-'));
  t.after(() => rmTree(dir));
  return dir;
}

function writeFile(file, content = 'fake binary\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  return file;
}

function withEnv(overrides, fn) {
  const before = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    before.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function targetOptions(...dirs) {
  return {
    env: { PATH: dirs.join(';') },
    platform: 'win32',
    fallbacks: [],
    queryAppxRegistry: () => '',
    probeTargetVersion: () => null,
    targetsFile: { targets: {} },
  };
}

function cachedTargetOptions(...dirs) {
  const options = targetOptions(...dirs);
  options.saveTargetsFile = (payload) => {
    options.targetsFile = structuredClone(payload);
  };
  return options;
}

function setMtime(file, secondsAhead) {
  const time = new Date(Date.now() + secondsAhead * 1000);
  fs.utimesSync(file, time, time);
}

test('parseSemver reads CLI output, wrappers, prefixes, and build metadata', () => {
  assert.deepEqual(parseSemver('codex-cli 0.177.3'), {
    major: 0,
    minor: 177,
    patch: 3,
    prerelease: null,
    raw: '0.177.3',
  });
  assert.equal(parseSemver('2.1.274 (Claude Code)').raw, '2.1.274');
  assert.equal(parseSemver('v1.0.0+meta').raw, 'v1.0.0+meta');
  assert.equal(parseSemver('release 1.0.0-rc.5').prerelease, 'rc.5');
  for (const value of ['', 'unknown', '1.2', '01.0.0', '1.0.0-01', '1.0.0+meta.']) {
    assert.equal(parseSemver(value), null, value);
  }
});

test('compareSemver follows SemVer release and prerelease ordering', () => {
  const versions = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.1',
  ].map((version) => parseSemver(version));
  for (let index = 1; index < versions.length; index++) {
    assert.equal(compareSemver(versions[index - 1], versions[index]), -1);
  }
  assert.equal(compareSemver(parseSemver('1.0.0+one'), parseSemver('1.0.0+two')), 0);
  assert.equal(compareSemver(parseSemver('2.1.274'), parseSemver('0.177.3')), 1);
  assert.equal(compareSemver(parseSemver('0.2.2-rc.4'), parseSemver('0.2.2-rc.5')), -1);
  assert.equal(compareSemver(parseSemver('0.2.2-rc.5'), parseSemver('0.2.2')), -1);
  const large = parseSemver('9007199254740992.0.0');
  assert.equal(compareSemver(large, parseSemver('9007199254740993.0.0')), -1);
});

test('loadTargetsFile tolerates corruption and saveTargetsFile writes an isolated payload', (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'targets.json');
  fs.writeFileSync(file, '{broken', 'utf8');
  withEnv({ COSPAN_HOME: root, COSPAN_CONFIG_DIR: undefined }, () => {
    assert.deepEqual(loadTargetsFile(), { targets: {}, candidate_cache: {} });
    const saved = saveTargetsFile({ targets: { codex: { binary: 'codex.exe' } } });
    assert.equal(saved, file);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(parsed.targets, { codex: { binary: 'codex.exe' } });
    assert.ok(parsed.updated_at);
  });
});

test('saveTargetsFile reports an unwritable cache path without throwing', (t) => {
  const root = tempDir(t);
  const blockedHome = path.join(root, 'home-file');
  fs.writeFileSync(blockedHome, 'not a directory', 'utf8');
  withEnv({ COSPAN_HOME: blockedHome, COSPAN_CONFIG_DIR: undefined }, () => {
    assert.equal(saveTargetsFile({ targets: {} }), null);
    assert.deepEqual(loadTargetsFile(), { targets: {}, candidate_cache: {} });
  });
});

test('whichAllBinaries returns every Windows PATH match in directory and extension order', (t) => {
  const root = tempDir(t);
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  const expected = [
    writeFile(path.join(first, 'codex.exe'), 'first exe'),
    writeFile(path.join(first, 'codex.cmd'), 'first cmd'),
    writeFile(path.join(second, 'codex.cmd'), 'second cmd'),
  ];
  const found = whichAllBinaries('codex', { PATH: [first, second].join(';') }, 'win32');
  assert.deepEqual(found, expected);
});

test(
  'POSIX PATH skips non-executables and selects the newest CLI',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const root = tempDir(t);
    const dirs = ['first', 'blocked', 'last'].map((dir) => path.join(root, dir));
    const [first, blocked, last] = dirs.map((dir) => writeFile(path.join(dir, 'codex')));
    fs.chmodSync(blocked, 0o644);
    const env = { PATH: dirs.join(':') };
    assert.deepEqual(whichAllBinaries('codex', env, 'linux'), [first, last]);
    const result = resolveTarget('codex', {
      ...targetOptions(),
      platform: 'linux',
      env,
      probeTargetVersion: (binary) => (binary === first ? '0.99.0' : '0.177.3'),
    });
    assert.equal(result.binary, last);
    assert.equal(result.version, '0.177.3');
  }
);

test('resolveTarget ranks PATH, fallback, and MSIX candidates by parsed version', (t) => {
  const root = tempDir(t);
  const firstDir = path.join(root, 'path-one');
  const secondDir = path.join(root, 'path-two');
  const fallback = writeFile(path.join(root, 'fallback', 'codex.exe'), 'fallback');
  const appxRoot = path.join(root, 'package');
  const appxBinary = writeFile(path.join(appxRoot, 'app', 'resources', 'codex.exe'));
  const first = writeFile(path.join(firstDir, 'codex.cmd'), 'first');
  const second = writeFile(path.join(secondDir, 'codex.exe'), 'second');
  const versions = new Map([
    [first, 'codex-cli 0.177.3'],
    [second, '2.1.274 (Claude Code)'],
    [fallback, 'v1.0.0+meta'],
    [appxBinary, 'codex 2.1.275'],
  ]);
  const options = {
    ...targetOptions(firstDir, secondDir),
    fallbacks: [path.join(root, 'fallback', 'codex')],
    probeTargetVersion: (binary) => versions.get(binary),
  };
  const pathWinner = resolveTarget('codex', options);
  assert.equal(pathWinner.binary, second);
  assert.equal(pathWinner.selection, 'latest');
  const result = resolveTarget('codex', {
    ...options,
    queryAppxRegistry: () =>
      'HKEY_CURRENT_USER\\Software\\Packages\\OpenAI.Codex_1\r\n' +
      '    PackageRootFolder    REG_SZ    ' +
      appxRoot,
  });
  assert.equal(result.binary, appxBinary);
  assert.equal(result.selection, 'latest');
  assert.equal(result.version, 'codex 2.1.275');
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.binary),
    [first, second, fallback, appxBinary]
  );
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.selected),
    [false, false, false, true]
  );
});

test('ties and unparseable output preserve discovery order, valid versions win', (t) => {
  const root = tempDir(t);
  const first = writeFile(path.join(root, 'one', 'codex.exe'));
  const second = writeFile(path.join(root, 'two', 'codex.exe'));
  const options = targetOptions(path.dirname(first), path.dirname(second));
  function pick(a, b) {
    return resolveTarget('codex', {
      ...options,
      probeTargetVersion: (binary) => (binary === first ? a : b),
    });
  }
  assert.equal(pick('2.1.274', '2.1.274+build').binary, first);
  assert.equal(pick('unknown', '0.177.3').binary, second);
  assert.equal(pick('unknown', null).binary, first);
});

test('environment overrides outrank explicit pins even if the override is missing', (t) => {
  const root = tempDir(t);
  const binary = writeFile(path.join(root, 'codex.exe'));
  const missing = path.join(root, 'missing.exe');
  const options = {
    ...targetOptions(root),
    env: { CODEX_BIN: missing },
    targetsFile: { targets: { codex: { binary, pinned: true } } },
    probeTargetVersion: () => assert.fail('unexpected probe'),
  };
  const resolved = resolveTarget('codex', options);
  assert.equal(resolved.binary, missing);
  assert.equal(resolved.selection, 'env');
  const { codex } = discoverAllTargets(options);
  assert.equal(codex.installed, false);
  assert.equal(codex.binary, null);
  assert.equal(codex.selection, 'env');
});

test('only an explicit pin to an executable outranks the latest installed version', (t) => {
  const root = tempDir(t);
  const current = writeFile(path.join(root, 'path', 'codex.exe'));
  const old = writeFile(path.join(root, 'old', 'codex.exe'));
  const previous = { binary: old, version: '0.166.0' };
  const options = {
    ...targetOptions(path.dirname(old), path.dirname(current)),
    probeTargetVersion: (binary) => (binary === old ? '0.166.0' : '0.177.3'),
    targetsFile: { targets: { codex: previous } },
  };
  const legacy = resolveTarget('codex', options);
  assert.equal(legacy.binary, current);
  assert.equal(legacy.selection, 'latest');
  previous.pinned = true;
  const pinned = resolveTarget('codex', options);
  assert.equal(pinned.binary, old);
  assert.equal(pinned.selection, 'pinned');
  previous.binary = path.join(root, 'missing.exe');
  assert.equal(resolveTarget('codex', options).binary, current);
});

test('single-candidate dispatch skips probing while inventory requests a version', (t) => {
  const root = tempDir(t);
  const probe = t.mock.fn(() => '1.0.0');
  const options = { ...targetOptions(root), probeTargetVersion: probe };
  assert.deepEqual(resolveTarget('codex', options), {
    id: 'codex',
    binary: null,
    version: null,
    parsedVersion: null,
    selection: null,
    candidates: [],
  });
  const binary = writeFile(path.join(root, 'codex.exe'));
  const single = resolveTarget('codex', options);
  assert.equal(single.binary, binary);
  assert.equal(single.version, null);
  assert.equal(probe.mock.callCount(), 0);
  const { codex } = discoverAllTargets(options);
  assert.equal(codex.selection, 'latest');
  assert.deepEqual(codex.candidates, [{ binary, version: '1.0.0', selected: true }]);
  assert.equal(probe.mock.callCount(), 1);
});

test('resolveTarget deduplicates aliases by real path', (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'bin');
  const alias = path.join(root, 'alias');
  const binary = writeFile(path.join(dir, 'codex.exe'));
  fs.symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const result = resolveTarget('codex', targetOptions(dir, alias));
  assert.equal(result.binary, binary);
  assert.equal(result.candidates.length, 1);
});

test('parseAppxRegistryOutput reads only matching package roots', () => {
  const output =
    'HKEY_CURRENT_USER\\Software\\Packages\\OpenAI.Codex_1\n' +
    '    PackageRootFolder    REG_SZ    C:\\Apps\\CodexOne\n' +
    'HKEY_CURRENT_USER\\Software\\Packages\\Other_1\n' +
    '    PackageRootFolder    REG_SZ    C:\\Apps\\Other\n' +
    'HKEY_CURRENT_USER\\Software\\Packages\\OpenAI.Codex_2\n' +
    '    PackageRootFolder    REG_EXPAND_SZ    D:\\Apps\\CodexTwo';
  assert.deepEqual(parseAppxRegistryOutput(output, 'OpenAI.Codex_'), [
    'C:\\Apps\\CodexOne',
    'D:\\Apps\\CodexTwo',
  ]);
});

test('an unavailable registry does not prevent PATH discovery', (t) => {
  const root = tempDir(t);
  const binary = writeFile(path.join(root, 'codex.exe'));
  const result = resolveTarget('codex', {
    ...targetOptions(root),
    queryAppxRegistry() {
      throw new Error('registry unavailable');
    },
  });
  assert.equal(result.binary, binary);
});

test('a transient probe failure stays visible and only the failed candidate is retried', (t) => {
  const root = tempDir(t);
  const first = writeFile(path.join(root, 'one', 'codex.exe'));
  const second = writeFile(path.join(root, 'two', 'codex.exe'));
  const options = cachedTargetOptions(path.dirname(first), path.dirname(second));
  const probes = [];
  let version = null;
  options.probeTargetVersion = (binary) => {
    probes.push(binary);
    return binary === first ? '0.166.0' : version;
  };
  const initial = resolveTarget('codex', options);
  assert.equal(initial.binary, first);
  assert.deepEqual(initial.candidates[1], { binary: second, version: null, selected: false });
  assert.deepEqual(Object.keys(options.targetsFile.candidate_cache.codex), [first]);

  version = '0.177.3';
  const retry = resolveTarget('codex', options);
  assert.equal(retry.binary, second);
  assert.equal(retry.version, version);
  assert.deepEqual(probes, [first, second, second]);
  assert.equal(options.targetsFile.candidate_cache.codex[second].version, version);
});

test('invalid cached versions are retried without erasing the last known target', (t) => {
  const root = tempDir(t);
  const binary = writeFile(path.join(root, 'codex.exe'));
  const options = cachedTargetOptions(root);
  options.probeVersion = true;
  options.probeTargetVersion = () => '0.166.0';
  resolveTarget('codex', options);
  const previous = options.targetsFile.targets.codex;
  const entry = options.targetsFile.candidate_cache.codex[binary];
  const probe = t.mock.fn(() => null);
  options.probeTargetVersion = probe;
  for (const version of [null, '']) {
    options.targetsFile.candidate_cache.codex[binary] = { ...entry, version };
    assert.equal(resolveTarget('codex', options).version, null);
    assert.deepEqual(options.targetsFile.targets.codex, previous);
    assert.deepEqual(options.targetsFile.candidate_cache.codex, {});
  }
  assert.equal(probe.mock.callCount(), 2);
});

test('a linked npm CLI is re-probed after a package-only upgrade', (t) => {
  const root = tempDir(t);
  const packageRoot = path.join(root, 'node_modules', '@scope', 'codex');
  const script = writeFile(path.join(packageRoot, 'bin', 'codex'));
  const manifest = writeFile(path.join(packageRoot, 'package.json'), '{"version":"0.166.0"}');
  const dir = path.join(root, 'bin');
  const binary = path.join(dir, 'codex');
  if (process.platform === 'win32') {
    fs.symlinkSync(path.dirname(script), dir, 'junction');
  } else {
    fs.mkdirSync(dir);
    fs.symlinkSync(script, binary);
  }
  const options = cachedTargetOptions(dir);
  options.platform = process.platform === 'win32' ? 'win32' : 'linux';
  options.probeVersion = true;
  const probe = t.mock.fn(() => JSON.parse(fs.readFileSync(manifest, 'utf8')).version);
  options.probeTargetVersion = probe;
  assert.equal(resolveTarget('codex', options).version, '0.166.0');
  const { fingerprint } = options.targetsFile.candidate_cache.codex[binary];
  assert.equal(fingerprint.script.path, fs.realpathSync.native(script));
  assert.equal(fingerprint.package.path, fs.realpathSync.native(manifest));
  assert.equal(resolveTarget('codex', options).version, '0.166.0');
  assert.equal(probe.mock.callCount(), 1);

  writeFile(manifest, '{"version":"0.177.3"}');
  setMtime(manifest, 5);
  assert.equal(resolveTarget('codex', options).version, '0.177.3');
  assert.equal(probe.mock.callCount(), 2);
});

test('only changed binaries, npm entrypoints or manifests trigger fresh probes', (t) => {
  const root = tempDir(t);
  const binary = writeFile(path.join(root, 'bin', 'codex.exe'));
  const packageRoot = path.join(root, 'node_modules', '@scope', 'codex');
  const script = writeFile(path.join(packageRoot, 'bin', 'cli.js'), 'export const version = 1;');
  const manifest = writeFile(path.join(packageRoot, 'package.json'), '{"version":"1"}');
  const shimDir = path.join(root, 'node_modules', '.bin');
  fs.mkdirSync(shimDir, { recursive: true });
  const shim = writeNpmCmdShim(shimDir, 'codex', '..\\@scope\\codex\\bin\\cli.js');
  const probes = [];
  const options = cachedTargetOptions(path.dirname(binary), shimDir);
  options.probeTargetVersion = (file) => {
    probes.push(file);
    return file === binary ? '0.166.0' : '0.177.3';
  };
  const resolve = () => resolveTarget('codex', options);
  assert.equal(resolve().binary, shim);
  assert.equal(options.targetsFile.targets.codex.binary, shim);
  assert.equal(options.targetsFile.targets.codex.version, '0.177.3');
  resolve();
  assert.deepEqual(probes, [binary, shim]);

  writeFile(binary, 'binary of a different size');
  resolve();
  assert.deepEqual(probes, [binary, shim, binary]);
  writeFile(script, 'export const version = 2;');
  setMtime(script, 5);
  resolve();
  assert.deepEqual(probes, [binary, shim, binary, shim]);
  writeFile(manifest, '{"version":"2"}');
  setMtime(manifest, 6);
  resolve();
  assert.deepEqual(probes, [binary, shim, binary, shim, shim]);
});

test('runInstall caches discoveries and preserves explicit pins under overrides', (t) => {
  const root = tempDir(t);
  const env = {
    AGY_BIN: FAKE_FILES.agy,
    CODEX_BIN: FAKE_FILES.codex,
    CLAUDE_BIN: FAKE_FILES.claude,
    DSH_BIN: FAKE_FILES.dsh,
    GROK_BIN: FAKE_FILES.grok,
    COSPAN_CONFIG_DIR: root,
    COSPAN_HOME: root,
    COSPAN_AGY_PLUGINS_DIR: path.join(root, 'plugins'),
  };
  withEnv(env, () => {
    runInstall({ host: 'agy' });
    const file = loadTargetsFile();
    assert.equal(file.targets.agy.binary, FAKE_FILES.agy);
    assert.equal(Object.hasOwn(file.targets.agy, 'pinned'), false);
    file.targets.agy.pinned = true;
    file.targets.codex = { binary: path.join(root, 'missing.exe'), pinned: true };
    file.candidate_cache.agy = {};
    saveTargetsFile(file);
    runInstall({ host: 'agy' });
    const saved = loadTargetsFile();
    assert.deepEqual(saved.targets.agy, file.targets.agy);
    assert.deepEqual(saved.targets.codex, file.targets.codex);
    assert.deepEqual(saved.candidate_cache, file.candidate_cache);
  });
});
