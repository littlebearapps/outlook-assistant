/**
 * The token file, as shared by every server process and every sign-in (#424).
 *
 * Whoever holds tokens in memory checks the file's stamp before using them,
 * and every save happens under a lock, so a refresh can check that the file
 * still holds the session it started from.
 */
const fs = require('fs');
const { ownError } = require('../utils/graph-failure');
const { log } = require('../utils/logger');
const { writePrivateFile } = require('../utils/private-file');

const TOKEN_FILE_UNREADABLE = 'TOKEN_FILE_UNREADABLE';

function unreadableSignIn(code) {
  const error = ownError(
    `The saved sign-in couldn't be read${code ? ` (${code})` : ''}.`,
    {
      nextStep:
        'Check the owner and permissions of `~/.outlook-assistant-tokens.json` for the account running this server, then try again.',
    }
  );
  error.code = TOKEN_FILE_UNREADABLE;
  return error;
}

/** Tries to read a file that may be half-written, and the wait between. */
const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 20;

const LOCK_POLL_MS = 10;
/** Saving takes milliseconds: an older lock was left behind by a crash. */
const LOCK_STALE_MS = 2000;
/** Then save without it, rather than fail a sign-in. */
const LOCK_GIVE_UP_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * File times move in ticks, and a save may get the inode an earlier one freed,
 * so saves this close together can look the same. The coarsest tick in use is
 * 2 s (FAT); the rest allows for the clock.
 */
const STAMP_UNSURE_MS = 2500;

/**
 * Identifies one version of the file, or null while it is so new that a later
 * save could still leave the same stamp: null never counts as unchanged.
 * @param {string} filePath
 * @returns {Promise<string|null>}
 */
async function fileStamp(filePath) {
  const now = Date.now();
  const stat = await fs.promises.stat(filePath, { bigint: true });
  const age = now - Number(stat.mtimeNs / 1_000_000n);
  return age < STAMP_UNSURE_MS ? null : stampOf(stat);
}

function stampOf(stat) {
  return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

/**
 * @returns {string|null} The stamp and content now (the stamp alone can miss a
 *   save, see above), or null when there is nothing to read
 */
function versionNow(filePath) {
  try {
    const stamp = stampOf(fs.statSync(filePath, { bigint: true }));
    return `${stamp}\n${fs.readFileSync(filePath, 'utf8')}`;
  } catch {
    return null;
  }
}

/** Whether parsed file content is a session at all. */
function isSession(value) {
  return Boolean(value && (value.access_token || value.refresh_token));
}

/** Whether two token objects are the same version of the same session. */
function isSameSession(a, b) {
  return (
    a.access_token === b.access_token && a.refresh_token === b.refresh_token
  );
}

/** Whether `tokens` is a session, and none of `known`. */
function isOtherSession(tokens, known) {
  return Boolean(tokens) && !known.some((one) => isSameSession(tokens, one));
}

/**
 * Read the token file. Half-written content (an older server version writes
 * in place) is read again before it counts as unusable.
 * @param {string} filePath
 * @returns {Promise<{tokens?: object, stamp?: string|null, missing?: true, problem?: string, unreadable?: Error}>}
 *   the session and its stamp, or `missing`, or `problem` (why it's unusable).
 *   With `unreadable` nothing is known about the content: it may be a newer
 *   session. Otherwise it was read, and holds none.
 */
async function readTokenFile(filePath) {
  let problem;
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(READ_RETRY_MS);
    let text;
    let stamp;
    try {
      // Stamp first: if the file changes in between, the next check sees it.
      stamp = await fileStamp(filePath);
      text = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      return error.code === 'ENOENT'
        ? { missing: true }
        : { problem: error.message, unreadable: error };
    }
    try {
      const tokens = JSON.parse(text);
      if (isSession(tokens)) return { tokens, stamp };
      problem = 'no tokens in the file';
    } catch {
      // The parser's message quotes the content.
      problem = 'not valid JSON';
    }
  }
  return { problem };
}

/**
 * Release a lock. What it protected is done by now, so a failure must not undo
 * that; a lock that stays behind is taken over once it is stale.
 */
function removeLock(lockPath) {
  try {
    fs.rmSync(lockPath, { force: true });
  } catch (error) {
    log.debug('Could not remove a lock file:', error.code);
  }
}

