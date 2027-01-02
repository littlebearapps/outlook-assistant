/**
 * What a failed Microsoft Graph call means, by HTTP status and Graph error
 * code, and the tool errors for the two the caller has to act on (401, 403).
 * Shared by the search ladder (#331) and the listing paths (#341).
 */
const {
  toolError,
  nextStepText,
  authRequiredError,
  AUTH_NEXT_STEP,
} = require('./tool-error');
const { log, redact } = require('./logger');
const { clipText, clipWithMark } = require('./clip-text');
const { codeSpan } = require('./response-formatter');
const { STATUS_CODES } = require('http');

/**
 * The 400s by which Graph says "I don't support this request shape": an
 * answer, after which the next step of the ladder is the right move.
 */
const REFUSAL_CODES = new Set([
  'InefficientFilter',
  'ErrorInvalidUrlQueryFilter',
  'SearchWithFilter',
  'SearchWithOrderBy',
]);

/**
 * The messages the Graph client (`utils/graph-api.js`) gives a failed
 * response: `API call failed with status NNN: <body>` and, for a MIME export,
 * `MIME export failed with status NNN: <body>`. A 401 is the bare
 * `UNAUTHORIZED`.
 */
const CLIENT_FAILURE = /^(?:API call|MIME export) failed with status (\d{3}):/;

/**
 * HTTP status and Graph error code of a failed call, where it has them. The
 * error's own `status`/`graphCode` come first. They are read from the message
 * only when it is one of the client's own (an older path or a mock without
 * the properties), never from other text: a folder-not-found message quotes
 * the caller's folder name, and a folder called "status 403" is not a 403.
 */
function failureDetails(error) {
  const message = String(error?.message || '');
  const fromClient = CLIENT_FAILURE.exec(message);
  let status = Number(error?.status) || null;
  if (!status) {
    if (fromClient) status = Number(fromClient[1]);
    else if (message === 'UNAUTHORIZED') status = 401;
  }
  let code = error?.graphCode || null;
  if (!code) {
    const match =
      fromClient && /"code"\s*:\s*"([A-Za-z0-9_.-]+)"/.exec(message);
    code = match ? match[1] : error?.code || null;
  }
  return { status, code, message };
}

/**
 * What a failed request means for the search:
 * - `refusal`: a recognised 400 for an unsupported shape. Graph answered.
 * - `auth` (401) and `forbidden` (403): the caller has to act; the search
 *   must stop with an error, not come back empty.
 * - `failure`: everything else (5xx, throttling, 404, a timeout, a network
 *   error, anything unrecognised). Nothing was learned, so the search is
 *   incomplete. Unknown errors land here on purpose: treating them as an
 *   answer is how a failure used to become "no message matches".
 * @returns {'refusal'|'auth'|'forbidden'|'failure'}
 */
function classifyFailure(error) {
  const { status, code, message } = failureDetails(error);
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 400) {
    if (REFUSAL_CODES.has(code)) return 'refusal';
    if (/syntax error/i.test(message)) return 'refusal';
  }
  return 'failure';
}

/**
 * The standard name of a status Graph answered without an error code (P8,
 * #421), written like a Graph code ("NotFound"), so a line never reads a bare
 * "401". Undefined for a status HTTP doesn't name.
 */
function statusName(status) {
  return STATUS_CODES[status]?.replace(/[^A-Za-z]/g, '');
}

/** "503 ServiceUnavailable": status and code only, never the response body. */
function failureLabel(error) {
  const { status, code } = failureDetails(error);
  const name = code || statusName(status);
  return [status, name].filter(Boolean).join(' ') || 'no response';
}

/**
 * The Graph client's own refusals (`utils/graph-api.js`), thrown before any
 * request is sent: fixed text naming a bad ID or link, with nothing from a
 * response in it.
 */
const LOCAL_REFUSAL =
  /^(?:Invalid resource path: |Refusing to call non-Graph URL: )/;

/**
 * The message of one of the Graph client's own refusals, which a tool may show
 * as it is, or null for anything else (a Graph failure, a network error, or
 * an unrecognised error), which a tool reports by `failureLabel` only (#408).
 * @param {unknown} error - The failure
 * @returns {string|null}
 */
function localRefusal(error) {
  if (!(error instanceof Error) || error.status) return null;
  return LOCAL_REFUSAL.test(error.message) ? error.message : null;
}

