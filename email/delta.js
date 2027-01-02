/**
 * Delta sync functionality for email
 *
 * Provides incremental sync using Microsoft Graph delta queries.
 * Returns only changes since last sync, with deltaToken for next call.
 */
const config = require('../config');
const { assertSafeResourcePath, callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const {
  formatEmailList,
  codeSpan,
  formatEmailMinimal,
  tableCell,
  VERBOSITY,
} = require('../utils/response-formatter');
const { getEmailFields } = require('../utils/field-presets');
const {
  assertSharedMailboxEnabled,
  buildMailboxPrefix,
  validateMailboxPrefix,
  namedMailbox,
} = require('../utils/mailbox');
const { resolveFolder, looksLikeFolderId } = require('../folder/resolve');
const { toolError } = require('../utils/tool-error');
const {
  failureDetails,
  graphFailureError,
  listRows,
  isUnknownMailbox,
} = require('../utils/graph-failure');

/** A mailbox named by object ID, as in Graph's own `users('<guid>@<tenant>')`. */
const MAILBOX_ID = /^[A-Za-z0-9_-]+(@[A-Za-z0-9-]+)?$/;
/** A folder ID or well-known name, decoded. */
const FOLDER_ID = /^[A-Za-z0-9_+=-]+$/;
const DELTA_FUNCTION = /^(microsoft\.graph\.)?delta(\(\))?$/i;

/**
 * The path segments a delta token asks Graph for, below `/v1.0/`, decoded
 * once. A full link is read by the same URL parser that sends it. A relative
 * path isn't decoded, because the Graph client encodes it.
 * @param {string} token
 * @returns {string[]|null} - null when it isn't a Graph v1.0 URL, or its path
 *   has dot segments, which Graph never writes and the Graph client refuses
 */
function tokenSegments(token) {
  if (!/^https?:\/\//.test(token)) return token.split('/');
  try {
    const base = new URL(config.GRAPH_API_ENDPOINT);
    const url = new URL(token);
    if (
      url.origin !== base.origin ||
      url.username ||
      url.password ||
      !url.pathname.startsWith(base.pathname)
    ) {
      return null;
    }
    assertSafeResourcePath(
      token.slice(token.indexOf('//') + 2).split(/[?#]/)[0]
    );
    // Decoded after splitting, so an encoded slash stays inside its segment.
    return url.pathname
      .slice(base.pathname.length)
      .split('/')
      .map(decodeURIComponent);
  } catch {
    return null; // not a URL, a dot segment or a broken percent-escape
  }
}

/**
 * Take `name/<key>` or `name('<key>')`, the two forms Graph returns, off the
 * front of `segments`.
 * @param {string[]} segments - Changed in place
 * @param {string} name - Lower case
 * @returns {string|undefined} - The key, or undefined when `name` isn't next
 */
function takeKey(segments, name) {
  const head = segments[0] || '';
  if (head.toLowerCase() === name) return segments.splice(0, 2)[1];
  if (!head.toLowerCase().startsWith(`${name}('`) || !head.endsWith("')")) {
    return undefined;
  }
  segments.shift();
  // OData writes an apostrophe inside a quoted key as two.
  return head.slice(name.length + 2, -2).replace(/''/g, "'");
}

/**
 * The mailbox a delta token reads, or null when the token isn't a messages
 * delta link: `me` or `users/<x>`, an optional `mailFolders/<id>`, then
 * `messages/delta`, all under Graph v1.0 (#438). Everything else would make
 * `deltaToken` a way to GET any Graph resource.
 * @param {string} token
 * @returns {{address?: string, id?: string}|null} - `{}` for the signed-in user
 */
function deltaTokenMailbox(token) {
  const segments = tokenSegments(token);
  if (!segments) return null;

  const mailbox = {};
  if (segments[0].toLowerCase() === 'me') {
    segments.shift();
  } else {
    const user = takeKey(segments, 'users');
    // The raw token is sent, so a padded or blank user, which the validator
    // would trim to an address or to `me`, is refused.
    if (!user || user !== user.trim() || user.toLowerCase() === 'me') {
      return null;
    }
    if (MAILBOX_ID.test(user)) {
      mailbox.id = user;
    } else {
      try {
        validateMailboxPrefix(user);
      } catch {
        return null;
      }
      mailbox.address = user;
    }
  }

  const folder = takeKey(segments, 'mailfolders');
  if (folder !== undefined && !FOLDER_ID.test(folder)) return null;

  const isMessagesDelta =
    segments.length === 2 &&
    segments[0].toLowerCase() === 'messages' &&
    DELTA_FUNCTION.test(segments[1]);
  return isMessagesDelta ? mailbox : null;
}

/**
 * Check a caller's delta token before sign-in: it must be a messages delta
 * link, another mailbox needs the shared-mailbox opt-in (#338), and a mailbox
 * that clearly isn't this call's is refused rather than synced by mistake.
 *
 * Graph may name a shared mailbox by object ID in the links it returns. That
 * can't be matched to an address here, so with the opt-in on it goes through;
 * with it off no sync of ours can have produced one.
 * @param {object|null} mailbox - As read by deltaTokenMailbox
 * @param {string} prefix - Mailbox prefix for this call (`me` or `users/...`)
 * @returns {object|null} - MCP error response, or null when the token is fine
 * @throws {Error} The opt-in refusal (`ownError`), as for `sharedMailbox`
 */
function deltaTokenRefusal(mailbox, prefix) {
  if (!mailbox) {
    return toolError(
      'The `deltaToken` is not a messages delta link from Microsoft Graph, so it was not used.',
      {
        nextStep:
          'Pass the whole token exactly as a previous `deltaMode` call returned it (a URL starting `https://graph.microsoft.com/v1.0/`), or leave `deltaToken` out to start a new sync.',
      }
    );
  }
  if (mailbox.id) {
    assertSharedMailboxEnabled();
    return null;
  }
  const tokenPrefix = buildMailboxPrefix(mailbox.address);
  if (tokenPrefix.toLowerCase() === prefix.toLowerCase()) return null;
  return toolError(
    `Delta token mailbox mismatch: the token belongs to \`${tokenPrefix}\` but this call targets \`${prefix}\`.`,
    {
      nextStep:
        'Use the token from that same mailbox and folder, or omit `deltaToken` to start a fresh initial sync here.',
    }
  );
}

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;

/**
 * Turn the caller's `maxResults` into a delta page size: an integer from 1 to
 * 200. Missing or non-numeric values give the default (100); fractions are
 * floored; zero and negatives become 1; anything over 200 becomes 200.
 * @param {*} value - Raw `maxResults` argument
 * @returns {number} - Page size to request
 */
function clampPageSize(value) {
  const n =
    typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(Math.max(Math.floor(n), 1), MAX_PAGE_SIZE);
}

/**
 * Sync phase of each continuation token this server issued (#262). A
 * `$skiptoken` page belongs to whichever sync produced it, initial or
 * incremental, and its URL doesn't say which, so remember it. Holds the 200
 * tokens issued or used most recently; any other continuation token (after a
 * restart, or once 200 newer ones have pushed it out) has phase 'unknown'.
 */
const CONTINUATION_PHASES = new Map();
const MAX_TRACKED_CONTINUATIONS = 200;

function rememberPhase(token, phase) {
  CONTINUATION_PHASES.delete(token);
  CONTINUATION_PHASES.set(token, phase);
  if (CONTINUATION_PHASES.size > MAX_TRACKED_CONTINUATIONS) {
    CONTINUATION_PHASES.delete(CONTINUATION_PHASES.keys().next().value);
  }
}

/**
 * 'initial' (no token, or a continuation of an initial sync), 'incremental'
 * (a delta token, or a continuation of one) or 'unknown' (a continuation
 * token this server doesn't remember).
 * @param {string} [deltaToken]
 * @returns {'initial'|'incremental'|'unknown'}
 */
function syncPhase(deltaToken) {
  if (!deltaToken) return 'initial';
  if (CONTINUATION_PHASES.has(deltaToken)) {
    const phase = CONTINUATION_PHASES.get(deltaToken);
    rememberPhase(deltaToken, phase); // in use, so evicted last (#439)
    return phase;
  }
  // A continuation token this server doesn't remember (from before a
  // restart, or pushed out by newer ones) can't be placed; any other token
  // is a delta token.
  if (/[?&](\$|%24)skiptoken=/i.test(deltaToken)) return 'unknown';
  return 'incremental';
}

/**
 * What Graph sends with every whole message, empty values included, and every
 * token has asked for. Not `from`: a draft without a sender comes without the
 * property (live, 2026-12-28), and is otherwise whole.
 */
const WHOLE_MESSAGE_FIELDS = [
  'subject',
  'receivedDateTime',
  'isRead',
  'hasAttachments',
];

/**
 * Graph sends an incremental update with only the properties that changed
 * (live, 2026-10-08: `{ id, parentFolderId, isRead }` after a mark-unread).
 * Absent is not empty, so an item that lacks what its layout shows is listed
 * by its changed fields, not as a message with defaults. (#526)
 * Recipients and importance don't count: a token from before v3.14.7 never
 * asked for them, and a token doesn't say what it asked for, so an item
 * without them keeps its layout and only loses those lines.
 * @param {object} email - Item of an incremental sync
 * @param {string} verbosity
 * @returns {boolean}
 */
function isPartialItem(email, verbosity) {
  if (WHOLE_MESSAGE_FIELDS.every((field) => field in email)) return false;
  return (
    verbosity !== VERBOSITY.MINIMAL || !('subject' in email && 'from' in email)
  );
}

const BOOKKEEPING_FIELDS = new Set(['id', 'parentFolderId', 'changeKey']);

/**
 * Names of the properties a partial delta item carries, minus bookkeeping.
 * @param {object} email - Delta item
 * @returns {string} - e.g. "isRead", or a fallback when nothing is named
 */
function changedFields(email) {
  const fields = Object.keys(email).filter(
    (k) => !k.startsWith('@') && !BOOKKEEPING_FIELDS.has(k)
  );
  return fields.length > 0 ? fields.join(', ') : 'properties not returned';
}

// Graph reports a message moved to another folder the same way as a deleted
// one (`@removed`), so the label can't say which (#376).
const REMOVED_LABEL = 'Removed from this folder (moved or deleted)';

// After the first sync Graph doesn't say whether an item is new or changed,
// so both count as `updated` (#376).
const UPDATED_NOTE =
  'New and changed messages both count as Created/Updated (`_meta.changesSummary.updated`): Graph does not say which.';

const PARTIAL_NOTE =
  'Graph returns only the changed properties of an updated message, so items marked `changed:` show only which ones; read one by ID for the rest.';

const PHASE_LABEL = {
  initial: 'Initial',
  incremental: 'Incremental',
  unknown: 'Continuation (initial or incremental unknown)',
};

/**
 * List emails delta handler - incremental sync
 * @param {object} args - Tool arguments
 * @param {string} [args.folder] - Folder to sync (default: inbox)
 * @param {string} [args.deltaToken] - Token from previous delta call (omit for initial sync)
 * @param {number} [args.maxResults] - Page size, 1-200 (default: 100). Sent as
 *   `Prefer: odata.maxpagesize` on every page; `$top` would cap the whole sync.
 * @param {string} [args.outputVerbosity] - Output detail level
 * @returns {object} - MCP response with emails, deltaToken, and change summary
 */
async function handleListEmailsDelta(args) {
  const folder = args.folder || 'inbox';
  const deltaToken = args.deltaToken;
  const maxResults = clampPageSize(args.maxResults);
  const verbosity = args.outputVerbosity || 'standard';
  // Optional: scope the delta sync to a shared/delegated mailbox rather than
  // the signed-in account. Accepts a custom/localized folder name or path.
  const sharedMailbox = namedMailbox(args);
  const prefix = buildMailboxPrefix(sharedMailbox);
  // An object ID can't be matched to the supplied address (#564).
  let mailbox = sharedMailbox || 'me';
  const tokenMailbox = deltaToken && deltaTokenMailbox(deltaToken);
  if (deltaToken) {
    const refusal = deltaTokenRefusal(tokenMailbox, prefix);
    if (refusal) return refusal;
    mailbox = tokenMailbox.id || tokenMailbox.address || 'me';
  }

  try {
    const accessToken = await ensureAuthenticated();

    // Build delta query
    let endpoint;
    let queryParams = {};
    // The folder a first sync reads, by its own name: `spam` is Junk Email.
    let folderPath = null;

    if (deltaToken) {
      // Continue from previous sync - use deltaLink directly. The token is
      // authoritative: it already encodes the mailbox (checked above) and
      // folder, so the `folder` arg is ignored.
      endpoint = deltaToken;
    } else {
      // Initial sync - start fresh. Resolve the folder (well-known name,
      // nested path, display name, or raw ID) within the target mailbox so
      // custom subfolders work for shared mailboxes too.
      // Resolution failures (not-found / ambiguous) carry their own actionable
      // message; let them propagate to the handler's catch like any other error.
      // A raw folder ID (accepted here before name resolution existed) is
      // treated as an ID, not searched for as a display name.
      const resolved = await resolveFolder(
        accessToken,
        looksLikeFolderId(folder)
          ? { id: folder, mailbox: sharedMailbox, params: { path: 'folder' } }
          : { name: folder, mailbox: sharedMailbox, params: { path: 'folder' } }
      );
      folderPath = resolved.path || folder;
      endpoint = `${prefix}/mailFolders/${idSegment(resolved.id)}/messages/delta`;
      // No `$top`: on messages/delta it caps the whole sync, not the page.
      queryParams = { $select: getEmailFields('delta') };
    }

    // Fetch delta results. Graph honours the page size only on requests that
    // carry the Prefer header, so continuation calls must send it too.
    const response = await callGraphAPI(
      accessToken,
      'GET',
      endpoint,
      null,
      queryParams,
      { Prefer: `odata.maxpagesize=${maxResults}` }
    );

    // Process results
    const phase = syncPhase(deltaToken);
    const emails = listRows(response);
    const nextLink = response['@odata.nextLink'];
    const deltaLink = response['@odata.deltaLink'];

    // Categorise changes
    const changesSummary = {
      created: 0,
      updated: 0,
      deleted: 0,
    };

    const processedEmails = [];
    for (const email of emails) {
      if (email['@removed']) {
        // Deleted email
        changesSummary.deleted++;
        processedEmails.push({
          id: email.id,
          removed: true,
          reason: email['@removed'].reason || 'deleted',
        });
      } else if (phase === 'initial') {
        // Initial sync (any page) - all items are "created" for our purposes
        changesSummary.created++;
        processedEmails.push(email);
      } else {
        // Incremental (or unknown) - every non-removed item is a change; Graph
        // doesn't say whether it was created or updated
        changesSummary.updated++;
        processedEmails.push(email);
      }
    }

    // Build response
    const isInitialSync = phase === 'initial';
    // A first sync brings whole messages: what one lacks, it doesn't have.
    const isPartial = (email) =>
      !isInitialSync && isPartialItem(email, verbosity);
    const hasMoreChanges = Boolean(nextLink);
    const newDeltaToken = deltaLink || nextLink;
    // F-15: nextLink is a continuation token (more pages of the same
    // sync), not a delta token. The real delta token only emits once
    // the initial sync finishes paging. Distinguish them in output so
    // callers know what they're storing.
    const tokenIsContinuation = !deltaLink && Boolean(nextLink);
    if (tokenIsContinuation) rememberPhase(nextLink, phase);

    const mailboxArg = prefix === 'me' ? '' : ` sharedMailbox=${sharedMailbox}`;
    // Format output based on verbosity
    let resultText;
    const folderRow = folderPath
      ? `| Folder | ${tableCell(folderPath)} |\n`
      : '';
    if (verbosity === 'minimal') {
      resultText = `## Delta Sync\n\n`;
      resultText += `| Metric | Value |\n`;
      resultText += `|--------|-------|\n`;
      resultText += folderRow;
      resultText += `| Items | ${processedEmails.length} |\n`;
      resultText += `| Type | ${PHASE_LABEL[phase]} |\n`;
      resultText += `| More | ${hasMoreChanges ? 'Yes' : 'No'} |\n`;
      // List what changed (#322): without IDs the caller can't read, move or
      // flag anything. One line per item, as search-emails prints at minimal.
      const changed = processedEmails.filter((e) => !e.removed);
      const removed = processedEmails.filter((e) => e.removed);
      if (changed.length > 0) {
        resultText += `\n**${isInitialSync ? 'Synced' : 'Created/Updated'} (${changed.length})**:\n`;
        resultText += changed
          .map((e, i) =>
            isPartial(e)
              ? `${i + 1}. ${e.id} | changed: ${changedFields(e)}`
              : formatEmailMinimal(e, i + 1)
          )
          .join('\n');
        resultText += '\n';
        if (changed.some(isPartial)) {
          resultText += `\n${PARTIAL_NOTE}\n`;
        }
      }
      if (removed.length > 0) {
        resultText += `\n**${REMOVED_LABEL}** (${removed.length}): `;
        resultText += removed.map((e) => `\`${e.id}\``).join(', ');
        resultText += '\n';
      }
      if (processedEmails.length === 0) {
        resultText += '\nNo changes on this page.\n';
      }
      if (newDeltaToken) {
        const label = tokenIsContinuation
          ? 'Continuation Token (more pages — call again to keep paging)'
          : 'Delta Token (save for next sync call)';
        resultText += `\n**${label}**:\n\`\`\`\n${newDeltaToken}\n\`\`\`\n`;
      }
    } else {
      resultText = `## Delta Sync (${PHASE_LABEL[phase]})\n\n`;

      // Changes summary
      resultText += `### Changes Summary\n\n`;
      resultText += `| Change Type | Count |\n`;
      resultText += `|-------------|-------|\n`;
      resultText += folderRow;
      if (!isInitialSync) {
        resultText += `| Created/Updated | ${changesSummary.updated} |\n`;
        resultText += `| Removed (moved or deleted) | ${changesSummary.deleted} |\n`;
      } else {
        resultText += `| Synced | ${changesSummary.created} |\n`;
      }
      resultText += `| Total | ${processedEmails.length} |\n`;
      if (!isInitialSync && changesSummary.updated > 0) {
        resultText += `\n${UPDATED_NOTE}\n`;
      }

      // Emails list (non-deleted only)
      const activeEmails = processedEmails.filter(
        (e) => !e.removed && !isPartial(e)
      );
      if (activeEmails.length > 0) {
        resultText += `\n### Emails\n\n`;
        // formatEmailList takes (emails, folder, verbosity): the verbosity
        // used to land in the folder slot ("Emails in standard", #306).
        resultText += formatEmailList(
          activeEmails,
          folderPath || 'this sync page',
          verbosity === 'full' ? VERBOSITY.FULL : VERBOSITY.STANDARD
        );
      }

      // Updates that came back with only their changed properties (#322)
      const partialEmails = processedEmails.filter(
        (e) => !e.removed && isPartial(e)
      );
      if (partialEmails.length > 0) {
        resultText += `\n### Changed Items (${partialEmails.length})\n\n`;
        for (const item of partialEmails) {
          resultText += `- ID: \`${item.id}\` (changed: ${changedFields(item)})\n`;
        }
        resultText += `\n${PARTIAL_NOTE}\n`;
      }

      // Removed items (moved out of the folder or deleted)
      const deletedEmails = processedEmails.filter((e) => e.removed);
      if (deletedEmails.length > 0) {
        resultText += `\n### ${REMOVED_LABEL}: ${deletedEmails.length}\n\n`;
        for (const del of deletedEmails.slice(0, 10)) {
          resultText += `- ID: \`${del.id}\`\n`;
        }
        if (deletedEmails.length > 10) {
          resultText += `- ... and ${deletedEmails.length - 10} more\n`;
        }
      }

      // Pagination info
      if (hasMoreChanges) {
        resultText += `\n### More Pages Available\n`;
        resultText += `This page returned a continuation token. Call ${codeSpan(`search-emails deltaMode=true deltaToken=<token>${mailboxArg}`)} again to fetch the next page, and pass the same \`maxResults\` on every page to keep the page size. The real delta token only emits once paging completes.\n`;
      }

      // Token (delta or continuation)
      if (newDeltaToken) {
        if (tokenIsContinuation) {
          resultText += `\n### Continuation Token\n`;
          resultText += `**More pages remain. Pass this back to keep paging:**\n\`\`\`\n${newDeltaToken}\n\`\`\`\n`;
        } else {
          resultText += `\n### Delta Token\n`;
          resultText += `**Save this token for next sync call:**\n\`\`\`\n${newDeltaToken}\n\`\`\`\n`;
        }
      }
    }

    if (
      newDeltaToken &&
      mailboxArg &&
      (verbosity === 'minimal' || !hasMoreChanges)
    ) {
      resultText += `\nPass ${codeSpan(mailboxArg)} again with this token.\n`;
    }

    return {
      content: [
        {
          type: 'text',
          text: resultText,
        },
      ],
      _meta: {
        syncType: phase,
        mailbox,
        // With a token the folder comes from the token, not the `folder` arg
        // (which is ignored) — don't echo a value we didn't use.
        folder: deltaToken ? null : folder,
        folderSource: deltaToken ? 'deltaToken' : 'argument',
        itemCount: processedEmails.length,
        hasMoreChanges: hasMoreChanges,
        changesSummary: changesSummary,
        deltaToken: newDeltaToken,
        tokenType: tokenIsContinuation ? 'continuation' : 'delta',
      },
    };
  } catch (error) {
    // Expired delta token, by the Graph status or code, never by text that
    // happens to contain "410" (#341, #408). The body is never shown.
    const { status, code } = failureDetails(error);
    if (status === 410 || /^(resyncRequired|SyncStateNotFound)$/i.test(code)) {
      return toolError(
        `## Delta Token Expired\n\nThe provided delta token has expired (${status || code}).`,
        {
          nextStep: 'Start a new initial sync by calling without a deltaToken.',
        }
      );
    }

    // Only a new sync can change the object ID in the token (#564).
    if (tokenMailbox?.id && isUnknownMailbox(error, mailbox)) {
      let nextStep = 'Start a new sync without `deltaToken`.';
      if (sharedMailbox) {
        nextStep += ' Check `sharedMailbox` with the user before starting it.';
      }
      return graphFailureError(
        error,
        'Delta sync failed for the mailbox in `deltaToken`',
        { nextStep }
      );
    }
    return graphFailureError(error, 'Delta sync failed', {
      sharedMailbox: mailbox === 'me' ? null : mailbox,
      refused: 'sync',
    });
  }
}

module.exports = handleListEmailsDelta;
module.exports.syncPhase = syncPhase;
