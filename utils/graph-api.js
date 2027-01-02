/**
 * Microsoft Graph API helper functions
 */
const https = require('https');
const config = require('../config');
const mockData = require('./mock-data');
const { noteGraphStatus } = require('../auth/graph-refusal');
const { idSegment } = require('./graph-path');
const { log, graphPathShape } = require('./logger');
const { refuseNetworkInTestMode } = require('./test-mode');
const { currentCall, throwIfCancelled } = require('./cancellation');
const { clipText } = require('./clip-text');
const {
  cancelledError,
  isCancelled,
  isOwnError,
  nothingWritten,
  ownError,
  usableId,
} = require('./graph-failure');

/** A Graph error code as `failureDetails` also accepts it from a message. */
const GRAPH_CODE_RE = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Guard for caller-supplied full URLs (nextLink/deltaLink continuations).
 * The bearer token is attached to every request, so only the configured
 * Graph host over HTTPS on the default port is allowed (GHSA-mqfm-wfjq-jxq2).
 * @param {string} url - Full URL about to be requested
 * @throws {Error} If the URL is malformed or not the Graph host
 */
function assertGraphUrl(url) {
  const allowed = new URL(config.GRAPH_API_ENDPOINT);
  let target;
  try {
    target = new URL(url);
  } catch {
    target = null;
  }

  const ok =
    target &&
    target.protocol === 'https:' &&
    target.hostname === allowed.hostname &&
    target.port === '' &&
    target.username === '' &&
    target.password === '';

  if (!ok) {
    throw new Error(
      'Refusing to call non-Graph URL: continuation links must be https://' +
        `${allowed.hostname}/ (check the deltaToken or nextLink value)`
    );
  }
}

/**
 * Thrown before the request; `graph-failure.js` recognises the prefix and
 * gives this next step.
 */
function unsafePathError() {
  return Object.assign(
    new Error(
      'Invalid resource path: IDs must not contain "." or ".." path segments'
    ),
    {
      nextStep:
        'Pass the ID exactly as the matching list or search tool returned it. The server refused this one itself, because no Outlook ID has a "." or ".." segment.',
    }
  );
}

/** Percent-escapes that matter to a URL parser are all ASCII. */
const ASCII_ESCAPE = /%([0-7][0-9a-f])/gi;
const MAX_DECODE_PASSES = 10;

/**
 * Undo percent-escapes however deeply they are nested.
 * @param {string} text
 * @returns {string|null} - null when it is nested too deeply to tell
 */