/** Next step for a 403. */
const FORBIDDEN_NEXT_STEP =
  'Run `auth` with action=about to check the signed-in account and the granted scopes. A 403 is a permission or policy decision: report it, and do not retry through another tool or address.';

// Batches show only the next step, so the scope belongs here too (#564).
function forbiddenNextStep(sharedMailbox, write) {
  if (!sharedMailbox || sharedMailbox === 'me' || !write) {
    return FORBIDDEN_NEXT_STEP;
  }
  return `${FORBIDDEN_NEXT_STEP} Check delegate access and Mail.ReadWrite.Shared. Changes need \`OUTLOOK_SHARED_MAILBOX=true\` or \`send\`. After changing the setting, restart the server and sign in again with \`auth action=authenticate force=true\`.`;
}

/** Message and next step of `forbiddenError`. */
function forbiddenParts(error, sharedMailbox, what, write) {
  const label = failureLabel(error);
  let message = `Microsoft Graph refused this ${what} (${label}).`;
  if (sharedMailbox && sharedMailbox !== 'me') {
    message = `Access denied to shared mailbox "${sharedMailbox}" (${label}).`;
    if (!write) {
      message +=
        "\n\n**Possible causes:**\n- You don't have access to this shared mailbox\n- The Mail.Read.Shared permission is not granted\n- The shared mailbox address is incorrect";
    }
  }
  return { message, nextStep: forbiddenNextStep(sharedMailbox, write) };
}

/**
 * Graph answered 403: a permission or policy decision the caller has to see.
 * The search ladder used to absorb it and come back with "no emails found".
 * @param {Error} error - The failed call
 * @param {string|null} [sharedMailbox] - The shared mailbox the call targeted
 * @param {string} [what] - What was refused, as the message names it
 */
function forbiddenError(error, sharedMailbox, what = 'search') {
  const { message, nextStep } = forbiddenParts(error, sharedMailbox, what);
  return toolError(message, { nextStep });
}

/**
 * The tool error for a call Graph answered with a 401 or a 403, or null for
 * any other error, which the handler reports in its own words. (#341)
 * @param {Error} error - The failed call
 * @param {string|null} sharedMailbox - The shared mailbox the call targeted
 * @param {string} what - What was refused, as the 403 message names it
 * @returns {object|null}
 */
function accessError(error, sharedMailbox, what) {
  const kind = classifyFailure(error);
  if (kind === 'auth') return authRequiredError();
  if (kind === 'forbidden') return forbiddenError(error, sharedMailbox, what);
  return null;
}

/** Next step for a failure that may pass: throttling, an outage, a timeout. */
const RETRY_NEXT_STEP =
  'This is often temporary (throttling, a timeout or a Microsoft Graph outage): wait a minute, then retry. If it keeps failing, run `auth` with action=about to check the account.';

/** Next step for a 4xx other than 401/403/404: the request itself was refused. */
const BAD_REQUEST_NEXT_STEP =
  'Microsoft Graph refused the request as sent: check the IDs and values (take IDs from the matching list or search tool), then retry once. Run `auth` with action=about if it keeps failing.';

/** Next step for a bad or stale message ID. */
const FRESH_MESSAGE_ID_NEXT_STEP =
  'Use `search-emails` to find a current message ID, then retry. If the message belongs to a shared mailbox, pass the same `sharedMailbox`.';

/** Next step for a 404. */
const NOT_FOUND_NEXT_STEP =
  'It may have been moved or deleted: look up a current ID with the matching list or search tool, then retry.';

/**
 * Whether Graph refused the shared mailbox the call named, not the message,
 * draft or folder in it (#499): 404 ErrorInvalidUser. Other 404s say nothing
 * about the address. False for a call on the signed-in mailbox.
 * @param {unknown} error - The failure
 * @param {string|null} [sharedMailbox] - The shared mailbox the call targeted
 * @returns {boolean}
 */
function isUnknownMailbox(error, sharedMailbox) {
  const named = String(sharedMailbox || '').trim();
  if (!named || named === 'me') return false;
  const { status, code } = failureDetails(error);
  return status === 404 && code === 'ErrorInvalidUser';
}

/** Next step for `isUnknownMailbox`. */
function unknownMailboxNextStep(sharedMailbox) {
  return `Microsoft Graph doesn't recognise "${sharedMailbox}" as a mailbox: check the spelling of \`sharedMailbox\` with the user, and that the mailbox is in the signed-in account's organisation, then retry with the correct address.`;
}

