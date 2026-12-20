import fs from 'node:fs';
import path from 'node:path';

let outputTempSeq = 0;

export const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);

export const TRANSIENT = ['EPERM', 'EBUSY', 'EACCES'];

/** Atomic replace that survives Windows sharing violations. */
export function replaceFile(tmp, file) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      if (!TRANSIENT.includes(error.code) || attempt >= 50) throw error;
      pause();
    }
  }
}

/** Read a file that a concurrent writer may be replacing right now. */
export function readTextRetry(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (!TRANSIENT.includes(error.code) || attempt >= 50) throw error;
      pause();
    }
  }
}

/** Atomically write UTF-8 content (no BOM), creating missing parent directories. */
export function writeOutputFile(filePath, content) {
  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${Date.now()}.${outputTempSeq++}.tmp`
  );
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    replaceFile(tmp, target);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw error;
  }
  return { path: target, bytes: Buffer.byteLength(content, 'utf8') };
}
