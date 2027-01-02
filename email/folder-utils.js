/**
 * Email folder utilities
 */
const { resolveFolder, looksLikeFolderId } = require('../folder/resolve');
const { buildMailboxPrefix } = require('../utils/mailbox');
const {
  classifyFailure,
  localRefusal,
  isOwnError,
  isUnknownMailbox,
  shortLabel,
  ownError,
  failureDetails,
  retryNextStep,
} = require('../utils/graph-failure');
const { log } = require('../utils/logger');
const { idSegment } = require('../utils/graph-path');

/**
 * Well-known folder names and their endpoints.
 * Includes Graph API well-known names (sentitems, deleteditems, junkemail),
 * common display names (Sent Items, Deleted Items, Junk Email), and
 * short aliases (sent, deleted, junk) for consistent resolution across tools.
 */
const WELL_KNOWN_FOLDERS = {
  // Inbox
  inbox: 'me/mailFolders/inbox/messages',

  // Drafts
  drafts: 'me/mailFolders/drafts/messages',

  // Sent Items - alias, Graph API name, display name
  sent: 'me/mailFolders/sentItems/messages',
  sentitems: 'me/mailFolders/sentItems/messages',
  'sent items': 'me/mailFolders/sentItems/messages',

  // Deleted Items - alias, Graph API name, display name
  deleted: 'me/mailFolders/deletedItems/messages',
  deleteditems: 'me/mailFolders/deletedItems/messages',
  'deleted items': 'me/mailFolders/deletedItems/messages',

  // Junk Email - alias, Graph API name, display name, common alias
  junk: 'me/mailFolders/junkemail/messages',
  junkemail: 'me/mailFolders/junkemail/messages',
  'junk email': 'me/mailFolders/junkemail/messages',
  spam: 'me/mailFolders/junkemail/messages',

  // Archive
  archive: 'me/mailFolders/archive/messages',

  // Outbox
  outbox: 'me/mailFolders/outbox/messages',
};

/**
 * Re-point a `me/...` well-known endpoint at a different mailbox.
 * @param {string} endpoint - A WELL_KNOWN_FOLDERS value
 * @param {string} prefix - `me` or `users/{email}`
 * @returns {string}
 */
function scope(endpoint, prefix) {
  // A dollar in the address can be a replacement pattern (#543).
  return prefix + endpoint.slice('me'.length);
}

/**
 * Resolve a folder name to its endpoint path
 * @param {string} accessToken - Access token
 * @param {string} folderName - Folder name to resolve
 * @param {string|null} [mailbox] - Shared mailbox email, or null for the signed-in user
 * @param {string} [param] - The caller's folder parameter, which a
 *   folder-not-found next step names (#416, N4)
 * @returns {Promise<string>} - Resolved endpoint path
 */
async function resolveFolderPath(
  accessToken,
  folderName,
  mailbox = null,
  param = 'folder'
) {
  const prefix = buildMailboxPrefix(mailbox);

  // Default to inbox if no folder specified
  if (!folderName) {
    return scope(WELL_KNOWN_FOLDERS.inbox, prefix);
  }

  // Check if it's a well-known folder (case-insensitive)
  const lowerFolderName = folderName.toLowerCase();
  if (Object.hasOwn(WELL_KNOWN_FOLDERS, lowerFolderName)) {
    log.debug(`Using well-known folder path for "${folderName}"`);
    return scope(WELL_KNOWN_FOLDERS[lowerFolderName], prefix);
  }

  // A raw folder ID is used as-is, as conversations/export did before name
  // resolution was added (resolving it as a display name would fail).
  if (looksLikeFolderId(folderName)) {
    return `${prefix}/mailFolders/${idSegment(folderName.trim())}/messages`;
  }

  try {
    // Path-aware resolution: supports nested folders ("Parent/Child"),
    // case-insensitive names, and reports ambiguity — the same shared resolver
    // the `folders` tool uses, so search can now scope to nested folders. (#216)
    const resolved = await resolveFolder(accessToken, {
      name: folderName,
      mailbox,
      params: { path: param },
    });
    const path = `${prefix}/mailFolders/${idSegment(resolved.id)}/messages`;
    log.debug(`Resolved folder "${folderName}" to path: ${path}`);
    return path;
  } catch (error) {
    // Surface the resolver's own messages (not found, ambiguous) and the
    // Graph client's refusals verbatim; wrap anything else.
    if (isOwnError(error) || localRefusal(error)) {
      throw error;
    }
    // A 401, a 403 or an unknown mailbox (#499) is not a folder problem, and
    // the `folders` tool would fail the same way: pass it on as it is for the
    // handler to classify. (#341)
    const kind = classifyFailure(error);
    if (
      kind === 'auth' ||
      kind === 'forbidden' ||
      isUnknownMailbox(error, mailbox)
    ) {
      throw error;
    }
    // Status and code only: the message can carry a Graph body (#408).
    // The next step by status: a refused request (4xx) is a folder
    // problem; a timeout, throttling or an outage may pass (#416).
    const label = shortLabel(error);
    const { status } = failureDetails(error);
    const refused =
      status >= 400 && status < 500 && status !== 408 && status !== 429;
    throw ownError(
      `Error resolving folder "${folderName}"${label ? ` (${label})` : ''}.`,
      {
        nextStep: refused
          ? 'Use the `folders` tool (action=list) to see available folders, then retry with an exact name, a path like "Parent/Child", or the folder ID.'
          : retryNextStep(error),
        cause: error,
        status: error?.status,
        graphCode: error?.graphCode,
      }
    );
  }
}

module.exports = {
  WELL_KNOWN_FOLDERS,
  resolveFolderPath,
};