/**
 * Next step for a folder ID Graph answered 404 or 400 for (P4, #416): the
 * parameter that carried it, and where to find current IDs.
 * @param {string|null} [param] - The caller's parameter, e.g. `folderId`
 * @returns {string}
 */
function folderIdNextStep(param) {
  const where = param ? `the folder ID in \`${param}\`` : 'the folder ID';
  const retry = param ? `retry with one in \`${param}\`` : 'retry';
  return `${where[0].toUpperCase()}${where.slice(1)} may be stale or malformed: run \`folders\` action=list for current folder IDs and paths, then ${retry}.`;
}

/**
 * `graphFailureError` options for a call scoped to a folder the caller gave
 * as an ID (P4): a 404 or 400 is then about that ID.
 * @param {boolean} isId - Whether the folder was given as an ID
 * @param {string} param - The parameter that carried it
 * @returns {{byStatus?: Object<number, string>}}
 */
function folderIdOptions(isId, param) {
  if (!isId) return {};
  const step = folderIdNextStep(param);
  return { byStatus: { 400: step, 404: step } };
}

/** Next step for a local filesystem failure (the error names a path). */
const FILESYSTEM_NEXT_STEP =
  'Check that the output folder exists and is writable, then retry.';

/** Next step for a full disk or quota. */
const DISK_FULL_NEXT_STEP =
  'Free some space, or choose an output folder on another disk, then retry.';

/**
 * Next steps for a disk that can't take a file, by errno code. Node names no
 * path when a write (rather than an open) fails, so these are known by code
 * (#491).
 */
const DISK_NEXT_STEPS = new Map([
  ['ENOSPC', DISK_FULL_NEXT_STEP],
  ['EDQUOT', DISK_FULL_NEXT_STEP],
  [
    'EIO',
    'The disk reported an error: choose an output folder on another disk, then retry.',
  ],
]);

/**
 * The next step for a failure of the local filesystem, or null for any other.
 * A network failure can carry the same code (EIO), but its request may have
 * gone through, so the Graph client's own errors never count.
 * @param {unknown} error
 * @returns {string|null}
 */
function filesystemNextStep(error) {
  if (CLIENT_MESSAGE.test(error?.message || '')) return null;
  const known = DISK_NEXT_STEPS.get(error?.code);
  return known || (error?.path ? FILESYSTEM_NEXT_STEP : null);
}

/**
 * An error whose message is our own text, safe to show as it is (#408): it
 * names only what the caller passed or what we decided, never a Graph
 * response. `graphFailureError` shows it after the lead phrase.
 * @param {string} message - The text to show
 * @param {{nextStep?: string, cause?: unknown, status?: number, graphCode?: string}} [options]
 * @returns {Error}
 */
function ownError(message, { nextStep, cause, status, graphCode } = {}) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.ownMessage = true;
  if (nextStep) error.nextStep = nextStep;
  if (status) error.status = status;
  if (graphCode) error.graphCode = graphCode;
  return error;
}

/** Whether `error` came from `ownError`. */
function isOwnError(error) {
  return error instanceof Error && error.ownMessage === true;
}

/**
 * The error for a request or file that was not started because the client had
 * cancelled the tool call (#506).
 * @param {{afterServerError?: boolean}} [options] - An earlier attempt at the
 *   same request got a 5xx, so it may have taken effect
 * @returns {Error}
 */
function cancelledError({ afterServerError = false } = {}) {
  const error = afterServerError
    ? ownError(
        'the call was cancelled before a failed request was tried again; the first attempt may have taken effect',
        {
          nextStep:
            'Check whether the change was made before repeating the call.',
        }
      )
    : ownError('the call was cancelled, so this was not sent or saved', {
        nextStep: 'Repeat the call if it is still wanted.',
      });
  return Object.assign(error, { cancelled: true, afterServerError });
}

/** Whether `error` came from `cancelledError`. */
function isCancelled(error) {
  return error?.cancelled === true;
}

/**
 * Whether Graph refused a write sent with `If-Match` because the item had
 * changed since it was read: nothing was written. Graph doesn't document
 * If-Match for messages or contacts, but honours it (live test, Dec 2026).
 * Not after a 5xx on the same request, which may itself be the change.
 */
function isStaleWrite(error) {
  return failureDetails(error).status === 412 && !error.afterServerError;
}

/** Longest Retry-After the Graph client waits out itself (utils/graph-api.js). */
const CLIENT_MAX_RETRY_AFTER_SECONDS = 60;