function decodeFully(text) {
  for (let pass = 0; pass <= MAX_DECODE_PASSES; pass++) {
    const decoded = text.replace(ASCII_ESCAPE, (_match, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    );
    if (decoded === text) return text;
    text = decoded;
  }
  return null;
}

/**
 * Could this path segment act as `.` or `..`, or hold one, once every layer
 * that reads it has had its turn? Percent-escapes are undone however deeply
 * they are nested, tabs, newlines and other control characters are dropped
 * (URL parsers strip them), and an encoded slash, backslash, `?` or `#` is
 * taken as the separator it stands for.
 * @param {string} segment
 * @returns {boolean} - True also when it is nested too deeply to tell
 */
function hidesDotSegment(segment) {
  const text = decodeFully(segment);
  if (text === null) return true;
  return text
    .replace(/\p{Cc}/gu, '')
    .split(/[/\\?#]/)
    .some((part) => /^\s*\.{1,2}\s*$/.test(part));
}

/**
 * Reject Graph resource paths containing dot segments. Caller-supplied IDs
 * (message, folder, attachment, delta tokens) are interpolated into these
 * paths, and URL normalisation would otherwise let `..` walk the request to a
 * different Graph resource (another mailbox, another API version) than the
 * tool intended. Legitimate Graph IDs never contain a `.`/`..` segment.
 *
 * The whole string is judged, because the whole string is sent as the path:
 * a `?` or `#` in it is part of an ID, never the start of a query.
 * @param {string} resourcePath - Relative path, without a query string
 * @throws {Error} If any segment is `.` or `..`, literally or in disguise
 */
function assertSafeResourcePath(resourcePath) {
  if (String(resourcePath).split('/').some(hidesDotSegment)) {
    throw unsafePathError();
  }
}

/**
 * The absolute URL for a path that is already encoded. The last check before
 * a request is built: the URL parser that will send it must read back exactly
 * this path, on the Graph host, or nothing is sent.
 * @param {string} encodedPath - Relative path, percent-encoded
 * @param {string} [queryString] - Encoded query string, without the `?`
 * @returns {string}
 * @throws {Error} If the parser would send a different path
 */
function graphUrlFor(encodedPath, queryString = '') {
  const built = `${config.GRAPH_API_ENDPOINT}${encodedPath}`;
  const base = new URL(config.GRAPH_API_ENDPOINT);
  const sent = new URL(built);
  if (
    sent.origin !== base.origin ||
    sent.pathname !== `${base.pathname}${encodedPath}` ||
    sent.search !== '' ||
    sent.hash !== ''
  ) {
    throw unsafePathError();
  }
  return queryString ? `${built}?${queryString}` : built;
}

/** Percent-encode each segment of a relative path. */
function encodePath(path) {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/** Does a segment hold a slash or backslash, however deeply it is encoded? */
function hidesSlash(segment) {
  const text = decodeFully(segment);
  return text === null || /[/\\]/.test(text);
}

/** Shown as it is by `graphFailureError`, with this next step. */
const SLASH_REFUSAL =
  'Invalid resource path: an ID must not contain a slash or backslash, plain or percent-encoded, so the request was not sent';
const SLASH_NEXT_STEP =
  "Pass the ID exactly as the matching list or search returned it. A folder path such as `Projects/Archive` goes in the folder name parameter, not the ID one. If the listed ID itself has a slash in it, this server can't use it: make the change in Outlook.";

/**
 * Refuse a path with a slash or backslash inside one of its segments. Graph
 * reads an encoded slash as a separator, so no encoding keeps an ID with one
 * in a single segment; `idSegment` marks it as `%2F` for this check to find.
 * Not for continuation links, which Graph wrote itself.
 * @param {string} path - Relative path, without a query string
 * @throws {Error} With a `nextStep`, if a segment holds a slash
 */
function assertNoSlashInSegments(path) {
  if (String(path).split('/').some(hidesSlash)) {
    throw Object.assign(new Error(SLASH_REFUSAL), {
      nextStep: SLASH_NEXT_STEP,
    });
  }
}

/**
 * Build the request URL for a Graph resource path (or validate a full
 * continuation URL). Pure: never mutates `queryParams`, so retries and
 * callers that reuse the object always see the original `$filter`.
 * Host, dot-segment and slash guards run here, once, before any attempt.
 * @param {string} path - Relative resource path without a query string (use
 *   `queryParams`), with every ID put in through `idSegment`, or a full
 *   nextLink/deltaLink URL
 * @param {object} [queryParams] - Query parameters (`$filter` gets OData-safe encoding)
 * @returns {string} Absolute URL
 * @throws {Error} If the full URL is not Graph, the path has dot segments, or
 *   an ID in it has a slash
 */
function buildGraphUrl(path, queryParams = {}) {
  if (path.startsWith('http://') || path.startsWith('https://')) {
    // Path is already a full URL (from pagination nextLink / deltaLink), so
    // here a `?` does start the query.
    assertGraphUrl(path);
    assertSafeResourcePath(
      path.replace(/^https?:\/\/[^/\\?#]*/, '').split(/[?#]/)[0]
    );
    return path;
  }

  assertSafeResourcePath(path);
  assertNoSlashInSegments(path);

  // $filter is encoded separately to ensure proper OData URI encoding
  const { $filter: filter, ...rest } = queryParams || {};
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(rest)) {
    params.append(key, value);
  }
  let queryString = params.toString();
  if (filter) {
    const encodedFilter = `$filter=${encodeURIComponent(filter)}`;
    queryString = queryString
      ? `${queryString}&${encodedFilter}`
      : encodedFilter;
  }

  return graphUrlFor(encodePath(path), queryString);
}

// --- Concurrency gate -------------------------------------------------------
// Graph throttles per app+mailbox; bulk tools fan out many calls at once.
// At most MAX_CONCURRENT_REQUESTS sends are in flight; the rest queue FIFO.
const MAX_CONCURRENT_REQUESTS = 4;
let inFlightRequests = 0;
const slotWaiters = [];

/**
 * @param {object} [call] - The tool call to leave the queue with
 * @returns {Promise<void>} Rejects if the call is cancelled first
 */
function acquireSlot(call) {
  if (call?.cancelled) return Promise.reject(cancelledError());
  if (inFlightRequests < MAX_CONCURRENT_REQUESTS) {
    inFlightRequests += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = () => {
      forget?.();
      resolve();
    };
    const forget = call?.onCancel(() => {
      slotWaiters.splice(slotWaiters.indexOf(waiter), 1);
      reject(cancelledError());
    });
    slotWaiters.push(waiter);
  });
}

function releaseSlot() {
  const next = slotWaiters.shift();
  if (next) {
    next(); // hand the slot straight to the next waiter
  } else {
    inFlightRequests -= 1;
  }
}

// --- Slow responses ---------------------------------------------------------
// The socket's idle timeout never ends a response that trickles, so four of
// them could hold every slot for good (#506). A flat deadline would end large
// downloads on slow connections instead, so what counts is the speed: each
// byte buys time at MIN_BYTES_PER_SECOND.
//
// 4 KB/s (32 kbit/s) lets four downloads share a 128 kbit/s line, far below
// any connection mail is usable on, and is far above a trickle.
const MIN_BYTES_PER_SECOND = 4 * 1024;
// A request starts with this many idle timeouts (2 minutes by default) and
// never has more than that in hand: enough for an answer that begins just
// inside the idle timeout, and a fast start doesn't pay for a trickle after it.
const SLOW_ROOM_FACTOR = 2;
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * End a request whose response comes in too slowly.
 * @param {{timeoutMs: number, uploadBytes: number, onTooSlow: () => void}} options
 *   uploadBytes: the request body's size, which buys time up front because
 *   nothing comes back while it is being sent
 * @returns {{received: (bytes: number) => void, stop: () => void}}
 */
function limitSlowResponse({ timeoutMs, uploadBytes, onTooSlow }) {
  const room = timeoutMs * SLOW_ROOM_FACTOR;
  const worth = (bytes) => (bytes / MIN_BYTES_PER_SECOND) * 1000;
  let deadline = performance.now() + room + worth(uploadBytes);
  let timer;
  const wait = () => {
    const left = deadline - performance.now();
    if (left <= 0) onTooSlow();
    else timer = setTimeout(wait, Math.min(Math.ceil(left), MAX_TIMER_MS));
  };
  wait();
  return {
    received(bytes) {
      const before = deadline;
      deadline = Math.min(deadline + worth(bytes), performance.now() + room);
      // The upload is over once an answer comes, so its time isn't kept, and
      // the timer set for it is too late.
      if (deadline < before) {
        clearTimeout(timer);
        wait();
      }
    },
    stop: () => clearTimeout(timer),
  };
}

/**
 * Track whether any of a request may have reached the server: nothing leaves
 * before its connection is made.
 * @param {import('http').ClientRequest} req
 * @returns {() => boolean}
 */
function sentTracker(req) {
  let sent = false;
  const markSent = () => {
    sent = true;
  };
  req.on('socket', (socket) => {
    if (!socket?.connecting) markSent();
    else socket.once(socket.encrypted ? 'secureConnect' : 'connect', markSent);
  });
  return () => sent;
}

/**
 * Perform a single HTTPS request (no retries). The body is kept as the bytes
 * received; `text` reads them as UTF-8, which JSON and error bodies are.
 * @param {object} options
 * @param {string} options.url
 * @param {string} options.method
 * @param {object} options.headers
 * @param {string|null} [options.body] - Serialised request body
 * @param {number} options.timeoutMs - Socket idle timeout; also sets how long
 *   a slow response may take (see `limitSlowResponse`)
 * @param {object} [options.call] - Cancelling this tool call ends a GET, or a
 *   write whose connection isn't made yet. A write that may have been sent
 *   runs on: it can't be recalled, and its answer says what happened.
 * @returns {Promise<{status: number, headers: object, bytes: Buffer, text: string}>}
 * @throws {Error} Network errors (with `.code`); timeouts have code `ETIMEDOUT`
 */
function sendOnce({ url, method, headers, body = null, timeoutMs, call }) {
  refuseNetworkInTestMode();
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (outcome, value) => {
      if (settled) return;
      settled = true;
      slowLimit.stop();
      forgetCall?.();
      outcome(value);
    };
    const fail = (error) => settle(reject, error);
    // `fail` comes first, so the socket error that `destroy` causes is ignored.
    const end = (error) => {
      fail(error);
      if (typeof req.destroy === 'function') req.destroy(error);
    };
    const timedOut = (message) =>
      end(Object.assign(new Error(message), { code: 'ETIMEDOUT' }));

    const req = https.request(
      url,
      { method, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => {
          const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          chunks.push(data);
          slowLimit.received(data.length);
        });
        res.on('error', fail);
        res.on('end', () => {
          if (settled) return;
          const bytes = Buffer.concat(chunks);
          settle(resolve, {
            status: res.statusCode,
            headers: res.headers || {},
            bytes,
            get text() {
              return bytes.toString('utf8');
            },
          });
        });
      }
    );

    const slowLimit = limitSlowResponse({
      timeoutMs,
      uploadBytes: body ? Buffer.byteLength(body) : 0,
      onTooSlow: () =>
        timedOut('Request timed out: the response came in too slowly'),
    });
    const maySent = sentTracker(req);
    const forgetCall = call?.onCancel(() => {
      if (method === 'GET' || !maySent()) end(cancelledError());
    });

    req.on('timeout', () =>
      timedOut(`Request timed out after ${timeoutMs} ms`)
    );
    req.on('error', fail);

    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

const RETRYABLE_STATUSES = new Set([429, 503, 504]);
const RETRY_STATUS_METHODS = new Set(['GET', 'PUT', 'DELETE', 'PATCH']);
const RETRYABLE_NETWORK_CODES = new Set(['ETIMEDOUT', 'ECONNRESET']);
const MAX_RETRIES = 3;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 30000;
const MAX_RETRY_AFTER_SECONDS = 60;
// Least wait after any Retry-After: zero, a past date or a fraction of a second
// must not send the retries within milliseconds (review, #421).
const RETRY_AFTER_FLOOR_MS = 1000;
// POST (sendMail, /send, …) must finish well inside an MCP client's ~60 s
// request timeout: if the client gives up while we sleep and the send later
// succeeds, the model may send again. So a POST only waits out a short 429.
const POST_MAX_RETRY_DELAY_MS = 10000;
const POST_MAX_TOTAL_SLEEP_MS = 20000;

/**
 * Can this response be retried for this method? POST (sendMail, /send,
 * createReply, move, $batch) is retried only on 429 — the request was
 * refused, so it cannot have taken effect. 503/504 may have been applied.
 */
function isRetryableStatus(method, status) {
  if (!RETRYABLE_STATUSES.has(status)) return false;
  return status === 429 || RETRY_STATUS_METHODS.has(method);
}

/**
 * Retry-After in seconds (RFC 7231: delay-seconds or an HTTP date), or null
 * when absent or unreadable (P10). A date becomes the seconds until then,
 * rounded up; a negative number or a past date is 0. Decimals are kept for
 * the sleep; the error carries whole seconds.
 */
function parseRetryAfterSeconds(headers) {
  const raw = headers['retry-after'];
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (text === '') return null;
  const seconds = Number(text);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  // Only a date-like value (it has letters), so a stray number form like
  // "1e" is unreadable rather than a year.
  if (!/[a-z]/i.test(text)) return null;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

/** Exponential backoff with full jitter for retry number `retry` (0-based). */
function backoffDelayMs(retry) {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** retry);
  return Math.floor(Math.random() * ceiling);
}

/** Wait, unless the tool call is cancelled first: then reject. */
function sleep(ms, call) {
  if (call?.cancelled) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      forget?.();
      resolve();
    }, ms);
    const forget = call?.onCancel(() => {
      clearTimeout(timer);
      reject(cancelledError());
    });
  });
}

