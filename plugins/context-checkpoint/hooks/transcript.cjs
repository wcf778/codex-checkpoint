'use strict';

/** @typedef {import('./types').Env} Env */
/** @typedef {import('./types').HookInput} HookInput */
/** @typedef {import('./types').Context} Context */
/** @typedef {import('./types').HookContext} HookContext */
/** @typedef {import('./types').Anchor} Anchor */
/** @typedef {import('./types').Coverage} Coverage */
/** @typedef {import('./types').Delta} Delta */
/** @typedef {import('./types').State} State */
/** @typedef {import('./types').Checkpoint} Checkpoint */
/** @typedef {import('./types').Chunk} Chunk */
/** @typedef {import('./types').Backlog} Backlog */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { message, errorCode, sha256, readJson, historyPath } = require('./storage.cjs');
const { sameResolvedPath } = require('./workspace.cjs');

/** @param {string} file @param {number} start @param {number} length */
function readRange(file, start, length) {
  const buffer = Buffer.alloc(length);
  if (!length) return buffer;
  const fd = fs.openSync(file, 'r');
  try {
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, start + offset);
      if (read === 0) return buffer.subarray(0, offset);
      offset += read;
    }
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} file @param {number} start @param {number} length @param {string} destination */
function copyRange(file, start, length, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(Math.min(64 * 1024, Math.max(1, length)));
  let input;
  let output;
  let copied = 0;
  try {
    input = fs.openSync(file, 'r');
    output = fs.openSync(temporary, 'wx', 0o600);
    while (copied < length) {
      const read = fs.readSync(input, buffer, 0, Math.min(buffer.length, length - copied), start + copied);
      if (read === 0) break;
      fs.writeSync(output, buffer, 0, read);
      hash.update(buffer.subarray(0, read));
      copied += read;
    }
    fs.closeSync(input); input = undefined;
    fs.closeSync(output); output = undefined;
    fs.renameSync(temporary, destination);
    return { bytes: copied, sha256: hash.digest('hex') };
  } catch (error) {
    if (input !== undefined) fs.closeSync(input);
    if (output !== undefined) fs.closeSync(output);
    try { fs.unlinkSync(temporary); } catch (unlinkError) { if (errorCode(unlinkError) !== 'ENOENT') throw unlinkError; }
    throw error;
  }
}

/** @param {string} file */
function fileSha256(file) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(64 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytes));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} file @param {import('node:fs').Stats} stat */
function transcriptIdentity(file, stat, cursor = stat.size, prefixLength = Math.min(4096, stat.size)) {
  const boundaryLength = Math.min(4096, cursor);
  const boundaryStart = Math.max(0, cursor - boundaryLength);
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    birthtime_ms: stat.birthtimeMs,
    prefix_length: prefixLength,
    prefix_sha256: sha256(readRange(file, 0, prefixLength)),
    boundary_start: boundaryStart,
    boundary_length: boundaryLength,
    boundary_sha256: sha256(readRange(file, boundaryStart, boundaryLength)),
  };
}

/** @param {string} transcript @param {import('node:fs').Stats} stat @param {Anchor} committed */
function sameTranscriptSource(transcript, stat, committed) {
  if (!committed.source_identity || committed.offset > stat.size) return false;
  const expected = committed.source_identity;
  const actual = transcriptIdentity(transcript, stat, committed.offset, expected.prefix_length);
  return path.resolve(committed.path) === transcript
    && expected.dev === actual.dev
    && expected.ino === actual.ino
    && expected.birthtime_ms === actual.birthtime_ms
    && expected.prefix_sha256 === actual.prefix_sha256
    && expected.boundary_start === actual.boundary_start
    && expected.boundary_length === actual.boundary_length
    && expected.boundary_sha256 === actual.boundary_sha256;
}