/**
 * A Retry-After in words (#419, N3): "61 seconds", "90 seconds", "120
 * seconds (about 2 minutes)", "3600 seconds (about an hour)". Under two
 * minutes, seconds only (no "about 2 minutes" for 90 seconds); then the
 * nearest minute, or from an hour the nearest hour.
 * @param {number} retryAfter - Graph's Retry-After, in seconds
 * @returns {string}
 */
function throttleWait(retryAfter) {
  // Whole seconds, rounded up: "121 seconds", never "120.5 seconds" (P10).
  const seconds = Math.ceil(retryAfter);
  if (seconds < 120) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${seconds} seconds (about ${minutes} minutes)`;
  const hours = Math.round(seconds / 3600);
  return `${seconds} seconds (about ${hours === 1 ? 'an hour' : `${hours} hours`})`;
}

/**
 * Throttled for longer than the client waits (#419): wait for the time Graph
 * gave, not "a minute".
 * @param {number} seconds - Graph's Retry-After
 */
function longThrottleNextStep(seconds) {
  return `Microsoft Graph is throttling this account and asked to wait ${throttleWait(seconds)}: wait at least that long, then retry. Retrying sooner is refused the same way.`;
}

/** Whether a failure is a 429 asking for a longer wait than the client gives. */
function isLongThrottle(error) {
  return (
    failureDetails(error).status === 429 &&
    Number(error?.retryAfter) > CLIENT_MAX_RETRY_AFTER_SECONDS
  );
}

/**
 * The next step for a failure that may pass (throttling, an outage, a
 * timeout): the wait Graph asked for when it is longer than the client
 * waits itself (#419), else "wait a minute".
 * @param {unknown} error - The failure
 * @returns {string}
 */
function retryNextStep(error) {
  return isLongThrottle(error)
    ? longThrottleNextStep(error.retryAfter)
    : RETRY_NEXT_STEP;
}

/** The next step for a failure no caller-specific step covers. */
function defaultNextStep(status, error) {
  if (status === 404) return NOT_FOUND_NEXT_STEP;
  if (isLongThrottle(error)) return longThrottleNextStep(error.retryAfter);
  const clientError =
    status >= 400 && status < 500 && status !== 408 && status !== 429;
  if (clientError) return BAD_REQUEST_NEXT_STEP;
  return (!status && filesystemNextStep(error)) || RETRY_NEXT_STEP;
}

/** A 4xx can describe just the retry, even for a repeatable write (#570). */
function refusedOnRetry(status, error) {
  return error?.afterServerError && status >= 400 && status < 500;
}

/**
 * Whether the request may have taken effect despite the error: a server
 * error, a timeout, a network failure (no status) or an unreadable 2xx
 * answer. A refusal on a retry can't rule out the earlier write (#570).
 */
function mayHaveHappened(status, error) {
  if (error?.afterServerError) return true;
  if (status) return status >= 500 || status === 408;
  return !filesystemNextStep(error);
}

/**
 * Whether a failed write provably changed nothing (#431): a request the client
 * refused to send, one cancelled before it was sent (#506), or a 4xx. Not a 408, nor a 4xx on a retry after a 5xx: an
 * earlier attempt may have gone through. Anything unrecognised counts as
 * maybe written.
 * @param {unknown} error - The failure of the write
 * @returns {boolean}
 */
function nothingWritten(error) {
  if (error?.afterServerError) return false;
  // No write yet, or it was throttled before the check stopped it (#572).
  if (error?.retryStopped) return true;
  if (localRefusal(error) || isCancelled(error)) return true;
  const { status } = failureDetails(error);
  return status >= 400 && status < 500 && status !== 408;
}

/** A short reason for a failure, or '' when there is nothing safe to show. */
function shortLabel(error) {
  const { status, code } = failureDetails(error);
  return status || code ? failureLabel(error) : '';
}

/** Messages the Graph client builds around a response or a socket error. */
const CLIENT_MESSAGE =
  /^(?:API call failed with status|MIME export failed with status|Network error during|Error parsing API response)/;

/**
 * Whether an error came from a Graph call (it has a status, or carries one
 * of the client's messages, which can quote the response), so its message
 * must not be shown (#408). Our own errors and validation messages don't.
 * @param {unknown} error - The failure
 * @returns {boolean}
 */
function isGraphFailure(error) {
  if (isOwnError(error)) return false;
  return (
    Boolean(failureDetails(error).status) ||
    CLIENT_MESSAGE.test(String(error?.message || ''))
  );
}

/** Longest own message a batch item line shows. */
const MAX_REASON_CHARS = 200;

/**
 * A short reason for one failed item in a batch result (#408): our own
 * refusal's message (`ownError`, first line, at most 200 characters), else
 * the Graph client's own refusal, else status and code (or an errno code),
 * else "failed". Never the message of a Graph failure or a filesystem error.
 * @param {unknown} error - The failure
 * @returns {string}
 */
function failureReason(error) {
  if (isOwnError(error)) {
    const line = error.message.split('\n')[0];
    return line.length > MAX_REASON_CHARS
      ? `${clipText(line, { units: MAX_REASON_CHARS - 1 })}…`
      : line;
  }
  return localRefusal(error) || shortLabel(error) || 'failed';
}

/**
 * The next step our own refusal (`ownError`) carries, or null. A batch shows
 * it once for all its items (#416 review).
 * @param {unknown} error - The failure
 * @returns {string|null}
 */
function failureNextStep(error) {
  return isOwnError(error) && error.nextStep ? error.nextStep : null;
}

/**
 * The tool error for a caught failure around Microsoft Graph calls (#408).
 * The Graph client's message carries the response body, which must never
 * reach the model, so the error says what failed by status and Graph code
 * (or a network/filesystem errno code) only; the detail goes to the debug
 * log, redacted. In order:
 * - signed out (`ensureAuthenticated`) → the sign-in error;
 * - the Graph client's own pre-request refusal (`localRefusal`), or an
 *   error made by `ownError` (our own text, e.g. "Folder … not found") →
 *   "<what>: <message>";
 * - an attempted write with an uncertain outcome → uncertainNextStep,
 *   after any required sign-in or wait;
 * - 401/403 → `accessError` (403 names `refused` and the shared mailbox);
 * - a shared mailbox Graph doesn't know → its address is the next step;
 * - everything else → "<what> (<label>)." plus a next step: `byCode[code]`,
 *   then `byStatus[status]`, a long throttle's wait, `nextStep`, then the
 *   default by status.
 *
 * Callers keep their own messages for errors they raise themselves
 * (validation, `OutputPathError`, `DraftGuardError`): those never carry a
 * Graph body. This helper echoes no message except a refusal or an
 * `ownError`.
 * @param {unknown} error - The caught failure
 * @param {string} what - Lead phrase, e.g. "Failed to update rule"
 * @param {object} [options]
 * @param {string|null} [options.sharedMailbox] - Mailbox the call targeted (403 and unknown-mailbox text)
 * @param {boolean} [options.write] - Whether Graph refused a change (#564)
 * @param {string} [options.refused] - What a 403 refused, e.g. "rule update"
 * @param {string} [options.nextStep] - Next step for an unclassified failure
 * @param {string} [options.uncertainNextStep] - Next step when the request
 *   may have taken effect (5xx, 408, network error, unreadable answer or
 *   refusal after a 5xx). Pass only for a write that was attempted.
 * @param {boolean} [options.safeToRepeat] - Repeating the call is safe.
 *   Use uncertainNextStep only for a 4xx after a server error (#570).
 * @param {Object<number, string>} [options.byStatus] - Next step per HTTP status
 * @param {Object<string, string>} [options.byCode] - Next step per Graph code
 * @returns {{content: Array<{type: 'text', text: string}>, isError: true}}
 */
function graphFailureError(error, what, options = {}) {
  const { message, nextStep } = failureParts(error, what, options);
  return toolError(message, { nextStep });
}

/**
 * What has to come before checking on a change, if anything: signing in
 * again, or the wait a long throttle asked for (#535).
 */
function beforeChecking(error) {
  if (classifyFailure(error) === 'auth') {
    return 'Sign in with the `auth` tool with action=authenticate first. ';
  }
  return isLongThrottle(error)
    ? `Wait at least ${throttleWait(error.retryAfter)} first, as Microsoft Graph asked. `
    : '';
}

/** A 403 still needs its advice after the caller checks the write (#570). */
function uncertainWriteStep(error, check, sharedMailbox) {
  const after =
    classifyFailure(error) === 'forbidden'
      ? ` ${forbiddenNextStep(sharedMailbox, true)}`
      : '';
  return `${beforeChecking(error)}${check}${after}`;
}

/**
 * A write Graph accepted but didn't confirm is a success with a warning
 * (#583, #573). Reporting an error could lead to a duplicate change.
 * @param {unknown} error - The failure of the read-back, or null if none
 * @param {string} what - The write, e.g. "Category update"
 * @param {object} options
 * @param {string} options.nextStep - How to check what is stored now
 * @param {string} [options.details] - What was sent, or which item it was for
 * @param {string} [options.warning] - Reason when the write reply itself was incomplete (#573)
 * @param {object} [options.meta] - `_meta` fields besides `confirmed`
 * @returns {{content: Array<{type: 'text', text: string}>, _meta: object}}
 */
function acceptedUnconfirmed(
  error,
  what,
  { nextStep, details, meta, warning }
) {
  if (!warning) {
    const label = isCancelled(error)
      ? 'the call was cancelled'
      : shortLabel(error);
    log.debug(
      `${what}: the read-back failed: ${redact(String(error?.message || error))}`
    );
    warning = `Microsoft Graph took the change, but reading it back failed${label ? ` (${label})` : ''}, so what is stored now is unknown.`;
  }
  const text = [
    `${what} was accepted, but it could not be confirmed.`,
    details,
    `**⚠ Warning**: ${warning}`,
    nextStepText(`${beforeChecking(error)}${nextStep}`),
  ]
    .filter(Boolean)
    .join('\n\n');
  return {
    content: [{ type: 'text', text }],
    _meta: { ...meta, confirmed: false },
  };
}

function usableId(item) {
  return typeof item?.id === 'string' && item.id.trim() ? item.id : null;
}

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

/** Only a real list can tell us there are no matches (#558). */
function listRows(response) {
  if (!Array.isArray(response?.value)) throw incompleteList();
  return response.value;
}

/** A successful create without a usable ID may still have worked (#570). */
function missingIdError(item, what, nextStep) {
  if (usableId(item)) return null;
  return toolError(`Microsoft Graph didn't return ${what} ID.`, { nextStep });
}