// Keep the write's turn while its checks run. Queuing again can starve
// every send, and taking another slot for a GET can deadlock all four (#572).
async function sendInSlot(request, freshUntil, retrying) {
  const borrowed =
    request.inWriteSlot && request.method === 'GET' && request.retry === false;
  if (!borrowed) await acquireSlot(request.call);
  try {
    // The slot may have come in the same moment as the cancel.
    throwIfCancelled(request.call);
    if (
      request.beforeRetry &&
      (retrying || (freshUntil != null && performance.now() > freshUntil))
    ) {
      try {
        await request.beforeRetry({ retry: false, inWriteSlot: true });
      } catch (error) {
        error.retryStopped = true;
        throw error;
      }
      throwIfCancelled(request.call);
    }
    return await sendOnce(request);
  } finally {
    if (!borrowed) releaseSlot();
  }
}

/**
 * The retries of one request, sent alone or in a `$batch`: 429 (all methods)
 * and 503/504 (GET/PUT/DELETE/PATCH) up to MAX_RETRIES times, honouring
 * Retry-After; GET also retries once on ETIMEDOUT/ECONNRESET. A POST waits out
 * a 429 only if that delay is ≤ 10 s and its total sleep stays ≤ 20 s.
 */
class Retries {
  /** An earlier attempt got a 5xx, so it may have taken effect (#431). */
  afterServerError = false;
  #count = 0;
  #sleptMs = 0;
  #networkRetryUsed = false;

