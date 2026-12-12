import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { realpathNative, targetsFilePath } from './config.mjs';

const VERSION = /(?<![\w.])v?(\d+\.\d+\.\d+)(?:-([a-z\d.-]+))?(?:\+([a-z\d.-]+))?(?![\w.+-])/i;

export function parseSemver(text) {
  if (typeof text !== 'string') return null;
  const match = VERSION.exec(text);
  if (!match) return null;
  const [raw, core, prerelease = null, build] = match;
  const parts = core.split('.');
  if (parts.some((part) => /^0\d/.test(part))) return null;
  if (prerelease?.split('.').some((id) => !id || /^0\d+$/.test(id))) return null;
  if (build?.split('.').includes('')) return null;
  const [major, minor, patch] = parts.map((part) =>
    Number.isSafeInteger(Number(part)) ? Number(part) : part
  );
  return { major, minor, patch, prerelease, raw };
}

function compareIdentifier(a, b) {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  if (aNumeric && a.length !== b.length) return a.length > b.length ? 1 : -1;
  return a > b ? 1 : -1;
}

export function compareSemver(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return compareIdentifier(String(a[key]), String(b[key]));
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const left = a.prerelease.split('.');
  const right = b.prerelease.split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return compareIdentifier(left[i], right[i]);
  }
  return left.length > right.length ? 1 : -1;
}

function fileStats(file) {
  const { mtimeMs, size } = fs.statSync(file);
  return { mtimeMs, size };
}

function nearestPackage(script) {
  let dir = path.dirname(script);
  for (let depth = 0; depth < 10 && path.basename(dir) !== 'node_modules'; depth++) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) return { path: manifest, ...fileStats(manifest) };
    const parent = path.dirname(dir);
    if (dir === parent) break;
    dir = parent;
  }
  return null;
}

export function fingerprintCandidate(binary, unwrappedPath) {
  let realPath = binary;
  try {
    realPath = realpathNative(binary);
  } catch {}
  try {
    const stats = fileStats(binary);
    const target = unwrappedPath || realPath;
    if (target !== binary) stats.script = { path: target, ...fileStats(target) };
    const manifest = nearestPackage(target);
    if (manifest) stats.package = manifest;
    return stats;
  } catch {
    return null;
  }
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function loadTargetsFile() {
  let file = {};
  try {
    file = record(JSON.parse(fs.readFileSync(targetsFilePath(), 'utf8')));
  } catch {}
  return { ...file, targets: record(file.targets), candidate_cache: record(file.candidate_cache) };
}

export function saveTargetsFile(payload) {
  const file = targetsFilePath();
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data = { ...payload, updated_at: new Date().toISOString() };
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, file);
    return file;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    return null;
  }
}
