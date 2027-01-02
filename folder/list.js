/**
 * List folders functionality
 */
const { ensureAuthenticated } = require('../auth');
const { buildMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const {
  listChildFolders,
  misread,
  pathParts,
  shortcutClashes,
} = require('./resolve');
const {
  graphFailureError,
  failureReason,
  isLongThrottle,
  batchNextSteps,
} = require('../utils/graph-failure');
const { nextStepText } = require('../utils/tool-error');
const { log, redact } = require('../utils/logger');
const {
  countOf,
  codeSpan,
  inlineText,
} = require('../utils/response-formatter');

/**
 * List folders handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleListFolders(args) {
  const includeItemCounts = args.includeItemCounts === true;
  const includeChildren = args.includeChildren === true;
  // Target a shared/delegated mailbox instead of the signed-in account.
  const sharedMailbox = namedMailbox(args);

  try {
    // Waiting for the folder walk to check would allow a token refresh (#543).
    buildMailboxPrefix(sharedMailbox);
    const accessToken = await ensureAuthenticated();

    // Get all mail folders
    const { folders, warnings, step, idNote } = await getAllFoldersHierarchy(
      accessToken,
      includeItemCounts,
      sharedMailbox
    );

    let heading = sharedMailbox ? `\n\nMailbox: ${sharedMailbox}` : '';
    // The walk can skip branches (permission errors, depth cap) — say so
    // instead of presenting a partial tree as complete.
    if (warnings.length > 0) {
      heading += `\n\n**Partial listing — ${warnings.length} branch(es) incomplete:**\n${warnings.map((w) => `- ${w}`).join('\n')}`;
      if (step) heading += `\n\n${step}`;
    }

    if (idNote) heading += `\n\n${idNote}`;

    const body = includeChildren
      ? formatFolderHierarchy(folders, includeItemCounts)
      : formatFolderList(folders, includeItemCounts);

    return {
      content: [
        {
          type: 'text',
          text: body + heading,
        },
      ],
      _meta: {
        folderCount: folders.length,
        partial: warnings.length > 0,
        warnings,
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error listing folders', {
      sharedMailbox,
      refused: 'folder listing',
    });
  }
}

/**
 * Get all mail folders with hierarchy information
 * @param {string} accessToken - Access token
 * @param {boolean} includeItemCounts - Include item counts in response
 * @param {string|null} [sharedMailbox] - Shared mailbox email, or null for the signed-in account
 * @returns {Promise<{folders: Array, warnings: Array<string>, step: string, idNote: string}>} - Folders and advice for incomplete branches
 */
async function getAllFoldersHierarchy(
  accessToken,
  includeItemCounts,
  sharedMailbox = null
) {
  // Determine select fields based on whether to include counts
  const selectFields = includeItemCounts
    ? 'id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount'
    : 'id,displayName,parentFolderId,childFolderCount';

  // Full recursive, paginated walk so nested folders at ANY depth appear with
  // their complete path (not just one level). (#216 review)
  const all = [];
  const warnings = [];
  const failures = [];
  const interrupted = (what) => (error) => {
    failures.push(error);
    warnings.push(
      `Could not finish ${what} because Microsoft Graph asked us to wait.`
    );
  };
  const top = await listChildFolders(
    accessToken,
    null,
    selectFields,
    sharedMailbox,
    { onThrottle: interrupted('listing top-level folders') }
  );
  // A shortcut check can be the first request Graph throttles (#539).
  const clashes = await shortcutClashes(accessToken, top, sharedMailbox, {
    onThrottle: interrupted('checking folder shortcuts'),
    stopped: failures.length > 0,
  });
  const visited = new Set();
  const queue = top.map((folder) => ({
    folder,
    path: folder.displayName,
    parentPath: null,
    listedUnder: null,
    depth: 1,
    idOnly: clashes.has(folder.id) || misread(folder),
  }));

  for (let i = 0; i < queue.length; i++) {
    const { folder, path, parentPath, listedUnder, depth, idOnly } = queue[i];
    if (visited.has(folder.id)) {
      continue;
    }
    visited.add(folder.id);
    all.push({
      ...folder,
      path,
      parentFolder: parentPath,
      // Its place in the tree. The path can't give it, because a folder's name
      // may hold a slash. (#541)
      listedUnder,
      depth,
      idOnly,
    });

    // Only a numeric zero rules out children (#586).
    if (folder.childFolderCount === 0) continue;
    if (isLongThrottle(failures.at(-1))) {
      warnings.push(
        `Skipped subfolders of "${inlineText(path)}" [id: ${inlineText(folder.id)}] after Microsoft Graph asked us to wait.`
      );
    } else if (depth >= 20) {
      warnings.push(
        `Depth limit (20) reached at "${path}" [id: ${folder.id}] — its subfolders were not listed.`
      );
    } else {
      let children;
      try {
        children = await listChildFolders(
          accessToken,
          folder.id,
          selectFields,
          sharedMailbox,
          {
            onThrottle: interrupted(
              `listing subfolders of "${inlineText(path)}"`
            ),
          }
        );
      } catch (error) {
        log.debug(
          `Error getting child folders for "${folder.displayName}": ${redact(error?.message)}`
        );
        // Status and code only, never the Graph body (#408).
        warnings.push(
          `Could not list subfolders of "${path}" [id: ${folder.id}]: ${failureReason(error)}`
        );
        failures.push(error);
        continue;
      }
      for (const child of children) {
        queue.push({
          folder: child,
          path: `${path}/${child.displayName}`,
          parentPath: path,
          listedUnder: folder.id,
          depth: depth + 1,
          idOnly: idOnly || misread(child),
        });
      }
    }
  }
  // Folders whose paths read the same, such as `A/B` and `B` in `A`.
  const read = (f) => pathParts(f.path).join('/').toLowerCase();
  const seen = new Map();
  for (const f of all) seen.set(read(f), (seen.get(read(f)) || 0) + 1);
  for (const f of all) f.idOnly ||= seen.get(read(f)) > 1;
  return {
    folders: all,
    warnings,
    // Both listings need the same advice for unread branches (#586).
    step: nextStepText(
      batchNextSteps(failures, { sharedMailbox, refused: 'folder listing' })
    ),
    idNote: idOnlyNote(all, clashes),
  };
}

/** What follows a folder that its printed path doesn't lead back to (#539). */
const ID_ONLY = ' (use the ID, not the path)';

/** Why folders are marked `ID_ONLY`, or '' when none is. */
function idOnlyNote(folders, clashes) {
  if (!folders.some((f) => f.idOnly)) return '';
  const reasons = folders
    .filter((f) => clashes.has(f.id))
    .map((f) =>
      clashes.get(f.id) === null
        ? `${codeSpan(f.displayName)} is also a shortcut, and we couldn't check whether this is the folder it means.`
        : `${codeSpan(f.displayName)} is also a shortcut for Outlook's own "${clashes.get(f.id)}" folder.`
    );
  if (folders.some(misread)) {
    reasons.push(
      'A "/" in a folder name, or a space at either end of it, can\'t be given in a path.'
    );
  }
  return `**Use the ID, not the path, for the marked folders.** ${reasons.join(' ')}`;
}

/**
 * Format folders as a flat list
 * @param {Array} folders - Array of folder objects
 * @param {boolean} includeItemCounts - Whether to include item counts
 * @returns {string} - Formatted list
 */
function formatFolderList(folders, includeItemCounts) {
  if (!folders || folders.length === 0) {
    return 'No folders found.';
  }

  // Sort folders alphabetically, with well-known folders first
  const wellKnownFolderNames = [
    'Inbox',
    'Drafts',
    'Sent Items',
    'Deleted Items',
    'Junk Email',
    'Archive',
  ];

  const sortedFolders = [...folders].sort((a, b) => {
    // Well-known folders come first
    const aIsWellKnown = wellKnownFolderNames.includes(a.displayName);
    const bIsWellKnown = wellKnownFolderNames.includes(b.displayName);

    if (aIsWellKnown && !bIsWellKnown) return -1;
    if (!aIsWellKnown && bIsWellKnown) return 1;

    if (aIsWellKnown && bIsWellKnown) {
      // Sort well-known folders by their index in the array
      return (
        wellKnownFolderNames.indexOf(a.displayName) -
        wellKnownFolderNames.indexOf(b.displayName)
      );
    }

    // Sort other folders alphabetically
    return a.displayName.localeCompare(b.displayName, 'en-AU');
  });

  // Format each folder. Emit the full path and folder ID so callers can
  // address nested folders directly — `folders move targetFolder="Parent/Child"`
  // or `targetFolderId=...`. (#216)
  const folderLines = sortedFolders.map((folder) => {
    // Full path (computed during the recursive walk) so nested folders are
    // addressable directly. (#216)
    let folderInfo = folder.path || folder.displayName;

    // Add item counts if requested
    if (includeItemCounts) {
      const unreadCount = folder.unreadItemCount || 0;
      const totalCount = folder.totalItemCount || 0;
      folderInfo += ` - ${totalCount} items`;

      if (unreadCount > 0) {
        folderInfo += ` (${unreadCount} unread)`;
      }
    }

    folderInfo += ` [id: ${folder.id}]`;
    if (folder.idOnly) folderInfo += ID_ONLY;

    return folderInfo;
  });

  return `Found ${countOf(folders.length, 'folder')}:\n\n${folderLines.join('\n')}`;
}

/**
 * The folders in the order a tree shows them: each one directly followed by
 * its own subfolders (#541). `getAllFoldersHierarchy` gives them level by
 * level, each with its `depth` (1 for the top level) and `listedUnder`.
 * @param {Array} folders - From `getAllFoldersHierarchy`
 * @returns {Array} The same folders
 */
function inTreeOrder(folders) {
  const childrenOf = new Map();
  for (const folder of folders) {
    const siblings = childrenOf.get(folder.listedUnder);
    if (siblings) siblings.push(folder);
    else childrenOf.set(folder.listedUnder, [folder]);
  }
  const withSubfolders = (folder) => [
    folder,
    ...(childrenOf.get(folder.id) || []).flatMap(withSubfolders),
  ];
  return (childrenOf.get(null) || []).flatMap(withSubfolders);
}

/**
 * Format folders as a hierarchical tree
 * @param {Array} folders - Array of folder objects
 * @param {boolean} includeItemCounts - Whether to include item counts
 * @returns {string} - Formatted hierarchy
 */
function formatFolderHierarchy(folders, includeItemCounts) {
  if (!folders || folders.length === 0) {
    return 'No folders found.';
  }

  const formattedHierarchy = inTreeOrder(folders)
    .map((folder) => {
      let line = `${'  '.repeat(folder.depth - 1)}${folder.displayName}`;

      // Add item counts if requested
      if (includeItemCounts) {
        const unreadCount = folder.unreadItemCount || 0;
        const totalCount = folder.totalItemCount || 0;
        line += ` - ${totalCount} items`;

        if (unreadCount > 0) {
          line += ` (${unreadCount} unread)`;
        }
      }

      // Surface the folder ID so callers can address it directly. (#216)
      line += ` [id: ${folder.id}]`;
      return folder.idOnly ? line + ID_ONLY : line;
    })
    .join('\n');

  return `Folder Hierarchy:\n\n${formattedHierarchy}`;
}

module.exports = handleListFolders;
// Named export so the shared-mailbox folder listing in `access-shared-mailbox`
// reuses this walk and tree order instead of carrying its own copy.
module.exports.getAllFoldersHierarchy = getAllFoldersHierarchy;
module.exports.inTreeOrder = inTreeOrder;
module.exports.ID_ONLY = ID_ONLY;