  /** @param {string} method - Upper case */
  constructor(method) {
    this.method = method;
  }

  /**
   * How long to wait before sending the request again.
   * @param {{response?: {status: number, headers: object}, error?: Error}} outcome
   * @returns {number|null} Milliseconds, or null when this outcome is final
   */
  delayAfter({ response, error }) {
    if (this.#count >= MAX_RETRIES) return null;
    if (error) {
      const retryable =
        this.method === 'GET' &&
        !this.#networkRetryUsed &&
        RETRYABLE_NETWORK_CODES.has(error.code);
      if (!retryable) return null;
      this.#networkRetryUsed = true;
      return backoffDelayMs(this.#count);
    }

    if (!isRetryableStatus(this.method, response.status)) return null;
    const retryAfter = parseRetryAfterSeconds(response.headers);
    // Fail fast rather than block for minutes
    if (retryAfter !== null && retryAfter > MAX_RETRY_AFTER_SECONDS) {
      return null;
    }
    // A zero, negative or past Retry-After keeps the normal backoff, at
    // least 1 s, so a "retry now" never sends every attempt at once (P10).
    let delayMs = backoffDelayMs(this.#count);
    if (retryAfter > 0) {
      delayMs = Math.max(RETRY_AFTER_FLOOR_MS, Math.ceil(retryAfter * 1000));
    } else if (retryAfter === 0) {
      delayMs = Math.max(RETRY_AFTER_FLOOR_MS, delayMs);
    }
    if (
      this.method === 'POST' &&
      (delayMs > POST_MAX_RETRY_DELAY_MS ||
        this.#sleptMs + delayMs > POST_MAX_TOTAL_SLEEP_MS)
    ) {
      return null; // surface the 429 rather than outlast the client
    }
    return delayMs;
  }

  /** The request will be sent again after `delayMs`. */
  retrying({ response, error }, delayMs) {
    if (response?.status >= 500) this.afterServerError = true;
    this.#count += 1;
    this.#sleptMs += delayMs;
    log.increment('graphRetries');
    log.debug(
      `[GRAPH-API] ${this.method} ${error ? error.code : response.status}; ` +
        `retry ${this.#count}/${MAX_RETRIES} in ${delayMs} ms`
    );
  }

  /**
   * The error for a call cancelled before the request was sent (again). A
   * write whose earlier attempt met a 5xx may have taken effect all the same.
   */
  cancelled() {
    return cancelledError({
      afterServerError: this.afterServerError && this.method !== 'GET',
    });
  }
}

/**
 * Send a request through the concurrency gate, retrying throttled and
 * transient failures (see `Retries`). The slot is released before any backoff
 * sleep. Cancelling `request.call` ends the wait for a slot or a retry, and
 * nothing is sent after it (#506).
 * @param {object} request - See sendOnce (timeoutMs defaults to config)
 * @returns {Promise<{status: number, headers: object, text: string, afterServerError: boolean}>}
 *   The final response (2xx, or the last non-retried error status).
 *   `afterServerError`: an earlier attempt got a 5xx, so it may have taken
 *   effect whatever the final status says (#431)
 * @throws {Error} The network error of the final attempt, or `cancelledError`
 */
async function sendWithRetry(request) {
  const method = String(request.method).toUpperCase();
  const timeoutMs = request.timeoutMs || config.REQUEST_TIMEOUT_MS;
  const { call } = request;
  const retries = new Retries(method);
  const freshUntil =
    request.freshForMs == null
      ? undefined
      : performance.now() + request.freshForMs;
  let retrying = false;

  for (;;) {
    const outcome = {};
    try {
      outcome.response = await sendInSlot(
        { ...request, method, timeoutMs },
        freshUntil,
        retrying
      );
    } catch (error) {
      if (error.retryStopped) {
        if (retries.afterServerError) error.afterServerError = true;
        throw error;
      }
      if (isCancelled(error)) throw retries.cancelled();
      outcome.error = error;
    }

    const stop =
      request.retry === false ||
      (request.retry === 'throttle' && outcome.response?.status !== 429);
    const delayMs = stop ? null : retries.delayAfter(outcome);
    if (delayMs === null) {
      if (outcome.error) throw outcome.error;
      outcome.response.afterServerError = retries.afterServerError;
      return outcome.response;
    }
    retries.retrying(outcome, delayMs);
    await sleep(delayMs, call).catch(() => {
      throw retries.cancelled();
    });
    retrying = true;
  }
}

/**
 * sendWithRetry, noting a final failure on the current tool call's log line
 * as status (or network error code), method and a PII-free path shape (#278).
 * @param {string} accessToken
 * @param {object} request - See sendWithRetry
 * @returns {Promise<{status: number, headers: object, text: string}>}
 */
async function requestWithRetry(accessToken, request) {
  const method = String(request.method).toUpperCase();
  try {
    const response = await sendWithRetry(request);
    noteGraphStatus(accessToken, response.status);
    if (response.status >= 400) {
      log.note(
        'graph',
        `${response.status} ${method} ${graphPathShape(request.url)}`
      );
      log.debug(
        `[GRAPH-API] ${method} ${request.url} failed with ${response.status}: ${response.text}`
      );
    }
    return response;
  } catch (error) {
    if (isCancelled(error) || error.retryStopped) throw error;
    log.note(
      'graph',
      `${error.code || 'network-error'} ${method} ${graphPathShape(request.url)}`
    );
    log.debug(`[GRAPH-API] ${method} ${request.url} failed:`, error);
    throw error;
  }
}

/**
 * The error for a response outside 2xx. Callers classify failures by its
 * `status`, `graphCode`, `retryAfter` and `afterServerError`, never by the
 * message text, which quotes the response.
 * @param {{status: number, headers?: object, text: string, afterServerError?: boolean}} response
 * @param {string} what - Start of the message, e.g. "API call failed"
 * @returns {Error} 'UNAUTHORIZED' for a 401 (token expired or invalid)
 */
function httpFailure(response, what) {
  const { status } = response;
  const failure = new Error(
    status === 401
      ? 'UNAUTHORIZED'
      : // Truncated to avoid leaking sensitive data in error messages
        `${what} with status ${status}: ${clipText(response.text, { units: 200 })}`
  );
  failure.status = status;
  if (response.afterServerError) failure.afterServerError = true;
  if (status === 401) return failure;

  // The wait Graph asked for when it was too long to retry (#419): a
  // number, never header text.
  const retryAfter = parseRetryAfterSeconds(response.headers || {});
  if (retryAfter !== null) failure.retryAfter = Math.ceil(retryAfter);
  try {
    // Tool errors show the code (failureLabel), so only a plain code
    // shape is kept: anything else is body text by another name (#408).
    const code = JSON.parse(response.text)?.error?.code;
    if (typeof code === 'string' && GRAPH_CODE_RE.test(code)) {
      failure.graphCode = code;
    }
  } catch {
    // Not Graph's JSON error shape: the status is all there is.
  }
  return failure;
}

/** A request that got no answer, for callers to report without a status. */
function networkFailure(error) {
  const wrapped = new Error(`Network error during API call: ${error.message}`, {
    cause: error,
  });
  wrapped.code = error.code;
  return wrapped;
}

/**
 * The headers a Graph request carries besides its token, alone or in a
 * `$batch`, where Graph reads them from each sub-request.
 * @param {object} [extra] - The caller's own, which win. `Prefer` takes
 *   several values, so the caller's joins ours rather than replacing it.
 */
function requestHeaders(extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  // Immutable IDs, when enabled globally
  if (config.USE_IMMUTABLE_IDS) {
    headers.Prefer = ['IdType="ImmutableId"', extra.Prefer]
      .filter(Boolean)
      .join(', ');
  }
  return headers;
}

/** The requests by which Graph generates a draft, returned with its new ID. */
const GENERATES_DRAFT = /\/[^/]+\/create(?:Reply|ReplyAll|Forward)$/;

/**
 * The tool call whose cancel stops this request, or undefined for none.
 *
 * One request is still made after a cancel: deleting a draft that the same
 * call had Graph generate. The recipients of a reply can only be checked once
 * its draft exists, and a cancel must not leave behind a draft that the
 * allowlist refused. It undoes the call's own work and nothing else, so no
 * other delete is let through.
 * @param {string} method
 * @param {string} path
 */
function callThatStops(method, path) {
  const call = currentCall();
  const cleansUp = method === 'DELETE' && call?.generatedDrafts.has(path);
  return cleansUp ? undefined : call;
}

/** Remember a draft Graph generated, by the path that deletes it. */
function noteGeneratedDraft(method, path, id) {
  if (method !== 'POST' || !id || !GENERATES_DRAFT.test(path)) return;
  currentCall()?.generatedDrafts.add(
    path.replace(GENERATES_DRAFT, () => `/${idSegment(id)}`)
  );
}

/**
 * Makes a request to the Microsoft Graph API
 * In test mode (USE_TEST_MODE=true), routes to mock data instead of the real API.
 * Throttled/transient responses are retried (see requestWithRetry); each
 * attempt times out after OUTLOOK_REQUEST_TIMEOUT_MS without data, or when the
 * response comes in too slowly (see limitSlowResponse). Nothing is sent once
 * the tool call has been cancelled (see callThatStops).
 * @param {string} accessToken - The access token for authentication
 * @param {string} method - HTTP method (GET, POST, etc.)
 * @param {string} path - API endpoint path
 * @param {object} data - Data to send for POST/PUT requests
 * @param {object} queryParams - Query parameters (never mutated)
 * @param {object} extraHeaders - Additional headers (e.g. Prefer for immutable IDs)
 * @param {object} [options]
 * @param {(getOptions: object) => Promise<void>} [options.beforeRetry] - After
 *   waiting, check in the write slot using sequential GETs. Throw to stop.
 * @param {boolean} [options.inWriteSlot] - A GET inside beforeRetry (#572)
 * @param {number} [options.freshForMs] - Also repeat beforeRetry if queued longer
 * @param {boolean|'throttle'} [options.retry] - false for one attempt (#572),
 *   'throttle' to retry only on 429
 * @returns {Promise<object>} - The API response
 * @throws {Error} 'UNAUTHORIZED' if the server returns HTTP 401 (token expired or invalid)
 * @throws {Error} If the HTTP status is outside 2xx, or if JSON parsing or network fails
 */
async function callGraphAPI(
  accessToken,
  method,
  path,
  data = null,
  queryParams = {},
  extraHeaders = {},
  { beforeRetry, freshForMs, retry, inWriteSlot } = {}
) {
  const call = callThatStops(method, path);
  throwIfCancelled(call);

  // Test mode never sends a request, whatever the token looks like (#425)
  if (config.USE_TEST_MODE) {
    return mockData.simulateGraphAPIResponse(method, path, data, queryParams);
  }

  let finalUrl;
  try {
    finalUrl = buildGraphUrl(path, queryParams);
  } catch (error) {
    log.debug('Error calling Graph API:', error);
    throw error;
  }

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    ...requestHeaders(extraHeaders),
  };

  const body =
    data && (method === 'POST' || method === 'PATCH' || method === 'PUT')
      ? JSON.stringify(data)
      : null;

  let response;
  try {
    response = await requestWithRetry(accessToken, {
      url: finalUrl,
      method,
      headers,
      body,
      call,
      beforeRetry,
      freshForMs,
      retry,
      inWriteSlot,
    });
  } catch (error) {
    if (isCancelled(error) || error.retryStopped) throw error;
    throw networkFailure(error);
  }

  if (response.status >= 200 && response.status < 300) {
    let answer;
    try {
      answer = JSON.parse(response.text || '{}');
    } catch (error) {
      throw new Error(`Error parsing API response: ${error.message}`, {
        cause: error,
      });
    }
    noteGeneratedDraft(method, path, answer?.id);
    return answer;
  }
  throw httpFailure(response, 'API call failed');
}

// Reads that drop repeats can loop under fresh links (#558, #566).
const MAX_STALLED_PAGES = 10;
// Ordinary lists can have long runs of empty pages (#566). Bound even a
// stream of fresh links that never delivers another message.
const MAX_EMPTY_PAGES = 100;

function incompleteList(reason) {
  const detail = reason ? ` (${reason})` : '';
  const error = ownError(
    `Microsoft Graph returned an incomplete list${detail}.`,
    {
      nextStep:
        'Retry the call. If this happens again, check the list in Outlook.',
    }
  );
  error.listReason = reason || 'incomplete list';
  return error;
}

/**
 * Calls Graph API with pagination support to retrieve all results up to maxCount
 *
 * Reports truncation (#279): `hasMore` is true when it stopped with more
 * available (at maxCount with items trimmed or a further page, or because
 * a plain read stalled). Reads tracking IDs throw on a stall, keeping
 * earlier rows like any failed page (#558). `@odata.count` is
 * set only when every item was returned, so a page size is never presented
 * as a total. `@odata.nextLink` is kept only when it continues exactly after
 * the returned items.
 *
 * `hasMore` means there may be more: Graph links on from any exactly full
 * page, and the page behind that link can be empty (#486). `moreSeen` is set
 * only when an item past maxCount was read, so more certainly exist.
 * @param {string} accessToken - The access token for authentication
 * @param {string} method - HTTP method (GET only for pagination)
 * @param {string} path - API endpoint path
 * @param {object} queryParams - Initial query parameters
 * @param {number} maxCount - Maximum number of items to retrieve (0 = all)
 * @param {object} [options]
 * @param {boolean} [options.onePage] - Return one whole page with its link.
 *   A narrowing read decides how many pages it needs after filtering (#566).
 * @param {boolean} [options.distinctById] - Count overlapping IDs once (#558).
 * @param {Set} [options.messageIds] - Ordinary mail, including a resumed read.
 * @returns {Promise<{value: Array<object>, hasMore: boolean, stalled?: boolean, moreSeen?: boolean, '@odata.count'?: number, '@odata.nextLink'?: string}>}
 * @throws {Error} If method is not 'GET'
 * @throws {Error} If any page request fails for any other reason. When a
 *   later page fails, the error carries `partial: {value, pages, nextLink}`:
 *   the items of the pages that answered before it, so a caller can keep them
 *   (#413 R1), and the link of the page that failed (#421)
 */
async function callGraphAPIPaginated(
  accessToken,
  method,
  path,
  queryParams = {},
  maxCount = 0,
  { onePage = false, distinctById = false, messageIds } = {}
) {
  if (method !== 'GET') {
    throw new Error('Pagination only supports GET requests');
  }

  const allItems = [];
  let pagesRead = 0;
  const seenLinks = new Set();
  const seenIds = distinctById ? new Set() : messageIds;
  let stalledPages = 0;
  const stallLimit = distinctById ? MAX_STALLED_PAGES : MAX_EMPTY_PAGES;
  let currentUrl = path;
  let currentParams = { ...queryParams };
  let nextLink;
  let hasMore = false;

  try {
    for (;;) {
      const response = await callGraphAPI(
        accessToken,
        method,
        currentUrl,
        null,
        currentParams
      );

      const rows = response?.value;
      if (!Array.isArray(rows)) {
        throw incompleteList();
      }
      pagesRead++;
      nextLink = response['@odata.nextLink'];
      const before = distinctById ? seenIds.size : allItems.length;
      for (const row of rows) {
        const id = seenIds && usableId(row);
        if (id && seenIds.has(id)) continue;
        if (id) seenIds.add(id);
        allItems.push(row);
      }
      const after = distinctById ? seenIds.size : allItems.length;
      stalledPages = after === before ? stalledPages + 1 : 0;
      if (onePage) {
        hasMore = Boolean(nextLink);
        break;
      }

      // Stop at the desired count; more remain if items were trimmed, and
      // may if there is another page.
      if (maxCount > 0 && allItems.length >= maxCount) {
        hasMore = allItems.length > maxCount || Boolean(nextLink);
        if (allItems.length > maxCount) nextLink = undefined;
        break;
      }
      if (!nextLink) break;
      // A repeated link would loop forever; stop and say there is more.
      if (seenLinks.has(nextLink) || stalledPages === stallLimit) {
        if (seenIds) {
          throw incompleteList(
            seenLinks.has(nextLink)
              ? 'repeated page link'
              : 'no new items for several pages in a row'
          );
        }
        hasMore = true;
        nextLink = undefined;
        break;
      }
      seenLinks.add(nextLink);
      currentUrl = nextLink; // the full nextLink URL carries every param
      currentParams = {};
    }

    const finalItems =
      !onePage && maxCount > 0 ? allItems.slice(0, maxCount) : allItems;
    return {
      value: finalItems,
      hasMore,
      ...(hasMore && stalledPages === stallLimit && { stalled: true }),
      ...(allItems.length > finalItems.length && { moreSeen: true }),
      ...(!hasMore && { '@odata.count': finalItems.length }),
      ...(hasMore && nextLink && { '@odata.nextLink': nextLink }),
    };
  } catch (error) {
    log.debug('Error during pagination:', error);
    if (pagesRead > 0 && error && typeof error === 'object') {
      error.partial = {
        value: allItems,
        pages: pagesRead,
        nextLink: currentUrl,
        ...(error.listReason && { reason: error.listReason }),
      };
    }
    throw error;
  }
}

/** Most requests Graph takes in one `$batch`. */
const MAX_BATCH_REQUESTS = 20;

/**
 * Split requests into batches, in order. Requests to the same URL never share
 * one: Graph runs up to four of a batch at a time, in any order, and two
 * writes to one message must follow each other.
 */
function splitIntoBatches(entries) {
  const batches = [];
  for (const entry of entries) {
    const last = batches.at(-1);
    if (
      !last ||
      last.length === MAX_BATCH_REQUESTS ||
      last.some(({ url }) => url === entry.url)
    ) {
      batches.push([entry]);
    } else {
      last.push(entry);
    }
  }
  return batches;
}

/** Graph took the batch but gave no readable result for this request. */
function unansweredError(method) {
  const what = "Microsoft Graph's batch answer had no result for this one";
  if (method === 'GET') {
    return ownError(what, { nextStep: 'Repeat the call for it.' });
  }
  const error = ownError(
    `${what}, so the change may or may not have been made`,
    {
      nextStep: 'Check whether the change was made before repeating the call.',
    }
  );
  error.unansweredWrite = true;
  return error;
}

/**
 * The sub-responses of a batch answer by request ID, each in the shape
 * `sendOnce` gives a response. Any order; unreadable ones are left out.
 */
function readBatchAnswer(text) {
  let responses;
  try {
    ({ responses } = JSON.parse(text));
  } catch (error) {
    log.debug('[GRAPH-API] Unreadable $batch answer:', error);
  }
  const byId = new Map();
  for (const sub of Array.isArray(responses) ? responses : []) {
    if (!Number.isInteger(sub?.status)) continue;
    byId.set(String(sub.id), {
      status: sub.status,
      // Node lower-cases header names; inside a batch they come as sent.
      headers: Object.fromEntries(
        Object.entries(sub.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
      ),
      body: sub.body,
      text: JSON.stringify(sub.body ?? {}),
    });
  }
  return byId;
}

/**
 * Send one `$batch`, once, in one slot of the concurrency gate.
 * @returns {Promise<(entry: object) => {response?: object, error?: Error}>}
 *   The outcome of each request. When the batch itself failed, that is every
 *   request's outcome, so each is retried or reported as if sent alone.
 * @throws {Error} `cancelledError`, when nothing was sent
 */
async function postBatch(accessToken, entries, call) {
  let answer;
  try {
    answer = await sendInSlot({
      url: `${config.GRAPH_API_ENDPOINT}$batch`,
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, ...requestHeaders() },
      body: JSON.stringify({
        requests: entries.map(({ id, method, url, body, headers }) => ({
          id,
          method,
          url,
          headers: requestHeaders(headers),
          ...(body && { body }),
        })),
      }),
      timeoutMs: config.REQUEST_TIMEOUT_MS,
      call,
    });
  } catch (error) {
    if (isCancelled(error)) throw error;
    return () => ({ error });
  }
  if (answer.status < 200 || answer.status >= 300) {
    noteGraphStatus(accessToken, answer.status);
    return () => ({ response: answer });
  }
  // The envelope can succeed even when every request was refused (#547).
  const byId = readBatchAnswer(answer.text);
  noteGraphStatus(
    accessToken,
    ...entries.map(({ id }) => byId.get(id)?.status)
  );
  return ({ id, method }) =>
    byId.has(id)
      ? { response: byId.get(id) }
      : { error: unansweredError(method) };
}

/** What the caller gets for a request's final outcome. */
function batchResult({ method, url, retries }, { response, error }) {
  if (error) {
    log.note(
      'graph',
      `${error.code || 'no-answer'} ${method} ${graphPathShape(url)}`
    );
    log.debug(`[GRAPH-API] $batch: ${method} ${url} failed:`, error);
    return { error: isOwnError(error) ? error : networkFailure(error) };
  }
  if (response.status >= 200 && response.status < 300) {
    return { value: response.body ?? {} };
  }
  log.note('graph', `${response.status} ${method} ${graphPathShape(url)}`);
  log.debug(
    `[GRAPH-API] $batch: ${method} ${url} failed with ${response.status}: ${response.text}`
  );
  return {
    error: httpFailure(
      { ...response, afterServerError: retries.afterServerError },
      'API call failed'
    ),
  };
}

/**
 * Send a batch until every request in it has a final outcome. Graph never
 * retries a throttled sub-request, so those are sent again, together, after
 * the longest wait any of them was given. Requests that are done, or may be,
 * are not in the next round, unless their method is one that is safe to repeat
 * (the same rules as for a request sent alone, see `Retries`).
 * @param {(entry: object, result: {value: object}|{error: Error}) => void} settle
 */
async function sendBatch(accessToken, entries, settle) {
  const call = currentCall();
  let pending = entries;
  try {
    while (pending.length > 0) {
      const outcomeOf = await postBatch(accessToken, pending, call);
      const again = [];
      for (const entry of pending) {
        const outcome = outcomeOf(entry);
        const delayMs = entry.retries.delayAfter(outcome);
        if (delayMs === null) settle(entry, batchResult(entry, outcome));
        else again.push({ entry, outcome, delayMs });
      }
      pending = again.map(({ entry }) => entry);
      if (pending.length === 0) return;
      const waitMs = Math.max(...again.map(({ delayMs }) => delayMs));
      for (const { entry, outcome } of again) {
        entry.retries.retrying(outcome, waitMs);
      }
      await sleep(waitMs, call);
    }
  } catch (error) {
    if (!isCancelled(error)) throw error;
    for (const entry of pending) {
      settle(entry, { error: entry.retries.cancelled() });
    }
  }
}

/**
 * Make many independent Graph requests, up to 20 per `$batch`. Each gets the
 * path guards, headers and retries it would get from `callGraphAPI`, and a
 * failure stays with its own request, so this never rejects for one. Batches
 * go one after another: Graph already runs four requests of a batch at a time,
 * Outlook's limit for one mailbox
 * (https://learn.microsoft.com/graph/throttling-limits, "Outlook service
 * limits for JSON batching"). A batch of one is sent as a plain request.
 * @param {string} accessToken - The access token for authentication
 * @param {Array<{method: string, path: string, body?: object, queryParams?: object, headers?: object}>} requests
 *   `path` as for `callGraphAPI`, with every ID put in through `idSegment`;
 *   `headers` are extra ones, such as `If-Match`
 * @returns {Promise<Array<{value: object}|{error: Error, unconfirmed?: true}>>}
 *   One result per request, in the order given: Graph's answer, or what
 *   `callGraphAPI` would have thrown. `unconfirmed`: a write that may have
 *   been made all the same
 */
async function callGraphAPIBatch(accessToken, requests) {
  const results = new Array(requests.length);
  const sendAlone = async (request) => {
    const { index, method, path, body, queryParams, headers } = request;
    try {
      const value = await callGraphAPI(
        accessToken,
        method,
        path,
        body,
        queryParams,
        headers
      );
      results[index] = { value };
    } catch (error) {
      results[index] = { error };
    }
  };

  const entries = [];
  for (const [index, request] of requests.entries()) {
    try {
      const url = buildGraphUrl(request.path, request.queryParams);
      entries.push({
        ...request,
        index,
        id: String(index),
        url: `/${url.slice(config.GRAPH_API_ENDPOINT.length)}`,
        retries: new Retries(request.method),
      });
    } catch (error) {
      results[index] = { error };
    }
  }

  for (const batch of splitIntoBatches(entries)) {
    if (config.USE_TEST_MODE || batch.length === 1) {
      for (const entry of batch) await sendAlone(entry);
    } else {
      await sendBatch(accessToken, batch, ({ index }, result) => {
        results[index] = result;
      });
    }
  }
  return results.map((result, index) =>
    result.error &&
    requests[index].method !== 'GET' &&
    !nothingWritten(result.error)
      ? { ...result, unconfirmed: true }
      : result
  );
}

// An empty download must never replace an archive. Only this message failed (#560).
function nonEmptyMime(bytes) {
  if (!bytes.length) {
    throw ownError('Microsoft Graph returned an empty message.', {
      nextStep:
        'Retry the download. If it is still empty, open the message in Outlook.',
    });
  }
  return bytes;
}

/**
 * Calls Graph API to get raw MIME content (for email export), as the bytes
 * Graph sent: a message may hold 8-bit text in any charset (#487).
 * In test mode (USE_TEST_MODE=true), returns mock MIME content instead of calling the real API.
 * @param {string} accessToken - The access token for authentication
 * @param {string} emailId - The email ID to export
 * @param {string} [mailboxPrefix] - Resource prefix (`me` or `users/{email}`) for shared mailboxes. Defaults to `me`.
 * @returns {Promise<Buffer>} - Raw MIME content
 * @throws {Error} 'UNAUTHORIZED' if the server returns HTTP 401 (token expired or invalid)
 * @throws {Error} If the HTTP status is outside 2xx or a network error occurs
 */
async function callGraphAPIRaw(accessToken, emailId, mailboxPrefix = 'me') {
  const call = currentCall();
  throwIfCancelled(call);

  // Test mode: return mock MIME content
  if (config.USE_TEST_MODE) {
    return nonEmptyMime(
      Buffer.from(
        mockData.getMockMimeContent
          ? mockData.getMockMimeContent(emailId)
          : `MIME-Version: 1.0\nContent-Type: text/plain\n\nTest email content for ${emailId}`
      )
    );
  }

  // `$value` is sent as it is, so this path isn't built by buildGraphUrl.
  const path = `${mailboxPrefix}/messages/${idSegment(emailId)}`;
  assertSafeResourcePath(path);
  assertNoSlashInSegments(path);
  const url = graphUrlFor(`${encodePath(path)}/$value`);

  let response;
  try {
    response = await requestWithRetry(accessToken, {
      url,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'message/rfc822', // Request MIME format
      },
      call,
    });
  } catch (error) {
    if (isCancelled(error)) throw error;
    const wrapped = new Error(
      `Network error during MIME export: ${error.message}`,
      { cause: error }
    );
    wrapped.code = error.code;
    throw wrapped;
  }

  if (response.status >= 200 && response.status < 300) {
    return nonEmptyMime(response.bytes);
  }
  throw httpFailure(response, 'MIME export failed');
}

module.exports = {
  assertSafeResourcePath,
  callGraphAPI,
  callGraphAPIPaginated,
  callGraphAPIBatch,
  callGraphAPIRaw,
  MAX_BATCH_REQUESTS,
  MAX_STALLED_PAGES,
  MAX_EMPTY_PAGES,
};
