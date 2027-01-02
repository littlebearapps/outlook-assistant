/**
 * Reads the messages of an export from Graph a few at a time and saves them in
 * order, ending early when Graph stops answering (#264, #448). Shared by the
 * conversation and batch exports.
 */
const { currentCall, runCancellable } = require('../utils/cancellation');
const {
  failureDetails,
  localRefusal,
  isOwnError,
  ownError,
  usableId,
  isCancelled,
} = require('../utils/graph-failure');
const { OutputPathError } = require('../utils/safe-write');

/**
 * What one message's failure says about the messages after it:
 * - `stop`: a 401 or a 429, because every later request would fail the same
 *   way, and the client has already waited and retried a throttled one; or
 *   the client has cancelled the call, when nothing more is sent (#506);
 * - `outage`: any other kind that isn't about one message (a 403, an outage,
 *   a timeout, a full disk). Two of these in a row end a run;
 * - null, nothing: another 4xx, such as the 404 of a deleted message, or a
 *   refusal of our own about one file, such as one Graph sent no content for.
 *   A refused output folder does count.
 * @param {unknown} error - The failure, or null when the message worked
 * @returns {'stop'|'outage'|null}
 */
function failureSign(error) {
  if (!error) return null;
  if (isCancelled(error)) return 'stop';
  const { status } = failureDetails(error);
  if (status === 401 || status === 429) return 'stop';
  const aboutOneMessage =
    Boolean(localRefusal(error)) ||
    (isOwnError(error) && !(error instanceof OutputPathError)) ||
    (status >= 400 && status < 500 && status !== 403 && status !== 408);
  return aboutOneMessage ? null : 'outage';
}

/**
 * Decides when a run of per-message requests should end early (#448). The
 * returned function takes each message's failure in turn, or null when it
 * worked, and says whether to stop: see `failureSign`.
 * @returns {(error: unknown) => boolean}
 */
function createStopRule() {
  let inARow = 0;
  return (error) => {
    const sign = failureSign(error);
    inARow = sign === 'outage' ? inARow + 1 : 0;
    return sign === 'stop' || inARow >= 2;
  };
}

/**
 * Most messages of one export being read or waiting to be saved. The Graph
 * client sends this many requests at once, for all tool calls together: more
 * would only queue in front of other calls. It also bounds the memory, as
 * messages that arrive before an earlier, slower one are kept until then.
 */
const MAX_AT_ONCE = 4;

/**
 * Read messages a few at a time, to be taken in order. No more are started
 * once a failure is known that the stop rule will end the run at, even if
 * that message's turn hasn't come.
 * @template T
 * @param {Array<object>} messages
 * @param {(msg: object) => Promise<T>} read
 * @returns {{next: () => Promise<T>, close: () => void}} `next` gives what
 *   `read` gave for the next message, or throws its failure; don't call it
 *   again once the stop rule has ended the run. `close` cuts off reads still
 *   running.
 */
function readInOrder(messages, read) {
  const outcomes = new Map(); // By index: a promise of {value} or {error}
  const signs = [];
  const controller = new AbortController();
  const abort = () => controller.abort();
  const call = currentCall();
  const forgetCall = call?.onCancel(abort);
  if (call?.cancelled) abort();
  let started = 0;
  let taken = 0;
  let ending = false;

  const noteFailure = (index, error) => {
    const sign = failureSign(error);
    signs[index] = sign;
    ending ||=
      sign === 'stop' ||
      (sign === 'outage' &&
        [signs[index - 1], signs[index + 1]].includes('outage'));
  };
  // Never rejects: a failure may come long before its turn, or be dropped.
  const start = (index) =>
    // A call of its own, so that `close` can end it and nothing else.
    runCancellable(controller.signal, () => read(messages[index])).then(
      (value) => ({ value }),
      (error) => {
        noteFailure(index, error);
        return { error };
      }
    );

  return {
    async next() {
      const end = Math.min(taken + MAX_AT_ONCE, messages.length);
      for (; started < end && !ending; started++) {
        outcomes.set(started, start(started));
      }
      const { value, error } = await outcomes.get(taken);
      outcomes.delete(taken++);
      if (error) throw error;
      return value;
    },
    close() {
      forgetCall?.();
      abort();
    },
  };
}

/**
 * Read each message and give the result to `save`, in order. By default a
 * failure at either step is recorded and the rest go on until the stop rule
 * ends the run.
 * @template T
 * @param {Array<{id: string}>} messages - In the order exported
 * @param {(msg: object) => Promise<T>} read - Must not write anything: what
 *   it gives may be dropped
 * @param {(value: T, msg: object, number: number) => void} save
 * @param {object} [options]
 * @param {boolean} [options.singleFile] - A failed write or cancellation
 *   invalidates the whole archive (#560)
 * @returns {Promise<{failed: Array<{number: number, emailId: string,
 *   cause: unknown}>, notTried: string[], stopped: boolean}>} `number` counts
 *   from 1; `stopped` says the stop rule ended the run, `notTried` holds the
 *   IDs of the messages after that point (none when it was the last one).
 *   Up to three of those may have been on their way; they are dropped, so
 *   the result is what a one-by-one export would give
 */
async function exportInOrder(
  messages,
  read,
  save,
  { singleFile = false } = {}
) {
  const failed = [];
  const shouldStop = createStopRule();
  // An empty ID would request the whole collection.
  const reads = readInOrder(messages, (message) => {
    if (!usableId(message)) {
      throw ownError('Microsoft Graph returned no usable message ID.', {
        nextStep: 'Retry the search or check the message in Outlook.',
      });
    }
    return read(message);
  });
  let tried = 0;
  let stopped = false;

  try {
    while (tried < messages.length && !stopped) {
      const msg = messages[tried++];
      let writing = false;
      try {
        const value = await reads.next();
        writing = true;
        save(value, msg, tried);
        stopped = shouldStop(null);
      } catch (cause) {
        if (singleFile && (writing || isCancelled(cause))) throw cause;
        failed.push({ number: tried, emailId: msg.id, cause });
        stopped = shouldStop(cause);
      }
    }
  } finally {
    reads.close();
  }
  const notTried = messages.slice(tried).map((m) => m.id);
  return { failed, notTried, stopped };
}

module.exports = { createStopRule, exportInOrder };
