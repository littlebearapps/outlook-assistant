/**
 * Improved search emails functionality
 *
 * Token-efficient implementation with outputVerbosity support and Markdown formatting.
 */
const _config = require('../config'); // Reserved for future use
const {
  callGraphAPIPaginated,
  MAX_STALLED_PAGES,
} = require('../utils/graph-api');
const { readMatches } = require('../utils/graph-lists');
const { ensureAuthenticated } = require('../auth');
const { resolveFolderPath } = require('./folder-utils');
const { buildMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const {
  codeSpan,
  formatEmailList,
  inlineText,
  VERBOSITY,
  DEFAULT_LIMITS,
} = require('../utils/response-formatter');
const { getEmailFields } = require('../utils/field-presets');
const {
  escapeODataString,
  quoteSearchPhrase,
  isWholeQuotedSearch,
  quoteSearchExpression,
} = require('../utils/odata-helpers');
const {
  toolError,
  authRequiredError,
  nextStepText,
} = require('../utils/tool-error');
const {
  batchNextSteps,
  classifyFailure,
  failureDetails,
  failureLabel,
  isLongThrottle,
  usableId,
  isCancelled,
  throttleWait,
  retryNextStep,
  forbiddenError,
  graphFailureError,
  isUnknownMailbox,
  localRefusal,
  folderIdNextStep,
  folderIdOptions,
} = require('../utils/graph-failure');
const { looksLikeFolderId, folderShown } = require('../folder/resolve');
const { MAX_COUNT } = require('./count');
const { searchCopied, trimSearchTerms } = require('./copied-text');
const { log } = require('../utils/logger');
const {
  readDateFilter,
  readReceivedWindow,
  receivedBeforeBound,
} = require('../utils/date-filter');
const { spanOf, nearerSpan, olderMail } = require('../utils/older-mail');
const { readScanLimit, pageSizePastLimit } = require('../utils/scan-limit');
const { clipText } = require('../utils/clip-text');
const { AsyncLocalStorage } = require('async_hooks');

/** A 404 on every search request: the folder (or an ID in it) is stale. */
const STALE_ID_NEXT_STEP =
  'The folder or message ID may be stale or malformed: run `folders` action=list for current folder names and IDs (or pass the folder by name), then retry.';

/** A 400 Graph gave no recognised refusal code for: check what was sent. */
const SEARCH_REFUSED_NEXT_STEP =
  'Microsoft Graph refused the search as sent: check the search parameters (the `searchExpression` KQL, the `from`/`to`/`subject` values and the dates), then retry once. Run `auth` with action=about if it keeps failing.';

/**
 * Every request was refused as a shape Graph doesn't support: the next step
 * offers only the forms this search didn't already use (#413 review): the
 * full-text forms, one folder, a date window.
 * @param {{query: boolean, kqlQuery: boolean, allFolders: boolean, window: boolean}} used
 * @returns {string}
 */
function searchShapeNextStep(used) {
  const options = [];
  if (!used.query && !used.kqlQuery) {
    options.push(
      'put the words in `query` or a plain `searchExpression` (a full-text search Graph runs without a filter)'
    );
  } else if (!used.kqlQuery) {
    options.push(
      "put the same words in a plain `searchExpression` (Graph's full-text search)"
    );
  } else if (!used.query) {
    options.push('put the words in `query`');
  }
  if (used.allFolders) options.push('search one `folder`');
  if (!used.window) {
    options.push('add a `receivedAfter`/`receivedBefore` window');
  }
  const lead = "Don't report that no message matches: nothing was checked.";
  if (options.length === 0) {
    return `${lead} Retry once with fewer or simpler terms; if Graph refuses that too, tell the user it refused this search.`;
  }
  return `${lead} Change the search and retry: ${options.join(', or ')}.`;
}

/**
 * Per search, across every step and the translated retry: how many requests
 * to Graph succeeded, the last one that failed (not a refusal) and the last
 * one Graph refused. A search where none succeeded checked nothing, so it is
 * an error, not "No emails found" (#413).
 * `outright` lists the outright failures before any success (#419).
 * `pageFailure` is a later page that failed after earlier ones answered.
 * @type {AsyncLocalStorage<{succeeded: number, failure: Error|null, refusal: Error|null, outright: Array<{shape: string, retried: boolean}>, pageFailure?: Error, deniedFolders?: Map<string, string>, retryFolders?: Set<string>}>}
 */
const graphTally = new AsyncLocalStorage();

/**
 * A failure that may be the whole service, not this request: a 5xx, a 408, a
 * 429, or a network error or timeout (the client's "Network error during
 * …"). Not a 4xx, which is about this request, nor an error we can't place.
 */
function isOutrightFailure(error) {
  if (classifyFailure(error) !== 'failure') return false;
  const { status, message } = failureDetails(error);
  if (status) return status >= 500 || status === 408 || status === 429;
  return /^Network error during/.test(message);
}

/**
 * A failure the Graph client had already retried before giving up
 * (utils/graph-api.js): 429, 503, 504, or a timeout or dropped connection.
 */
function wasRetried(error) {
  const { status } = failureDetails(error);
  if (status) return status === 429 || status === 503 || status === 504;
  return error?.code === 'ETIMEDOUT' || error?.code === 'ECONNRESET';
}

/**
 * Whether a combined request that failed outright is sent once more (P1):
 * a `$filter` carrying two or more of `from`/`to`/`subject`/`query`. With one
 * term the single-term step sends the same request itself (79b73b3), and a
 * `$search` has the subject filter after it.
 */
function resendsCombined(searchTerms, params) {
  if (params.$search) return false;
  const terms = ['from', 'to', 'subject', 'query'].filter(
    (t) => searchTerms[t]
  );
  return terms.length >= 2;
}

/** One request's shape: where it went and what it asked. */
function requestShape(endpoint, params) {
  return `${endpoint} ${requestKey(params || {})}`;
}

/**
 * Whether the search should stop at this outright failure (#419): nothing
 * has succeeded, and either Graph asked for a longer wait than the client
 * gives (429), or there were outright failures on two different request
 * shapes, or two the client had already retried. A single 5xx can be about
 * one shape (a degraded `$search`, an expensive combined filter), so it
 * alone lets the next step try; an outage still ends after two or three
 * requests rather than every step's retries.
 */
function isOutage(tally, error, shape) {
  if (tally.succeeded > 0 || !isOutrightFailure(error)) return false;
  if (isLongThrottle(error)) return true;
  const retried = wasRetried(error);
  const earlier = tally.outright;
  tally.outright = [...earlier, { shape, retried }];
  return earlier.some((e) => e.shape !== shape || (e.retried && retried));
}

/**
 * A page Graph refused with a 4xx. A 408 or 429 may pass on a retry.
 */
function isRefusedPage(error) {
  const { status } = failureDetails(error);
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * `callGraphAPIPaginated`, counted in the current search's tally. Every
 * request the ladder makes goes through here. On an outage (isOutage) the
 * whole ladder stops: every later step would fail the same way, each after
 * the client's own retries (#419).
 *
 * A read of several pages whose later page fails (a `to` scan reads 50 at a
 * time) is not thrown away (#413 R1): each page that answered counts as a
 * success, so the failure is neither "no request succeeded" nor the start of
 * an outage, and the rows read come back with `_pageFailure` (the error).
 * Keep the paging hint when Graph cuts a list short or asks us to wait
 * (#558, #419). Other failures get only the failure note. A 401 or 403
 * still stops the search.
 */
async function graphPage(token, method, path, params, count, options) {
  const tally = graphTally.getStore();
  if (tally?.retryAfter) throw tally.failure;
  try {
    const response = await callGraphAPIPaginated(
      token,
      method,
      path,
      params,
      count,
      options?.onePage ? options : { messageIds: new Set(), ...options }
    );
    if (tally) tally.succeeded++;
    return response;
  } catch (error) {
    if (error instanceof SearchAbort) throw error;
    // Nothing more is sent for a cancelled call (#506), whatever was read.
    if (isCancelled(error)) throw new SearchAbort('cancelled', error);
    const kind = classifyFailure(error);
    const read = error?.partial?.pages > 0 ? error.partial : null;
    if (tally && read) tally.succeeded += read.pages;
    if (tally && kind === 'failure') tally.failure = error;
    // A long wait ends even a search that already has matches (#419).
    if (tally && isLongThrottle(error)) {
      tally.retryAfter = error.retryAfter;
    }
    if (tally && kind === 'refusal') tally.refusal = error;
    if (tally && isOutage(tally, error, requestShape(path, params))) {
      throw new SearchAbort('unanswered', error);
    }
    if (read && kind !== 'auth' && kind !== 'forbidden') {
      if (tally) tally.pageFailure = error;
      return {
        value: read.value || [],
        _pageFailure: error,
        hasMore: Boolean(error.listReason || isLongThrottle(error)),
      };
    }
    throw error;
  }
}

/**
 * Finish a read a failed page cut short below `count`, for a search with no
 * later step to find the rest (#421): ask for that page once more, by its own
 * link, so nothing already read is read again. Not after a failure the client
 * had already retried (429, 503, 504, a timeout), which another request would
 * only add to, nor one that won't pass (a 4xx). A second failure keeps the
 * rows read; a 401 or 403 is thrown, as from any request.
 * @param {string} accessToken
 * @param {object} response - From `graphPage`
 * @param {number} maxCount - Requested result count
 * @returns {Promise<object>} The finished read, or `response` as it was
 */
async function finishRead(accessToken, response, maxCount) {
  const failure = response._pageFailure;
  const link = failure?.partial?.nextLink;
  const left = maxCount - response.value.length;
  if (!link || left <= 0) return response;
  if (!isOutrightFailure(failure) || wasRetried(failure)) return response;

  let rest;
  try {
    rest = await graphPage(accessToken, 'GET', link, {}, left, {
      messageIds: new Set(response.value.map(usableId).filter(Boolean)),
    });
  } catch (error) {
    const kind = classifyFailure(error);
    if (kind === 'auth' || kind === 'forbidden') throw error;
    log.debug(`The failed page failed again: ${error.message}`);
    return response;
  }
  const tally = graphTally.getStore();
  if (tally?.pageFailure === failure) delete tally.pageFailure;
  const value = [...response.value, ...(rest.value || [])];
  return {
    ...rest,
    value,
    ...(rest['@odata.count'] !== undefined && { '@odata.count': value.length }),
  };
}

// OUTLOOK_SEARCH_SCAN_LIMIT bounds the local scan independently of count.
// Across all folders, newer mail elsewhere can push an Inbox match outside
// that window. searchMetadata.truncated flags an incomplete scan (#554).
const CLIENT_SCAN_LIMIT = readScanLimit().limit;

/**
 * Search emails handler
 * @param {object} args - Tool arguments
 * @param {string} [args.folder] - Folder to search (default: inbox)
 * @param {number} [args.count] - Number of results (default: 10, max: 50)
 * @param {string} [args.outputVerbosity] - minimal, standard, or full (default: standard)
 * @param {string} [args.kqlQuery] - Raw KQL query for advanced users
 * @returns {object} - MCP response with Markdown formatted content
 */
async function handleSearchEmails(args) {
  const folder = args.folder || 'inbox';

  // F-17: accept `maxResults` as an alias for `count` in non-delta mode.
  // The schema declares both, but `maxResults` was only consumed by
  // the delta path, so callers passing `maxResults=5` to a normal
  // search saw their override silently ignored.
  const requestedCount =
    args.count ?? args.maxResults ?? DEFAULT_LIMITS.searchEmails;
  const verbosity = args.outputVerbosity || VERBOSITY.STANDARD;
  const query = (args.query || '').trim();
  const { from, to, subject } = trimSearchTerms(args);
  const hasAttachments = args.hasAttachments;
  const unreadOnly = args.unreadOnly;
  // Invalid boundaries must not silently turn a narrow search into a broad one.
  // Reject them before authentication or any mailbox request. (#400, #402)
  const dates = readReceivedWindow(args);
  if (dates.error) return dates.error;
  const { receivedAfter, receivedBefore } = dates.window;
  const searchAllFolders = args.searchAllFolders || false;
  // `searchExpression` is the accurate name — it's a Microsoft Graph $search
  // expression, not full KQL. `kqlQuery` is retained as a deprecated alias.
  // Trim so a whitespace-only value doesn't send `$search: '""'`. (#169)
  const kqlQuery =
    (args.searchExpression || '').trim() || (args.kqlQuery || '').trim();
  // Optional: scope the search to a shared/delegated mailbox rather than the
  // signed-in account. Accepts a custom/localized folder name or nested path.
  const sharedMailbox = namedMailbox(args);

  // Select fields based on verbosity — but never at the cost of correctness.
  // When more than one search term is supplied, the ladder may satisfy one
  // server-side and narrow by the rest locally (#229), and those matchers read
  // `toRecipients` and `bodyPreview`, which the `list` preset omits. Without
  // this, a `from`+`to` search would drop every row at default verbosity and
  // return "No emails found" — making `outputVerbosity`, a presentation
  // parameter, decide which messages are found.
  //
  // A SINGLE term needs the richer preset too when it is `to` or `query`. The
  // date/boolean rung applies no search term server-side, so it narrows by
  // every supplied term locally — and `filterToClientSide` reads
  // `toRecipients` while `filterQueryClientSide` reads `bodyPreview`, neither
  // of which the `list` preset requests. Left lean, those matchers see
  // `undefined` on every row and drop the entire result set.
  const searchTermCount = [query, from, to, subject].filter(Boolean).length;
  const needsMatcherFields = Boolean(to) || Boolean(query);
  // A `searchExpression` needs it as well: a translated `to:` term is matched
  // locally wherever Graph rejects the recipient filter, and the lean preset
  // also left `hasAttachments` out, so its results never showed the
  // attachment marker. (#333)
  const selectFields = getEmailFields(
    verbosity === VERBOSITY.FULL ||
      searchTermCount > 1 ||
      needsMatcherFields ||
      Boolean(kqlQuery)
      ? 'search'
      : 'list'
  );

  try {
    // Check both search paths before a possible token refresh (#543).
    const prefix = buildMailboxPrefix(sharedMailbox);
    const accessToken = await ensureAuthenticated();

    // Determine endpoint - search all folders or specific folder, scoped to
    // the signed-in account or a shared mailbox.
    let endpoint;
    if (searchAllFolders) {
      endpoint = `${prefix}/messages`;
      log.debug(
        `Searching across all mail folders${sharedMailbox ? ` in ${sharedMailbox}` : ''}`
      );
    } else {
      endpoint = await resolveFolderPath(accessToken, folder, sharedMailbox);
      log.debug(`Using endpoint: ${endpoint} for folder: ${folder}`);
    }

    // Execute progressive search with pagination
    const tally = { succeeded: 0, failure: null, refusal: null, outright: [] };
    const response = await graphTally.run(tally, () =>
      searchCopied(
        { query, from, to, subject, kqlQuery },
        // A `searchExpression` takes the place of the others, as written.
        kqlQuery ? [] : SEARCH_TERM_KEYS,
        (terms) =>
          progressiveSearch(
            endpoint,
            accessToken,
            terms,
            { hasAttachments, unreadOnly, receivedAfter, receivedBefore },
            requestedCount,
            selectFields
          ),
        (result) => tally.retryAfter || result?.value?.length > 0,
        noteBothSearches
      )
    );
    // Every request failed (refusals aside): nothing was searched, so say
    // so as an error rather than "No emails found" (#413). One success, even
    // an empty answer, keeps the result and its partial-coverage note.
    const unanswered = tally.succeeded === 0 && !(response?.value?.length > 0);
    if (unanswered && tally.failure) {
      throw new SearchAbort('unanswered', tally.failure);
    }
    // Every request was refused as a shape Graph doesn't support, and no
    // local scan ran: nothing was searched either (#413, live F1). A
    // `searchExpression` Graph rejected as bad KQL keeps its own message,
    // which already says nothing was searched (#340).
    if (
      unanswered &&
      tally.refusal &&
      response?._searchInfo?.kqlRejected === undefined
    ) {
      throw new SearchAbort('refused', tally.refusal);
    }

    // A later page failed after earlier ones answered (#413 R1): their rows
    // were kept, but the search did not read everything it meant to.
    const info = response?._searchInfo;
    if (tally.pageFailure && info && info.kqlRejected === undefined) {
      const label =
        tally.pageFailure.listReason || failureLabel(tally.pageFailure);
      if (!info.incomplete) info.failure = label;
      info.incomplete = true;
      // A 4xx on a later page won't pass on a rerun: the advice changes.
      if (info.failure === label && isRefusedPage(tally.pageFailure)) {
        info.pageRefused = true;
      }
    }

    // Keep folder refusals even if another step or spelling answered (#607).
    if (tally.deniedFolders && info) {
      info.incomplete = true;
      info.deniedFolders = [...tally.deniedFolders.keys()];
      info.retryFolder = [...(tally.retryFolders || [])].find(
        (name) => !tally.deniedFolders.has(name)
      );
      const labels = new Set(tally.deniedFolders.values());
      if (info.failure) labels.add(info.failure);
      info.failure = [...labels].join(', ');
    }

    // A long 429 cut the search short: the note says how long to wait (N3).
    if (tally.retryAfter && info) {
      info.incomplete = true;
      info.failure ||= failureLabel(tally.failure);
      info.retryAfter = tally.retryAfter;
      info.unsearchedFolders = tally.unsearchedFolders;
      if (tally.unsearchedFolders?.length) tally.bodySpan = null;
    }

    // A fallback cannot supply a total or a date for unread bodies (#568).
    if (tally.bodySpan !== undefined && info) {
      delete response['@odata.count'];
      if (!hadMore(response)) {
        response._readSpan = nearerSpan(response._readSpan, tally.bodySpan);
      }
      response.hasMore = true;
      info.undated ||= !tally.bodySpan;
      info.partlyReadSpan = nearerSpan(info.partlyReadSpan, tally.bodySpan);
      info.bodyStopped = true;
    }

    // Label the scope accurately — a cross-folder search is not "inbox". (#169)
    const scopeLabel = searchAllFolders
      ? 'all folders'
      : folderShown(args.folder) || folder;
    return formatSearchResults(
      response,
      scopeLabel,
      verbosity,
      searchAllFolders,
      requestedCount,
      // Not when `to` is already given: the caller has the recipient filter.
      {
        sentItemsFrom:
          !kqlQuery && Boolean(from) && !to && isSentItemsEndpoint(endpoint),
        sentItems: isSentItemsEndpoint(endpoint),
        // Filters already narrowing the search, left out of the advice. (#368)
        inUse: {
          dates: Boolean(receivedAfter || receivedBefore),
          folder: !searchAllFolders,
          from: Boolean(from),
          to: Boolean(to),
        },
      }
    );
  } catch (error) {
    // Handle authentication errors
    if (error.message === 'Authentication required') {
      return authRequiredError();
    }
    const abort = error instanceof SearchAbort ? error : null;
    const cause = abort?.cause || error;
    const kind = abort?.kind || classifyFailure(error);
    // A folder given as an ID: a 404/400 is about it, and the step names
    // `folder` (P4).
    const folderIsId = !searchAllFolders && looksLikeFolderId(folder);
    if (kind === 'auth') return authRequiredError();
    if (kind === 'forbidden') return forbiddenError(cause, sharedMailbox);
    // Whatever step it stopped at, the search isn't what to change (#499).
    if (isUnknownMailbox(cause, sharedMailbox)) {
      return graphFailureError(cause, 'Error searching emails', {
        sharedMailbox,
      });
    }
    if (kind === 'unfilterable') return unfilterableError(abort);
    // The ladder stopped at its first outright failure (#419). With no
    // search term, that was the one request applying the date or boolean
    // filters (or a plain listing): report it as those paths always have.
    const noSearchTerm = !(query || from || to || subject || kqlQuery);
    if (kind === 'cancelled') {
      return toolError('Search stopped: the call was cancelled.', {
        nextStep: 'Repeat the search if it is still wanted.',
      });
    }
    if (kind === 'unanswered' && noSearchTerm) {
      const filters = activeWindowFilters({
        hasAttachments,
        unreadOnly,
        receivedAfter,
        receivedBefore,
      });
      if (filters.length > 0) return unfilterableError({ cause, filters });
      return graphFailureError(cause, 'Error searching emails', {
        sharedMailbox,
        refused: 'search',
        ...folderIdOptions(folderIsId, 'folder'),
      });
    }
    if (kind === 'unanswered') {
      // The client's own refusal sent nothing: it shows its own text, about
      // the folder ID. Graph failures get the next step for their status:
      // retry advice only for what may pass (5xx, 429, a timeout), never for
      // a 400 or 404.
      if (localRefusal(cause)) {
        return graphFailureError(cause, 'Error searching emails', {
          nextStep: STALE_ID_NEXT_STEP,
        });
      }
      return graphFailureError(
        cause,
        "Couldn't search the mailbox: no request to Microsoft Graph succeeded",
        {
          sharedMailbox,
          refused: 'search',
          byStatus: {
            400: SEARCH_REFUSED_NEXT_STEP,
            404: folderIsId ? folderIdNextStep('folder') : STALE_ID_NEXT_STEP,
          },
          // A malformed ID, not a search shape Graph refused.
          ...(folderIsId && {
            byCode: { ErrorInvalidIdMalformed: folderIdNextStep('folder') },
          }),
        }
      );
    }

    if (kind === 'refused') {
      return toolError(
        `Couldn't search the mailbox: Microsoft Graph refused every form of this search (${failureLabel(cause)}), so nothing was searched.`,
        {
          nextStep: searchShapeNextStep({
            query: Boolean(query),
            kqlQuery: Boolean(kqlQuery),
            allFolders: Boolean(searchAllFolders),
            window: Boolean(receivedAfter || receivedBefore),
          }),
        }
      );
    }

    // Anything else by status and code only (#408).
    return graphFailureError(cause, 'Error searching emails', {
      sharedMailbox,
      refused: 'search',
      ...folderIdOptions(folderIsId, 'folder'),
    });
  }
}

/** Whether a search left mail it could not check. */
const leftUnchecked = ({ _searchInfo: info = {}, _partialNarrowing }) =>
  Boolean(
    _partialNarrowing ||
    info.truncated ||
    info.narrowedCandidates ||
    info.scanCutShort ||
    info.leftOutUnread ||
    info.searchWindowPartlyRead ||
    info.searchWindowUnreached
  );

/** Where what a search left unchecked starts, or null when no date says. */
const uncheckedFrom = ({ _searchInfo: info, _readSpan }) =>
  [info.unreadSpan, info.partlyReadSpan, _readSpan].reduce(nearerSpan, null);

/**
 * For a search made two ways (`searchCopied`): every step tried goes on the
 * result returned, with the filters as the caller gave them, and it says what
 * either search left unchecked. When neither found anything, the one that
 * left mail unchecked is returned.
 */
function noteBothSearches(found, both) {
  const none = !(found.value?.length > 0);
  const result = (none && both.find(leftUnchecked)) || found;
  const infos = both.map((response) => response._searchInfo);
  if (!infos.every(Boolean)) return result;
  const strategies = infos.flatMap((info) => info.strategies);
  const cutShort = infos.find((info) => info.incomplete);
  const info = result._searchInfo;
  Object.assign(info, {
    strategies,
    attemptsCount: strategies.length,
    originalTerms: infos[0].originalTerms,
    // No date reaches what a failed request missed.
    ...(cutShort && {
      incomplete: true,
      failure: cutShort.failure,
      undated: true,
    }),
  });
  const other = both.find((response) => response !== result);
  info.bodySearchWithoutDates ||= other._searchInfo.bodySearchWithoutDates;
  if (leftUnchecked(other)) {
    const spans = both.filter(leftUnchecked).map(uncheckedFrom);
    // Where no date reaches what one of them left, none is given for the two.
    if (spans.includes(null)) info.undated = true;
    if (!leftUnchecked(result)) info.otherUnchecked = true;
    info.partlyReadSpan = spans.reduce(nearerSpan, null);
  }
  return result;
}

/**
 * Whether a resolved endpoint is a Sent Items folder (`sent`, `sentitems` or
 * `Sent Items`, in any mailbox). A folder given by raw ID is not recognised:
 * telling would take another request.
 */
function isSentItemsEndpoint(endpoint) {
  return /\/mailFolders\/sentitems\/messages$/i.test(String(endpoint || ''));
}

/**
 * Hint for a `from` search in Sent Items, where every message is from the
 * mailbox itself, so the caller most likely meant the recipient. (#117)
 */
const SENT_ITEMS_FROM_HINT =
  'Every message in Sent Items was sent from this mailbox, so `from` usually matches only its own name or address. To filter by recipient, use `to`';

/**
 * Only date or boolean filters were given and the one request that applies
 * them did not succeed. Listing recent mail without them would present
 * unfiltered mail as a filtered result, so say what happened.
 */
function unfilterableError({ cause, filters }) {
  if (cause?.listReason) {
    return graphFailureError(cause, 'Error searching emails');
  }
  const refused = classifyFailure(cause) === 'refusal';
  const why = refused
    ? 'Microsoft Graph refused the request'
    : 'the request to Microsoft Graph failed';
  // Only a temporary failure calls for waiting and trying again (#567).
  let nextStep;
  if (refused) {
    nextStep = 'Add `from` or `subject` to use a different request.';
  } else if (failureDetails(cause).status === 404) {
    nextStep = STALE_ID_NEXT_STEP;
  } else if (isRefusedPage(cause)) {
    nextStep = SEARCH_REFUSED_NEXT_STEP;
  } else {
    nextStep = retryNextStep(cause);
  }
  return toolError(
    `The search could not be completed: ${why} (${failureLabel(cause)}), so ${listParams(filters)} could not be applied. No results are shown, because recent mail without ${filters.length === 1 ? 'that filter' : 'those filters'} would not be what was asked for.`,
    { nextStep }
  );
}

/** Field prefixes a `searchExpression` can be translated into OData filters. */
const TRANSLATABLE_KQL_FIELDS = new Set(['from', 'to', 'subject']);

/**
 * Parse a `searchExpression` that consists purely of recognised field-scoped
 * terms, e.g. `from:info@example.com` or `subject:"Quarterly Report"`. (#217)
 *
 * Unscoped `$search` works fine on personal Outlook.com accounts; only the
 * field-scoped forms come back empty. Those same messages are reachable
 * through the OData filters the ladder already builds, so a recognised
 * expression can be translated and retried rather than reported as absent.
 *
 * This parser is deliberately strict, and returns null for anything it does
 * not fully understand — free text, `AND`/`OR`/`NOT`, parentheses, unknown
 * prefixes, a repeated field, or free text mixed in with a scoped term. That
 * keeps the terminal no-fallthrough behaviour for every expression whose
 * meaning we cannot reproduce exactly, which is what #169 V37-F-1 shipped to
 * guarantee. Translating a half-understood expression would reintroduce it.
 *
 * @param {string} expression - The trimmed raw search expression
 * @returns {object|null} - Search terms to retry with, or null if not translatable
 */
function parseFieldScopedExpression(expression) {
  const trimmed = (expression || '').trim();
  if (!trimmed) return null;

  const terms = {};
  let i = 0;

  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    if (i >= trimmed.length) break;

    // Every token must be `field:value`. A token without a colon is free
    // text; a colon further along belongs to a later token, and the slice
    // then carries whitespace or an operator, which fails the field check.
    const colon = trimmed.indexOf(':', i);
    if (colon === -1) return null;

    const field = trimmed.slice(i, colon).toLowerCase();
    if (!TRANSLATABLE_KQL_FIELDS.has(field)) return null;
    if (terms[field]) return null; // repeated field — ambiguous, don't guess
    i = colon + 1;

    let value;
    if (trimmed[i] === '"') {
      const end = trimmed.indexOf('"', i + 1);
      if (end === -1) return null; // unbalanced quote
      value = trimmed.slice(i + 1, end);
      i = end + 1;
      // A quoted value must be followed by whitespace or end-of-string.
      if (i < trimmed.length && !/\s/.test(trimmed[i])) return null;
    } else {
      let end = i;
      while (end < trimmed.length && !/\s/.test(trimmed[end])) end++;
      value = trimmed.slice(i, end);
      i = end;
    }

    if (!value) return null;
    // Wildcards and grouping mean something in KQL that an OData `eq` or
    // `contains` does not reproduce. Rather than translate them literally,
    // decline the whole expression.
    if (/[()*]/.test(value)) return null;
    terms[field] = value;
  }

  return Object.keys(terms).length > 0 ? terms : null;
}

/**
 * Retry a field-scoped `searchExpression` as OData filters, down the normal
 * ladder. Returns null when the expression is not translatable, which keeps
 * the terminal no-fallthrough behaviour #169 V37-F-1 shipped. (#217)
 *
 * @param {object} ctx - Everything the retry needs from the raw-KQL branch
 * @returns {Promise<object|null>} - A merged response, or null if untranslatable
 */
async function retryFieldScopedExpression(ctx) {
  const {
    endpoint,
    accessToken,
    trimmedKql,
    kqlForSearch,
    searchTerms,
    filterTerms,
    maxCount,
    selectFields,
    searchAttempts,
  } = ctx;

  // A caller who already quoted the whole expression gets the same retry as
  // one who didn't: translate what is inside the quotes. (#333)
  const translated = parseFieldScopedExpression(
    isWholeQuotedSearch(trimmedKql)
      ? trimmedKql.slice(1, -1).replace(/\\(.)/g, '$1')
      : trimmedKql
  );
  if (!translated) return null;

  log.debug(
    `Retrying field-scoped searchExpression as OData filters: ${JSON.stringify(translated)}`
  );
  const retry = await progressiveSearch(
    endpoint,
    accessToken,
    translated,
    filterTerms,
    maxCount,
    selectFields
  );
  const retryCount = retry.value?.length || 0;
  const strategies = [
    ...searchAttempts,
    ...(retry._searchInfo?.strategies || []),
    // Last, so finalStrategy names the translation rather than whichever rung
    // of the ladder happened to answer it.
    'raw-kql-translated',
  ];
  retry._searchInfo = {
    ...retry._searchInfo,
    attemptsCount: strategies.length,
    strategies,
    // Report what the caller actually asked for, not the rewrite.
    originalTerms: searchTerms,
    filterTerms,
    kqlApplied: kqlForSearch,
    kqlTranslatedTo: translated,
    appliedTerms: ['kqlQuery'],
    noResults: retryCount === 0,
  };
  return retry;
}

/**
 * Execute a search with progressively simpler fallback strategies
 * @param {string} endpoint - API endpoint
 * @param {string} accessToken - Access token
 * @param {object} searchTerms - Search terms (query, from, to, subject, kqlQuery)
 * @param {object} filterTerms - Filter terms (hasAttachments, unreadOnly)
 * @param {number} maxCount - Maximum number of results to retrieve
 * @param {string} selectFields - Comma-separated field list for $select
 * @returns {Promise<object>} - Search results
 */
async function progressiveSearch(
  endpoint,
  accessToken,
  searchTerms,
  filterTerms,
  maxCount,
  selectFields
) {
  // Populated by the client-side fallback with its scan coverage so the final
  // no-results response can still disclose whether the scan was bounded. (#169)
  const scanState = {};
  const response = await runSearchLadder(
    endpoint,
    accessToken,
    searchTerms,
    filterTerms,
    maxCount,
    selectFields,
    scanState
  );
  const scan = scanState.pendingScan;
  let result = response;
  if (scan) {
    result = response?.value?.length
      ? mergeSearchResults(response, scan, maxCount)
      : mergeSearchResults(scan, null, maxCount);
  }
  // The folder reads can be the only hits, or can leave bodies unread
  // even when a subject matched. Keep the local scan's limits too (#566).
  const extra = scanState.leftOut;
  if (extra && result.value.length) {
    if (response !== extra) {
      result = mergeSearchResults(result, extra, maxCount);
    }
    if (scanState.candidatesScanned !== undefined) {
      Object.assign(result._searchInfo, scanCoverage(scanState));
      result._readSpan = nearerSpan(result._readSpan, scanState.unreadSpan);
    }
  }
  // A later fallback can find matches, but cannot finish this read (#566).
  if (scanState.pagingStopped) {
    result.hasMore = true;
    result._searchInfo.pagingStopped = scanState.pagingStopped.reason;
    result._partialNarrowing ||= scanState.pagingStopped;
  }
  // `$search` was read to its paging limit without reaching the date window,
  // and a later step answered: say so on whatever that step returned. (#261)
  if (scanState.searchWindowUnreached && result?._searchInfo) {
    result._searchInfo.searchWindowUnreached = scanState.searchWindowUnreached;
  }
  // The same when it was read inside the window, but not to its end. (#339)
  if (scanState.searchWindowPartlyRead && result?._searchInfo) {
    result._searchInfo.searchWindowPartlyRead =
      scanState.searchWindowPartlyRead;
  }
  // A fallback's date can skip bodies the first read never reached (#568).
  if (scanState.bodySearchWithoutDates) {
    result._searchInfo.bodySearchWithoutDates = true;
  }
  if (scanState.partlyReadSpan && result?._searchInfo) {
    result._searchInfo.partlyReadSpan = scanState.partlyReadSpan;
  }
  // The `query` step reads subjects only, so what it found can leave out a
  // message with the words in its body, unless `$search` read bodies. (#492)
  if (scanState.subjectStepFound && !scanState.searchAnswered) {
    result._searchInfo.bodiesUnread = true;
  }
  // A step failed without answering and a later one answered: its results
  // are a fallback's, so mark them rather than present them as complete.
  if (scanState.incomplete && result?._searchInfo) {
    result._searchInfo.incomplete = true;
    result._searchInfo.failure =
      result._searchInfo.failure || scanState.failure;
  }
  return result;
}

/**
 * Whether the date/boolean-only step can read anything a local scan didn't.
 * It runs only with a date or boolean filter, and not after a scan that read
 * everything in scope. A scan that read the date window server-side and
 * stopped at its limit already covered the newest `count` messages of that
 * window: the step would re-read them and advise raising `count`, which
 * can't reach older mail (#368). With a boolean filter it reads a narrower
 * set, so it runs. A windowed scan a failed page stopped, or that Graph cut
 * short, read the window's newest messages first: once it read `count` of
 * them the step would only re-read them (S1r). Below `count` it is the only
 * read of the rest, so it runs (#413 O2). If it matches nothing, the
 * no-results advice leaves out raising `count` (`buildNoResultsSuggestions`);
 * a result it does return may still say "Raise `count`" when `count` is below
 * 50, where a higher `count` reads further. Nor does it run once `$search`
 * and the subject step have settled a `query` (#371).
 * @param {object} scanState - The ladder's scan side-channel
 * @param {object} filterTerms - Date and boolean filters
 * @param {number} maxCount - Requested result count
 * @returns {boolean}
 */
function dateStepReadsMore(scanState, filterTerms, maxCount) {
  const hasBooleanFilters =
    filterTerms.hasAttachments === true || filterTerms.unreadOnly === true;
  const hasDateFilters = Boolean(
    filterTerms.receivedAfter || filterTerms.receivedBefore
  );
  const windowScanCovers =
    scanState.scanWindowRead &&
    !hasBooleanFilters &&
    scanState.candidatesScanned >= maxCount &&
    (scanState.truncated || scanState.scanStopped || scanState.scanCutShort);
  return (
    (hasBooleanFilters || hasDateFilters) &&
    !scanState.scanComplete &&
    !scanState.searchSettled &&
    !windowScanCovers
  );
}

/**
 * Combine matches under one limit (#565). A total or page link belongs
 * only to the read it came from. Keep both on an unchanged read alone.
 */
function mergeSearchResults(result, held, maxCount) {
  const rows = newestFirstUnique([...result.value, ...(held?.value || [])]);
  const value = rows.slice(0, maxCount);
  const merged = { ...result, value };
  const cut = rows.length > maxCount;

  // Folder numbers refer to the displayed rows, including any gaps (#371).
  if (result._searchInfo?.foundIn || held?._searchInfo?.foundIn) {
    const folderOf = new Map();
    for (const read of [held, result]) {
      read?._searchInfo?.foundIn?.forEach((name, i) => {
        if (name) folderOf.set(usableId(read.value[i]) || read.value[i], name);
      });
    }
    const foundIn = value.map((m) => folderOf.get(usableId(m) || m));
    merged._searchInfo = { ...result._searchInfo };
    if (foundIn.some(Boolean)) merged._searchInfo.foundIn = foundIn;
    else delete merged._searchInfo.foundIn;
  }

  if (!held && value.length === result.value.length) return merged;
  delete merged['@odata.count'];
  delete merged['@odata.nextLink'];
  if (cut || hadMore(result) || hadMore(held)) merged.hasMore = true;
  if (cut || held?.moreSeen) merged.moreSeen = true;

  // Start at the nearer end. With moreSeen, endOfRead also checks the
  // oldest row shown so the date cannot skip a match we cut (#530).
  const stoppedAt = (read) =>
    hadMore(read) && pagesBackByDate(read) ? endOfRead(read) : read?._readSpan;
  merged._readSpan = nearerSpan(stoppedAt(result), stoppedAt(held));
  merged._partialNarrowing ||= held?._partialNarrowing;

  // Only rows unique to the unsorted read can leave a gap (#435).
  if (held?._unsortedPage && !result._unsortedPage) {
    const answered = new Set(result.value.map((m) => m.id));
    if (value.some((m) => !answered.has(m.id))) {
      merged._unsortedPage = held._unsortedPage;
    }
  }

  // A local scan's coverage stays reported whichever was held first.
  const info = held?._searchInfo;
  if (info?.candidatesScanned !== undefined) {
    merged._searchInfo = { ...merged._searchInfo, ...scanCoverage(info) };
  }
  return merged;
}

function scanCoverage(info) {
  return {
    candidatesScanned: info.candidatesScanned,
    scanLimit: info.scanLimit,
    truncated: info.truncated,
    ...(info.scanStopped && { scanStopped: true }),
    ...(info.scanCutShort && { scanCutShort: true }),
    ...(info.scanWindowRead && { scanWindowRead: true }),
  };
}

/** Keep partial matches while later steps run, with the attempts so far. */
function holdBack(scanState, result, searchAttempts, maxCount) {
  const held = mergeSearchResults(result, scanState.pendingScan, maxCount);
  held._searchInfo = {
    ...held._searchInfo,
    strategies: [...searchAttempts],
    attemptsCount: searchAttempts.length,
  };
  scanState.pendingScan = held;
}

/**
 * Whether the step after the plain combined read would send the same
 * request: with no search term the date step reads the same window, and
 * with one `from` or `subject` its single-term step sends the combined
 * filter again. Holding a read for that step can't add anything.
 * @param {object} searchTerms - Search terms
 * @returns {boolean}
 */
function nextStepRepeatsCombined(searchTerms) {
  const terms = SEARCH_TERM_KEYS.filter((t) => searchTerms[t]);
  return (
    terms.length === 0 ||
    (terms.length === 1 && (terms[0] === 'from' || terms[0] === 'subject'))
  );
}

/** The ladder itself; see progressiveSearch. */
async function runSearchLadder(
  endpoint,
  accessToken,
  searchTerms,
  filterTerms,
  maxCount,
  selectFields,
  scanState
) {
  // Track search strategies attempted
  const searchAttempts = [];
  const tally = graphTally.getStore();

  // 0. If raw KQL query provided, use it directly. The kqlQuery branch
  //    *terminates* — if Graph returns 0 (or throws), we surface that
  //    explicitly rather than falling through to combined-search, which
  //    would drop the user's filter and return unrelated recent emails
  //    with a misleading "combined-search" strategy line. (#169)
  if (searchTerms.kqlQuery) {
    // Graph reads KQL (operators, `received>=…`, mixed terms) only when the
    // whole expression is one double-quoted string. Unquoted, a multi-word
    // expression comes back as the newest mail, unfiltered, and a comparison
    // is a 400. So the expression is sent quoted: as written when it already
    // is one quoted string, otherwise wrapped with the caller's own `"` and
    // `\` escaped (`body:"a b"` becomes `"body:\"a b\""`, never the broken
    // `"body:"a b""` of #169 V37-F-1). (#333)
    //
    // The exception is an expression made only of `from:`/`to:`/`subject:`
    // terms. It keeps the v3.14.1 sequence, as written first and then the
    // OData filters, so its results (substring match, every folder searched,
    // date and boolean params applied by the filters) do not change in a
    // patch release. Which of the two should answer it waits on a Microsoft
    // 365 test matrix (#334).
    const trimmedKql = searchTerms.kqlQuery.trim();
    const kqlForSearch = parseFieldScopedExpression(trimmedKql)
      ? trimmedKql
      : quoteSearchExpression(trimmedKql);

    // Graph rejects an unquoted field scope on personal accounts ("Syntax
    // error: character ':' is not valid") and some tenants answer it with
    // nothing, so the translated retry is reachable from the catch and from
    // the empty path.
    const translationContext = {
      endpoint,
      accessToken,
      trimmedKql,
      kqlForSearch,
      searchTerms,
      filterTerms,
      maxCount,
      selectFields,
      searchAttempts,
    };

    try {
      log.debug(`Attempting raw KQL search: ${kqlForSearch}`);
      searchAttempts.push('raw-kql');

      const kqlParams = {
        $top: Math.min(50, maxCount),
        $select: selectFields,
        $search: kqlForSearch,
      };

      const response = await finishRead(
        accessToken,
        await graphPage(accessToken, 'GET', endpoint, kqlParams, maxCount),
        maxCount
      );
      log.debug(
        `Raw KQL search complete: ${response.value?.length || 0} results`
      );
      const matched = response.value?.length || 0;
      response._searchInfo = {
        attemptsCount: searchAttempts.length,
        strategies: searchAttempts,
        originalTerms: searchTerms,
        filterTerms: filterTerms,
        kqlApplied: kqlForSearch,
        appliedTerms: ['kqlQuery'],
        // `$search` carries no `$filter`, so the date/boolean window never
        // reached Graph. Report it rather than imply it was applied. (#329)
        ignoredFilters: activeWindowFilters(filterTerms),
        // noResults flips on the helpful "Suggestions" block in the
        // formatter — without it, an empty kqlQuery result would render
        // the bare "No emails found matching your search criteria" line
        // with no guidance.
        noResults: matched === 0,
      };
      // Empty-but-successful is the other #217 shape: some tenants answer a
      // field-scoped expression with 0 rather than a 400.
      if (matched === 0 && !tally?.retryAfter) {
        // Guarded like the error path below: if the translated ladder threw,
        // an unguarded call here would land in the catch and run the whole
        // retry a second time.
        try {
          const retry = await retryFieldScopedExpression(translationContext);
          if (retry) return retry;
        } catch (retryError) {
          if (retryError instanceof SearchAbort) throw retryError;
          log.debug(`Translated retry failed: ${retryError.message}`);
        }
      }

      // Otherwise always return — never silently fall through to a path that
      // would ignore kqlQuery and return unrelated emails.
      return response;
    } catch (error) {
      // A 401 or 403 stops here; a failure (not a refusal) leaves the search
      // incomplete whatever the translated retry finds.
      noteFailure(scanState, error);
      const refused = classifyFailure(error) === 'refusal';
      log.debug(`Raw KQL search failed: ${error.message}`);
      searchAttempts.push('raw-kql-error');

      // A field-scoped expression is what Graph rejects here on personal
      // accounts. Translating and retrying beats reporting mail that plainly
      // exists as absent — the same messages come back from the equivalent
      // OData filter. Anything untranslatable still surfaces the error. (#217)
      try {
        const retry = await retryFieldScopedExpression(translationContext);
        if (retry) {
          retry._searchInfo.kqlError = error.message;
          return retry;
        }
      } catch (retryError) {
        if (retryError instanceof SearchAbort) throw retryError;
        log.debug(`Translated retry also failed: ${retryError.message}`);
      }

      // Surface the failure rather than masking it with unrelated results.
      return {
        value: [],
        _searchInfo: {
          attemptsCount: searchAttempts.length,
          strategies: searchAttempts,
          originalTerms: searchTerms,
          filterTerms: filterTerms,
          kqlError: error.message,
          // Graph's own reason, when it rejected the expression itself.
          // Nothing was searched then, so the result is incomplete too. (#340)
          ...(refused && {
            kqlRejected: graphErrorMessage(error),
            incomplete: true,
          }),
          appliedTerms: ['kqlQuery'],
          ignoredFilters: activeWindowFilters(filterTerms),
          noResults: true,
          ...(scanState.incomplete && {
            incomplete: true,
            failure: scanState.failure,
          }),
        },
      };
    }
  }

  // Check if we have any actual search terms (not just boolean filters)
  const hasSearchTerms =
    searchTerms.query ||
    searchTerms.from ||
    searchTerms.to ||
    searchTerms.subject;

  // The combined step's request when it answered with no rows. A single-term
  // step that would send exactly the same request (only `from` or `subject`
  // given) can't find anything else, so it isn't sent again: on an empty
  // result the sorted shape costs about 2 s per request (#364).
  let emptyCombinedRequest = null;
  // The combined step's request when Graph refused it (400). A single-term
  // step that would send exactly that request is refused the same way: a
  // `to` search on a personal account sent the recipient lambda twice (#376).
  let refusedCombinedRequest = null;
  // The combined step's request when it failed outright after the client's
  // own retries (503/504/429, a timeout). A single-term step that would send
  // exactly that request goes on to its next shape instead (N6).
  let failedCombinedRequest = null;
  // Asks the two folders an all-folders `$search` leaves out the same thing.
  let leftOutSearch = null;

  // 1. Try combined search (most specific) — skip if only boolean filters
  if (
    !hasSearchTerms &&
    (filterTerms.hasAttachments === true || filterTerms.unreadOnly === true)
  ) {
    // Skip directly to boolean-only filter (step 3) — combined search is redundant
    log.debug('Only boolean filters provided, skipping combined search');
  } else {
    // `query` with `from`/`to`/`subject`: Graph takes `$search` only on its
    // own, so the structured terms go out as the `$filter` (the narrower set)
    // and `query` is matched locally, rather than narrowing a `$search` page
    // of mostly other senders. (#261 follow-up)
    const structuredQuery =
      Boolean(searchTerms.query) &&
      Boolean(searchTerms.from || searchTerms.to || searchTerms.subject);
    // Narrowing reads full pages, so a window costs few requests.
    const narrows =
      structuredQuery ||
      (Boolean(searchTerms.query) &&
        activeWindowFilters(filterTerms).length > 0);
    const pageSize = narrows ? NARROW_PAGE_SIZE : Math.min(50, maxCount);
    let combinedKey = null;
    try {
      const params = buildSearchParams(
        structuredQuery ? { ...searchTerms, query: undefined } : searchTerms,
        filterTerms,
        pageSize,
        selectFields
      );
      log.debug('Attempting combined search with params:', params);
      searchAttempts.push('combined-search');
      combinedKey = requestKey(params);

      const sendCombined = (request = params) =>
        graphPage(
          accessToken,
          'GET',
          endpoint,
          request,
          narrows ? pageSize : maxCount,
          { onePage: narrows || Boolean(params.$search) }
        );
      let response;
      const windowed =
        params.$search && windowedSearch(searchTerms.query, filterTerms);
      if (windowed) {
        try {
          response = await sendCombined({ ...params, $search: windowed });
        } catch (windowError) {
          // A SearchAbort has no status, so it is thrown on.
          if (failureDetails(windowError).status !== 400) throw windowError;
          log.debug('$search refused the date window; sending the words alone');
        }
      }
      const windowSent = Boolean(response);
      const sent = windowSent ? { ...params, $search: windowed } : params;
      try {
        response = response || (await sendCombined());
      } catch (firstError) {
        // With two or more terms no later step sends this request, and only
        // it returns the newest messages matching all of them: the
        // single-term steps sample a page of one term each and narrow it
        // locally. So after an outright failure (a blip, or a burst the
        // client already retried) it is sent once more. isOutage still ends
        // a real outage within three requests (P1, fifth live pass).
        if (
          firstError instanceof SearchAbort ||
          !resendsCombined(searchTerms, params) ||
          !isOutrightFailure(firstError)
        ) {
          throw firstError;
        }
        log.debug('Combined search failed outright; sending it once more');
        response = await sendCombined();
      }
      // Only an answered `$search` read message bodies (#492).
      if (params.$search) scanState.searchAnswered = true;
      // With `to` the filter goes out without a sort (buildSearchParams). (#435)
      if (params.$filter && !params.$orderby) {
        orderUnsortedPage(response, 'recipient');
      }
      const narrowCtx = {
        accessToken,
        pageSize,
        maxCount,
        searchTerms,
        filterTerms,
        searchAttempts,
        scanState,
        bodySearch: Boolean(params.$search),
        // Whether dates given with these words reach Graph: an earlier
        // `receivedBefore` then finds older mail (#339).
        datesReachGraph:
          !params.$search ||
          (!UNSAFE_BESIDE_CLAUSE.test(searchTerms.query || '') &&
            Boolean(windowSent || !windowed)),
      };
      // A narrowing read a failed page cut short below `count` is held, as
      // a single-term read is: the later steps run and are merged (#413).
      const finishOrHold = (narrowed) => {
        if (!(narrowed._readFailed && narrowed.value.length < maxCount)) {
          return narrowed;
        }
        holdBack(scanState, narrowed, searchAttempts, maxCount);
        return null;
      };
      // Without a term the date or recent-mail step repeats this sorted
      // read with the same window, fields and count. Boolean filters skip
      // the combined step, so a complete listing settles even a miss (#567).
      const completeListing =
        !hasSearchTerms && !response._pageFailure && !hadMore(response);
      if (params.$search) {
        const fromSearch = await narrowSearchPage(response, narrowCtx);
        // Only an answered all-folders search with no passing row needs
        // the two omitted folders, even if the read stopped early (#566).
        if (!fromSearch && !/\/mailFolders\//i.test(endpoint)) {
          tally.unsearchedFolders = LEFT_OUT_FOLDERS.map((f) => f.name);
          leftOutSearch = () => searchLeftOutFolders(endpoint, sent, narrowCtx);
        }
        const done = fromSearch && finishOrHold(fromSearch);
        if (done) return done;
      } else if (structuredQuery) {
        const fromFilter = await narrowStructuredPage(response, narrowCtx);
        const done = fromFilter && finishOrHold(fromFilter);
        if (done) return done;
      } else if (
        response.value &&
        (response.value.length > 0 || completeListing)
      ) {
        if (nextStepRepeatsCombined(searchTerms)) {
          response = await finishRead(accessToken, response, maxCount);
        }
        log.debug(
          `Combined search successful: found ${response.value.length} results`
        );
        response._searchInfo = {
          attemptsCount: searchAttempts.length,
          strategies: searchAttempts,
          originalTerms: searchTerms,
          filterTerms: filterTerms,
          // The combined $filter carried every supplied term. (#229)
          appliedTerms: SEARCH_TERM_KEYS.filter((t) => searchTerms[t]),
        };
        // Cut short by a failed page with fewer than `count`: v3.14.2 went
        // on to the single-term steps, so hold these and merge (#413 P1).
        // Not when the next step would send this same request again (a
        // date window alone, or one `from` or `subject`): in an outage that
        // fails too, and it can't find more (wave P review).
        if (
          !(response._pageFailure && response.value.length < maxCount) ||
          nextStepRepeatsCombined(searchTerms)
        ) {
          return response;
        }
        holdBack(scanState, response, searchAttempts, maxCount);
      } else if (!params.$search && !structuredQuery) {
        emptyCombinedRequest = requestKey(params);
      }
    } catch (error) {
      noteFailure(scanState, error);
      if (!structuredQuery && searchTerms.query) recordBodyStop(null);
      if (classifyFailure(error) === 'refusal' && combinedKey) {
        refusedCombinedRequest = combinedKey;
      }
      if (isOutrightFailure(error) && wasRetried(error) && combinedKey) {
        failedCombinedRequest = combinedKey;
      }
      log.debug(`Combined search failed: ${error.message}`);
    }
  }

  // 2. Try each search term individually, starting with most specific
  const searchPriority = ['from', 'to', 'subject', 'query'];

  for (const term of searchPriority) {
    if (tally?.retryAfter) break;
    if (!searchTerms[term]) {
      continue;
    }

    // Whether this step's request answered, in full, that nothing matches.
    let answeredEmpty = false;
    let subjectMatches;

    // 2a. Server-side single-term attempt (isolated try/catch — a failure
    // here just falls through to the one client-side fallback below).
    try {
      log.debug(`Attempting search with only ${term}: "${searchTerms[term]}"`);

      const simplifiedParams = {
        $top: Math.min(50, maxCount),
        $select: selectFields,
      };

      // Use $filter for from/to/subject (more reliable on personal accounts),
      // $search for free-text query only.
      // NOTE: $filter and $orderby cannot be used together on mailbox - Graph API limitation
      if (term === 'from') {
        simplifiedParams.$filter = buildFromFilter(searchTerms[term]);
      } else if (term === 'to') {
        simplifiedParams.$filter = buildToFilter(searchTerms[term]);
      } else if (term === 'subject') {
        // Use $filter with contains() — $search silently fails on personal MS accounts
        simplifiedParams.$filter = `contains(subject, '${escapeODataString(
          searchTerms[term]
        )}')`;
      } else if (term === 'query') {
        // On personal accounts, $search fails with 503. Use $filter with
        // contains(subject) as a best-effort fallback for free-text queries.
        // Split multi-word queries and AND a contains(subject) per word so a
        // query like "github token" matches a subject where the words are
        // non-contiguous ("[GitHub] ... personal access token"); single
        // words behave exactly as before. (#169)
        const queryWords = searchTerms[term]
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        simplifiedParams.$filter = queryWords
          .map((w) => `contains(subject, '${escapeODataString(w)}')`)
          .join(' and ');
      }

      // Sorted, with `receivedDateTime` leading, so the newest matches come
      // back: unsorted, Graph returns the oldest first. The recipient lambda
      // stays unsorted (unverified where Graph accepts it). If Graph refuses
      // the sort, the unsorted request this step always sent is retried.
      // Either way an unsorted page is put in date order locally. (#331, #435)
      const termClause = simplifiedParams.$filter;
      addBooleanFilters(simplifiedParams, filterTerms);
      const sortedParams =
        term === 'to'
          ? null
          : {
              ...simplifiedParams,
              $filter: [
                buildSearchParams({}, filterTerms, 1, selectFields).$filter ||
                  receivedFirstClauses()[0],
                termClause,
              ].join(' and '),
              $orderby: 'receivedDateTime desc',
            };

      const singleKey = requestKey(sortedParams || simplifiedParams);
      const sameAsCombined =
        emptyCombinedRequest !== null && singleKey === emptyCombinedRequest;
      // Only when this step sends nothing else: a refused sorted request
      // still has its unsorted retry to make.
      const sameAsRefused =
        !sortedParams &&
        refusedCombinedRequest !== null &&
        singleKey === refusedCombinedRequest;
      // The request combined-search sent and the client already retried
      // (503/504/429, a timeout): for `to`, whose step has a local scan
      // after it, not again; the scan is the next shape (N6). For `from`
      // and `subject` this request is the only one that returns the newest
      // matches (nothing after it can), so it is sent once more, and
      // isOutage ends a real outage there, after two requests. Its unsorted
      // shape would return Graph's oldest matches under a "refused to sort"
      // note, though Graph refused nothing (review).
      const sameAsFailed =
        !sortedParams &&
        failedCombinedRequest !== null &&
        singleKey === failedCombinedRequest;
      const alreadySent = sameAsCombined || sameAsRefused || sameAsFailed;
      if (alreadySent) {
        let outcome = 'with no results';
        if (sameAsRefused) outcome = 'which Graph refused';
        else if (sameAsFailed) outcome = 'which failed after retries';
        log.debug(
          `Search with only ${term} is the request combined-search already sent, ${outcome}; not sending it again`
        );
      } else {
        // Only a step that sends a request counts as attempted (#458).
        searchAttempts.push(`single-term-${term}`);
      }
      const response = alreadySent
        ? { value: [] }
        : await fetchSortedOrUnsorted(
            accessToken,
            endpoint,
            sortedParams,
            simplifiedParams,
            maxCount
          );
      answeredEmpty =
        !(response.value?.length > 0) &&
        !response._pageFailure &&
        !hadMore(response);
      if (response.value && response.value.length > 0) {
        // This $filter carried only `term`. Apply every other supplied search
        // term locally before returning — otherwise we hand back the
        // single-term superset while claiming the filter was applied. (#229)
        const narrowedPage = applySecondarySearchTerms(
          response.value,
          searchTerms,
          term
        );
        const { secondaryApplied } = narrowedPage;
        let { matched } = narrowedPage;
        const firstRead = response.value.length;
        let examined = firstRead;
        let secondRead = false;
        let bothEnds = false;
        let allRead = false;
        // The sorted page is the newest matches, and the other terms are
        // matched locally, so it can miss a match that sits in old mail.
        // When Graph had more than this page, also read the unsorted page
        // this step used to send (the oldest matches) and keep what passes
        // from either end: one more request for the other end of the range.
        // Not when the unsorted shape is what answered (that page already is
        // the oldest matches), nor when the newest page fills `count`.
        if (
          secondaryApplied.length > 0 &&
          sortedParams &&
          !response._unsortedPage &&
          matched.length < maxCount &&
          hadMore(response)
        ) {
          try {
            // Ask for the oldest matches outright. Unsorted, Graph usually
            // returns them, but not always: for the name-or-address `from`
            // filter it returned recent mail, so the "other end" was read
            // from the wrong place (#377). Only if Graph refuses the
            // ascending sort is the unsorted page used, and it counts as the
            // other end only when it really is older than the newest page.
            let rows;
            try {
              const oldest = await graphPage(
                accessToken,
                'GET',
                endpoint,
                { ...sortedParams, $orderby: 'receivedDateTime asc' },
                maxCount
              );
              rows = oldest.value || [];
              bothEnds = true;
              // Not for `query`: its filter covers subjects only, so every
              // message it matched is not every match (#435).
              allRead = term !== 'query' && pagesOverlap(response.value, rows);
            } catch (ascError) {
              if (classifyFailure(ascError) !== 'refusal') throw ascError;
              log.debug('Ascending sort refused, reading the unsorted page');
              const unsorted = await graphPage(
                accessToken,
                'GET',
                endpoint,
                simplifiedParams,
                maxCount
              );
              rows = unsorted.value || [];
              bothEnds = isOlderPage(rows, response.value);
            }
            secondRead = true;
            examined = newestFirstUnique([...response.value, ...rows]).length;
            const again = applySecondarySearchTerms(rows, searchTerms, term);
            matched = newestFirstUnique([...matched, ...again.matched]);
          } catch (oldestError) {
            noteFailure(scanState, oldestError);
            log.debug(`Unsorted ${term} page failed: ${oldestError.message}`);
          }
        }
        if (matched.length > 0) {
          const narrowing =
            secondaryApplied.length > 0
              ? ` after local ${secondaryApplied.join(', ')} narrowing of ${response.value.length}`
              : '';
          log.debug(
            `Search with ${term} successful: found ${matched.length} results${narrowing}`
          );
          narrowResponse(response, matched.slice(0, maxCount));
          if (term === 'query') scanState.subjectStepFound = true;
          if (matched.length > maxCount) response.moreSeen = true;
          if (allRead) {
            // Between them the two pages held every message the filter
            // matched, so only `count` can leave a match out (#435).
            delete response._partialNarrowing;
            delete response._readSpan;
            delete response['@odata.nextLink'];
            response.hasMore = matched.length > maxCount;
          } else if (bothEnds) {
            // Whatever lies between the two pages was not read.
            response.hasMore = true;
            response._partialNarrowing = { examined, bothEnds: true };
            delete response._readSpan;
          } else if (secondRead) {
            // A second page was read, but not provably the oldest (#413).
            response.hasMore = true;
            response._partialNarrowing = { examined, mayHaveGap: true };
            delete response._readSpan;
          }
          response._searchInfo = {
            attemptsCount: searchAttempts.length,
            strategies: searchAttempts,
            originalTerms: searchTerms,
            filterTerms: filterTerms,
            appliedTerms: [term, ...secondaryApplied],
            ...(secondaryApplied.length > 0 && {
              clientSideTerms: secondaryApplied,
            }),
          };
          // A failed page cut this read short with fewer than `count`
          // matches (the eighth pass's R2 shape). v3.14.2 dropped the step
          // there, and its later steps (the `to` scan above all) found more,
          // so hold these back, let them run, and merge (#413 eleventh pass,
          // P1). If they find nothing, these come back alone.
          if (!(response._pageFailure && matched.length < maxCount)) {
            if (!leftOutSearch) return response;
            subjectMatches = response;
          } else {
            holdBack(scanState, response, searchAttempts, maxCount);
          }
        }
        if (!subjectMatches) {
          recordNarrowingMiss(
            scanState,
            examined,
            hadMore(response) && !allRead,
            bothEnds,
            response._unsortedPage,
            false,
            secondRead ? null : spanOf(response.value)
          );
          log.debug(
            `Search with ${term} found ${response.value.length} results, but none also satisfied ${secondaryApplied.join(', ')} — continuing`
          );
        }
      }
    } catch (error) {
      noteFailure(scanState, error);
      log.debug(`Search with ${term} failed: ${error.message}`);
      // Fall through to the client-side fallback below.
    }

    // A subject hit can itself be in either folder (#607). Keep body
    // matches alongside it, or hold them while the usual fallbacks run.
    if (term === 'query' && leftOutSearch) {
      if (!tally?.retryAfter) scanState.leftOut = await leftOutSearch();
      if (subjectMatches) {
        subjectMatches._searchInfo.finalStrategy = 'single-term-query';
        return subjectMatches;
      }
    }

    if (tally?.retryAfter) break;

    // 2b. Client-side fallback — runs EXACTLY ONCE per term whether the
    // server-side attempt returned zero results OR threw. Only 'to' and
    // 'query' have a local matcher. Keeping this outside the server-side
    // try/catch prevents the double-scan/double-label a throw inside a
    // success-path fallback would otherwise cause. (#169)
    // The `query` scan would read the same candidates as a `to` scan that
    // already ran and apply the same tests to them (each applies the other
    // term locally), so it can't find anything new: skip it. Not after a
    // `to` scan a failed page stopped: as in v3.14.2, where that scan left
    // nothing recorded, the `query` scan reads again, and what both found is
    // merged (wave P review). An outage still ends the search (#419).
    const scannedAlready =
      term === 'query' &&
      scanState.candidatesScanned !== undefined &&
      !scanState.scanStopped;
    // `query` alone: every match `$search` has was read, and Graph found the
    // words in no subject either. Once the two folders an all-folders
    // `$search` leaves out are searched too, the scan (and the date/boolean
    // step) could add only the middle of a word in a sender or preview, for
    // ten more requests (#371).
    if (term === 'query' && scanState.searchComplete && answeredEmpty) {
      scanState.searchSettled = true;
      break;
    }
    if ((term === 'to' || term === 'query') && !scannedAlready) {
      log.debug(
        `${term} unsatisfied server-side, trying client-side filtering`
      );
      searchAttempts.push(`client-side-${term}`);
      try {
        const fallback = await runClientSideFallback(
          accessToken,
          endpoint,
          maxCount,
          searchAttempts,
          searchTerms,
          filterTerms,
          term,
          scanState
        );
        if (fallback) {
          // A scan that filled its budget, or that a failed page stopped
          // (#413 R1), is partial. If a server-side `subject` or `query`
          // step can still run, it reaches further back than the scan did,
          // so let it run and merge the two.
          const moreSelectiveStepLeft =
            term === 'to' && Boolean(searchTerms.subject || searchTerms.query);
          const partial =
            fallback._searchInfo.truncated || fallback._searchInfo.scanStopped;
          // A scan a failed page stopped, or Graph cut short, with fewer
          // matches than `count`: the date/boolean step may still read rows
          // the scan didn't, as v3.14.2 did, so let it run and merge the two
          // (#413 tenth pass).
          const tooFewAfterStop =
            Boolean(
              fallback._searchInfo.scanStopped ||
              fallback._searchInfo.scanCutShort
            ) &&
            (fallback.value || []).length < maxCount &&
            dateStepReadsMore(scanState, filterTerms, maxCount);
          if (!(partial && moreSelectiveStepLeft) && !tooFewAfterStop) {
            return fallback;
          }
          holdBack(scanState, fallback, searchAttempts, maxCount);
        }
      } catch (fallbackError) {
        // A scan that stopped part-way has not checked the mailbox.
        noteFailure(scanState, fallbackError);
        log.debug(
          `Client-side ${term} fallback also failed: ${fallbackError.message}`
        );
      }
      // The scan read every message in scope and matched none: a later
      // term step or the date/boolean step would only re-read part of it.
      if (scanState.scanComplete) break;
    }
  }

  // 3. Try with only boolean filters (also date range filters)
  const hasBooleanFilters =
    filterTerms.hasAttachments === true || filterTerms.unreadOnly === true;
  const hasDateFilters =
    filterTerms.receivedAfter || filterTerms.receivedBefore;
  if (
    !tally?.retryAfter &&
    dateStepReadsMore(scanState, filterTerms, maxCount)
  ) {
    try {
      log.debug('Attempting search with only boolean/date filters');
      searchAttempts.push('boolean-filters-only');

      const filterOnlyParams = {
        $top: Math.min(50, maxCount),
        $select: selectFields,
      };

      // Sorted, with `receivedDateTime` leading the filter as Graph requires.
      // Unsorted, Graph returned the oldest matches first, so a search with
      // more matches than `count` showed the oldest ones. If Graph refuses the
      // sort, the catch below retries the old unsorted shape. (#331)
      filterOnlyParams.$filter = buildSearchParams(
        {},
        filterTerms,
        filterOnlyParams.$top,
        selectFields
      ).$filter;
      filterOnlyParams.$orderby = 'receivedDateTime desc';

      let response = await graphPage(
        accessToken,
        'GET',
        endpoint,
        filterOnlyParams,
        maxCount
      );
      if (!hasSearchTerms) {
        response = await finishRead(accessToken, response, maxCount);
      }
      log.debug(
        `Boolean filter search found ${response.value?.length || 0} results`
      );
      // This step applied only the boolean/date filters. Narrow by the
      // caller's search terms rather than returning "every unread email" as
      // though it were "every unread email from X". (#229)
      const { matched, secondaryApplied } = applySecondarySearchTerms(
        response.value || [],
        searchTerms,
        null
      );
      if (matched.length > 0 || secondaryApplied.length === 0) {
        narrowResponse(response, matched);
        response._searchInfo = {
          attemptsCount: searchAttempts.length,
          strategies: searchAttempts,
          originalTerms: searchTerms,
          filterTerms: filterTerms,
          appliedTerms: secondaryApplied,
          ...(secondaryApplied.length > 0 && {
            clientSideTerms: secondaryApplied,
          }),
        };
        return response;
      }
      recordNarrowingMiss(
        scanState,
        response.value.length,
        hadMore(response),
        false,
        undefined,
        false,
        spanOf(response.value)
      );
      log.debug(
        `Boolean filter search found ${response.value.length} results, but none satisfied ${secondaryApplied.join(', ')} — continuing`
      );
    } catch (error) {
      scanState.lastStepError = error;
      noteFailure(scanState, error);
      log.debug(`Boolean filter search failed: ${error.message}`);
      // Retry without $orderby if it was the issue
      if (error.message && error.message.includes('InefficientFilter')) {
        try {
          log.debug('Retrying boolean filters without $orderby');
          const retryParams = {
            $top: Math.min(50, maxCount),
            $select: selectFields,
          };
          addBooleanFilters(retryParams, filterTerms);
          // Graph returns this page in its own order, so it is put in date
          // order here, as the single-term steps do. (#342)
          const response = orderUnsortedPage(
            await graphPage(
              accessToken,
              'GET',
              endpoint,
              retryParams,
              maxCount
            ),
            'refused'
          );
          const { matched, secondaryApplied } = applySecondarySearchTerms(
            response.value || [],
            searchTerms,
            null
          );
          // Same guard as the primary boolean path above: an empty set here
          // means the search terms went unsatisfied, so fall through to the
          // no-results rung rather than returning 0 with filterApplied true
          // and no guidance.
          if (matched.length > 0 || secondaryApplied.length === 0) {
            narrowResponse(response, matched);
            response._searchInfo = {
              attemptsCount: searchAttempts.length,
              strategies: searchAttempts,
              originalTerms: searchTerms,
              filterTerms: filterTerms,
              appliedTerms: secondaryApplied,
              ...(secondaryApplied.length > 0 && {
                clientSideTerms: secondaryApplied,
              }),
            };
            return response;
          }
          recordNarrowingMiss(
            scanState,
            response.value.length,
            hadMore(response),
            false,
            response._unsortedPage
          );
          log.debug(
            `Boolean filter retry found ${response.value.length} results, but none satisfied ${secondaryApplied.join(', ')} — continuing`
          );
        } catch (retryError) {
          scanState.lastStepError = retryError;
          noteFailure(scanState, retryError);
          log.debug(`Boolean filter retry also failed: ${retryError.message}`);
        }
      }
    }
  }

  if (scanState.leftOut?.value.length) return scanState.leftOut;

  // 4. Final fallback
  // If the user specified search filters, return 0 results with guidance
  // instead of silently returning unfiltered recent emails.
  const hasAnyFilters =
    searchTerms.query ||
    searchTerms.from ||
    searchTerms.to ||
    searchTerms.subject ||
    searchTerms.kqlQuery;

  if (hasAnyFilters) {
    log.debug(
      'All search strategies exhausted with filters active — returning 0 results'
    );
    searchAttempts.push('no-results');
    return {
      value: [],
      _searchInfo: {
        attemptsCount: searchAttempts.length,
        strategies: searchAttempts,
        originalTerms: searchTerms,
        filterTerms: filterTerms,
        noResults: true,
        // Whether `query` really went through `$search` (#492).
        ...(scanState.searchAnswered && { searchAnswered: true }),
        // `$search` and the subject step settled it: no local scan ran (#371).
        ...(scanState.searchSettled && { searchSettled: true }),
        leftOutSearched: scanState.leftOutSearched,
        leftOutUnread: scanState.leftOutUnread,
        // The terms a local scan actually matched; a scan that failed is
        // left out (#413).
        locallyMatched: scanState.locallyMatched || [],
        // Disclose scan coverage if a client-side fallback ran but matched
        // nothing — otherwise a bounded scan reads as a definitive "none". (#169)
        ...(scanState.candidatesScanned !== undefined && {
          ...scanCoverage(scanState),
          ...(scanState.scanComplete && { scanComplete: true }),
          ...(scanState.scanExact && { scanExact: true }),
        }),
        // A local narrowing pass that matched nothing looked only at the page
        // the winning filter returned, so say how much that was (#229). Not
        // after a scan that read everything in scope and matched every
        // filter exactly: that settles it. Nor after one that read everything
        // when `from`, `to` or `subject` is given: the pass matched `query`
        // against the same fields, so the scan covered that page and the rest.
        // `query` alone keeps it: its pass is `$search`, which reads bodies
        // (#435).
        ...(scanState.narrowedCandidates !== undefined &&
          !scanState.scanExact &&
          !(
            scanState.scanComplete &&
            (searchTerms.from || searchTerms.to || searchTerms.subject)
          ) && {
            narrowedCandidates: scanState.narrowedCandidates,
            ...(scanState.narrowedBothEnds && { narrowedBothEnds: true }),
            ...(scanState.narrowedOldestOnly &&
              !scanState.narrowedBothEnds && { narrowedOldestOnly: true }),
            ...(scanState.narrowedUnsorted && { narrowedUnsorted: true }),
            ...(scanState.narrowedCapped && { narrowedCapped: true }),
          }),
        // Where the reads that left older mail unread stopped (#530).
        unreadSpan: scanState.unreadSpan,
        // A step failed without answering (a 5xx, a timeout), so nothing
        // here proves the mailbox holds no match.
        ...(scanState.incomplete && {
          incomplete: true,
          failure: scanState.failure,
        }),
      },
    };
  }

  // Rows held back from a read a failed page cut short are an answer:
  // progressiveSearch returns them, marked incomplete (wave P review).
  if (scanState.pendingScan?.value?.length > 0) return { value: [] };

  // Only date or boolean filters were given, and the step that applies them
  // did not answer (it returns even when empty). Recent mail without them
  // would be presented as a filtered result, so stop with an error.
  if (hasBooleanFilters || hasDateFilters) {
    throw new SearchAbort(
      'unfilterable',
      scanState.lastStepError,
      activeWindowFilters(filterTerms)
    );
  }

  // No search filters specified — return recent emails (list mode)
  log.debug('No search filters specified, returning recent emails');
  searchAttempts.push('recent-emails');

  const basicParams = {
    $top: Math.min(50, maxCount),
    $select: selectFields,
    $orderby: 'receivedDateTime desc',
  };

  const response = await graphPage(
    accessToken,
    'GET',
    endpoint,
    basicParams,
    maxCount
  );
  log.debug(`Recent emails: found ${response.value?.length || 0} results`);

  response._searchInfo = {
    attemptsCount: searchAttempts.length,
    strategies: searchAttempts,
    originalTerms: searchTerms,
    filterTerms: filterTerms,
  };

  return response;
}

/**
 * Whether every row of `page` is older than every row of `newest`, i.e. the
 * page really is the other end of a newest-first read (#377).
 * @param {Array} page
 * @param {Array} newest
 * @returns {boolean}
 */
function isOlderPage(page, newest) {
  if (!page.length || !newest?.length) return false;
  const time = (m) => Date.parse(m.receivedDateTime) || 0;
  const oldestOfNewest = Math.min(...newest.map(time));
  return page.every((m) => time(m) < oldestOfNewest);
}

/**
 * Whether a newest-first page and an oldest-first page of the same filter
 * meet, so that together they hold every message it matches (#435). Only when
 * the oldest page reaches past the newest one's end: messages received at the
 * same moment could be split between the two and one of them missed.
 * @param {Array} newest
 * @param {Array} oldest
 * @returns {boolean}
 */
function pagesOverlap(newest, oldest) {
  if (!newest?.length || !oldest?.length) return false;
  const time = (m) => Date.parse(m.receivedDateTime) || 0;
  return Math.min(...newest.map(time)) < Math.max(...oldest.map(time));
}

/**
 * A request's parameters as a comparable string, key order ignored (#364).
 * @param {object} params - Graph query parameters
 * @returns {string}
 */
function requestKey(params) {
  return JSON.stringify(
    Object.keys(params)
      .sort()
      .map((k) => [k, params[k]])
  );
}

/**
 * Run `sorted` (a date-first `$filter` with `$orderby`); if Graph refuses the
 * sort, or there is no sorted form, run `unsorted` and order that page newest
 * first locally.
 * @param {object|null} sorted - Sorted params, or null (a `to` filter) to go
 *   straight to unsorted
 */
async function fetchSortedOrUnsorted(
  accessToken,
  endpoint,
  sorted,
  unsorted,
  maxCount
) {
  if (sorted) {
    try {
      return await graphPage(accessToken, 'GET', endpoint, sorted, maxCount);
    } catch (error) {
      if (classifyFailure(error) !== 'refusal') throw error;
      log.debug('Sorted filter refused, retrying unsorted');
    }
  }
  const response = await graphPage(
    accessToken,
    'GET',
    endpoint,
    unsorted,
    maxCount
  );
  return orderUnsortedPage(response, sorted ? 'refused' : 'recipient');
}

/**
 * Put the page Graph returned for an unsorted request in date order, newest
 * first, and mark it: it is whichever matches Graph chose to return (usually
 * its oldest), not the newest, and the advice in the result has to say so.
 * @param {object} response - The Graph response, changed in place
 * @param {'refused'|'recipient'} why - Graph refused the sort, or the filter
 *   was the recipient lambda, which is sent without one (#435)
 */
function orderUnsortedPage(response, why) {
  if (Array.isArray(response?.value)) {
    const time = (m) => Date.parse(m.receivedDateTime) || 0;
    response.value = [...response.value].sort((a, b) => time(b) - time(a));
    response._unsortedPage = why;
  }
  return response;
}

/**
 * Hostname labels (letters and digits in any script, `_`, `-`) joined by at
 * least one dot, so `münchen.de` is a domain too.
 */
const HOSTNAME_SHAPE = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+$/u;
/** One `@` with something on each side and no whitespace. */
const ADDRESS_SHAPE = /^[^\s@]+@[^\s@]+$/;

/**
 * Detect if a value is a domain-only filter (e.g. "@souliv.com.au" or "souliv.com.au")
 * vs a full email address (e.g. "user@souliv.com.au") vs a display name (e.g. "Billie")
 * A domain has a leading `@` or is hostname-shaped, so a display name with a dot ("J. Smith",
 * "Acme Co.") is a name: as a domain it was matched against the address only
 * and its mail was missed (#413 ninth pass, N1).
 * @param {string} val - The from/to filter value
 * @returns {'domain'|'email'|'name'} - The type of filter
 */
function classifyEmailFilter(val) {
  // A leading `@` says domain whatever follows, as in v3.14.2
  // (`@examplecorp`, `@my_host.example.com`, `@alice@example.com`): the
  // address is searched for the rest, so "@<address>" still finds that
  // sender. As a name it kept the `@` and matched nothing (#413 O1).
  if (val.startsWith('@') && val.length > 1) return 'domain';
  if (HOSTNAME_SHAPE.test(val)) return 'domain';
  if (ADDRESS_SHAPE.test(val)) return 'email';
  return 'name';
}

/**
 * Build a $filter condition for a from field value
 * @param {string} val - The from filter value
 * @returns {string} - OData $filter condition
 */
function buildFromFilter(val) {
  const type = classifyEmailFilter(val);
  if (type === 'domain') {
    // Use contains() — endswith() not supported on personal accounts
    const domain = val.startsWith('@') ? val : `@${val}`;
    return `contains(from/emailAddress/address, '${escapeODataString(
      domain.substring(1)
    )}')`;
  } else if (type === 'email') {
    return `from/emailAddress/address eq '${escapeODataString(val)}'`;
  }
  // Not an address or a hostname: a display name (dots and spaces
  // included, "J. Smith"), or a bare domain label such as
  // `examplecorp`. Match either field; a label never appears in the display
  // name, so a name-only match missed that sender's mail entirely. The `or`
  // is parenthesised because callers AND this onto other conditions. (#328)
  const escaped = escapeODataString(val);
  return `(contains(from/emailAddress/name, '${escaped}') or contains(from/emailAddress/address, '${escaped}'))`;
}

/**
 * Build a $filter condition for a to field value
 * @param {string} val - The to filter value
 * @returns {string} - OData $filter condition
 */
function buildToFilter(val) {
  const type = classifyEmailFilter(val);
  if (type === 'domain') {
    const domain = val.startsWith('@') ? val : `@${val}`;
    // Use contains() — endswith() not supported on personal accounts
    return `toRecipients/any(r: contains(r/emailAddress/address, '${escapeODataString(
      domain.substring(1)
    )}'))`;
  } else if (type === 'email') {
    return `toRecipients/any(r: r/emailAddress/address eq '${escapeODataString(
      val
    )}')`;
  }
  // Not an address or a hostname: a display name (dots and spaces
  // included, "J. Smith"), or a bare domain label such as
  // `examplecorp`. Match either field of the same recipient, as
  // buildFromFilter does for the sender (#328) and filterToClientSide does
  // locally; the `or` sits inside the lambda, so it needs no parentheses. (#332)
  const escaped = escapeODataString(val);
  return `toRecipients/any(r: contains(r/emailAddress/name, '${escaped}') or contains(r/emailAddress/address, '${escaped}'))`;
}

/**
 * Client-side filter for toRecipients — used when the OData toRecipients/any()
 * lambda expression fails on personal accounts (InefficientFilter).
 * On a personal account this match alone decides `to`, so it is never
 * narrower than buildToFilter or than v3.14.2: the value as typed is a
 * substring of the address or the display name of one recipient (v3.14.2's
 * rule, which also covers Graph's `eq` on an address), and a domain with its
 * leading `@` dropped is a substring of the address (Graph's filter, so
 * `@example.com` finds alice@mail.example.com). A domain-shaped display name
 * ("Booking.com") still matches by name (#413 ninth pass, N1). Like Graph's
 * filter, it reads toRecipients only. A scan that matched nothing therefore
 * proves nothing would.
 * @param {Array} messages - Array of message objects with toRecipients
 * @param {string} toValue - The to filter value (email, domain, or name)
 * @returns {Array} - Filtered messages where at least one recipient matches
 */
function filterToClientSide(messages, toValue) {
  const typed = toValue.toLowerCase();
  const domain =
    classifyEmailFilter(toValue) === 'domain' && typed.startsWith('@')
      ? typed.slice(1)
      : typed;
  const matches = (r) => {
    const addr = (r.emailAddress?.address || '').toLowerCase();
    const name = (r.emailAddress?.name || '').toLowerCase();
    return (
      addr.includes(typed) || name.includes(typed) || addr.includes(domain)
    );
  };
  return messages.filter((m) => (m.toRecipients || []).some(matches));
}

/**
 * Client-side filter for free-text query — used when $search and
 * contains(subject) both fail on personal accounts.
 * Searches subject, bodyPreview, from address, and from name.
 * @param {Array} messages - Array of message objects
 * @param {string} queryText - The query text to search for
 * @returns {Array} - Filtered messages matching the query
 */
function filterQueryClientSide(messages, queryText) {
  // F-12: split multi-word queries on whitespace and require ALL words
  // to be present (AND search). Previous behaviour was substring match
  // on the literal phrase, which missed the common case where the
  // user types e.g. "github token" expecting it to find a subject
  // like "[GitHub] Your fine-grained personal access token".
  const queryLower = queryText.toLowerCase().trim();
  if (!queryLower) return messages;
  const words = queryLower.split(/\s+/).filter(Boolean);

  return messages.filter((m) => {
    const haystack = [
      m.subject,
      m.bodyPreview,
      m.from?.emailAddress?.address,
      m.from?.emailAddress?.name,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}

/** Relabel internal keys to the caller-facing param names. (#169) */
const FILTER_LABELS = { kqlQuery: 'searchExpression' };

/** Every filter key a caller can supply, including the terminal raw-KQL one. */
const SEARCH_FILTER_KEYS = ['from', 'to', 'subject', 'query', 'kqlQuery'];

/**
 * The search terms a caller can supply, in ladder-priority order. `kqlQuery`
 * is handled by the terminal raw-KQL branch and never mixes with these.
 */
const SEARCH_TERM_KEYS = ['from', 'to', 'subject', 'query'];

/**
 * Client-side matcher for a `from` value. Mirrors filterToClientSide, matching
 * either the sender address or the display name. (#229)
 * @param {Array} messages - Messages to filter
 * @param {string} fromValue - The from filter value
 * @returns {Array} - Matching messages
 */
function filterFromClientSide(messages, fromValue) {
  // Mirror buildFromFilter branch for branch. A plain substring test over both
  // address and name diverges from the server in both directions: it misses
  // `@example.com` against `alerts@mail.example.com` (the server strips the
  // leading @ and does contains), and it wrongly keeps `bbob@x.com` for
  // `bob@x.com` (the server uses eq).
  const type = classifyEmailFilter(fromValue);

  if (type === 'domain') {
    const domain = (
      fromValue.startsWith('@') ? fromValue.slice(1) : fromValue
    ).toLowerCase();
    return messages.filter((m) =>
      (m.from?.emailAddress?.address || '').toLowerCase().includes(domain)
    );
  }

  if (type === 'email') {
    const needle = fromValue.toLowerCase();
    return messages.filter(
      (m) => (m.from?.emailAddress?.address || '').toLowerCase() === needle
    );
  }

  const needle = fromValue.toLowerCase();
  return messages.filter(
    (m) =>
      (m.from?.emailAddress?.name || '').toLowerCase().includes(needle) ||
      (m.from?.emailAddress?.address || '').toLowerCase().includes(needle)
  );
}

/**
 * Client-side matcher for a `subject` value — the local equivalent of the
 * server-side `contains(subject, '…')`. (#229)
 * @param {Array} messages - Messages to filter
 * @param {string} subjectValue - The subject filter value
 * @returns {Array} - Matching messages
 */
function filterSubjectClientSide(messages, subjectValue) {
  const needle = subjectValue.toLowerCase().trim();
  if (!needle) return messages;
  return messages.filter((m) =>
    (m.subject || '').toLowerCase().includes(needle)
  );
}

const CLIENT_SIDE_TERM_MATCHERS = {
  from: filterFromClientSide,
  to: filterToClientSide,
  subject: filterSubjectClientSide,
  query: filterQueryClientSide,
};

/**
 * Narrow a result set by every supplied search term that the winning strategy
 * did NOT apply server-side. (#229)
 *
 * Steps 2 and 3 of the ladder each satisfy at most one search term — step 2
 * returns on the first single term that yields results, and step 3 applies
 * only the boolean/date filters. Both used to return that set verbatim, so
 * `from=X` + `subject=Y` handed back every email from X while
 * `searchMetadata.filterApplied` still said `true`. For an AI caller asking
 * "find the email from X about Y", a confident superset is strictly worse
 * than returning nothing.
 *
 * Narrowing runs over the rows the winning strategy already fetched, so it can
 * miss a match beyond that page; the ladder continues to the next strategy when
 * it comes up empty, and `recordNarrowingMiss` records how much was examined so
 * the no-results response can disclose it rather than implying the mailbox was
 * exhausted.
 *
 * The local matchers mirror their server-side counterparts but are not
 * identical to them — `filterQueryClientSide` searches the body preview, and a
 * display-name match is a substring test either side — so a narrowed set is a
 * close approximation of the combined filter, not a formal equivalent.
 *
 * @param {Array} messages - Messages returned by the winning strategy
 * @param {object} searchTerms - All search terms the caller supplied
 * @param {string|null} appliedTerm - The term already satisfied server-side
 * @returns {{matched: Array, secondaryApplied: string[]}}
 */
/**
 * Replace a response's rows with the narrowed subset, keeping the reported
 * totals honest. `@odata.count` was set from the pre-narrowing page, so
 * leaving it makes `_meta.totalAvailable` claim matches that do not exist and
 * invites a caller to paginate for them. (#229)
 *
 * @param {object} response - The Graph response being narrowed in place
 * @param {Array} matched - The rows that survived narrowing
 */
function narrowResponse(response, matched) {
  const examined = (response.value || []).length;
  const readSpan = spanOf(response.value);
  const dropped = examined !== matched.length;
  response.value = matched;
  // An item read past the page was not checked against the other filters.
  delete response.moreSeen;
  if (dropped) {
    const more = Boolean(response.hasMore || response['@odata.nextLink']);
    delete response['@odata.count'];
    delete response['@odata.nextLink'];
    delete response.hasMore;
    // Rows beyond this page were never checked, so more matches may exist:
    // say so rather than present the survivors as the whole answer.
    // (#261 follow-up)
    if (more) {
      response.hasMore = true;
      response._partialNarrowing = { examined };
      if (!response._unsortedPage) response._readSpan = readSpan;
    }
  }
}

/** Page size a narrowing search requests, so a window costs few requests. */
const NARROW_PAGE_SIZE = 50;

/**
 * Most messages a narrowing search reads (five full pages) before it stops
 * and reports partial coverage. (#261 follow-up)
 */
const NARROW_SCAN_LIMIT = 250;

/**
 * How late a message can plausibly arrive: mail servers give up on delivery
 * after 4 to 5 days (RFC 5321, 4.5.4.1). A read goes this far past
 * `receivedAfter` before it stops, in case `$search` is ordered by sent date.
 * On a personal mailbox it came by received date (measured December 2026);
 * Microsoft 365 is untested.
 */
const LATE_DELIVERY_MS = 5 * 24 * 60 * 60 * 1000;

/**
 * Read pages from a first response, keeping the rows `narrow` accepts, until
 * `maxCount` are kept, Graph has no more, NARROW_SCAN_LIMIT rows have been
 * read, or (for newest-first `$search` results) a page ends more than
 * LATE_DELIVERY_MS before `stopBefore`, past which nothing should match. A
 * failed follow-up page keeps what was found; the failure's note covers what
 * is unread, so `more` is false then (#413).
 *
 * @returns {Promise<{kept: Array, scanned: number, pages: number, more: boolean,
 *   crossed: boolean, cutOff: boolean, failed: boolean, span: object|null}>}
 *   `crossed`: stopped at `stopBefore`; `cutOff`: with pages left after it;
 *   `span`: the time span of what was read inside the date window
 */
async function collectNarrowed(first, narrow, ctx, stopBefore) {
  const kept = [];
  const read = [];
  let pages = 0;
  let failed;
  let crossed;
  let more;
  let page = first;
  let stalledPages = 0;
  const seenLinks = new Set();
  const seenIds = new Set();
  const pastWindow = (rows) =>
    stopBefore !== undefined &&
    rows.length > 0 &&
    (Date.parse(rows[rows.length - 1].receivedDateTime) || 0) <
      stopBefore - LATE_DELIVERY_MS;

  // Keep the link after a short page. Only the scan limit may split a
  // page, and the date to continue from must exclude that tail (#566).
  for (;;) {
    // Arrivals can shift a page. An overlap costs no scan slots (#566).
    const rows = [];
    let trimmed = false;
    for (const row of page?.value || []) {
      const id = usableId(row);
      if (id && seenIds.has(id)) continue;
      if (read.length + rows.length === NARROW_SCAN_LIMIT) {
        trimmed = true;
        break;
      }
      if (id) seenIds.add(id);
      rows.push(row);
    }
    read.push(...rows);
    kept.push(...narrow(rows));
    pages++;
    failed = Boolean(page?._pageFailure);
    const nextLink = page?.['@odata.nextLink'];
    more = trimmed || hadMore(page);
    // Fresh links can repeat rows too (#566).
    stalledPages = rows.length ? 0 : stalledPages + 1;
    const repeated = seenLinks.has(nextLink);
    if (repeated || (nextLink && stalledPages === MAX_STALLED_PAGES)) {
      ctx.scanState.pagingStopped ??= {
        examined: 0,
        reason: repeated
          ? 'Graph repeated a page link'
          : 'Several pages in a row returned no new messages',
      };
      ctx.scanState.pagingStopped.examined += read.length;
      crossed = false;
      break;
    }
    crossed = !trimmed && pastWindow(rows);
    if (
      kept.length >= ctx.maxCount ||
      !nextLink ||
      read.length >= NARROW_SCAN_LIMIT ||
      crossed ||
      failed
    ) {
      break;
    }
    seenLinks.add(nextLink);
    try {
      page = await graphPage(
        ctx.accessToken,
        'GET',
        nextLink,
        {},
        ctx.pageSize,
        { onePage: true }
      );
    } catch (error) {
      // The read stopped early: that is a failure, not the end of the stream.
      noteFailure(ctx.scanState, error, ctx.extraFolder);
      // A later page, as graphPage records one cut short inside a read, so
      // the advice is the same: a 4xx won't pass on a rerun (eighth live
      // pass, R3).
      const tally = graphTally.getStore();
      if (tally) tally.pageFailure = error;
      failed = true;
      // What is unread is the failure's, not "more were available": no
      // `hasMore`, no "raise count" (wave N review).
      more = false;
      log.debug(`Narrowing stopped on a failed page: ${error.message}`);
      break;
    }
  }
  const scanned = read.length;
  const cutOff = crossed && more;
  if (crossed) more = false;
  // Past receivedAfter the window is covered, even with pages left (#568).
  if (!ctx.datesReachGraph && (more || failed)) {
    ctx.scanState.bodySearchWithoutDates = true;
  }
  // Without the rows the widened window let in (windowedSearch): one received
  // just after `receivedBefore` would give that same date again (#530).
  const { receivedAfter, receivedBefore } = ctx.filterTerms;
  const span = spanOf(
    applyBooleanDateFilters(read, { receivedAfter, receivedBefore }),
    { capped: scanned >= NARROW_SCAN_LIMIT }
  );
  if (
    ctx.bodySearch &&
    (failed ||
      (more && (scanned >= NARROW_SCAN_LIMIT || ctx.scanState.pagingStopped)))
  ) {
    recordBodyStop(ctx.datesReachGraph ? span : null);
  }
  return { kept, scanned, pages, more, crossed, cutOff, failed, span };
}

// Across folders and copied spellings, the first gap limits paging (#530).
function recordBodyStop(span) {
  const tally = graphTally.getStore();
  if (!tally) return;
  // Undefined until a read stops. A null span rules out a date for all.
  tally.bodySpan =
    span && tally.bodySpan !== null ? nearerSpan(tally.bodySpan, span) : null;
}

/**
 * Put the narrowed rows on the response: newest first when `sort`, cut to
 * `maxCount`, with `hasMore`, and a partial-coverage marker when rows were
 * dropped and Graph may have more to read. (#261 follow-up)
 */
function finishNarrowed(
  response,
  { kept, scanned, more, span },
  maxCount,
  sort
) {
  const time = (m) => Date.parse(m.receivedDateTime) || 0;
  const ordered = sort ? [...kept].sort((a, b) => time(b) - time(a)) : kept;
  const hasMore = more || ordered.length > maxCount;
  response.value = ordered.slice(0, maxCount);
  delete response['@odata.count'];
  delete response['@odata.nextLink'];
  delete response.hasMore;
  delete response.moreSeen;
  delete response._partialNarrowing;
  if (hasMore) {
    response.hasMore = true;
    if (ordered.length > maxCount) response.moreSeen = true;
    if (more && !response._unsortedPage) response._readSpan = span;
    // Only when Graph may have rows this read didn't reach: with none, `count`
    // alone left matches out, and every message was checked. (#486)
    if (more && scanned > kept.length) {
      response._partialNarrowing = {
        examined: scanned,
        capped: scanned >= NARROW_SCAN_LIMIT,
      };
    }
  }
}

/** Graph's `error.message` from a failed call, trimmed; '' when there is none. */
function graphErrorMessage(error) {
  const text = String(error?.message || '');
  const match = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  const reason = match ? match[1].replace(/\\(.)/g, '$1') : '';
  return clipText(reason, { units: 300 });
}

/** A failure the ladder must not absorb: the handler turns it into a tool error. */
class SearchAbort extends Error {
  /**
   * @param {'auth'|'forbidden'|'unfilterable'|'unanswered'|'refused'|'cancelled'} kind
   * @param {Error} [cause]
   * @param {string[]} [filters] - for `unfilterable`: the filters left unapplied
   */
  constructor(kind, cause, filters = []) {
    super(`search aborted: ${kind}`);
    this.kind = kind;
    this.cause = cause;
    this.filters = filters;
  }
}

/**
 * Record what a failed step means. A refusal is an answer and is ignored. A
 * 401 or main search 403 stops the search. Anything else marks it incomplete, so
 * a search that then finds nothing isn't reported as a search of the mailbox.
 */
function noteFailure(scanState, error, extraFolder) {
  if (error instanceof SearchAbort) throw error;
  const kind = classifyFailure(error);
  // A 403 here only rules out this extra folder, even mid-read (#566, #607).
  if (kind === 'forbidden' && extraFolder) {
    const tally = graphTally.getStore();
    tally.deniedFolders ??= new Map();
    tally.deniedFolders.set(extraFolder, failureLabel(error));
    return;
  }
  if (kind === 'auth' || kind === 'forbidden') {
    throw new SearchAbort(kind, error);
  }
  // The other folder may need a retry even when one denied access (#607).
  if (extraFolder && isOutrightFailure(error)) {
    const tally = graphTally.getStore();
    tally.retryFolders ??= new Set();
    tally.retryFolders.add(extraFolder);
  }
  // Even a refused request leaves an extra folder unchecked (#566).
  if ((kind === 'failure' || extraFolder) && scanState) {
    scanState.incomplete = true;
    scanState.failure = error.listReason || failureLabel(error);
  }
}

/** Messages newest first, each ID once. */
function newestFirstUnique(messages) {
  const time = (m) => Date.parse(m.receivedDateTime) || 0;
  const seen = new Set();
  return messages
    .filter((m) => {
      const id = usableId(m);
      return !id || (!seen.has(id) && seen.add(id));
    })
    .sort((a, b) => time(b) - time(a));
}

/**
 * Whether a narrowing read left rows unread that could still match. Not when
 * it crossed `receivedAfter`: everything after that is outside the window,
 * whichever page it was crossed on, the capped one included.
 */
function unreadBeyond(collected) {
  if (collected.crossed) return false;
  return Boolean(collected.more);
}

/** `['a', 'b', 'a']` → `{a: 2, b: 1}` */
function countBy(names) {
  const counts = {};
  for (const name of names) counts[name] = (counts[name] || 0) + 1;
  return counts;
}

/** Whether Graph may have rows beyond the page it returned (#486). */
function hadMore(response) {
  return Boolean(response?.hasMore || response?.['@odata.nextLink']);
}

/**
 * Note that a narrowing pass examined rows and matched none of them, so the
 * eventual no-results response can say how much was actually looked at rather
 * than implying the mailbox was exhausted. (#229)
 *
 * @param {object} scanState - Side-channel carried to the no-results rung
 * @param {number} examined - How many rows the narrowing pass saw
 * @param {boolean} [more] - Whether Graph had rows beyond those examined
 * @param {boolean} [bothEnds] - The newest and the oldest pages were both read
 * @param {'refused'|'recipient'} [unsorted] - The page read was an unsorted
 *   one, and why (orderUnsortedPage)
 * @param {boolean} [capped] - The read stopped at NARROW_SCAN_LIMIT, which no
 *   `count` raises (#368)
 * @param {object|null} [span] - The time span read, when a date would reach
 *   what is older (#530)
 */
function recordNarrowingMiss(
  scanState,
  examined,
  more = true,
  bothEnds = false,
  unsorted = undefined,
  capped = false,
  span = null
) {
  // With no further page, the pass saw every message the server-side filter
  // matched, so there is nothing "beyond that page" to warn about.
  if (!scanState || !more) return;
  // The newest and the oldest pages were both read: what's unread lies
  // between them, which changes the advice.
  if (bothEnds) scanState.narrowedBothEnds = true;
  // Graph refused the sort, so the page read was its oldest matches.
  if (unsorted === 'refused') scanState.narrowedOldestOnly = true;
  // Not asked to sort: the page is whichever matches Graph chose. (#435)
  if (unsorted === 'recipient') scanState.narrowedUnsorted = true;
  if (capped) scanState.narrowedCapped = true;
  if (!unsorted) scanState.unreadSpan = nearerSpan(scanState.unreadSpan, span);
  scanState.narrowedCandidates = Math.max(
    scanState.narrowedCandidates || 0,
    examined
  );
}

function applySecondarySearchTerms(messages, searchTerms, appliedTerm) {
  const secondary = SEARCH_TERM_KEYS.filter(
    (t) => t !== appliedTerm && searchTerms[t]
  );
  let matched = messages;
  for (const term of secondary) {
    matched = CLIENT_SIDE_TERM_MATCHERS[term](matched, searchTerms[term]);
  }
  return { matched, secondaryApplied: secondary };
}

/** Date/boolean filters, in the order they are reported. */
const WINDOW_FILTER_KEYS = [
  'receivedAfter',
  'receivedBefore',
  'hasAttachments',
  'unreadOnly',
];

/**
 * The date/boolean filters the caller actually set. The booleans only count
 * when `true`: `false` filters nothing, so it is never applied or dropped.
 * @param {object} filterTerms - Filter terms
 * @returns {string[]} - Keys in WINDOW_FILTER_KEYS order
 */
function activeWindowFilters(filterTerms) {
  return WINDOW_FILTER_KEYS.filter((k) =>
    k === 'hasAttachments' || k === 'unreadOnly'
      ? filterTerms[k] === true
      : Boolean(filterTerms[k])
  );
}

/** `a`, `a` and `b`, `a`, `b` and `c` (backticked). */
function listParams(keys) {
  const quoted = keys.map((k) => `\`${k}\``);
  return quoted.length > 1
    ? `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`
    : quoted[0];
}

/**
 * Use the same names as droppedFilters, including after translation (#568).
 * @param {string[]} keys - The ignored filter keys
 * @param {object} window - Date and boolean filters
 * @returns {string}
 */
function ignoredFiltersNote(keys, window) {
  const verb = keys.length === 1 ? 'was' : 'were';
  const conditions = [
    ...searchDateClauses({
      receivedAfter: keys.includes('receivedAfter') && window.receivedAfter,
      receivedBefore: keys.includes('receivedBefore') && window.receivedBefore,
    }),
    keys.includes('unreadOnly') && 'isread:false',
    keys.includes('hasAttachments') && 'hasattachment:true',
  ].filter(Boolean);
  const example = conditions.length
    ? ` (e.g. \`invoice AND ${conditions.join(' AND ')}\`)`
    : '';
  return `${listParams(keys)} ${verb} not applied. Put all terms in \`searchExpression\`${example} or leave out \`searchExpression\` and use separate filters`;
}

/**
 * Finish the combined step's `$search` request. Graph accepts `$search` only
 * on its own (#261), so the other search terms and the date/boolean window
 * are applied here, to the page it returned (the dates too when Graph was
 * given them, a little wider, #339), and the survivors are sorted newest
 * first by received date, the order Graph returned them in when measured on a
 * personal mailbox.
 *
 * A window reads further pages (collectNarrowed) rather than narrowing one
 * page and dropping the rest. (#261 follow-up)
 *
 * @returns {Promise<object|null>} - The narrowed response, or null to continue the ladder
 */
async function narrowSearchPage(response, ctx) {
  const { searchTerms, filterTerms, searchAttempts, scanState } = ctx;
  const secondaryApplied = SEARCH_TERM_KEYS.filter(
    (t) => t !== 'query' && searchTerms[t]
  );
  const { receivedAfter, receivedBefore } = filterTerms;
  const narrow = (rows) =>
    applyBooleanDateFilters(
      applySecondarySearchTerms(rows, searchTerms, 'query').matched,
      filterTerms
    );
  const after = filterTerms.receivedAfter
    ? Date.parse(filterTerms.receivedAfter)
    : NaN;
  // Graph returns `$search` results newest first, so once a page
  // ends before `receivedAfter`, later pages hold nothing in the window but
  // mail that was delivered late.
  const collected = await collectNarrowed(
    response,
    narrow,
    ctx,
    Number.isNaN(after) ? undefined : after
  );
  // Count rows inside the exact dates even if Graph refused or ignored
  // them (#568). An earlier date may still read the same rows (#530).
  const inWindow = collected.span?.dated || 0;
  if (!ctx.datesReachGraph) collected.span = null;
  if (collected.kept.length === 0) {
    if (collected.scanned > 0) {
      recordNarrowingMiss(
        scanState,
        collected.scanned,
        unreadBeyond(collected),
        false,
        undefined,
        collected.scanned >= NARROW_SCAN_LIMIT,
        collected.span
      );
    }
    // Not when it stopped at `receivedAfter`: a message sent before then and
    // delivered late is further on, and the local scan can still find it.
    scanState.searchComplete =
      !collected.failed && !collected.cutOff && !unreadBeyond(collected);
    // Graph's `$search` stream is newest first and stops after a few hundred
    // rows, so a window older than what was read can't be reached by paging.
    // (Not when the read stopped because it had passed `receivedAfter`:
    // `more` is false then.)
    // Nor when a page failed: the read was cut short, which says nothing
    // about where the window is.
    if (
      scanState &&
      collected.scanned > 0 &&
      activeWindowFilters(filterTerms).length > 0 &&
      !collected.failed &&
      unreadBeyond(collected)
    ) {
      const { scanned } = collected;
      if ((receivedAfter || receivedBefore) && !inWindow) {
        scanState.searchWindowUnreached = scanned;
      } else {
        scanState.searchWindowPartlyRead = { scanned, inWindow };
      }
      scanState.partlyReadSpan = collected.span;
    }
    log.debug(
      `$search returned ${collected.scanned} results, none passing the other filters — continuing`
    );
    return null;
  }

  finishNarrowed(response, collected, ctx.maxCount, true);
  const localFilters = [
    ...secondaryApplied,
    ...activeWindowFilters(filterTerms),
  ];
  log.debug(
    `$search successful: ${collected.kept.length} of ${collected.scanned} kept`
  );
  response._searchInfo = {
    attemptsCount: searchAttempts.length,
    strategies: searchAttempts,
    originalTerms: searchTerms,
    filterTerms,
    appliedTerms: ['query', ...secondaryApplied],
    ...(localFilters.length > 0 && { clientSideTerms: localFilters }),
    orderedWithinPage: true,
    searchPageSize: collected.scanned,
    searchPages: collected.pages,
    datesReachGraph: ctx.datesReachGraph,
  };
  if (collected.failed) response._readFailed = true;
  return response;
}

/**
 * The folders Graph leaves out of a `$search` on `…/messages`, though a
 * `$search` on the folder itself finds their mail, bodies and dates included
 * (measured on a personal mailbox). Whether that covers their sub-folders is
 * untested.
 */
const LEFT_OUT_FOLDERS = [
  { path: 'junkemail', name: 'Junk Email' },
  { path: 'deleteditems', name: 'Deleted Items' },
];

/**
 * After an all-folders `$search` found no passing row, send the
 * `$search` Graph answered to the two folders it leaves out, in turn, and
 * narrow what comes back in the same way. A folder that fails or isn't read to
 * its end leaves the search partial; one the mailbox doesn't have (404) is
 * skipped. (#371)
 *
 * @param {string} endpoint - `me/messages` or `users/{mailbox}/messages`
 * @param {object} request - The `$search` request that was answered
 * @param {object} ctx - As for narrowSearchPage
 * @returns {Promise<object|null>} - Matches or an unfinished read, if any
 */
async function searchLeftOutFolders(endpoint, request, ctx) {
  const { filterTerms, scanState, searchAttempts, maxCount } = ctx;
  searchAttempts.push('junk-and-deleted-search');
  const after = Date.parse(filterTerms.receivedAfter || '');
  const narrow = (rows) => applyBooleanDateFilters(rows, filterTerms);
  const folderOf = new Map();
  const total = { kept: [], scanned: 0, pages: 0, more: false, span: null };
  let capped = false;
  scanState.leftOutSearched = [];
  const tally = graphTally.getStore();
  for (const { path, name } of LEFT_OUT_FOLDERS) {
    if (tally.retryAfter) break;
    let read;
    try {
      const first = await graphPage(
        ctx.accessToken,
        'GET',
        endpoint.replace(/messages$/, `mailFolders/${path}/messages`),
        request,
        ctx.pageSize,
        { onePage: true }
      );
      read = await collectNarrowed(
        first,
        narrow,
        { ...ctx, extraFolder: name },
        Number.isNaN(after) ? undefined : after
      );
    } catch (error) {
      if (failureDetails(error).status === 404) continue;
      noteFailure(scanState, error, name);
      recordBodyStop(null);
      continue;
    } finally {
      if (!tally.retryAfter) tally.unsearchedFolders.shift();
    }
    scanState.leftOutSearched.push(name);
    read.kept.forEach((m) => folderOf.set(m, name));
    total.kept.push(...read.kept);
    total.scanned += read.scanned;
    total.pages += read.pages;
    if (unreadBeyond(read) || read.cutOff) {
      total.more = true;
      if (ctx.datesReachGraph) {
        total.span = nearerSpan(total.span, read.span);
      }
      capped = capped || read.scanned >= NARROW_SCAN_LIMIT;
    }
  }

  if (total.kept.length === 0) {
    scanState.leftOutUnread = total.more;
    recordNarrowingMiss(
      scanState,
      total.scanned,
      total.more,
      false,
      undefined,
      capped,
      total.span
    );
    if (!total.more) return null;
  }

  const response = {};
  total.kept = newestFirstUnique(total.kept);
  finishNarrowed(response, total, maxCount, false);
  if (response._partialNarrowing) {
    response._partialNarrowing.capped = capped;
    response._partialNarrowing.folders = true;
  }
  const localFilters = activeWindowFilters(filterTerms);
  response._searchInfo = {
    finalStrategy: 'junk-and-deleted-search',
    attemptsCount: searchAttempts.length,
    strategies: searchAttempts,
    originalTerms: ctx.searchTerms,
    filterTerms,
    appliedTerms: ['query'],
    ...(localFilters.length > 0 && { clientSideTerms: localFilters }),
    orderedWithinPage: true,
    searchPageSize: total.scanned,
    searchPages: total.pages,
    datesReachGraph: ctx.datesReachGraph,
    foundIn: response.value.map((m) => folderOf.get(m)),
  };
  return response;
}

/**
 * Which of the results are in Junk Email and which in Deleted Items, by their
 * number in the list. (#371)
 * @param {string[]} foundIn - Each result's folder, in order
 * @returns {string}
 */
function foundInNote(foundIn) {
  const parts = LEFT_OUT_FOLDERS.map(({ name }) => {
    const numbers = foundIn.flatMap((f, i) => (f === name ? [i + 1] : []));
    if (numbers.length === 0) return null;
    const last = numbers.pop();
    return numbers.length > 0
      ? `${name} (results ${numbers.join(', ')} and ${last})`
      : `${name} (result ${last})`;
  }).filter(Boolean);
  const where = parts.join(' and ');
  return foundIn.every(Boolean)
    ? `Found in ${where}`
    : `Confirmed in ${where}. Other results may also be in Junk Email or Deleted Items`;
}

/**
 * Finish the combined step for `query` with `from`/`to`/`subject`: Graph
 * applied the structured terms and the window as `$filter`; `query` is
 * matched here against subject, preview and sender, reading further pages
 * until `count` match. (#261 follow-up)
 *
 * @returns {Promise<object|null>} - The narrowed response, or null to continue the ladder
 */
async function narrowStructuredPage(response, ctx) {
  const { searchTerms, filterTerms, searchAttempts, scanState } = ctx;
  const collected = await collectNarrowed(
    response,
    (rows) => filterQueryClientSide(rows, searchTerms.query),
    ctx
  );
  if (collected.kept.length === 0) {
    if (collected.scanned > 0) {
      recordNarrowingMiss(
        scanState,
        collected.scanned,
        unreadBeyond(collected),
        false,
        response._unsortedPage,
        collected.scanned >= NARROW_SCAN_LIMIT,
        collected.span
      );
    }
    log.debug(
      `Combined $filter returned ${collected.scanned} results, none matching query — continuing`
    );
    return null;
  }

  finishNarrowed(
    response,
    collected,
    ctx.maxCount,
    Boolean(response._unsortedPage)
  );
  log.debug(
    `Combined search successful: ${collected.kept.length} of ${collected.scanned} matched query`
  );
  response._searchInfo = {
    attemptsCount: searchAttempts.length,
    strategies: searchAttempts,
    originalTerms: searchTerms,
    filterTerms,
    appliedTerms: SEARCH_TERM_KEYS.filter((t) => searchTerms[t]),
    clientSideTerms: ['query'],
    queryMatchedLocally: true,
  };
  if (collected.failed) response._readFailed = true;
  return response;
}

/**
 * Fetch a window of recent messages for the client-side filtering fallback.
 * Uses the 'search' field preset (includes toRecipients and bodyPreview).
 *
 * Scan depth is bounded by `scanLimit` and decoupled from the requested result
 * count (see CLIENT_SCAN_LIMIT). Returns scan metadata so callers can surface
 * whether coverage was truncated. (#169 V37-F-2)
 *
 * One message more than the limit is asked for, and dropped: only that message
 * proves older mail went unchecked. Neither a full budget nor a nextLink does
 * (#436): Graph links on from any full page, even the last (#486).
 *
 * @param {string} accessToken - Access token
 * @param {string} endpoint - API endpoint
 * @param {number} scanLimit - Max messages to scan
 * @param {object} [filterTerms] - The date window is read from these
 * @param {string} [selectFields] - The fields to read
 * @returns {Promise<{messages: Array, candidatesScanned: number, truncated: boolean}>}
 */
async function fetchRecentCandidates(
  accessToken,
  endpoint,
  scanLimit,
  filterTerms = {},
  selectFields = getEmailFields('search')
) {
  const readTo = scanLimit + 1;
  const params = {
    $top: pageSizePastLimit(scanLimit, 50),
    $select: selectFields,
    $orderby: 'receivedDateTime desc',
  };
  // Scan inside the caller's date window, not from today backwards: the
  // budget is then spent on the newest messages the window allows, so mail
  // older than the 500 most recent can be reached. `receivedDateTime` leads
  // the filter, as the sort needs.
  const window = {
    receivedAfter: validDateOrEmpty(filterTerms.receivedAfter, 'receivedAfter'),
    receivedBefore: validDateOrEmpty(
      filterTerms.receivedBefore,
      'receivedBefore'
    ),
  };
  const windowed =
    window.receivedAfter || window.receivedBefore
      ? { ...params, $filter: receivedFirstClauses(window).join(' and ') }
      : null;
  let response;
  let windowRead = false;
  if (windowed) {
    try {
      response = await graphPage(
        accessToken,
        'GET',
        endpoint,
        windowed,
        readTo
      );
      windowRead = true;
    } catch (error) {
      // A failure is a failure; only a refusal falls back to the old scan.
      if (classifyFailure(error) !== 'refusal') throw error;
      log.debug(
        `Windowed scan refused, scanning recent mail: ${error.message}`
      );
    }
  }
  response =
    response || (await graphPage(accessToken, 'GET', endpoint, params, readTo));
  const read = response.value || [];
  const truncated = read.length > scanLimit;
  const messages = read.slice(0, scanLimit);
  return {
    messages,
    candidatesScanned: messages.length,
    // A message past the scan budget exists → older ones may also match.
    truncated,
    // A later page failed: the pages before it were read (#413 R1).
    stoppedBy: response._pageFailure || null,
    // A throttled scan already gives the wait and retry advice (#419).
    cutShort:
      !truncated && hadMore(response) && !isLongThrottle(response._pageFailure),
    // The date window went to Graph, so every row read is inside it.
    windowRead,
  };
}

/**
 * Re-apply active boolean/date filters to a client-side result set so the
 * local fallback honours the same constraints the server-side $filter path
 * enforces (hasAttachments, unreadOnly, receivedAfter/Before). The 'search'
 * field preset includes hasAttachments/isRead/receivedDateTime. (#169)
 * @param {Array} messages - Messages already matched by the term filter
 * @param {object} filterTerms - Active boolean/date filters
 * @returns {Array} - Messages that also satisfy the boolean/date filters
 */
function applyBooleanDateFilters(messages, filterTerms) {
  const after = filterTerms.receivedAfter
    ? Date.parse(filterTerms.receivedAfter)
    : null;
  const before = filterTerms.receivedBefore
    ? Date.parse(receivedBeforeBound(filterTerms.receivedBefore))
    : null;
  return messages.filter((m) => {
    if (filterTerms.hasAttachments === true && m.hasAttachments !== true) {
      return false;
    }
    if (filterTerms.unreadOnly === true && m.isRead !== false) {
      return false;
    }
    if (after !== null && !Number.isNaN(after)) {
      const rec = Date.parse(m.receivedDateTime);
      if (Number.isNaN(rec) || rec < after) return false;
    }
    if (before !== null && !Number.isNaN(before)) {
      const rec = Date.parse(m.receivedDateTime);
      if (Number.isNaN(rec) || rec > before) return false;
    }
    return true;
  });
}

/**
 * Run a client-side fallback scan for a 'to' or 'query' term: fetch a bounded
 * window of recent messages, filter locally, and (on a match) return a result
 * carrying full `_searchInfo` including scan metadata. Returns null when nothing
 * matches so the caller can continue its strategy ladder. (#169)
 *
 * @param {string} accessToken - Access token
 * @param {string} endpoint - API endpoint
 * @param {number} maxCount - Requested result count
 * @param {string[]} searchAttempts - Accumulated strategy labels
 * @param {object} searchTerms - Search terms
 * @param {object} filterTerms - Filter terms
 * @param {'to'|'query'} kind - Which term to filter on
 * @returns {Promise<object|null>}
 */
async function runClientSideFallback(
  accessToken,
  endpoint,
  maxCount,
  searchAttempts,
  searchTerms,
  filterTerms,
  kind,
  scanState
) {
  const {
    messages,
    candidatesScanned,
    truncated,
    stoppedBy,
    cutShort,
    windowRead,
  } = await fetchRecentCandidates(
    accessToken,
    endpoint,
    CLIENT_SCAN_LIMIT,
    filterTerms
  );
  // A later page failed: the matches in the pages read are kept, and the
  // search is incomplete, whatever kind of failure stopped it (#413 R1).
  const scanStopped = Boolean(stoppedBy);
  // Older mail is left, and an earlier `receivedBefore` reaches it: not when
  // Graph refused the scan's date window (#530).
  const readSpan =
    (truncated || cutShort) &&
    (windowRead || !(filterTerms.receivedAfter || filterTerms.receivedBefore))
      ? spanOf(messages, { capped: true })
      : null;
  if (stoppedBy) {
    noteFailure(scanState, stoppedBy);
    if (scanState) {
      scanState.incomplete = true;
      scanState.failure = stoppedBy.listReason || failureLabel(stoppedBy);
    }
  }
  // Record scan coverage even when nothing matches, so the eventual
  // no-results response can still disclose that the scan was bounded. (#169)
  if (scanState) {
    scanState.candidatesScanned = candidatesScanned;
    scanState.scanLimit = CLIENT_SCAN_LIMIT;
    scanState.truncated = truncated;
    scanState.scanStopped = scanStopped;
    // Every message in scope (the date window, or the whole mailbox) was
    // read and every filter applied to it: a later step would only re-read
    // part of it (eighth live pass, S1).
    scanState.scanComplete = !truncated && !scanStopped && !cutShort;
    if (cutShort) scanState.scanCutShort = true;
    scanState.scanWindowRead = windowRead;
    scanState.unreadSpan = nearerSpan(scanState.unreadSpan, readSpan);
    // Whether that settles it: only when every filter is matched locally at
    // least as broadly as Graph would match it. `from` mirrors
    // buildFromFilter branch for branch (a domain without its `@` as a
    // substring of the address, an address whole, a name in either field);
    // `to` is broader than buildToFilter (the value a substring of either
    // field, plus the domain branch; toRecipients only, as Graph's filter).
    // `subject` is the same substring test (the local one trims, so it is
    // never narrower); `hasAttachments`, `unreadOnly` and the dates are the
    // same fields and bounds. `query` is not: `$search` reads the whole body, the local
    // matcher only the subject, preview and sender (wave N review).
    scanState.scanExact = scanState.scanComplete && !searchTerms.query;
    // The scan read its candidates, so this term really was matched
    // locally; a scan that failed is never reported as one (#413).
    scanState.locallyMatched = [...(scanState.locallyMatched || []), kind];
  }
  // Apply the term matcher, then RE-APPLY any active boolean/date filters —
  // the server-side path enforces these via $filter, so the local fallback
  // must too, otherwise e.g. `unreadOnly:true` would leak read mail while
  // searchMetadata still claims filterApplied. (#169)
  const termMatched =
    kind === 'to'
      ? filterToClientSide(messages, searchTerms.to)
      : filterQueryClientSide(messages, searchTerms.query);
  // The local matcher covers only `kind`; narrow by the caller's other search
  // terms too, or this path returns the same superset step 2 used to. (#229)
  const { matched: narrowed, secondaryApplied } = applySecondarySearchTerms(
    termMatched,
    searchTerms,
    kind
  );
  const matched = applyBooleanDateFilters(narrowed, filterTerms);
  if (matched.length === 0) {
    return null;
  }
  log.debug(
    `Client-side ${kind} matched ${matched.length} of ${messages.length} scanned messages`
  );
  return {
    value: matched.slice(0, maxCount),
    ...(matched.length > maxCount && { hasMore: true, moreSeen: true }),
    _readSpan: readSpan,
    _searchInfo: {
      attemptsCount: searchAttempts.length,
      strategies: searchAttempts,
      originalTerms: searchTerms,
      filterTerms,
      appliedTerms: [kind, ...secondaryApplied],
      ...(secondaryApplied.length > 0 && { clientSideTerms: secondaryApplied }),
      candidatesScanned,
      scanLimit: CLIENT_SCAN_LIMIT,
      truncated,
      ...(scanStopped && { scanStopped: true }),
      // Graph stopped returning pages (a repeated nextLink): the matches
      // come from part of the scope only (N3).
      ...(cutShort && { scanCutShort: true }),
      ...(windowRead && { scanWindowRead: true }),
    },
  };
}

/** Most messages a grouped listing reads when Graph applies its filters. */
const GROUP_READ_LIMIT = 200;
/** Page size of the longer scan it makes when `to` is matched locally. */
const GROUP_SCAN_PAGE_SIZE = 250;

/**
 * The messages a grouped listing (`groupByConversation`) sorts into threads:
 * the newest that match, by the filters and matchers of an ordinary search,
 * so that both find the same mail (#531).
 *
 * One request, as Graph applies everything but `to`. The recipient filter goes
 * out as an ordinary search sends it (whole address, unsorted), and what it
 * finds is the answer, in part when there is more. When Graph refuses it, as
 * it does on personal accounts, or finds nothing, the newest messages passing
 * the other filters are scanned and `to` is matched locally, more broadly, as
 * an ordinary search goes on to do. Should Graph refuse those
 * filters too, recent mail is scanned and everything is matched locally.
 *
 * @param {string} accessToken - Access token
 * @param {string} endpoint - API endpoint
 * @param {{from: string, to: string, subject: string}} searchTerms
 * @param {object} filterTerms - hasAttachments, unreadOnly, receivedAfter,
 *   receivedBefore
 * @param {string} selectFields - `$select` fields, with those the matchers read
 * @returns {Promise<{messages: Array<object>, read: number, more: boolean,
 *   unsorted: boolean, span: object|null, atScanLimit: boolean,
 *   failure: {label: string, advice: string}|null}>} `messages` match, newest
 *   first; `read` were read; `more`: others were not, the older ones
 *   unless `unsorted`; `span`: the time span
 *   read, when a date reaches what is older; `atScanLimit`: the user's setting
 *   stopped the read; `failure`: a later page failed
 */
async function readForGrouping(
  accessToken,
  endpoint,
  searchTerms,
  filterTerms,
  selectFields
) {
  // The page, or null when Graph refuses the shape of the request.
  const request = async (terms, limit) => {
    const params = buildSearchParams(
      terms,
      filterTerms,
      pageSizePastLimit(limit, GROUP_SCAN_PAGE_SIZE),
      selectFields
    );
    try {
      return await graphPage(accessToken, 'GET', endpoint, params, limit + 1);
    } catch (error) {
      if (classifyFailure(error) !== 'refusal') throw error;
      log.debug(`Grouping filter refused: ${error.message}`);
      return null;
    }
  };
  const finish = (
    rows,
    limit,
    { local, more, failed, unsorted = false, noDates = false }
  ) => {
    const read = rows.slice(0, limit);
    const { matched } = applySecondarySearchTerms(read, local, null);
    // Graph can filter fractions it omits from the returned date (#530).
    const { unreadOnly, hasAttachments } = filterTerms;
    return {
      messages: newestFirstUnique(
        applyBooleanDateFilters(
          matched,
          noDates ? filterTerms : { unreadOnly, hasAttachments }
        )
      ),
      read: read.length,
      more: more || rows.length > limit,
      unsorted,
      // Going back by date from an unsorted read could skip mail.
      span: noDates || unsorted ? null : spanOf(read, { capped: true }),
      atScanLimit: Boolean(local.to) && rows.length > limit,
      failure: failed
        ? {
            label: failed.listReason || failureLabel(failed),
            throttled: isLongThrottle(failed),
            advice: rerunAdvice({
              pageRefused: isRefusedPage(failed),
              retryAfter: isLongThrottle(failed) && failed.retryAfter,
            }),
          }
        : null,
    };
  };

  try {
    if (searchTerms.to) {
      const page = await request(searchTerms, GROUP_READ_LIMIT);
      if (page?.value.length > 0 || page?._pageFailure) {
        return finish(page.value, GROUP_READ_LIMIT, {
          local: {},
          more: hadMore(page),
          failed: page._pageFailure,
          unsorted: true,
        });
      }
    }

    const local = searchTerms.to ? { to: searchTerms.to } : {};
    const limit = searchTerms.to ? CLIENT_SCAN_LIMIT : GROUP_READ_LIMIT;
    const page = await request({ ...searchTerms, to: '' }, limit);
    if (page) {
      return finish(page.value, limit, {
        local,
        more: hadMore(page),
        failed: page._pageFailure,
      });
    }

    const scan = await fetchRecentCandidates(
      accessToken,
      endpoint,
      CLIENT_SCAN_LIMIT,
      filterTerms,
      selectFields
    );
    return {
      ...finish(scan.messages, CLIENT_SCAN_LIMIT, {
        local: searchTerms,
        more: scan.truncated || scan.cutShort,
        failed: scan.stoppedBy,
        // Graph refused the date window, so another date is refused as well.
        noDates:
          !scan.windowRead &&
          Boolean(filterTerms.receivedAfter || filterTerms.receivedBefore),
      }),
      atScanLimit: scan.truncated,
    };
  } catch (error) {
    throw error instanceof SearchAbort ? error.cause : error;
  }
}

/** Lower bound that is true for every message; see receivedFirstClauses. */
const EARLIEST_RECEIVED = '1900-01-01T00:00:00Z';

/**
 * The date window as `$filter` clauses, only for the bounds that were given.
 * @param {{receivedAfter?: string, receivedBefore?: string}} window
 * @returns {string[]}
 */
function receivedWindowClauses({ receivedAfter, receivedBefore } = {}) {
  const clauses = [];
  if (receivedAfter) {
    clauses.push(
      `receivedDateTime ge ${new Date(receivedAfter).toISOString()}`
    );
  }
  if (receivedBefore) {
    clauses.push(`receivedDateTime le ${receivedBeforeBound(receivedBefore)}`);
  }
  return clauses;
}

/**
 * The clauses that must open a `$filter` sent with
 * `$orderby=receivedDateTime desc`. Graph allows the sort only when the sorted
 * property leads the filter (otherwise 400 InefficientFilter), so without
 * `receivedAfter` an always-true lower bound stands in. Shared by search-emails
 * (#331) and the export search (#263). Callers validate the dates first
 * (`readReceivedWindow`, #402); an invalid one would throw a RangeError.
 * @param {{receivedAfter?: string, receivedBefore?: string}} window
 * @returns {string[]} - One or two clauses, `receivedDateTime ge …` first
 */
function receivedFirstClauses(window = {}) {
  const clauses = receivedWindowClauses(window);
  return window.receivedAfter
    ? clauses
    : [`receivedDateTime ge ${EARLIEST_RECEIVED}`, ...clauses];
}

/**
 * A valid date the window helpers can take, or '' when no boundary was supplied.
 * Never discard an invalid date: that would broaden the requested search.
 * The handlers refuse one first (`readReceivedWindow`, #402); this is the
 * same check, kept as a backstop.
 */
function validDateOrEmpty(value, label) {
  if (value == null || value === '') return '';
  const date = readDateFilter(value, label);
  if (!date?.text) {
    throw new TypeError(`${label} must be a valid date.`);
  }
  return date.text;
}

/**
 * What a `query` can't contain for a date clause to follow it. Beside one, a
 * stray bracket makes Graph answer nothing, without an error, and a stray
 * quote swallows the clause (measured on a personal mailbox). Curly quotes
 * and a backslash are left out as well: how KQL reads them is untested.
 */
const UNSAFE_BESIDE_CLAUSE = /["\u201c\u201d()\\]/;

/** How far each bound is widened: Graph compares sub-seconds it doesn't show. */
const WINDOW_MARGIN_MS = 2000;

// The expression we suggest must cover the same seconds as the one we
// send, including the margin for hidden fractions (#587).
function searchDateClauses({ receivedAfter, receivedBefore }) {
  const clause = (operator, bound, margin) => {
    if (!bound) return '';
    const at = new Date(Date.parse(bound) + margin)
      .toISOString()
      .replace(/\.\d+Z$/, 'Z');
    // A placeholder such as 0001-01-01 or 9999-12-31 limits nothing, and
    // Graph may not read it.
    return /^(?:19|2\d)\d\d-/.test(at) ? `received${operator}${at}` : '';
  };
  return [
    clause('>=', receivedAfter, -WINDOW_MARGIN_MS),
    clause('<=', receivedBefore, WINDOW_MARGIN_MS),
  ].filter(Boolean);
}

/**
 * `query` and its date window as one quoted `$search`, so that Graph picks
 * the rows inside the window: it stops paging at 275, newest first, which on
 * its own never reaches an older one. (#339)
 *
 * Measured on a personal mailbox (December 2026): `received` takes UTC
 * instants, and the brackets keep the words' own meaning. Microsoft 365 is
 * untested. So the caller still applies the exact window to what comes back,
 * and sends the words alone if Graph refuses this.
 *
 * @param {string} query - The trimmed `query`
 * @param {{receivedAfter?: string, receivedBefore?: string}} window
 * @returns {string|null} - null when there is no window Graph can be given
 */
function windowedSearch(query, window) {
  if (UNSAFE_BESIDE_CLAUSE.test(query)) return null;
  const clauses = searchDateClauses(window);
  return clauses.length
    ? quoteSearchPhrase(`(${query}) AND ${clauses.join(' AND ')}`)
    : null;
}

/**
 * Build search parameters from search terms and filter terms
 * Uses $filter for email addresses (more reliable than $search)
 * Uses $search only for general query and subject
 * @param {object} searchTerms - Search terms (query, from, to, subject)
 * @param {object} filterTerms - Filter terms (hasAttachments, unreadOnly)
 * @param {number} count - Maximum number of results
 * @param {string} selectFields - Comma-separated field list for $select
 * @returns {object} - Query parameters
 */
function buildSearchParams(searchTerms, filterTerms, count, selectFields) {
  const params = {
    $top: count,
    $select: selectFields,
  };

  // Free-text `query` goes out as `$search`, and alone: Graph rejects
  // `$search` with `$orderby` (400 SearchWithOrderBy) and with `$filter`
  // (400 SearchWithFilter). Sending either made this step fail on every
  // query search, so `query` never reached `$search`. The caller puts the
  // date window inside the phrase where it can (windowedSearch, #339), and
  // applies the other terms and the window to the returned page. (#261)
  if (searchTerms.query) {
    params.$search = quoteSearchPhrase(searchTerms.query);
    return params;
  }

  // Only the recipient lambda goes out without `$orderby`: personal accounts
  // reject it outright, and the sorted form is unverified where it is accepted.
  let usesRecipientFilter = false;

  // Build filter conditions array - use $filter for structured fields (more reliable)
  const filterConditions = [];

  // Use $filter for subject — $search silently fails on personal MS accounts
  if (searchTerms.subject) {
    filterConditions.push(
      `contains(subject, '${escapeODataString(searchTerms.subject)}')`
    );
  }

  // Use $filter for from/to email addresses (much more reliable than $search)
  if (searchTerms.from) {
    filterConditions.push(buildFromFilter(searchTerms.from));
  }

  if (searchTerms.to) {
    usesRecipientFilter = true;
    filterConditions.push(buildToFilter(searchTerms.to));
  }

  if (filterTerms.hasAttachments === true) {
    filterConditions.push('hasAttachments eq true');
  }

  if (filterTerms.unreadOnly === true) {
    filterConditions.push('isRead eq false');
  }

  const window = {
    receivedAfter: validDateOrEmpty(filterTerms.receivedAfter, 'receivedAfter'),
    receivedBefore: validDateOrEmpty(
      filterTerms.receivedBefore,
      'receivedBefore'
    ),
  };
  const hasWindow = Boolean(window.receivedAfter || window.receivedBefore);

  if (usesRecipientFilter) {
    // Unsorted (`to`): the window follows the field clauses, as it always has.
    if (hasWindow) {
      filterConditions.push(...receivedWindowClauses(window));
    }
  } else {
    // Sorted. Graph takes `$orderby` next to a `$filter` only when the sorted
    // property leads the filter, otherwise 400 InefficientFilter (which cost
    // every `subject` search a failed request on personal accounts). A `from`
    // filter is sorted too: unsorted, Graph returned its oldest matches. (#331)
    params.$orderby = 'receivedDateTime desc';
    if (filterConditions.length > 0 || hasWindow) {
      filterConditions.unshift(...receivedFirstClauses(window));
    }
  }

  // Combine all filter conditions
  if (filterConditions.length > 0) {
    params.$filter = filterConditions.join(' and ');
  }

  return params;
}

/**
 * Add boolean and date filters to query parameters
 * @param {object} params - Query parameters
 * @param {object} filterTerms - Filter terms (hasAttachments, unreadOnly, receivedAfter, receivedBefore)
 */
function addBooleanFilters(params, filterTerms) {
  const filterConditions = [];

  if (filterTerms.hasAttachments === true) {
    filterConditions.push('hasAttachments eq true');
  }

  if (filterTerms.unreadOnly === true) {
    filterConditions.push('isRead eq false');
  }

  filterConditions.push(
    ...receivedWindowClauses({
      receivedAfter: validDateOrEmpty(
        filterTerms.receivedAfter,
        'receivedAfter'
      ),
      receivedBefore: validDateOrEmpty(
        filterTerms.receivedBefore,
        'receivedBefore'
      ),
    })
  );

  // AND onto any $filter the caller already built — never replace it.
  //
  // The single-term rung sets `$filter` from the search term (e.g.
  // `toRecipients/any(...)`) and then calls this to add the date/boolean
  // window. Assigning here silently dropped that term, so a `to` + date-window
  // search issued a DATE-ONLY request and returned the whole window labelled
  // `single-term-to` with `appliedTerms: ['to']` — a superset presented as a
  // filtered result. Affected `from`, `to`, `subject` and `query` alike.
  //
  // Every condition either side is a conjunct, so a flat ' and ' join is
  // sound; there is no top-level `or` that would need parenthesising.
  if (filterConditions.length > 0) {
    const added = filterConditions.join(' and ');
    params.$filter = params.$filter ? `${params.$filter} and ${added}` : added;
  }
}

/**
 * The first sentence of an empty result after a failed request (P1): the
 * failure, as the reason a match may still exist, before any "No emails
 * found". Null when every request answered, or Graph rejected a
 * `searchExpression` (its own message says nothing was searched).
 * @param {object|undefined} searchInfo - The ladder's `_searchInfo`
 * @returns {string|null}
 */
function incompleteLead(searchInfo) {
  if (!searchInfo?.incomplete || searchInfo.kqlRejected !== undefined) {
    return null;
  }
  return `Search incomplete: a request to Microsoft Graph failed (${searchInfo.failure || 'no response'}), so an email matching your filters may exist that was not checked.`;
}

/**
 * What to do about a failed request: run the search again, after the wait
 * Graph asked for when it throttled for longer than the client waits (N3).
 * @param {object} searchInfo - The ladder's `_searchInfo`
 * @returns {string} - A sentence without its full stop
 */
function rerunAdvice(searchInfo) {
  const retry = searchInfo.retryAfter
    ? `Microsoft Graph asked to wait ${throttleWait(searchInfo.retryAfter)}, so wait at least that long, then run the search again`
    : 'Run the search again';
  if (searchInfo.deniedFolders) {
    const folders = searchInfo.deniedFolders.join(' and ');
    const access = `${folders} could not be searched in full. Check folder access in Outlook`;
    if (searchInfo.retryFolder) {
      return `${access}. ${searchInfo.retryFolder} could not be searched in full. ${retry}`;
    }
    const wait = searchInfo.retryAfter
      ? `. Wait at least ${throttleWait(searchInfo.retryAfter)} before retrying`
      : '';
    return access + wait;
  }
  if (searchInfo.unsearchedFolders?.length) {
    const folders = searchInfo.unsearchedFolders.join(' and ');
    return `${folders} could not be searched in full for body matches. ${retry}`;
  }
  if (searchInfo.pageRefused) {
    return "Microsoft Graph refused a later page, so running the same search again won't help: narrow it (a `receivedAfter`/`receivedBefore` window or more specific terms) so fewer pages are read";
  }
  return retry;
}

/**
 * What to say when the local scan stopped at its limit (#368): older mail
 * was not checked, and only narrowing reaches it (a folder only, when Graph
 * refused the scan's date window). A higher `count` doesn't;
 * the limit is the server's `OUTLOOK_SEARCH_SCAN_LIMIT`, which the model
 * can't change, so it is named as the user's setting.
 * @returns {string} - Without a full stop
 */
function scanLimitAdvice(searchInfo, searchAllFolders, older) {
  const stopped = `the scan stopped at its limit of ${searchInfo.scanLimit}, so older mail was not checked`;
  const setting =
    'the user can raise the limit with the `OUTLOOK_SEARCH_SCAN_LIMIT` setting';
  const dates = searchInfo.filterTerms || {};
  // Graph refused the date window for this scan, which then read recent
  // mail: another date filter would be refused the same way.
  if (
    (dates.receivedAfter || dates.receivedBefore) &&
    !searchInfo.scanWindowRead
  ) {
    const folder = searchAllFolders
      ? 'name a `folder` to narrow the search, or '
      : '';
    return `${stopped}. Graph refused the date window for this scan, so a date filter won’t reach it: ${folder}${setting}`;
  }
  const folder = searchAllFolders ? ' or name a `folder`' : '';
  return `${stopped}. To reach it, ${olderAdvice(older)}${folder}. The limit is the \`OUTLOOK_SEARCH_SCAN_LIMIT\` setting, which the user can raise`;
}

/**
 * How to reach the older mail a bounded read missed: the exact date, or
 * another filter where a date would skip mail or not reach Graph. Where only a
 * higher `count` helps yet, the note's own date would skip the matches still to
 * be shown, so the next result's is the one to use. (#530)
 * @param {object|null} older - From `olderMail`
 */
function olderAdvice(older) {
  if (older?.raiseOnly) {
    return 'raise `count` (up to 50), then use the `receivedBefore` the new result gives';
  }
  return older ? older.advice : 'add another filter';
}

/**
 * Whether going back from the oldest message of this read skips nothing: not
 * when Graph didn't sort it, when mail between two reads is unread, when it
 * answered a raw `searchExpression`, which takes no dates, or a `query` whose
 * dates don't go to Graph.
 */
function pagesBackByDate(response) {
  const info = response._searchInfo || {};
  const narrowing = response._partialNarrowing || {};
  return !(
    response._unsortedPage ||
    narrowing.bothEnds ||
    narrowing.mayHaveGap ||
    info.strategies?.at(-1) === 'raw-kql' ||
    (info.orderedWithinPage && !info.datesReachGraph)
  );
}

/**
 * Where a newest-first read stopped (#530). Every match read is shown: at the
 * end of the read, since from the oldest match the next read could cover the
 * same mail again. Some are not: at the oldest one shown, or sooner where part
 * of the read (one folder of two) stopped before that.
 */
function endOfRead(response) {
  if (response.moreSeen) {
    return nearerSpan(
      spanOf(response.value, { of: 'the emails shown' }),
      response._readSpan
    );
  }
  return response._readSpan || spanOf(response.value);
}

/**
 * The date that reaches mail older than this result read (#530).
 * @param {object} response - The ladder's response
 * @param {boolean} hasMore
 * @param {boolean} countAtMax - `count` is at its maximum
 * @returns {object|null} - From `olderMail`
 */
function olderThanRead(response, hasMore, countAtMax) {
  const info = response._searchInfo || {};
  if (info.undated || info.bodySearchWithoutDates) return null;
  let span;
  if (info.noResults) {
    span = info.unreadSpan;
  } else if (hasMore && pagesBackByDate(response)) {
    span = endOfRead(response);
  } else if (!response.moreSeen) {
    // A local scan beside it stopped early: everything newer was checked.
    span = response._readSpan;
  }
  span = nearerSpan(span, info.partlyReadSpan);
  return olderMail(
    span,
    countAtMax || span?.capped || info.pagingStopped ? { raise: '' } : undefined
  );
}

/** Put the date in `_meta` too, when the text gives it (#530). */
function noteNextDate(meta, older, text) {
  if (older?.before && text.includes(older.setting)) {
    meta.nextReceivedBefore = older.before;
  }
}

/**
 * What to say when `$search` was read to its paging limit and none of it
 * passed the filters. Later steps may still have found matches (#566).
 * @param {object} searchInfo - `_searchInfo` with `searchWindowUnreached` or
 *   `searchWindowPartlyRead` (rows read and how many fell inside the dates)
 * @param {object|null} older - From `olderMail`
 * @param {string} strategy - The step that answered
 * @returns {string}
 */
function searchWindowNote(searchInfo, older, strategy) {
  const partlyRead = searchInfo.searchWindowPartlyRead;
  const window = searchInfo.filterTerms || {};
  const booleans = ['unreadOnly', 'hasAttachments'].filter(
    (k) => window[k] === true
  );
  const passed = booleans.length === 2 ? 'passed both' : 'passed';
  let found;
  if (partlyRead) {
    const { scanned, inWindow } = partlyRead;
    const dated = window.receivedAfter || window.receivedBefore;
    const read =
      dated && inWindow < scanned
        ? `${inWindow} of the ${scanned} newest results from Graph \`$search\` fell inside the date window`
        : `Graph \`$search\` returned its ${scanned} newest results${dated ? ' in the date window' : ''}`;
    found = `${read} and none ${passed} ${listParams(booleans)}.`;
    if (dated && !searchInfo.bodySearchWithoutDates) {
      found += ' The older ones there were not read.';
    }
  } else {
    const miss = booleans.length
      ? `${passed} ${listParams(booleans)} inside`
      : 'fell inside';
    found = `Graph \`$search\` returned its ${searchInfo.searchWindowUnreached} newest results and none ${miss} the date window, so the window may lie beyond what \`$search\` paging can reach.`;
  }
  // A second spelling of copied text can also supply this span (#530).
  if (searchInfo.partlyReadSpan && older) {
    found += ` If you want to reach older ones, ${olderAdvice(older)}.`;
  }
  // Separate folder hits can accompany either fallback (#568).
  let fallback = '';
  if (strategy === 'single-term-query') {
    fallback =
      'The subject step checks `query` against the subject, newest first. ';
  } else if (
    strategy === 'client-side-query' ||
    strategy === 'boolean-filters-only'
  ) {
    fallback =
      'The fallback checks `query` against the subject, preview and sender. ';
  }
  return `${found} ${fallback}${bodySearchAdvice(searchInfo)}`;
}

/** A date applied locally cannot reach the rest of a body search (#568). */
function bodySearchAdvice(searchInfo) {
  const window = searchInfo.filterTerms || {};
  const bounds = [
    ...searchDateClauses(window),
    window.unreadOnly === true && 'isread:false',
    window.hasAttachments === true && 'hasattachment:true',
  ].filter(Boolean);
  const example =
    bounds.length > 0
      ? ` To search bodies, put the condition in a \`searchExpression\`, e.g. \`<words> AND ${bounds.join(' AND ')}\`.`
      : '';
  // An all-folders expression skips both extra folders (#607).
  const folder =
    example &&
    !searchInfo.deniedFolders &&
    searchInfo.strategies?.includes('junk-and-deleted-search')
      ? ' For Junk Email or Deleted Items, name the `folder` as well.'
      : '';
  return `Messages matching only in the body may be missing.${example}${folder}`;
}

/**
 * Why no message body was searched for `query`: only a `$search` that answered
 * reads them, and beside `from`, `to` or `subject` none is sent. (#492)
 * @param {object} searchInfo - The `_searchInfo` block
 * @returns {string} - Without a full stop
 */
function bodiesUnreadNote(searchInfo) {
  const { from, to, subject } = searchInfo.originalTerms || {};
  const unread = 'Message bodies were not searched for `query`';
  return from || to || subject
    ? `${unread}: beside \`from\`, \`to\` or \`subject\` it is matched against the subject, preview and sender only — to search bodies, use \`query\` without them`
    : `${unread}: the Graph \`$search\` failed, which leaves the subject, preview and sender`;
}

/**
 * What `query` was matched against when nothing was found. (#492)
 * @param {object} searchInfo - The no-results `_searchInfo` block
 * @returns {string}
 */
function queryNote(searchInfo) {
  if (searchInfo.searchAnswered) {
    // A long wait can end the search before its subject step (#419).
    const subjects = searchInfo.strategies?.includes('single-term-query')
      ? ' and as text in the subject'
      : '';
    return `\`query\` was tried as a Graph \`$search\` (subject, body and sender, matching whole words or their beginnings)${subjects} — try fewer or shorter words`;
  }
  const { from, to, subject } = searchInfo.originalTerms || {};
  return from || to || subject
    ? `${bodiesUnreadNote(searchInfo)}; otherwise try fewer words`
    : `${bodiesUnreadNote(searchInfo)} — try fewer words, or \`subject\` directly`;
}

/**
 * What an all-folders `query` that found nothing went through. (#371)
 * @param {string[]} names - The left-out folders searched on their own
 * @returns {string}
 */
function searchedTooNote(names) {
  const too =
    names.length > 0
      ? `, and separately in ${names.join(' and ')}, which it leaves out`
      : '';
  return `Graph \`$search\` was run across all folders${too}`;
}

/**
 * Build no-results guidance from what the caller actually supplied and what the
 * progressive-search ladder actually attempted, rather than printing the same
 * four lines on every empty search. (#231)
 *
 * The previous fixed list included "use `from` filter instead of `to` (more
 * reliable on personal accounts)", which has been untrue since v3.7.1 added the
 * client-side `to` fallback (#139 / PR #141). The tool was teaching its callers
 * something false about itself.
 *
 * @param {object} searchInfo - The _searchInfo block from progressiveSearch
 * @param {object} options - Applied and dropped filters, scope and paging
 * @returns {string[]} - Ordered suggestion lines, without the leading bullet
 */
function buildNoResultsSuggestions(
  searchInfo,
  { activeFilters, droppedFilters, searchAllFolders, folder, countAtMax, older }
) {
  const filters = searchInfo.kqlTranslatedTo || searchInfo.originalTerms || {};
  const strategies = searchInfo.strategies || [];
  const suggestions = [];

  // Scope — only worth suggesting when it isn't already what we just did.
  // Say nothing in the mailbox matches only when every filter was checked
  // server-side; a local pass over a bounded scan or one page is not proof
  // of absence, and the notes below say how much was examined. (#328) A
  // failed request is not a filter limit: the "Search incomplete" lead
  // (`incompleteLead`) already says a match may exist, so it adds no scope
  // line of its own.
  const partialCoverage = Boolean(
    searchInfo.truncated ||
    searchInfo.pagingStopped ||
    searchInfo.narrowedCandidates ||
    searchInfo.scanCutShort
  );
  // A `searchExpression` answered by `$search` alone never reached Deleted
  // Items or Junk Email, so it is not proof of absence either. (#333)
  const answeredBySearchOnly =
    Boolean(filters.kqlQuery) && !strategies.includes('raw-kql-translated');
  // A local scan read every message in the date window and matched none:
  // absence is proven for the window, not for the mailbox (S1).
  // Only when every filter was matched exactly (`scanExact`): a `query`
  // checked locally saw the subject, preview and sender, not the body.
  const dates = searchInfo.filterTerms || {};
  const windowChecked =
    Boolean(searchInfo.scanExact) &&
    Boolean(dates.receivedAfter || dates.receivedBefore);
  const bodyUnchecked =
    Boolean(searchInfo.scanComplete) && !searchInfo.scanExact;
  if (searchInfo.kqlRejected !== undefined) {
    // Graph refused the expression itself, so no mail was searched at all.
    // Graph's reason may end its own sentence: no second full stop (#417).
    const reason = inlineText(searchInfo.kqlRejected);
    const end = /[.!?]$/.test(reason) ? '' : '.';
    suggestions.push(
      `Microsoft Graph rejected the \`searchExpression\`, so nothing was searched${reason ? `: ${reason}` : ''}${end} Check the KQL (operators are upper-case, phrases need their own quotes) and try again`
    );
  } else if (
    searchAllFolders &&
    searchInfo.incomplete &&
    (searchInfo.leftOutSearched ||
      searchInfo.unsearchedFolders ||
      !partialCoverage)
  ) {
    // A folder may not have answered (#566). The lead explains the failure.
  } else if (searchAllFolders && partialCoverage) {
    suggestions.push(
      'All folders were searched, but some filters could only be checked against part of the mailbox (see below), so a match may still exist'
    );
  } else if (searchAllFolders && searchInfo.searchSettled) {
    suggestions.push(searchedTooNote(searchInfo.leftOutSearched || []));
  } else if (searchAllFolders && bodyUnchecked) {
    suggestions.push(
      'All folders were searched, but `query` was matched locally against the subject, preview and sender only, so a match only in a message body may still exist'
    );
  } else if (searchAllFolders && windowChecked) {
    suggestions.push(
      'All folders were searched and every message in the date window was checked, so no message in that window matches these filters'
    );
  } else if (searchAllFolders && answeredBySearchOnly) {
    suggestions.push(
      'Graph `$search` across all folders leaves out Deleted Items and Junk Email, so a match may still exist there (name the folder to search inside one)'
    );
  } else if (searchAllFolders) {
    suggestions.push(
      'All folders were already searched, so no message in this mailbox matches these filters'
    );
  } else {
    const others = /^archive( \(system folder\))?$/i.test(String(folder).trim())
      ? 'including the Inbox and Junk Email'
      : 'including Archive and Junk Email';
    suggestions.push(
      `Try \`searchAllFolders: true\` to search across all folders, ${others} (mail from a new sender often lands in Junk)`
    );
    suggestions.push(
      'Specify the correct folder if emails have been moved (use the `folders` tool to list folders)'
    );
  }

  // Report the fallback the ladder actually took, instead of guessing at one:
  // only a scan that read its candidates, not one that was tried and failed
  // (#413).
  const localTerms =
    searchInfo.locallyMatched ||
    strategies
      .filter((s) => s.startsWith('client-side-'))
      .map((s) => s.slice('client-side-'.length));
  if (localTerms.length > 0) {
    const fields = localTerms.map((t) => `\`${t}\``).join(', ');
    let note = `${fields} was matched locally after the server-side filter came back empty`;
    // The count is the window's only when the window went to Graph; a
    // refused one fell back to recent mail, the whole mailbox here.
    const where =
      searchInfo.scanWindowRead && (dates.receivedAfter || dates.receivedBefore)
        ? ' in the date window'
        : '';
    // The subject/preview/sender limit is `query`'s: said of the scanned
    // term when it is `query`, as an aside when `query` only narrowed (N2).
    const queryScanned = localTerms.includes('query');
    const what =
      bodyUnchecked && queryScanned
        ? `the subject, preview and sender of all ${searchInfo.candidatesScanned} messages${where}`
        : `all ${searchInfo.candidatesScanned} messages${where}`;
    const queryAside =
      bodyUnchecked && !queryScanned
        ? ' (`query` only against their subject, preview and sender)'
        : '';
    // The scan matched none against every filter together, not the scanned
    // term alone: most of them may match `to` (N2).
    const otherFilters =
      SEARCH_TERM_KEYS.some((k) => filters[k] && !localTerms.includes(k)) ||
      dates.hasAttachments === true ||
      dates.unreadOnly === true;
    const none = otherFilters ? 'none matched every filter' : 'none matched';
    if (searchInfo.scanComplete && !searchInfo.candidatesScanned) {
      note += ` — there were no messages${where} to check`;
    } else if (searchInfo.scanComplete) {
      // Every message in scope was read: say so, not "recent messages" (S1).
      note += ` — ${what} were checked${queryAside}, and ${none}`;
    } else if (searchInfo.scanCutShort && !searchInfo.candidatesScanned) {
      note +=
        ' — Graph stopped returning pages before any message was read, so a match may still exist';
    } else if (searchInfo.candidatesScanned) {
      const checked = queryScanned ? ' (subject, preview and sender)' : '';
      note += ` — ${searchInfo.candidatesScanned} recent messages examined${checked}`;
      if (searchInfo.scanCutShort) {
        note +=
          ', where Graph stopped returning pages, so older matches were not seen';
      } else if (searchInfo.scanStopped) {
        note += ' before a failed request stopped the scan';
      } else if (searchInfo.truncated) {
        note += `; ${scanLimitAdvice(searchInfo, searchAllFolders, older)}`;
      }
    }
    suggestions.push(note);
  }

  if (searchInfo.pagingStopped) {
    suggestions.push(
      `${searchInfo.pagingStopped}, so the search stopped before it could check all results`
    );
  }

  // A narrowing pass that matched nothing saw only the page the winning
  // server-side filter returned — a much weaker basis for "none exists" than
  // the bounded client-side scan, so say so rather than implying otherwise.
  if (searchInfo.narrowedCandidates) {
    // A read stopped at its cap reads no further for a higher `count`
    // (#368). After a scan a failure stopped or Graph cut short, the failure
    // has its own next step, so no `count` advice beside it (#413 O2).
    const raise =
      countAtMax ||
      searchInfo.pagingStopped ||
      searchInfo.narrowedCapped ||
      searchInfo.scanStopped ||
      searchInfo.scanCutShort
        ? ''
        : 'raise `count`, or ';
    const examined = `${searchInfo.narrowedCandidates} message${searchInfo.narrowedCandidates === 1 ? '' : 's'}`;
    let narrowedNote;
    if (searchInfo.narrowedBothEnds) {
      narrowedNote = `The other filters were applied locally to ${examined} the server-side filter returned, the newest and the oldest, so a match between them would not have been seen — set \`receivedAfter\` and \`receivedBefore\` around the dates you expect`;
    } else if (searchInfo.narrowedUnsorted) {
      // A local scan then read the newest mail, so what is left is neither.
      const missed = searchInfo.candidatesScanned
        ? 'beyond both that page and the local scan'
        : 'beyond that page, newer or older,';
      narrowedNote = `The other filters were applied locally to the ${examined} the server-side filter returned, in no set order (Graph does not sort a search by recipient), so a match ${missed} would not have been seen — ${raise}set \`receivedAfter\` and \`receivedBefore\` around the dates you expect`;
    } else if (searchInfo.narrowedOldestOnly) {
      narrowedNote = `The other filters were applied locally to the ${examined} the server-side filter returned, oldest first (Graph refused to sort them), so a newer match beyond that page would not have been seen — ${raise}set \`receivedAfter\``;
    }
    suggestions.push(
      narrowedNote ||
        `The other filters were applied locally to the ${examined} the server-side filter returned, newest first, so an older match beyond that page would not have been seen — ${older?.raiseOnly ? '' : raise}${olderAdvice(older)}`
    );
  }

  // Not for a rejected `searchExpression`: Graph answered, the first line
  // says so, and running the same expression again would not help. The
  // failure itself is the lead's (`incompleteLead`), so this says only what
  // to do about it (I6).
  if (incompleteLead(searchInfo)) suggestions.push(rerunAdvice(searchInfo));

  if (droppedFilters.length) {
    suggestions.push(ignoredFiltersNote(droppedFilters, dates));
  }

  if (searchInfo.searchWindowUnreached || searchInfo.searchWindowPartlyRead) {
    suggestions.push(searchWindowNote(searchInfo, older, 'no-results'));
  } else if (searchInfo.bodySearchWithoutDates) {
    suggestions.push(bodySearchAdvice(searchInfo));
  }

  if (searchInfo.kqlTranslatedTo) {
    suggestions.push(
      '`searchExpression` was translated into filters that match substrings'
    );
  } else if (filters.kqlQuery) {
    suggestions.push(
      '`searchExpression` is a Graph `$search`: it matches whole words or their beginnings. The structured filters (`from`, `to`, `subject`) match substrings'
    );
  }

  if (activeFilters.includes('query')) {
    suggestions.push(queryNote(searchInfo));
  }

  if (activeFilters.includes('subject')) {
    suggestions.push(
      '`subject` is a substring match — try a shorter, more distinctive fragment'
    );
  }

  if (activeFilters.length > 1) {
    suggestions.push(
      `All ${activeFilters.length} filters must match the same message — try removing one`
    );
  }

  return suggestions;
}

/**
 * Format search results into Markdown using response-formatter utilities
 * @param {object} response - The API response object
 * @param {string} folder - Folder that was searched
 * @param {string} verbosity - Output verbosity level
 * @param {boolean} [searchAllFolders] - Whether the search spanned all folders
 * @param {number} [requestedCount] - The `count` asked for
 * @param {{sentItemsFrom?: boolean, sentItems?: boolean, inUse?: object}} [options]
 *   sentItemsFrom: a `from` search in Sent Items, which gets a hint about `to`
 *   (#117); sentItems: the folder is Sent Items, so the footer names `to`, not
 *   `from`; inUse: the narrowing filters already applied, for the footer (#368)
 * @returns {object} - MCP response object
 */
function formatSearchResults(
  response,
  folder,
  verbosity,
  searchAllFolders,
  requestedCount,
  { sentItemsFrom = false, sentItems = false, inUse = {} } = {}
) {
  // Advice to raise `count` is only useful below the maximum.
  const countAtMax = requestedCount >= MAX_COUNT;
  // Build metadata
  const meta = {
    returned: (response.value || []).length,
    totalAvailable: response['@odata.count'] || null,
    hasMore: Boolean(response.hasMore || response['@odata.nextLink']),
    verbosity: verbosity,
  };
  const older = olderThanRead(response, meta.hasMore, countAtMax);

  // Add searchMetadata to _meta when available (for programmatic fallback detection)
  if (response._searchInfo) {
    const finalStrategy =
      response._searchInfo.finalStrategy ||
      response._searchInfo.strategies[
        response._searchInfo.strategies.length - 1
      ];
    // Which supplied filters actually reached the result set, and which the
    // winning strategy could not honour. `droppedFilters` is normally empty;
    // a non-empty value means the response is a superset of what was asked
    // for, and `filterApplied` must not claim otherwise. (#229)
    const suppliedTerms = SEARCH_FILTER_KEYS.filter(
      (k) => response._searchInfo.originalTerms?.[k]
    );
    const appliedTerms = response._searchInfo.appliedTerms ?? suppliedTerms;
    const droppedFilters = [
      ...suppliedTerms
        .filter((k) => !appliedTerms.includes(k))
        .map((k) => FILTER_LABELS[k] || k),
      ...(response._searchInfo.ignoredFilters || []).map(
        (k) => FILTER_LABELS[k] || k
      ),
    ];

    meta.searchMetadata = {
      strategiesAttempted: response._searchInfo.strategies,
      finalStrategy: finalStrategy,
      filterApplied:
        !response._searchInfo.noResults && droppedFilters.length === 0,
      droppedFilters,
      ...(response._searchInfo.clientSideTerms && {
        clientSideFilters: response._searchInfo.clientSideTerms,
      }),
      originalFilters: response._searchInfo.originalTerms,
      // A field-scoped `searchExpression` that personal accounts reject is
      // retried as OData filters, which is a rewrite of what the caller asked
      // for. Report the rewrite, so `raw-kql-translated` is inspectable rather
      // than something the caller has to take on trust. (#217)
      ...(response._searchInfo.kqlTranslatedTo && {
        kqlTranslatedTo: response._searchInfo.kqlTranslatedTo,
      }),
      // A `query` answered by `$search` is sorted newest first by us, within
      // the page Graph returned, not across the whole mailbox. (#261)
      ...(response._searchInfo.orderedWithinPage && {
        orderedWithinPage: true,
      }),
      // Rows were dropped by local narrowing while Graph had more to read,
      // so matches beyond those examined may exist. (#261 follow-up)
      ...(response._partialNarrowing && {
        narrowedCandidates: response._partialNarrowing.examined,
        partialCoverage: true,
      }),
      ...(response._searchInfo.incomplete && {
        incomplete: true,
        partialCoverage: true,
      }),
      // The other of two searches (`searchCopied`) wasn't finished.
      ...((response._searchInfo.otherUnchecked ||
        response._searchInfo.bodyStopped) && { partialCoverage: true }),
      // Only subjects were matched against `query` (#492).
      ...(response._searchInfo.bodiesUnread && { partialCoverage: true }),
      // The page is one Graph did not sort, put in date order locally: not
      // necessarily the newest matches. Either Graph refused the sort (#342)
      // or the search was by recipient, which is sent without one (#435).
      ...(response._unsortedPage && { unsorted: true }),
      ...(response._unsortedPage === 'refused' && { sortRefused: true }),
      // `$search` never reached the date window; a fallback step answered.
      ...(response._searchInfo.searchWindowUnreached && {
        partialCoverage: true,
        searchWindowUnreached: true,
        searchResultsRead: response._searchInfo.searchWindowUnreached,
      }),
      // It was read inside the window, but not to its end (#339).
      ...(response._searchInfo.searchWindowPartlyRead && {
        partialCoverage: true,
        searchResultsRead: response._searchInfo.searchWindowPartlyRead.scanned,
      }),
      // Junk Email or Deleted Items wasn't read to its end (#371).
      ...(response._searchInfo.leftOutUnread && { partialCoverage: true }),
      // How many of the results are in each of those two.
      ...(response._searchInfo.foundIn && {
        foundIn: countBy(response._searchInfo.foundIn.filter(Boolean)),
      }),
      // Surface client-side scan coverage so callers can tell when a fallback
      // result may be incomplete (older matches beyond the scan budget). (#169)
      ...(response._searchInfo.candidatesScanned !== undefined && {
        candidatesScanned: response._searchInfo.candidatesScanned,
        scanLimit: response._searchInfo.scanLimit,
        truncated: response._searchInfo.truncated,
      }),
      // A scan that read everything but matched `query` without the body,
      // or that Graph stopped short, does not prove absence (wave N review).
      ...(((response._searchInfo.scanComplete &&
        !response._searchInfo.scanExact) ||
        response._searchInfo.scanCutShort) && { partialCoverage: true }),
    };
  }

  // Handle 0 results
  if (!response.value || response.value.length === 0) {
    // Actionable guidance when filters were specified but matched nothing
    if (response._searchInfo?.noResults) {
      // The heading and advice must describe the same filters (#568).
      const { originalTerms, filterTerms } = response._searchInfo;
      const { droppedFilters } = meta.searchMetadata;
      const activeFilters = [
        ...Object.keys(originalTerms).filter((k) => originalTerms[k]),
        ...activeWindowFilters(filterTerms),
      ]
        .map((k) => FILTER_LABELS[k] || k)
        .filter((k) => !droppedFilters.includes(k));
      const filterDesc =
        activeFilters.length > 0
          ? ` (filters: ${activeFilters.join(', ')})`
          : '';

      const suggestions = buildNoResultsSuggestions(response._searchInfo, {
        activeFilters,
        droppedFilters,
        searchAllFolders,
        folder,
        countAtMax,
        older,
      });
      if (sentItemsFrom) suggestions.unshift(SENT_ITEMS_FROM_HINT);

      const bullets = suggestions.map((line) => `- ${line}`).join('\n');
      const lead = incompleteLead(response._searchInfo);
      const headline = lead
        ? `${lead} No emails found in the part of "${folder}" that was checked${filterDesc}.`
        : `No emails found matching your filters in "${folder}"${filterDesc}.`;
      const text = `${headline}\n\n**Suggestions:**\n${bullets}`;
      noteNextDate(meta, older, text);

      return {
        content: [{ type: 'text', text }],
        _meta: meta,
      };
    }

    const lead = incompleteLead(response._searchInfo);
    return {
      content: [
        {
          type: 'text',
          text: lead
            ? `${lead} No emails found in the part that was checked. ${rerunAdvice(response._searchInfo)}.`
            : 'No emails found matching your search criteria.',
        },
      ],
      _meta: meta,
    };
  }

  // Add search strategy note for transparency
  let searchNote = '';
  if (response._searchInfo) {
    const strategy = meta.searchMetadata.finalStrategy;
    if (strategy === 'recent-emails') {
      searchNote =
        '\n\n**Note**: No search filters were applied — showing recent emails.';
    } else if (strategy === 'raw-kql-translated') {
      searchNote = `\n\n_Search strategy: ${strategy} (\`searchExpression\` translated into filters)_`;
    } else if (strategy === 'client-side-query') {
      searchNote = `\n\n_Search strategy: ${strategy} (matched locally)_`;
    } else if (strategy.startsWith('client-side-')) {
      searchNote = `\n\n_Search strategy: ${strategy} (filtered locally due to personal account API limitations)_`;
    } else if (response._searchInfo.orderedWithinPage) {
      const page = response._searchInfo.searchPageSize;
      const local = response._searchInfo.clientSideTerms || [];
      const filtered =
        local.length > 0
          ? `, filtered locally by ${local.map((k) => `\`${k}\``).join(', ')}`
          : '';
      const pages = response._searchInfo.searchPages || 1;
      const span = pages > 1 ? `across ${pages} pages` : 'within that page';
      searchNote = `\n\n_Search strategy: ${strategy} (Graph \`$search\` over subject, body and sender: ${page} message${page === 1 ? '' : 's'} returned${filtered}, sorted newest first ${span})_`;
    } else if (response._searchInfo.queryMatchedLocally) {
      const { originalTerms, filterTerms } = response._searchInfo;
      const applied = [
        ...SEARCH_TERM_KEYS.filter((k) => k !== 'query' && originalTerms[k]),
        ...activeWindowFilters(filterTerms),
      ];
      searchNote = `\n\n_Search strategy: ${strategy} (${listParams(applied)} applied by Graph, \`query\` matched locally against subject, preview and sender)_`;
    } else {
      searchNote = `\n\n_Search strategy: ${strategy}_`;
    }

    const ignored = meta.searchMetadata.droppedFilters;
    if (ignored.length > 0) {
      searchNote += `\n\n> **Not applied**: ${ignoredFiltersNote(ignored, response._searchInfo.filterTerms)}.`;
    }

    // A local scan that filled its budget did not see the whole mailbox, so
    // these results are a bounded sample rather than the complete set. #231
    // says so only when the search returns nothing; a truncated scan that
    // DID match is exactly as incomplete and reads as authoritative. On a
    // large archive that silently caps historical searches.
    if (response._searchInfo.incomplete) {
      const info = response._searchInfo;
      // A local scan a failed page stopped: say how far it got (#413 R1).
      const scanned = info.scanStopped
        ? ` after ${info.candidatesScanned} message${info.candidatesScanned === 1 ? '' : 's'} had been scanned locally`
        : '';
      searchNote += `\n\n> **Partial coverage**: A request to Microsoft Graph failed (${info.failure || 'no response'})${scanned}, so these results may be incomplete. ${rerunAdvice(info)}.`;
    }
    if (
      response._searchInfo.searchWindowUnreached ||
      response._searchInfo.searchWindowPartlyRead
    ) {
      searchNote += `\n\n> **Partial coverage**: ${searchWindowNote(response._searchInfo, older, strategy)}`;
    }
    if (response._searchInfo.otherUnchecked) {
      searchNote += `\n\n> **Partial coverage**: these match the text as an email holds it. A search for it exactly as given didn't reach all mail, so other matches may exist; to look for them, ${older ? olderAdvice(older) : 'set `receivedAfter` and `receivedBefore` around the dates you expect'}.`;
    }
    if (response._searchInfo.bodiesUnread) {
      searchNote += `\n\n> **Partial coverage**: ${bodiesUnreadNote(response._searchInfo)}. A match only in a body is not listed.`;
    }
    if (response._partialNarrowing) {
      const examined = response._partialNarrowing.examined;
      let next = 'Raise `count` (up to 50) to read further.';
      if (response._searchInfo.bodySearchWithoutDates) {
        next = 'Narrow the search with more specific words.';
      } else if (response._partialNarrowing.capped) {
        next = `A filtered search reads at most ${NARROW_SCAN_LIMIT} messages, so narrow it: add words to \`query\` or set \`receivedAfter\` or \`receivedBefore\`.`;
      } else if (countAtMax) {
        next =
          '`count` is already at its maximum of 50, so narrow the search: add a filter.';
      }
      if (response._searchInfo.pagingStopped) {
        searchNote += `\n\n> **Partial coverage**: ${response._searchInfo.pagingStopped}. The search checked ${examined} distinct message${examined === 1 ? '' : 's'} and may have missed other matches.`;
      } else if (response._partialNarrowing.folders) {
        searchNote += `\n\n> **Partial coverage**: the separate searches in Junk Email and Deleted Items checked ${examined} messages between them. Other matches may exist. ${next}`;
      } else if (response._partialNarrowing.bothEnds) {
        searchNote += `\n\n> **Partial coverage**: these were filtered locally from ${examined} messages matching the server-side filter, the newest and the oldest. Other matches may exist between the two; set \`receivedAfter\` and \`receivedBefore\` around the dates you expect.`;
      } else {
        searchNote += `\n\n> **Partial coverage**: these were filtered locally from the first ${examined} message${examined === 1 ? '' : 's'} Graph returned, and there may be more beyond them, so other matches may exist. ${next}`;
      }
    }
    // Keep the advice with the note for the read that stopped (#568).
    if (
      response._searchInfo.bodySearchWithoutDates &&
      !response._searchInfo.searchWindowUnreached &&
      !response._searchInfo.searchWindowPartlyRead &&
      (response._searchInfo.incomplete || response._partialNarrowing)
    ) {
      searchNote += ` ${bodySearchAdvice(response._searchInfo)}`;
    }
    const checked = response._searchInfo.foundIn
      ? 'the local scan checked the'
      : 'matched locally within the';
    if (response._searchInfo.scanCutShort && !response._searchInfo.truncated) {
      // Graph stopped returning pages before the scan's limit (N3).
      const info = response._searchInfo;
      const dates = info.filterTerms || {};
      const where =
        info.scanWindowRead && (dates.receivedAfter || dates.receivedBefore)
          ? ' in the date window'
          : '';
      searchNote += `\n\n> **Partial coverage**: ${checked} ${info.candidatesScanned} most recent messages${where}, where Graph stopped returning pages, so older matches were not seen; to reach them, ${older ? `${olderAdvice(older)}, or ` : ''}run the search again.`;
    }
    if (response._searchInfo.truncated) {
      const scanned = response._searchInfo.candidatesScanned;
      searchNote += `\n\n> **Partial coverage**: ${checked} ${scanned} most recent messages; ${scanLimitAdvice(response._searchInfo, searchAllFolders, older)}.`;
    }
  }

  if (response._searchInfo?.foundIn) {
    searchNote += `\n\n> **Note**: ${foundInNote(response._searchInfo.foundIn)}.`;
  }

  if (sentItemsFrom) searchNote += `\n\n> **Hint**: ${SENT_ITEMS_FROM_HINT}.`;

  // Format results using shared formatter
  const formattedOutput = formatEmailList(
    response.value,
    `Search Results (${folder})`,
    verbosity,
    meta,
    // A capped read stopped at its limit, not at `count`. (#368)
    {
      countAtMax,
      readCapped: Boolean(
        response._partialNarrowing?.capped ||
        response._searchInfo?.pagingStopped ||
        (response._searchInfo?.bodyStopped && !response.moreSeen)
      ),
      moreSeen: Boolean(response.moreSeen),
      older: pagesBackByDate(response) ? older : null,
      bodySearchWithoutDates: response._searchInfo?.bodySearchWithoutDates,
      sentItems,
      inUse,
    }
  );

  const text = formattedOutput + searchNote;
  // Set last: the advice above already covers a scan cut short (#419, #558).
  const { scanCutShort, scanStopped, retryAfter } = response._searchInfo || {};
  if (scanCutShort || (scanStopped && retryAfter)) meta.hasMore = true;
  noteNextDate(meta, older, text);
  return {
    content: [
      {
        type: 'text',
        text,
      },
    ],
    _meta: meta,
  };
}

/**
 * Search for email by Message-ID header
 * @param {object} args - Tool arguments
 * @param {string} args.messageId - Full Message-ID header value (e.g., <abc123@example.com>)
 * @param {string} [args.outputVerbosity] - Output detail level
 * @returns {object} - MCP response with matching email(s)
 */
async function handleSearchByMessageId(args) {
  const messageId = args.messageId;
  const verbosity = args.outputVerbosity || VERBOSITY.STANDARD;
  // Optional: scope the lookup to a shared/delegated mailbox.
  const prefix = buildMailboxPrefix(namedMailbox(args));

  if (!messageId) {
    return toolError(
      'Message-ID is required. Provide the full Message-ID header value (e.g., <abc123@example.com>)'
    );
  }

  try {
    const accessToken = await ensureAuthenticated();

    // Search across all folders for the Message-ID
    const selectFields = getEmailFields(
      verbosity === VERBOSITY.FULL ? 'forensic' : 'read'
    );

    // Build filter - need to escape the Message-ID properly
    // Graph API expects: internetMessageId eq '<value>'
    const escapedMessageId = escapeODataString(messageId);

    const limit = 10;
    const params = {
      $filter: `internetMessageId eq '${escapedMessageId}'`,
      $select: selectFields,
      $top: limit,
    };

    log.debug(`Searching for Message-ID: ${messageId}`);

    const {
      value: emails,
      hasMore,
      failure,
      error,
    } = await readMatches(accessToken, `${prefix}/messages`, params, limit);

    if (emails.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `## No Email Found\n\nNo email found with Message-ID: ${codeSpan(messageId)}\n\n**Tips:**\n- Ensure the full Message-ID is provided including angle brackets\n- Message-ID format: \`<unique-id@domain.com>\`\n- The email may have been deleted or not yet synced`,
          },
        ],
      };
    }

    // Format results
    let resultText = `## Message-ID Search Results\n\n`;
    resultText += `**Query:** ${codeSpan(messageId)}\n`;
    resultText += `**Found:** ${emails.length} email(s)\n\n`;

    if (failure) {
      const nextStep = nextStepText(
        batchNextSteps([error], {
          sharedMailbox: namedMailbox(args),
          refused: 'search',
        })
      );
      resultText += `> **Partial coverage**: The search was cut short (${failure}).\n\n${nextStep}\n\n`;
    } else if (hasMore) {
      resultText += `> The search stopped at ${limit} emails, so more may match.\n\n`;
    }
    resultText += formatEmailList(emails, 'Match', verbosity);

    return {
      content: [
        {
          type: 'text',
          text: resultText,
        },
      ],
      _meta: {
        messageId: messageId,
        matchCount: emails.length,
        ...(hasMore && { hasMore }),
        ...(failure && { partialCoverage: true, searchFailure: failure }),
        emailIds: emails.map((e) => e.id),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error searching by Message-ID', {
      sharedMailbox: namedMailbox(args),
      refused: 'search',
    });
  }
}

module.exports = {
  handleSearchEmails,
  handleSearchByMessageId,
  buildFromFilter,
  buildToFilter,
  classifyEmailFilter,
  filterToClientSide,
  filterQueryClientSide,
  filterFromClientSide,
  filterSubjectClientSide,
  receivedFirstClauses,
  isSentItemsEndpoint,
  readForGrouping,
  activeWindowFilters,
  listParams,
  noteBothSearches,
  mergeSearchResults,
  olderThanRead,
};