/** @param {Coverage|undefined|null} coverage @param {Delta} delta */
function semanticCoversDelta(coverage, delta) {
  if (!coverage?.path || !delta?.path || !coverage.source_identity || !delta.source_identity) return false;
  const expected = coverage.source_identity;
  const actual = delta.source_identity;
  return path.resolve(coverage.path) === path.resolve(delta.path)
    && coverage.end_offset === delta.end_offset
    && expected.dev === actual.dev
    && expected.ino === actual.ino
    && expected.birthtime_ms === actual.birthtime_ms
    && expected.prefix_sha256 === actual.prefix_sha256
    && expected.boundary_start === actual.boundary_start
    && expected.boundary_length === actual.boundary_length
    && expected.boundary_sha256 === actual.boundary_sha256;
}

/** @param {Anchor|undefined} anchor @param {Delta} delta */
function manualAnchorCoversDelta(anchor, delta) {
  if (!delta?.path || !anchor?.source_identity
    || !['captured', 'skipped-too-large', 'referenced'].includes(delta?.status)
    || !sameResolvedPath(anchor.path, delta.path)
    || anchor.offset < delta.start_offset
    || anchor.offset > delta.end_offset) return false;
  try {
    const transcript = path.resolve(delta.path);
    return sameTranscriptSource(transcript, fs.statSync(transcript), anchor);
  } catch {
    return false;
  }
}

/** @param {HookInput} input @param {State} meta @param {HookContext} ctx @param {number} generation @param {Env} env @returns {Delta} */
function captureTranscriptDelta(input, meta, ctx, generation, env = process.env) {
  const transcript = input.transcript_path ? path.resolve(input.transcript_path) : null;
  const result = {
    status: 'unavailable',
    path: transcript,
    delta_path: null,
    mode: 'none',
    start_offset: 0,
    end_offset: 0,
    bytes: 0,
    source_bytes: 0,
    stored_bytes: 0,
    semantic_gap: false,
    sha256: sha256(''),
  };
  if (!transcript || !fs.existsSync(transcript)) return result;

  const stat = fs.statSync(transcript);
  const size = stat.size;
  const committed = meta.cursor;
  const sameFile = committed?.path
    && Number.isInteger(committed.offset)
    && sameTranscriptSource(transcript, stat, committed);
  const start = sameFile
    ? committed.offset
    : 0;
  const length = size - start;
  if (env.astraProfile) {
    return { ...result, status: 'referenced', mode: start === 0 ? 'reset' : 'append',
      start_offset: start, end_offset: size, source_bytes: length, sha256: null,
      source_identity: transcriptIdentity(transcript, stat, size) };
  }
  const maximum = Number.parseInt(env.CONTEXT_CHECKPOINT_MAX_DELTA_BYTES || '67108864', 10);
  if (!Number.isInteger(maximum) || maximum < 0 || length > maximum) {
    return {
      ...result,
      status: 'skipped-too-large',
      mode: start === 0 ? 'reset' : 'append',
      start_offset: start,
      end_offset: size,
      source_bytes: length,
      semantic_gap: true,
      source_identity: transcriptIdentity(transcript, stat, size),
    };
  }
  fs.mkdirSync(ctx.deltas, { recursive: true, mode: 0o700 });
  const deltaPath = path.join(ctx.deltas, `generation-${String(generation).padStart(4, '0')}.jsonl`);
  const copied = copyRange(transcript, start, length, deltaPath);
  return {
    status: 'captured',
    path: transcript,
    delta_path: deltaPath,
    mode: start === 0 ? 'reset' : 'append',
    start_offset: start,
    end_offset: start + copied.bytes,
    bytes: copied.bytes,
    source_bytes: length,
    stored_bytes: copied.bytes,
    semantic_gap: false,
    sha256: copied.sha256,
    source_identity: transcriptIdentity(transcript, stat, start + copied.bytes),
  };
}

