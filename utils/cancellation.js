/**
 * Cancelled tool calls (#506).
 *
 * The dispatcher runs every tool call through `runCancellable`; the Graph
 * client and the file writer ask `currentCall()` whether to go on. So once a
 * call is cancelled no further request or file starts, whichever handler made
 * it and however it treats errors: a loop that carries on after a failed item
 * finds every later item refused too.
 *
 * The call travels in an AsyncLocalStorage, so it is never another call's.
 * Work shared between calls (the token refresh) doesn't look at it, so one
 * call's cancel can't break it for the rest.
 */
const { AsyncLocalStorage } = require('async_hooks');
const { cancelledError } = require('./graph-failure');

/** One tool call: whether it was cancelled, and what to stop when it is. */
class Call {
  cancelled = false;
  /** Drafts this call had Graph generate: what it may still delete. */
  generatedDrafts = new Set();
  #stops = new Set();

  cancel() {
    this.cancelled = true;
    for (const stop of [...this.#stops]) stop();
    this.#stops.clear();
  }

  /**
   * Run `stop` if the call is cancelled from now on.
   * @param {() => void} stop
   * @returns {() => void} Forget it: call this once there is nothing to stop
   */
  onCancel(stop) {
    this.#stops.add(stop);
    return () => this.#stops.delete(stop);
  }
}

const calls = new AsyncLocalStorage();

/**
 * Run a tool call that ends early when `signal` is aborted. One listener per
 * call, however many requests it makes, removed when the call ends.
 * @param {AbortSignal|undefined} signal
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 * @template T
 */
async function runCancellable(signal, run) {
  const call = new Call();
  const cancel = () => call.cancel();
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await calls.run(call, run);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

/** The tool call this code runs in, if any. */
const currentCall = () => calls.getStore();

/**
 * @param {Call|undefined} call - undefined: nothing to stop for
 * @throws When the call was cancelled
 */
function throwIfCancelled(call) {
  if (call?.cancelled) throw cancelledError();
}

module.exports = { runCancellable, currentCall, throwIfCancelled };