/** The message and next step `graphFailureError` gives for a failure. */
function failureParts(
  error,
  what,
  {
    sharedMailbox = null,
    refused = 'request',
    nextStep,
    uncertainNextStep,
    // Only attempted writes supply a check. Mixed batches can say per item.
    write = Boolean(uncertainNextStep),
    safeToRepeat = false,
    byStatus = {},
    byCode = {},
  } = {}
) {
  const signedOut = {
    message: 'Authentication required.',
    nextStep: AUTH_NEXT_STEP,
  };
  if (error?.message === 'Authentication required') return signedOut;

  const { status, code, message } = failureDetails(error);
  const label = shortLabel(error);
  log.debug(
    `${what}${label ? ` (${label})` : ''}: ${redact(message || String(error))}`
  );

  const refusal = localRefusal(error);
  if (refusal) {
    return {
      message: `${what}: ${refusal}`,
      nextStep:
        error.nextStep || byStatus[400] || nextStep || BAD_REQUEST_NEXT_STEP,
    };
  }

  // GET retries also carry afterServerError. Only an attempted write has
  // a check to make, before acting on the last status or code (#535, #570).
  const failed = `${what}${label ? ` (${label})` : ''}.`;
  if (
    uncertainNextStep &&
    // A missing batch result uses our words but the write went out (#586).
    (!isOwnError(error) || error.unansweredWrite) &&
    (safeToRepeat
      ? refusedOnRetry(status, error)
      : mayHaveHappened(status, error))
  ) {
    return {
      message: error?.afterServerError
        ? `${failed} That was the retry. The first attempt returned a server error and may have worked.`
        : failed,
      nextStep: uncertainWriteStep(error, uncertainNextStep, sharedMailbox),
    };
  }

  const kind = classifyFailure(error);
  if (kind === 'auth') return signedOut;
  if (kind === 'forbidden') {
    return forbiddenParts(error, sharedMailbox, refused, write);
  }

  let step =
    (isUnknownMailbox(error, sharedMailbox) &&
      unknownMailboxNextStep(sharedMailbox)) ||
    (code && byCode[code]) ||
    (status && byStatus[status]) ||
    // A long throttle's wait beats a caller's generic step (#419, N3).
    (isLongThrottle(error) ? longThrottleNextStep(error.retryAfter) : null) ||
    nextStep;
  if (isOwnError(error)) {
    return {
      message: `${what}: ${error.message}`,
      nextStep:
        error.nextStep ||
        step ||
        (status ? defaultNextStep(status, error) : undefined),
    };
  }
  if (!step) step = defaultNextStep(status, error);
  return { message: failed, nextStep: step };
}