/** @param {Context} ctx @param {number} semanticGeneration @param {Checkpoint} checkpoint @returns {Backlog} */
function collectUnseenDeltas(ctx, semanticGeneration, checkpoint) {
  const paths = [];
  const deltas = [];
  let bytes = 0;
  let reset = false;
  let expectedPath = checkpoint.semantic_transcript?.path || null;
  let expectedOffset = checkpoint.semantic_transcript?.end_offset || 0;
  let expectedIdentity = checkpoint.semantic_transcript?.source_identity || null;
  let gap = semanticGeneration > 0 && !checkpoint.semantic_transcript
    ? { reason: 'semantic_coverage_missing', generation: semanticGeneration }
    : null;
  for (let generation = semanticGeneration + 1; generation <= checkpoint.generation; generation += 1) {
    let state;
    try {
      state = generation === checkpoint.generation
        ? checkpoint
        : readJson(historyPath(ctx, generation));
    } catch {
      gap ||= { reason: 'history_invalid', generation };
      continue;
    }
    if (!state) {
      gap ||= { reason: 'history_missing', generation };
      continue;
    }
    if (state.status === 'interrupted') continue;
    const delta = state?.transcript_delta;
    if (delta?.status !== 'captured') {
      gap ||= { reason: `delta_${delta?.status || 'missing'}`, generation };
      continue;
    }
    if (!delta.path
      || !delta.source_identity
      || !Number.isInteger(delta.start_offset)
      || !Number.isInteger(delta.end_offset)
      || !Number.isInteger(delta.bytes)
      || !/^[a-f0-9]{64}$/.test(delta.sha256 || '')
      || delta.start_offset < 0
      || delta.end_offset < delta.start_offset) {
      gap ||= { reason: 'delta_metadata_invalid', generation };
      continue;
    }
    if (!delta.delta_path || !fs.existsSync(delta.delta_path)) {
      gap ||= { reason: 'delta_file_missing', generation };
      continue;
    }
    let size;
    try { size = fs.statSync(delta.delta_path).size; } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      gap ||= { reason: 'delta_file_missing', generation };
      continue;
    }
    if (delta.end_offset - delta.start_offset !== size || delta.bytes !== size) {
      gap ||= { reason: 'delta_file_size_mismatch', generation };
      continue;
    }
    if (delta.mode === 'reset' && delta.start_offset === 0) {
      paths.length = 0;
      deltas.length = 0;
      bytes = 0;
      reset = true;
      gap = null;
    } else {
      let sameSource = false;
      if (expectedPath && expectedIdentity) {
        try {
          const transcript = path.resolve(delta.path);
          const stat = fs.statSync(transcript);
          sameSource = sameTranscriptSource(transcript, stat, {
            path: expectedPath,
            offset: expectedOffset,
            source_identity: expectedIdentity,
          });
        } catch {}
      }
      if (delta.mode !== 'append'
        || delta.start_offset > expectedOffset
        || delta.end_offset < expectedOffset
        || (expectedPath && !sameSource)
        || (!expectedPath && delta.start_offset !== 0)) {
        gap ||= { reason: 'delta_range_gap', generation };
        continue;
      }
      gap = null;
    }
    paths.push(delta.delta_path);
    deltas.push({ generation, path: delta.delta_path, sha256: delta.sha256 });
    bytes += size;
    expectedPath = delta.path;
    expectedOffset = delta.end_offset;
    expectedIdentity = delta.source_identity;
  }
  if (gap) return { complete: false, ...gap };
  return { complete: true, paths, deltas, bytes, reset };
}

/** @param {Chunk[]} deltas */
function verifyDeltaChecksums(deltas) {
  for (const delta of deltas) {
    let actual;
    try { actual = fileSha256(delta.path); } catch (error) {
      return { status: 'failed', error: `delta checksum unavailable at generation ${delta.generation}: ${message(error)}` };
    }
    if (actual !== delta.sha256) {
      return { status: 'failed', error: `delta checksum mismatch at generation ${delta.generation}` };
    }
  }
  return null;
}

module.exports = { fileSha256, transcriptIdentity, sameTranscriptSource, semanticCoversDelta, manualAnchorCoversDelta, captureTranscriptDelta, collectUnseenDeltas, verifyDeltaChecksums };