/** Remove a lock left behind by a crash. */
function removeStaleLock(lockPath) {
  try {
    // Either way: a lock from the future means the clock was set back.
    const age = Math.abs(Date.now() - fs.statSync(lockPath).mtimeMs);
    if (age > LOCK_STALE_MS) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // Already gone.
  }
}

/** @returns {Promise<boolean>} Whether the lock was taken */
async function takeLock(lockPath) {
  const giveUpAt = Date.now() + LOCK_GIVE_UP_MS;
  while (Date.now() < giveUpAt) {
    try {
      fs.closeSync(fs.openSync(lockPath, 'wx', 0o600));
      return true;
    } catch (error) {
      // No file can be created here (e.g. a read-only directory).
      if (error.code !== 'EEXIST') return false;
    }
    removeStaleLock(lockPath);
    await sleep(LOCK_POLL_MS);
  }
  return false;
}

/**
 * Run `fn` while no other process saves the token file, or another file they
 * share (`auth/pending-code.js`). Never hold it across a network request.
 * @template T
 * @param {string} filePath - The shared file
 * @param {() => T|Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withTokenFileLock(filePath, fn) {
  const lockPath = `${filePath}.lock`;
  const locked = await takeLock(lockPath);
  try {
    return await fn();
  } finally {
    if (locked) removeLock(lockPath);
  }
}

const writeTokens = (filePath, tokens) =>
  writePrivateFile(filePath, JSON.stringify(tokens, null, 2));

/**
 * A fallback continues an earlier sign-in but can still finish over a
 * session started before the fallback code itself was issued (#427, #550).
 * @param {string} filePath
 * @param {object} tokens
 * @param {object} [pending] - The poll, marked with replacedMethod on overlap
 * @returns {Promise<object|null>} The session kept instead, or null if saved
 */
function saveSignIn(filePath, tokens, pending) {
  return withTokenFileLock(filePath, async () => {
    if (pending) {
      const file = await readTokenFile(filePath);
      const current = file.tokens;
      const now = Date.now();
      // A corrected clock can put either saved time in the future (#550).
      const after = (time, since) =>
        Number.isFinite(time) && time <= now && time > since;
      pending.replacedMethod = undefined;
      if (current && current.sign_in_id !== tokens.sign_in_id) {
        if (
          after(current.sign_in_started_at, pending.issuedAt) ||
          (pending.droppedAt !== undefined &&
            after(current.sign_in_completed_at, pending.droppedAt))
        ) {
          return file;
        }
        // Another process may have dropped the code. Report the overlap.
        if (after(current.sign_in_completed_at, pending.issuedAt)) {
          pending.replacedMethod =
            current.auth_method === 'device-code' ? 'device-code' : 'browser';
        }
      }
    }
    if (Number.isFinite(tokens.sign_in_started_at)) {
      tokens.sign_in_completed_at = Date.now();
    }
    writeTokens(filePath, tokens);
    return null;
  });
}

/**
 * Save a refreshed session, but only over one it replaces.
 * A file that was read and holds no session (damaged) is replaced; one that
 * can't be read is left alone.
 * @param {string} filePath
 * @param {object[]} replaces - Sessions it may overwrite: the one it was
 *   refreshed from, and the one the file held then if that is older
 * @param {object} refreshed
 * @returns {Promise<object|null>} null when saved, else what the file holds
 *   instead (see readTokenFile): a newer session, or `missing` (signed out)
 * @throws {Error} When the file can't be read or written, or keeps changing
 */
function saveRefresh(filePath, replaces, refreshed) {
  return withTokenFileLock(filePath, async () => {
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      const before = versionNow(filePath);
      const file = await readTokenFile(filePath);
      if (file.missing || isOtherSession(file.tokens, replaces)) return file;
      if (file.unreadable) throw file.unreadable;
      // Where no lock can be made, someone may have saved since: read again.
      if (versionNow(filePath) === before) {
        writeTokens(filePath, refreshed);
        return null;
      }
    }
    throw new Error('The token file kept changing during the save.');
  });
}

module.exports = {
  TOKEN_FILE_UNREADABLE,
  unreadableSignIn,
  fileStamp,
  isSameSession,
  isOtherSession,
  readTokenFile,
  withTokenFileLock,
  saveSignIn,
  saveRefresh,
};
