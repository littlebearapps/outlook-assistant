/**
 * Get folder statistics functionality
 *
 * Returns folder item counts and metadata for pagination planning.
 * Supports outputVerbosity for token-efficient responses.
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { resolveFolder } = require('./resolve');
const { buildMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const config = require('../config');
const { toolError } = require('../utils/tool-error');
const { parseIsoInstant } = require('../utils/datetime');
const {
  tableCell,
  formatNumber,
  formatDate,
  formatDateRangeDay,
} = require('../utils/response-formatter');
const { graphFailureError, isOwnError } = require('../utils/graph-failure');

/** A 400 or 404 on a folder: the ID is stale or malformed (#408). */
const FOLDER_ID_NEXT_STEP =
  'Use `folders` action=list to find the folder (its full path or ID), then retry.';
const FOLDER_ID_STEPS = { 400: FOLDER_ID_NEXT_STEP, 404: FOLDER_ID_NEXT_STEP };
const { log } = require('../utils/logger');

const { VERBOSITY, DEFAULT_LIMITS } = config;

/**
 * Get folder stats handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleGetFolderStats(args) {
  const folderName = args.folder || 'inbox';
  const folderIdArg = args.folderId || '';
  const verbosity = args.outputVerbosity || VERBOSITY.STANDARD;
  const sharedMailbox = namedMailbox(args);
  const prefix = buildMailboxPrefix(sharedMailbox);

  try {
    const accessToken = await ensureAuthenticated();

    // Resolve folder (name/path/alias/ID → concrete folder). (#216)
    let resolved;
    try {
      resolved = await resolveFolder(accessToken, {
        name: folderName,
        id: folderIdArg,
        mailbox: sharedMailbox,
        params: { path: 'folder', id: 'folderId' },
      });
    } catch (resolveError) {
      // A Graph failure is reported by status below (#408).
      if (!isOwnError(resolveError)) throw resolveError;
      return toolError(resolveError.message, {
        nextStep: resolveError.nextStep,
      });
    }
    const folderId = resolved.id;

    // Get folder details with full stats
    const folder = await callGraphAPI(
      accessToken,
      'GET',
      `${prefix}/mailFolders/${idSegment(folderId)}`,
      null,
      {
        // Note: sizeInBytes is NOT available on mailFolder resource type
        $select:
          'id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount,isHidden',
      }
    );

    // Get recent email dates for context
    let dateRange = null;
    if (verbosity !== VERBOSITY.MINIMAL && folder.totalItemCount > 0) {
      dateRange = await getEmailDateRange(accessToken, folderId, sharedMailbox);
    }

    // Format response based on verbosity
    const formatted = formatFolderStats(
      folder,
      dateRange,
      verbosity,
      resolved.path
    );

    return {
      content: [
        {
          type: 'text',
          text: formatted.text,
        },
      ],
      _meta: formatted.meta,
    };
  } catch (error) {
    return graphFailureError(error, 'Error getting folder stats', {
      sharedMailbox,
      refused: 'folder read',
      byStatus: FOLDER_ID_STEPS,
    });
  }
}

/**
 * Get date range of emails in folder
 * @param {string} accessToken - Access token
 * @param {string} folderId - Folder ID
 * @param {string|null} [mailbox] - Shared mailbox email, or null for the signed-in user
 * @returns {Promise<object|null>} - { oldest, newest } dates or null
 */
async function getEmailDateRange(accessToken, folderId, mailbox = null) {
  const prefix = buildMailboxPrefix(mailbox);
  try {
    // Get newest email
    const newestResponse = await callGraphAPI(
      accessToken,
      'GET',
      `${prefix}/mailFolders/${idSegment(folderId)}/messages`,
      null,
      {
        $select: 'receivedDateTime',
        $orderby: 'receivedDateTime desc',
        $top: 1,
      }
    );

    // Get oldest email
    const oldestResponse = await callGraphAPI(
      accessToken,
      'GET',
      `${prefix}/mailFolders/${idSegment(folderId)}/messages`,
      null,
      {
        $select: 'receivedDateTime',
        $orderby: 'receivedDateTime asc',
        $top: 1,
      }
    );

    const newest = newestResponse.value?.[0]?.receivedDateTime;
    const oldest = oldestResponse.value?.[0]?.receivedDateTime;

    if (newest && oldest) {
      return { newest, oldest };
    }
  } catch (error) {
    log.debug(`Error getting date range: ${error.message}`);
  }

  return null;
}

/**
 * Format folder stats based on verbosity
 * @param {object} folder - Folder object from Graph API
 * @param {object|null} dateRange - Date range object
 * @param {string} verbosity - Verbosity level
 * @param {string} [path] - The folder's path, which says which `Old` it is
 * @returns {object} - { text, meta }
 */
