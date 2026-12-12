import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { realpathNative } from './config.mjs';
import {
  compareSemver,
  fingerprintCandidate,
  loadTargetsFile,
  parseSemver,
  saveTargetsFile,
} from './version-cache.mjs';

export function loadPinnedTargets() {
  return loadTargetsFile().targets;
}

export function savePinnedTargets(targets) {
  return saveTargetsFile({ ...loadTargetsFile(), targets });
}

const CANDIDATE_SPECS = {
  agy: {
    envVar: 'AGY_BIN',
    binName: 'agy',
    phase: 1,
    winProgramSubpath: ['Antigravity', 'bin', 'agy'],
    posixFallbacks: (home) => [
      path.join(home, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    ],
  },
  codex: {
    envVar: 'CODEX_BIN',
    binName: 'codex',
    phase: 1,
    winProgramSubpath: ['Codex', 'bin', 'codex'],
    winAppxPrefix: 'OpenAI.Codex_',
    winAppxSubpath: ['app', 'resources', 'codex.exe'],
    posixFallbacks: (home) => [
      '/opt/homebrew/bin/codex',
      path.join(home, '.local', 'bin', 'codex'),
      '/usr/local/bin/codex',
      '/Applications/Codex.app/Contents/Resources/codex',
    ],
  },
  claude: {
    envVar: 'CLAUDE_BIN',
    binName: 'claude',
    phase: 1,
    winProgramSubpath: ['claude', 'bin', 'claude'],
    posixFallbacks: (home) => [
      '/opt/homebrew/bin/claude',
      path.join(home, '.local', 'bin', 'claude'),
      '/usr/local/bin/claude',
    ],
  },
  dsh: {
    envVar: 'DSH_BIN',
    binName: 'dsh',
    phase: 1,
    winProgramSubpath: ['DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh'],
    posixFallbacks: (home) => [
      path.join(home, '.local', 'bin', 'dsh'),
      '/opt/homebrew/bin/dsh',
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    ],
  },
  grok: {
    envVar: 'GROK_BIN',
    binName: 'grok',
    phase: 1,
    winProgramSubpath: ['Grok', 'bin', 'grok'],
    winFallbacks: (home) => [path.join(home, '.grok', 'bin', 'grok')],
    posixFallbacks: (home) => [
      path.join(home, '.grok', 'bin', 'grok'),
      path.join(home, '.local', 'bin', 'grok'),
      '/opt/homebrew/bin/grok',
      '/usr/local/bin/grok',
    ],
  },
};

function isExecutableFile(filePath, { allowNodeScript = true, platform = process.platform } = {}) {
  if (typeof filePath !== 'string' || !filePath) return false;
  try {
    if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return false;
    if (allowNodeScript && /\.(mjs|cjs|js)$/i.test(filePath)) return true;
    if (platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function matchingBinaries(stem, platform) {
  if (platform === 'win32') {
    const matches = ['.exe', '.cmd', '.bat']
      .map((ext) => stem + ext)
      .filter((file) => isExecutableFile(file, { platform }));
    // npm also writes an extensionless shell script beside its Windows shim.
    if (matches.length) return matches;
  }
  return isExecutableFile(stem, { platform }) ? [stem] : [];
}

export function whichAllBinaries(binName, env = process.env, platform = process.platform) {
  const pathEnv = env.PATH ?? env.Path ?? '';
  return pathEnv
    .split(platform === 'win32' ? ';' : ':')
    .map((dir) => dir.replace(/^"|"$/g, ''))
    .filter(Boolean)
    .flatMap((dir) => matchingBinaries(path.join(dir, binName), platform));
}

function fallbackCandidates(spec, platform, env) {
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
  if (platform !== 'win32') return spec.posixFallbacks(home);
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return [
    ...(spec.winFallbacks ? spec.winFallbacks(home) : []),
    path.join(appData, 'npm', spec.binName),
    path.join(home, '.local', 'bin', spec.binName),
    path.join(localAppData, 'Programs', ...spec.winProgramSubpath),
  ];
}

const APPX_PACKAGES =
  'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion' +
  '\\AppModel\\Repository\\Packages';

function queryAppxRegistry() {
  if (process.platform !== 'win32') return '';
  const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const result = spawnSync(reg, ['query', APPX_PACKAGES, '/s', '/v', 'PackageRootFolder'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 1500,
  });
  return result.status === 0 ? result.stdout : '';
}

export function parseAppxRegistryOutput(stdout, prefix) {
  const roots = [];
  let matches = false;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(?:HKEY_CURRENT_USER|HKCU)\\/i.test(trimmed)) {
      matches = path.win32.basename(trimmed).toLowerCase().startsWith(prefix.toLowerCase());
    } else if (matches) {
      const value = /^PackageRootFolder\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(trimmed);
      if (value) roots.push(value[1]);
    }
  }
  return roots;
}

function appxCandidates(spec, platform, query = queryAppxRegistry) {
  if (platform !== 'win32' || !spec.winAppxPrefix) return [];
  try {
    return parseAppxRegistryOutput(query(), spec.winAppxPrefix)
      .map((root) => path.join(root, ...spec.winAppxSubpath))
      .filter((file) => isExecutableFile(file, { platform }));
  } catch {
    return [];
  }
}

export function collectCandidates(targetId, options = {}) {
  if (!Object.hasOwn(CANDIDATE_SPECS, targetId)) return [];
  const spec = CANDIDATE_SPECS[targetId];
  const { platform = process.platform, env = process.env } = options;
  const fallbacks = options.fallbacks ?? fallbackCandidates(spec, platform, env);
  const binaries = [
    ...whichAllBinaries(spec.binName, env, platform),
    ...fallbacks.flatMap((stem) => matchingBinaries(stem, platform)),
    ...appxCandidates(spec, platform, options.queryAppxRegistry),
  ];
  const seen = new Set();
  return binaries.filter((binary) => {
    let key = path.resolve(binary);
    try {
      key = realpathNative(binary);
    } catch {}
    if (platform === 'win32') key = key.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function unwrapNodeCmdShim(binary) {
  let fd;
  try {
    fd = fs.openSync(binary, 'r');
    const buf = Buffer.alloc(4096);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytes).toString('utf8');
    if (!/node|%_prog%/i.test(text)) return null;
    const match = /%(?:~dp0%?|dp0%)[\\/]*([^"%*\r\n]+?\.(?:mjs|cjs|js))"?\s+%\*/i.exec(text);
    if (!match) return null;
    const rel = match[1].replaceAll('\\', '/').replace(/^\/+/, '');
    const scriptPath = path.resolve(path.dirname(binary), rel);
    return fs.existsSync(scriptPath) ? scriptPath : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function quoteCmdArg(value) {
  const str = String(value);
  if (str.length === 0) return '""';
  if (!/[\s"&|<>()^%!;,=]/.test(str)) return str;
  const escaped = str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped.replaceAll('%', '"^%"')}"`;
}

function hasEnvNodeShebang(binary) {
  if (!isExecutableFile(binary, { allowNodeScript: false })) return false;
  let fd;
  try {
    fd = fs.openSync(binary, 'r');
    const buf = Buffer.alloc(256);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytes < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return false;
    const prefix = buf.subarray(0, bytes);
    if (bytes === buf.length && !prefix.includes(0x0a)) return false;
    const firstLine = prefix.toString('utf8').split(/\r?\n/, 1)[0];
    return /^#!\s*\/usr\/bin\/env(?:\s+-S)?\s+node\s*$/.test(firstLine);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function buildSpawnCommand(binary, args, platform = process.platform, env = process.env) {
  if (/\.(mjs|cjs|js)$/i.test(binary)) {
    return { cmd: process.execPath, args: [binary, ...args], windowsVerbatimArguments: false };
  }
  if (/\.(cmd|bat)$/i.test(binary)) {
    const unwrapped = unwrapNodeCmdShim(binary);
    if (unwrapped) {
      return {
        cmd: process.execPath,
        args: [unwrapped, ...args],
        windowsVerbatimArguments: false,
      };
    }
    if (platform === 'win32') {
      const cmdLine = [binary, ...args].map(quoteCmdArg).join(' ');
      return {
        cmd: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', `"${cmdLine}"`],
        windowsVerbatimArguments: true,
      };
    }
  }
  if (
    platform !== 'win32' &&
    binary &&
    path.isAbsolute(binary) &&
    !whichAllBinaries('node', env, platform).length &&
    hasEnvNodeShebang(binary)
  ) {
    return { cmd: process.execPath, args: [binary, ...args], windowsVerbatimArguments: false };
  }
  return { cmd: binary, args, windowsVerbatimArguments: false };
}

export function probeTargetVersion(binary) {
  if (!binary) return null;
  try {
    const spawnCmd = buildSpawnCommand(binary, ['--version']);
    const r = spawnSync(spawnCmd.cmd, spawnCmd.args, {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
    });
    if (r.error || r.status !== 0) return null;
    const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
    return text.split('\n')[0]?.trim() || null;
  } catch {
    return null;
  }
}

function hasVersion(entry) {
  return typeof entry?.version === 'string' && entry.version.length > 0;
}

function probeCandidate(binary, cached, probe) {
  const script = /\.(cmd|bat)$/i.test(binary) ? unwrapNodeCmdShim(binary) : null;
  const fingerprint = fingerprintCandidate(binary, script);
  if (fingerprint && hasVersion(cached) && isDeepStrictEqual(fingerprint, cached.fingerprint)) {
    return cached;
  }
  return { fingerprint, version: probe(binary) };
}

function shouldUpdateTarget(previous, best) {
  if (previous?.pinned === true || !hasVersion(best)) return false;
  return previous?.binary !== best.binary || previous?.version !== best.version;
}

function cacheWriter(options) {
  if (options.saveTargetsFile) return options.saveTargetsFile;
  const custom =
    options.targetsFile || options.env || options.fallbacks || options.queryAppxRegistry;
  return custom ? null : saveTargetsFile;
}

function updateCache(file, options, id, cache, best) {
  const save = cacheWriter(options);
  if (!save) return;
  const changed = shouldUpdateTarget(file.targets?.[id], best);
  if (!changed && isDeepStrictEqual(file.candidate_cache?.[id] ?? {}, cache)) return;

  // A user may have pinned a CLI while the version probes were running.
  const current = options.saveTargetsFile ? file : loadTargetsFile();
  const targets = { ...current.targets };
  if (changed && targets[id]?.pinned !== true) {
    const { binary, version } = best;
    targets[id] = { binary, version, phase: CANDIDATE_SPECS[id].phase };
  }
  try {
    save({ ...current, targets, candidate_cache: { ...current.candidate_cache, [id]: cache } });
  } catch {}
}

function selectLatest(id, binaries, file, options) {
  const probe = options.probeTargetVersion ?? probeTargetVersion;
  const prior = file.candidate_cache?.[id];
  const cache = {};
  const candidates = [];
  let best;
  for (const binary of binaries) {
    const entry = probeCandidate(binary, prior?.[binary], probe);
    candidates.push({ binary, version: entry.version });
    if (hasVersion(entry)) cache[binary] = entry;
    const parsed = parseSemver(entry.version);
    if (
      !best ||
      (parsed && (!best.parsedVersion || compareSemver(parsed, best.parsedVersion) > 0))
    ) {
      best = { binary, version: entry.version, parsedVersion: parsed };
    }
  }
  updateCache(file, options, id, cache, best);
  for (const candidate of candidates) candidate.selected = candidate.binary === best.binary;
  return { id, ...best, selection: 'latest', candidates };
}

export function resolveTarget(id, options = {}) {
  const empty = {
    id,
    binary: null,
    version: null,
    parsedVersion: null,
    selection: null,
    candidates: [],
  };
  if (!Object.hasOwn(CANDIDATE_SPECS, id)) return empty;
  const override = (options.env ?? process.env)[CANDIDATE_SPECS[id].envVar];
  if (override) return { ...empty, binary: override, selection: 'env' };

  const file = options.targetsFile ?? loadTargetsFile();
  const pinned = file.targets?.[id];
  if (pinned?.pinned === true && isExecutableFile(pinned.binary, options)) {
    return { ...empty, binary: pinned.binary, selection: 'pinned' };
  }

  const binaries = collectCandidates(id, options);
  if (!binaries.length) return empty;
  if (binaries.length === 1 && !options.probeVersion) {
    const [binary] = binaries;
    const candidates = [{ binary, version: null, selected: true }];
    return { ...empty, binary, selection: 'latest', candidates };
  }
  return selectLatest(id, binaries, file, options);
}

export function resolveTargetBinary(targetId) {
  return resolveTarget(targetId).binary;
}

export function discoverAllTargets(options = {}) {
  const result = {};
  const probe = options.probeTargetVersion ?? probeTargetVersion;
  const lookup = { ...options, probeVersion: true };
  if (options.saveTargetsFile) {
    lookup.saveTargetsFile = (file) => {
      lookup.targetsFile = file;
      options.saveTargetsFile(file);
    };
  }
  for (const [id, spec] of Object.entries(CANDIDATE_SPECS)) {
    const resolved = resolveTarget(id, lookup);
    const { binary, selection, candidates } = resolved;
    const installed = isExecutableFile(binary, options);
    let version = resolved.version;
    if (installed && selection !== 'latest') version = probe(binary);
    result[id] = {
      id,
      phase: spec.phase,
      driverReady: spec.phase === 1,
      installed,
      binary: installed ? binary : null,
      version: installed ? version : null,
      selection,
      candidates,
    };
  }
  return result;
}
