/**
 * Creates whose outcome isn't known yet (#483).
 *
 * Graph treats event POSTs that share a `transactionId` as one event. When a
 * create times out or hits a server error, the meeting may be booked already,
 * so an identical create soon after must send the same ID. One that succeeded
 * or was refused must not: a second identical event can be deliberate.
 *
 * In memory only, for a few minutes and a limited number of events, and keyed
 * by a hash, so no subject, address or body text is kept.
 */
const { createHash, randomUUID } = require('crypto');

/** How long an ID is reused, from the last attempt with that ID. */
const REUSE_MINUTES = 5;

/** Most creates remembered; the oldest is forgotten first. */
const MAX_PENDING = 50;

/**
 * @typedef {object} PendingCreate
 * @property {string} transactionId
 * @property {number} expiresAt - Epoch ms
 * @property {number} running - Attempts still waiting for an answer
 * @property {boolean} uncertain - An attempt ended without a clear outcome
 * @property {boolean} exists - A caller was told the event exists
 */

/** @type {Map<string, PendingCreate>} Request hash → create, oldest first */
const pending = new Map();

function remember(key, entry) {
  entry.expiresAt = Date.now() + REUSE_MINUTES * 60 * 1000;
  pending.delete(key);
  pending.set(key, entry);
  if (pending.size > MAX_PENDING) {
    pending.delete(pending.keys().next().value);
  }
}

/** @returns {string} The key for a request body */
function hashOf(body) {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

/** The create remembered under `key`, unless its time is up. */
function live(key) {
  const entry = pending.get(key);
  return entry && entry.expiresAt > Date.now() ? entry : null;
}

/**
 * Whether an earlier identical create may have gone through.
 * @param {object} body - The whole request body, without a transactionId
 * @returns {boolean}
 */
function mayHaveBeenCreated(body) {
  return live(hashOf(body)) !== null;
}

/**
 * Start a create: call right before the POST, then `finish` with its outcome.
 * An attempt still running counts as unknown, because the AI client can give
 * up and call again before the server's own timeout.
 * @param {object} body - The whole request body, without a transactionId
 * @returns {{transactionId: string, repeat: boolean, finish: (outcome: 'exists'|'unknown'|'refused') => void}}
 *   `repeat`: an earlier identical create may have gone through. Finish with
 *   `exists` only if the caller will be told.
 */
function beginCreate(body) {
  const key = hashOf(body);
  const known = live(key);
  const entry = known || {
    transactionId: randomUUID(),
    running: 0,
    uncertain: false,
    exists: false,
  };
  entry.running++;
  remember(key, entry);

  const finish = (outcome) => {
    entry.running--;
    const current = pending.get(key);
    if (outcome === 'unknown') {
      entry.uncertain = true;
      // Not once a caller was told the event exists (another is then
      // deliberate), and never over a newer create.
      if (!entry.exists && (!current || current === entry)) {
        remember(key, entry);
      }
      return;
    }
    if (outcome === 'exists') entry.exists = true;
    // A refusal says nothing about the other attempts with this ID.
    const settled = entry.exists || (!entry.uncertain && entry.running === 0);
    if (settled && current === entry) pending.delete(key);
  };
  return {
    transactionId: entry.transactionId,
    repeat: known !== null,
    finish,
  };
}

module.exports = {
  beginCreate,
  mayHaveBeenCreated,
  REUSE_MINUTES,
  MAX_PENDING,
};