function formatFolderStats(
  folder,
  dateRange,
  verbosity,
  path = folder.displayName
) {
  const totalItems = folder.totalItemCount || 0;
  const unreadItems = folder.unreadItemCount || 0;

  // Calculate pagination info
  const pageSize = DEFAULT_LIMITS.listEmails;
  const totalPages = Math.ceil(totalItems / pageSize);

  // Build meta object
  const meta = {
    folderId: folder.id,
    folderName: folder.displayName,
    totalItems,
    unreadItems,
    pageSize,
    totalPages,
    verbosity,
  };

  // Minimal: Just key numbers
  if (verbosity === VERBOSITY.MINIMAL) {
    return {
      text: `${path}: ${totalItems} items (${unreadItems} unread)`,
      meta,
    };
  }

  // Standard: Markdown table with key stats
  if (verbosity === VERBOSITY.STANDARD) {
    let text = `## ${path} Statistics\n\n`;
    text += `| Metric | Value |\n`;
    text += `|--------|-------|\n`;
    text += `| Total Items | ${formatNumber(totalItems)} |\n`;
    text += `| Unread Items | ${formatNumber(unreadItems)} |\n`;
    text += `| Pages (${pageSize}/page) | ${totalPages} |\n`;

    if (dateRange) {
      const newest = tableCell(formatDateRangeDay(dateRange.newest));
      const oldest = tableCell(formatDateRangeDay(dateRange.oldest));
      text += `| Date Range | ${oldest} to ${newest} |\n`;
    }

    // List mode returns at most 50 with no page cursor, so anything bigger
    // needs delta sync to read in full.
    if (totalItems > 50) {
      text += `\n_Hint: Use \`search-emails\` with \`deltaMode: true\` for efficient incremental sync of large folders._`;
    }

    return { text, meta };
  }

  // Full: All available information
  let text = `# ${path} - Full Statistics\n\n`;

  text += `## Overview\n\n`;
  text += `| Metric | Value |\n`;
  text += `|--------|-------|\n`;
  text += `| Folder ID | \`${folder.id}\` |\n`;
  text += `| Display Name | ${tableCell(folder.displayName)} |\n`;
  text += `| Total Items | ${formatNumber(totalItems)} |\n`;
  text += `| Unread Items | ${formatNumber(unreadItems)} |\n`;
  text += `| Read Items | ${formatNumber(totalItems - unreadItems)} |\n`;
  text += `| Child Folders | ${folder.childFolderCount || 0} |\n`;
  text += `| Hidden | ${folder.isHidden ? 'Yes' : 'No'} |\n`;

  if (folder.parentFolderId) {
    text += `| Parent Folder ID | \`${folder.parentFolderId}\` |\n`;
  }

  text += `\n## Pagination Planning\n\n`;
  text += `| Setting | Value |\n`;
  text += `|---------|-------|\n`;
  text += `| Page Size | ${pageSize} emails |\n`;
  text += `| Total Pages | ${totalPages} |\n`;
  text +=
    totalItems > 50
      ? `| Estimated API Calls | ${Math.ceil(totalItems / 100)} (\`search-emails\` \`deltaMode: true\`, 100 per page; list mode stops at 50) |\n`
      : `| Estimated API Calls | 1 (\`search-emails\` list mode, \`count\` up to 50) |\n`;

  if (dateRange) {
    const newestDate = parseIsoInstant(dateRange.newest);
    const oldestDate = parseIsoInstant(dateRange.oldest);
    const daysDiff = Math.ceil(
      (newestDate - oldestDate) / (1000 * 60 * 60 * 24)
    );

    text += `\n## Date Range\n\n`;
    text += `| Boundary | Date |\n`;
    text += `|----------|------|\n`;
    text += `| Newest | ${tableCell(formatDate(dateRange.newest))} |\n`;
    text += `| Oldest | ${tableCell(formatDate(dateRange.oldest))} |\n`;
    text += `| Span | ${Number.isFinite(daysDiff) ? `${daysDiff} days` : 'Unknown'} |\n`;

    meta.dateRange = dateRange;
    if (Number.isFinite(daysDiff)) meta.spanDays = daysDiff;
  }

  text += `\n## Recommendations\n\n`;

  if (totalItems > 1000) {
    text += `- **Large folder**: Use \`search-emails\` with \`deltaMode: true\` for incremental sync\n`;
    text += `- **Use date filters**: \`receivedAfter\` and \`receivedBefore\` to narrow scope\n`;
  } else if (totalItems > 50) {
    text += `- **Medium folder**: Consider \`search-emails\` with \`deltaMode: true\` for efficient updates\n`;
  } else {
    text += `- **Small folder**: \`search-emails\` in list mode (raise \`count\` up to 50) is enough\n`;
  }

  if (unreadItems > 50) {
    text += `- **Many unread**: Use \`unreadOnly: true\` filter to reduce results\n`;
  }

  return { text, meta };
}

module.exports = handleGetFolderStats;