/**
 * The next steps for the failed items of a batch (#420): each failure's
 * step as `graphFailureError` gives it, each step once, in order, for
 * `nextStepText` to put one per line (P9). Long throttles share one step,
 * with the longest wait Graph asked for, which replaces the generic retry
 * step. Null when no failure has a step.
 * @param {unknown[]} errors - The failed items' errors
 * @param {object|Function} [options] - As for `graphFailureError`, or options by failure index
 * @returns {string[]|null}
 */
function batchNextSteps(errors, options = {}) {
  const waits = errors.filter(isLongThrottle).map((e) => e.retryAfter);
  const longest = waits.length > 0 ? Math.max(...waits) : 0;
  const steps = errors.map((error, index) => {
    const hints = typeof options === 'function' ? options(index) : options;
    const { nextStep } = failureParts(error, 'Batch item', hints);
    return isLongThrottle(error) &&
      nextStep === longThrottleNextStep(error.retryAfter)
      ? longThrottleNextStep(longest)
      : nextStep;
  });
  let unique = [...new Set(steps.filter(Boolean))];
  // With a wait to give, "wait a minute" would contradict it (review).
  if (longest > 0) unique = unique.filter((step) => step !== RETRY_NEXT_STEP);
  return unique.length > 0 ? unique : null;
}

