/**
 * The pending device-code sign-in, between `authenticate` and
 * `device-code-complete` (#427). A process finishes the code it was issued
 * itself. The latest one is also in a file shared by every server process, for
 * a process that has none of its own, such as after a restart.
 *
 * Polling can go on for as long as the code lives, so a sign-in may end long
 * after a newer code was issued, here or in another process. Whoever ends one
 * therefore names its own code, and only that one is cleared or replaced.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const {
  readTokenFile,
  unreadableSignIn,
  withTokenFileLock,
} = require('./token-file');
const { getHomeDir } = require('../utils/home-dir');
const { log } = require('../utils/logger');
const { writePrivateFile } = require('../utils/private-file');
const { stateFileName } = require('../utils/test-mode');

const PENDING_PATH = path.join(getHomeDir(), stateFileName('pending-auth'));

/** Microsoft's usual lifetime, for a file that doesn't record it. */
const DEFAULT_LIFETIME_SECONDS = 900;

/** The code this process was issued last, until its sign-in ends. */
let own = null;
/** The same code, remembered after its sign-in has ended. */
let lastIssued = null;
// Each completion can outlive a force request, even after a restart when
// the code came from the file and isn't in `own` (#550).
const polling = new Set();

const withLock = (fn) => withTokenFileLock(PENDING_PATH, fn);

const isSameCode = (a, b) => Boolean(a && b) && a.deviceCode === b.deviceCode;

const issuedAt = (code) =>
  code.expiresAt - (code.expiresIn || DEFAULT_LIFETIME_SECONDS) * 1000;

const isExpired = (code) => Date.now() > code.expiresAt;

/** @returns {{code?: object, missing?: true}} neither when it is unusable */
function readFile() {
  try {
    const code = JSON.parse(fs.readFileSync(PENDING_PATH, 'utf8'));
    if (typeof code?.deviceCode === 'string' && code.expiresAt > 0) {
      return { code };
    }
    log.debug('[AUTH] The pending sign-in file holds no device code');
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true };
    // The parser's message quotes the content.
    const reason = error.code || error.name;
    log.debug(`[AUTH] Failed to load device code state: ${reason}`);
  }
  return {};
}

function deleteFile() {
  try {
    fs.rmSync(PENDING_PATH, { force: true });
  } catch (error) {
    log.debug(`[AUTH] Failed to clean up device code state: ${error.message}`);
  }
}

/**
 * Saved with the tokens as `sign_in_id`, and kept when they are refreshed, so
 * that every process can tell which code the session came from.
 * @param {object} code
 * @returns {string} One-way: the device code can't be read from it
 */
function signInId(code) {
  return crypto
    .createHash('sha256')
    .update(code.deviceCode)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Whether the saved session came from `code`, here or in another process. A
 * device code works once, so it is then finished with.
 * @param {object} code
 * @param {boolean} [checkRead] - Report a file error for a finished code
 * @returns {Promise<boolean>}
 */
async function hasSignedIn(code, checkRead = false) {
  const { tokens, unreadable } = await readTokenFile(
    config.AUTH_CONFIG.tokenStorePath
  );
  // Only a finished code needs proof. A fresh forced sign-in can replace
  // an unreadable file (#547).
  if (checkRead && unreadable) throw unreadableSignIn(unreadable.code);
  return tokens?.sign_in_id === signInId(code);
}

/** What Microsoft may answer for a code that has been used. */
const USED_CODE_ERRORS = new Set([
  'invalid_grant',
  'expired_token',
  'bad_verification_code',
]);
/** For the other call to save the tokens it was given. */
const SAVE_WAIT_MS = 500;

/**
 * After polling `code` failed: whether another call polling it signed in
 * (#490). Only a session that came from this very code counts, and
 * `getPendingCode` found none before the poll, so a real refusal stays one.
 * @param {object} code
 * @param {Error} error - What ended the poll
 * @returns {Promise<boolean>}
 */
async function hasSignedInElsewhere(code, error) {
  if (await hasSignedIn(code)) return true;
  if (!USED_CODE_ERRORS.has(error.oauth?.error || error.code)) return false;
  await new Promise((resolve) => {
    setTimeout(resolve, SAVE_WAIT_MS);
  });
  return hasSignedIn(code);
}

/**
 * The code to finish signing in with: this process's own, or else the file's.
 * Report expiry for our own code and for a saved ID change after restart (#548).
 * @returns {Promise<object|null>}
 */
async function getPendingCode() {
  for (const code of [own, readFile().code]) {
    if (!code) continue;
    const isOver =
      isExpired(code) && code !== own && code.previousClientId === undefined;
    if (!isOver) {
      const poll = { ...code, issuedAt: issuedAt(code), droppedAt: undefined };
      polling.add(poll);
      if (!(await hasSignedIn(code))) return poll;
      polling.delete(poll);
    }
    log.debug('[AUTH] The device code has expired or was used, cleaning up');
    await clearPendingCode(code);
  }
  return null;
}

/**
 * Whether the saved session came from the code this process was issued last,
 * whichever call finished it (#490).
 * @returns {Promise<boolean>}
 */
function hasFinishedSignIn() {
  return lastIssued ? hasSignedIn(lastIssued, true) : Promise.resolve(false);
}

/** Whether `code` is still the one this process would finish. */
const isPending = (code) => isSameCode(own || readFile().code, code);

/** Whether a later code than `code` is waiting for the user. */
function hasNewerCode(code) {
  return [own, readFile().code].some(
    (other) => other && !isExpired(other) && issuedAt(other) > issuedAt(code)
  );
}

/**
 * Keep a code this process was issued, in memory and in the file.
 * @param {object} code
 * @param {object} [replaces] - The code it is a fallback for: kept only while
 *   that one is pending, and not written over another process's code
 * @returns {Promise<'saved'|'memory'|'replaced'>} Only a saved code survives a restart (#548).
 */
function savePendingCode(code, replaces) {
  return withLock(() => {
    if (replaces) polling.delete(replaces);
    if (replaces && !isPending(replaces)) return 'replaced';
    own = code;
    lastIssued = code;
    const inFile = readFile().code;
    if (replaces && inFile && !isSameCode(inFile, replaces)) return 'memory';
    try {
      writePrivateFile(PENDING_PATH, JSON.stringify(code));
      return 'saved';
    } catch (error) {
      log.debug(`[AUTH] Failed to save device code state: ${error.message}`);
      return 'memory';
    }
  });
}

/**
 * Forget `code`, now that its sign-in has ended. Any other code stays.
 * @param {object} code
 */
async function clearPendingCode(code) {
  polling.delete(code);
  if (isSameCode(own, code)) own = null;
  await withLock(() => {
    if (isSameCode(readFile().code, code)) deleteFile();
  });
}

/** Forget whichever code is pending: the user is starting over. */
async function dropPendingCode() {
  await withLock(() => {
    const inFile = readFile().code;
    const now = Date.now();
    for (const poll of polling) {
      if (isSameCode(poll, own) || isSameCode(poll, inFile)) {
        poll.droppedAt ??= now;
      }
    }
    own = null;
    lastIssued = null;
    deleteFile();
  });
}

module.exports = {
  signInId,
  getPendingCode,
  hasSignedInElsewhere,
  hasFinishedSignIn,
  isPending,
  hasNewerCode,
  savePendingCode,
  clearPendingCode,
  dropPendingCode,
};
