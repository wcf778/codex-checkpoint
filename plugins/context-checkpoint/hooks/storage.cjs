'use strict';

/** @typedef {import('./types').Env} Env */
/** @typedef {import('./types').Context} Context */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** @param {string|Buffer} value */
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function now() {
  return new Date().toISOString();
}

/** @param {string} command @param {Env} env */
function executableOnPath(command, env = process.env) {
  const pathValue = env.PATH || env.Path || '';
  const extensions = process.platform === 'win32'
    ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')
    : [''];
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, process.platform === 'win32' ? `${command}${extension}` : command);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

/** @param {string} file */
function readJson(file, fallback = /** @type {unknown} */ (null)) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return fallback;
    throw error;
  }
}

/** @param {string} file @param {string|Buffer} content */
function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** @param {string} file @param {unknown} value */
function writeJson(file, value) {
  atomicWrite(file, `${JSON.stringify(value)}\n`);
}

/** @template T @param {string} file @param {()=>T} fn */
function withLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let fd;
  let owned = false;
  try {
    try {
      fd = fs.openSync(file, 'wx', 0o600);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      let age;
      try {
        age = Date.now() - fs.statSync(file).mtimeMs;
      } catch (statError) {
        if (errorCode(statError) !== 'ENOENT') throw statError;
      }
      if (age !== undefined && age <= 5 * 60 * 1000) return { action: 'locked' };
      try { fs.unlinkSync(file); } catch (unlinkError) { if (errorCode(unlinkError) !== 'ENOENT') throw unlinkError; }
      try {
        fd = fs.openSync(file, 'wx', 0o600);
      } catch (retryError) {
        if (errorCode(retryError) === 'EEXIST') return { action: 'locked' };
        throw retryError;
      }
    }
    owned = true;
    return fn();
  } finally {
    if (owned && fd !== undefined) {
      fs.closeSync(fd);
      try { fs.unlinkSync(file); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    }
  }
}

/** @param {Pick<Context,'history'>} ctx @param {number} generation */
function historyPath(ctx, generation) {
  return path.join(ctx.history, `generation-${String(generation).padStart(4, '0')}.json`);
}

/** @param {string} base */
function listSessions(base) {
  const sessionsDir = path.join(base, 'sessions');
  try {
    return fs.readdirSync(sessionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(sessionsDir, entry.name, 'current.json')))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

/** @param {string} directory @returns {number} */
function directorySize(directory) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (error) {
    if (errorCode(error) === 'ENOENT') return 0;
    throw error;
  }
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) total += directorySize(file);
    else if (entry.isFile()) total += fs.statSync(file).size;
  }
  return total;
}

/** @param {string} base @param {string} candidate */
function pathInside(base, candidate) {
  const root = path.resolve(base) + path.sep;
  const selected = path.resolve(candidate);
  return process.platform === 'win32'
    ? selected.toLowerCase().startsWith(root.toLowerCase())
    : selected.startsWith(root);
}

// Node's filesystem and child-process errors carry a platform-specific code.
/** @param {unknown} err */
function errorCode(err) {
  return err instanceof Error && 'code' in err ? String(err.code) : undefined;
}

/** @param {unknown} err */
function message(err) {
  return err instanceof Error ? err.message : String(err);
}

module.exports = { errorCode, message, sha256, now, executableOnPath, readJson, atomicWrite, writeJson, withLock, historyPath, listSessions, directorySize, pathInside };