/** Most failed items a result lists one by one. */
const MAX_BATCH_LINES = 10;

/** Longest ID shown: Graph's are about 150 characters, a caller's may be any. */
const MAX_ID_CHARS = 512;

/**
 * How a result names one item of a list the caller gave (#542): its place in
 * that list, and its whole ID. IDs of one mailbox differ only at the end.
 * @param {string} noun - "Message" or "Email"
 * @param {number} position - From 1
 * @param {string} id
 * @returns {string}
 */
function itemLabel(noun, position, id) {
  return `${noun} ${position} (ID ${codeSpan(clipWithMark(String(id), MAX_ID_CHARS))})`;
}

/**
 * A failed item of such a list, as `failureLines` and `batchFailureError`
 * take it.
 */
function failedItem(noun, position, id, error, unconfirmed) {
  return {
    label: itemLabel(noun, position, id),
    noun,
    position,
    error,
    unconfirmed,
  };
}

/** Mark the same items as _meta, even when two have the same status (#570). */
function itemReason({ error, unconfirmed }) {
  const reason = failureReason(error);
  if (!unconfirmed || isOwnError(error)) return reason;
  return refusedOnRetry(failureDetails(error).status, error)
    ? `${reason} on retry (the change may have been made on the first attempt)`
    : reason;
}

/** Positions in ascending order as "3, 5 to 9, 12". */
function positionRanges(positions) {
  const runs = [];
  for (const position of positions) {
    const last = runs.at(-1);
    if (last && position === last[1] + 1) last[1] = position;
    else runs.push([position, position]);
  }
  return runs
    .map(([from, to]) => (from === to ? `${from}` : `${from} to ${to}`))
    .join(', ');
}

/**
 * One line per failed item, up to `MAX_BATCH_LINES`. The rest are named by
 * position, one line per reason, so that each can be found (#542); without
 * positions they are only counted.
 * @param {Array<{label: string, error: unknown, noun?: string, position?: number}>} failures
 *   In the order given
 * @returns {string[]}
 */
function failureLines(failures) {
  const lines = failures
    .slice(0, MAX_BATCH_LINES)
    .map((f) => `- ${f.label}: ${itemReason(f)}`);
  const rest = failures.slice(MAX_BATCH_LINES);
  if (rest.length === 0) return lines;
  if (!rest.every((f) => f.position)) {
    return [...lines, `- ... and ${rest.length} more`];
  }
  const byReason = new Map();
  for (const item of rest) {
    const { position } = item;
    const reason = itemReason(item);
    if (byReason.has(reason)) byReason.get(reason).push(position);
    else byReason.set(reason, [position]);
  }
  const [{ noun }] = rest;
  for (const [reason, positions] of byReason) {
    const items = positions.length === 1 ? noun : `${noun}s`;
    lines.push(`- ${items} ${positionRanges(positions)}: ${reason}`);
  }
  return lines;
}

/**
 * The tool error for a batch in which every item failed (#420): what
 * happened, one line per item (status and code only), and one next step.
 * A batch where some items succeeded keeps its result and adds
 * `batchNextStep` instead.
 * @param {string} summary - What happened, e.g. "No message was flagged"
 * @param {Array<{label: string, error: unknown}>} failures - Each failed item, by
 *   `failedItem` if it has a place in the caller's list
 * @param {object|Function} [options] - As for `graphFailureError`, or options by failure index
 * @param {string} [note] - A paragraph after the item lines
 * @returns {{content: Array<{type: 'text', text: string}>, isError: true}}
 */
function batchFailureError(summary, failures, options = {}, note = '') {
  const nextStep = batchNextSteps(
    failures.map((f) => f.error),
    options
  );
  const text = `${summary}.\n${failureLines(failures).join('\n')}`;
  return toolError(note ? `${text}\n\n${note}` : text, {
    nextStep: nextStep || undefined,
  });
}

/**
 * Next steps for the sendMail refusals worth a curated hint (#408). The Graph
 * body is never shown; a policy block is final, as the server rules say.
 */
const SEND_HINTS = {
  ErrorInvalidRecipients:
    'Check each recipient address (`get-mail-tips` can validate them), then retry.',
  ErrorMessageSizeExceeded:
    'The message is over the size limit: shorten it or remove attachments, then retry.',
  ErrorQuotaExceeded:
    'The mailbox is over its storage quota: free space in Outlook, then retry.',
  ErrorMessageSubmissionBlocked:
    'Microsoft blocked this account from sending (an outbound-spam or policy block). Report it to the user; do not retry through another tool.',
  ErrorSendAsDenied:
    'The account may not send as that address. Report it to the user; do not retry through another tool.',
};

/**
 * Graph refused a send, draft or recipient check as a shared mailbox: a 403,
 * or a send-as denial under any status. Null for every other error, and for
 * calls on the signed-in user's own mailbox, which the handler reports in its
 * own words. A 403 for a block on the message or the account (`SEND_HINTS`)
 * gets that code's next step, not advice about permissions.
 * @param {Error} error - The failed call
 * @param {string|null} sharedMailbox - The shared mailbox the call acted as
 * @param {string} what - What was refused, e.g. "sending email"
 * @returns {object|null}
 */
function sharedSendError(error, sharedMailbox, what) {
  if (!sharedMailbox) return null;
  const { status, code } = failureDetails(error);
  if (status !== 403 && code !== 'ErrorSendAsDenied') return null;
  const refused = `Microsoft Graph refused this call (${what}) as shared mailbox "${sharedMailbox}" (${failureLabel(error)}).`;
  if (code !== 'ErrorSendAsDenied' && Object.hasOwn(SEND_HINTS, code)) {
    return toolError(refused, { nextStep: SEND_HINTS[code] });
  }
  return toolError(
    `${refused}\n\n**Possible causes:**\n- Your account lacks Full Access to this mailbox in Exchange, or has neither "Send As" nor "Send on Behalf" on it (sending as a shared mailbox needs Full Access plus one of the two)\n- The token lacks the shared-mailbox scopes (Mail.Read.Shared, Mail.ReadWrite.Shared, Mail.Send.Shared)\n- The address is wrong`,
    {
      nextStep:
        'Run `auth` with action=about to check the granted scopes; re-authenticate with `auth action=authenticate force=true` if one is missing. Otherwise an Exchange admin has to grant Full Access plus "Send As" (mail shows the shared address as sender) or "Send on Behalf" (mail shows "you on behalf of the shared address"). A 403 is final: report it, and do not resend from another mailbox or tool.',
    }
  );
}

module.exports = {
  SEND_HINTS,
  sharedSendError,
  failureDetails,
  classifyFailure,
  failureLabel,
  localRefusal,
  nothingWritten,
  forbiddenError,
  accessError,
  isUnknownMailbox,
  graphFailureError,
  uncertainWriteStep,
  acceptedUnconfirmed,
  usableId,
  incompleteList,
  listRows,
  missingIdError,
  batchNextSteps,
  itemLabel,
  failedItem,
  positionRanges,
  failureLines,
  batchFailureError,
  ownError,
  isOwnError,
  cancelledError,
  isCancelled,
  isStaleWrite,
  shortLabel,
  failureReason,
  failureNextStep,
  isGraphFailure,
  isLongThrottle,
  throttleWait,
  retryNextStep,
  RETRY_NEXT_STEP,
  FRESH_MESSAGE_ID_NEXT_STEP,
  folderIdNextStep,
  folderIdOptions,
};
