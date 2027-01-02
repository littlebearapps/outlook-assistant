/**
 * Delete folder functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const {
  resolveFolder,
  listChildFolders,
  SYSTEM_NAMES,
  WELL_KNOWN,
} = require('./resolve');
const {
  buildMailboxPrefix,
  buildWriteMailboxPrefix,
  namedMailbox,
} = require('../utils/mailbox');
const { toolError } = require('../utils/tool-error');
const {
  failureDetails,
  failureLabel,
  graphFailureError,
  isOwnError,
} = require('../utils/graph-failure');

/** A 400 or 404 on a folder: the ID is stale or malformed (#408). */
const FOLDER_ID_NEXT_STEP =
  'Use `folders` action=list to find the folder (its full path or ID), then retry.';
const FOLDER_ID_STEPS = { 400: FOLDER_ID_NEXT_STEP, 404: FOLDER_ID_NEXT_STEP };
const { dryRunResult } = require('../utils/safety');

const COUNT_FIELDS = 'totalItemCount,unreadItemCount';
const COUNT_SELECT = `id,displayName,childFolderCount,${COUNT_FIELDS}`;
/** Most subfolders a dry run counts before reporting "at least". */
const PREVIEW_FOLDER_LIMIT = 100;

const LOSS_NOTE =
  "It doesn't go to Deleted Items, and Graph doesn't document a way to restore it (Outlook's \"Recover deleted items\" may work for a limited time, but don't rely on it). Move out anything you need first.";

/** Folders delete always refuses: Graph's well-known name → our label. */
const PROTECTED_FOLDERS = SYSTEM_NAMES;
/** The folder that holds all the others (Graph's `msgfolderroot`). */
const ROOT_LABEL = 'the top-level folder that holds all the others';

const PROTECTED_NEXT_STEP =
  'A system folder can\'t be deleted. To delete a folder of your own with the same name, pass its ID as folderId or, if it is inside another folder, its full path (e.g. "Projects/Archive") as folderName; `folders` action=list shows both.';

/** When a well-known folder couldn't be read, so the guard couldn't decide. */
const PROTECTED_CHECK_NEXT_STEP =
  "Reading the mailbox's system folders failed: wait a minute, then retry. If it keeps failing, run `auth` with action=about to check the account.";

/** When the folder itself couldn't be read either (403). */
const PROTECTED_REFUSED_NEXT_STEP =
  "This account can't read that folder on its own, so it can't be told apart from a system folder. A 403 is a permission or policy decision: report it, and do not retry through another tool or address. `auth` with action=about shows the signed-in account and its scopes.";

/**
 * A path, query or fragment, plain or percent-encoded (any number of times).
 * A folder ID never contains one; Graph would read `inbox/messages` as a
 * collection, not a folder (#442).
 */
const NOT_ONE_ID = /[/\\?#]|%(?:25)*(?:2f|5c|3f|23)/i;

/** The refusal for a protected folder, `given` being what the caller passed. */
function protectedFolderError(given, label) {
  const which =
    given.toLowerCase() === label.toLowerCase() ? '' : ` (${label})`;
  return toolError(
    `Cannot delete protected folder "${given}"${which}. Protected folders: ${Object.values(PROTECTED_FOLDERS).join(', ')}.`,
    { nextStep: PROTECTED_NEXT_STEP }
  );
}

/**
 * The protected folder the arguments name outright, or null: a well-known
 * name or alias in `folderName`, with or without slashes around it (the
 * resolver drops those, #442), or a Graph well-known name in `folderId`.
 * Needs no request, so it runs before sign-in.
 * @returns {{given: string, label: string}|null}
 */
function protectedByName({ folderId, folderName }) {
  const segments = String(folderName || '')
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean);
  const name = segments.length === 1 ? segments[0].toLowerCase() : '';
  if (Object.hasOwn(WELL_KNOWN, name)) {
    return { given: folderName, label: PROTECTED_FOLDERS[WELL_KNOWN[name]] };
  }
  const id = String(folderId || '')
    .trim()
    .toLowerCase();
  if (Object.hasOwn(PROTECTED_FOLDERS, id)) {
    return { given: folderId, label: PROTECTED_FOLDERS[id] };
  }
  if (id === 'msgfolderroot') return { given: folderId, label: ROOT_LABEL };
  return null;
}

/**
 * The protected folder that `resolved` is, or null (#442). mailFolder has no
 * `wellKnownName` in Graph v1.0, so this reads each well-known folder of the
 * same mailbox and compares IDs, which holds for localised names and on both
 * personal and work accounts. For each of those reads:
 * - a 404 means the mailbox has no such folder (an Archive never set up);
 * - a 403 means this sign-in can't read it (part of a shared mailbox), so it
 *   isn't the target if the target can be read by its own ID;
 * - any other failure is thrown, so an unchecked folder is never deleted.
 * @returns {Promise<string|null>} the protected folder's label
 */
async function protectedById(accessToken, resolved, mailbox) {
  const prefix = buildMailboxPrefix(mailbox);
  let denied = false;
  let rootChecked = false;

  const read = async (segment) => {
    const folder = await callGraphAPI(
      accessToken,
      'GET',
      `${prefix}/mailFolders/${idSegment(segment)}`,
      null,
      { $select: 'id,parentFolderId' }
    );
    if (!folder?.id) throw new Error(`No ID returned for ${segment}`);
    return folder;
  };
  const check = async ([name, label]) => {
    let folder;
    try {
      folder = await read(name);
    } catch (error) {
      const { status } = failureDetails(error);
      if (status === 403) denied = true;
      if (status === 403 || status === 404) return null;
      throw error;
    }
    if (folder.id === resolved.id) return label;
    // The Inbox always sits directly under the mailbox's root folder.
    if (name === 'inbox' && folder.parentFolderId) {
      rootChecked = true;
      if (folder.parentFolderId === resolved.id) return ROOT_LABEL;
    }
    return null;
  };

  const labels = await Promise.all(
    Object.entries(PROTECTED_FOLDERS).map(check)
  );
  if (!rootChecked) labels.push(await check(['msgfolderroot', ROOT_LABEL]));
  const label = labels.find(Boolean) || null;

  // A folder taken from a listing hasn't been read by its own ID yet.
  if (!label && denied && !resolved.idFromGraph) await read(resolved.id);
  return label;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** The folder's quoted path, or its ID if Graph gave it no name. */
function folderLabel(resolved, quote = "'") {
  return resolved.path
    ? `${quote}${resolved.path}${quote}`
    : `(unnamed, id ${resolved.id})`;
}

// Conflicting counts can't establish that a folder is empty (#586).
function itemCount({ totalItemCount, unreadItemCount }) {
  if (!Number.isFinite(totalItemCount) || unreadItemCount > totalItemCount) {
    return null;
  }
  return totalItemCount;
}

/**
 * Count every subfolder below `root`, and the items in them, breadth-first.
 * Stops after PREVIEW_FOLDER_LIMIT subfolders and flags the count partial.
 */
async function countSubfolders(accessToken, root, mailbox) {
  let subfolders = 0;
  let hidden = 0;
  let items = null;
  let shortList = false;
  let missingCounts = itemCount(root) === null;
  const queue = [];
  // Only a known zero rules out children. Deletion includes hidden ones (#586).
  function visit(folder) {
    if (!Number.isFinite(folder.childFolderCount)) missingCounts = true;
    if (folder.childFolderCount !== 0) queue.push(folder);
  }
  visit(root);
  while (queue.length && subfolders < PREVIEW_FOLDER_LIMIT) {
    const parent = queue.shift();
    const children = await listChildFolders(
      accessToken,
      parent.id,
      `${COUNT_SELECT},isHidden`,
      mailbox,
      { includeHiddenFolders: true, change: 'deleted' }
    );
    if (
      Number.isFinite(parent.childFolderCount) &&
      children.length < parent.childFolderCount
    ) {
      shortList = true;
    }
    for (const child of children) {
      subfolders += 1;
      if (child.isHidden === true) hidden += 1;
      const count = itemCount(child);
      if (count !== null) {
        items = (items ?? 0) + count;
      } else {
        missingCounts = true;
      }
      visit(child);
    }
  }
  return {
    subfolders,
    hidden,
    items: subfolders ? items : 0,
    shortList,
    missingCounts,
    partial: shortList || missingCounts || queue.length > 0,
  };
}

/**
 * dryRun preview for delete (#274): the folder, and the items and
 * subfolders that would be lost with it. Reads only, and reads the folder
 * itself only if resolving it didn't already (`resolved.fields`).
 */
async function previewDeleteFolder(accessToken, resolved, mailbox) {
  const prefix = buildMailboxPrefix(mailbox);
  const folder =
    resolved.fields ||
    (await callGraphAPI(
      accessToken,
      'GET',
      `${prefix}/mailFolders/${idSegment(resolved.id)}`,
      null,
      { $select: COUNT_SELECT }
    ));
  const items = itemCount(folder);
  const unread = folder.unreadItemCount;
  const below = await countSubfolders(
    accessToken,
    { ...folder, id: resolved.id },
    mailbox
  );
  const where = mailbox ? ` in ${mailbox}` : '';
  const name = `${folderLabel(resolved)}${where}`;

  let summary;
  if (!below.partial && items === 0 && below.subfolders === 0) {
    summary = `Deletes folder ${name}. It's empty: no items or subfolders.`;
  } else {
    const atLeast = below.partial ? 'at least ' : '';
    const count = items === null ? 'item count unknown' : plural(items, 'item');
    summary = `Deletes folder ${name} and everything in it: ${count}`;
    if (items !== null && Number.isFinite(unread) && unread > 0) {
      summary += ` (${unread} unread)`;
    }
    if (below.subfolders > 0) {
      summary += `, plus ${atLeast}${plural(below.subfolders, 'subfolder')}`;
      if (below.hidden) summary += ` (${below.hidden} hidden)`;
      summary +=
        below.items === null
          ? ' holding an unknown number of items'
          : ` holding ${atLeast}${below.items} more ${below.items === 1 ? 'item' : 'items'}`;
    }
    summary += '.';
  }

  const lines = [summary];
  if (below.shortList) {
    lines.push(
      "Graph counts subfolders it doesn't list, so this folder may contain more than shown."
    );
  }
  if (below.missingCounts) {
    lines.push(
      "Graph didn't give consistent counts for all items and subfolders, so the preview is incomplete."
    );
  }
  return dryRunResult([...lines, LOSS_NOTE], {
    action: 'delete',
    folderId: resolved.id,
    path: resolved.path,
    items,
    subfolders: below.subfolders,
    ...(below.hidden && { hiddenSubfolders: below.hidden }),
    subfolderItems: below.items,
    partial: below.partial,
  });
}

/**
 * Delete folder handler
 *
 * Protected folders are refused twice: by name before sign-in
 * (`protectedByName`), then by the resolved folder's ID (`protectedById`),
 * dry runs included.
 *
 * @param {object} args - Tool arguments
 * @param {string} [args.folderId] - Folder ID to delete
 * @param {string} [args.folderName] - Folder name/path to delete (resolved to ID)
 * @returns {object} - MCP response
 */
async function handleDeleteFolder(args) {
  const { folderId, folderName, dryRun = false } = args;
  const sharedMailbox = namedMailbox(args);
  // First, and for a dry run too: a refused change sends nothing.
  const prefix = buildWriteMailboxPrefix(sharedMailbox);

  if (!folderId && !folderName) {
    return toolError('Either folderId or folderName is required.', {
      nextStep: FOLDER_ID_NEXT_STEP,
    });
  }

  if (NOT_ONE_ID.test(String(folderId || ''))) {
    return toolError(
      `"${folderId}" isn't a folder ID: an ID never contains "/", "\\", "?" or "#". Nothing was deleted.`,
      {
        nextStep:
          'Pass a folder path (e.g. "Projects/Archive") as `folderName`, or take the folder\'s ID from `folders` action=list.',
      }
    );
  }

  // Name/alias guard for the common accidental case.
  const named = protectedByName(args);
  if (named) return protectedFolderError(named.given, named.label);

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    // Resolve (by name/path OR explicit ID) so nested folders are addressable
    // and the confirmation can report the full path. (#216)
    let resolved;
    try {
      resolved = await resolveFolder(accessToken, {
        id: folderId,
        name: folderName,
        mailbox: sharedMailbox,
        forChange: true,
        change: 'deleted',
        params: { path: 'folderName', id: 'folderId' },
        // A dry run by ID reads the counts in the same request.
        ...(dryRun && { extraSelect: COUNT_FIELDS }),
      });
    } catch (resolveError) {
      // A Graph failure is reported by status below (#408).
      if (!isOwnError(resolveError)) throw resolveError;
      return toolError(resolveError.message, {
        nextStep: resolveError.nextStep,
      });
    }

    // Without an ID from Graph there is nothing to compare, or to be sure of.
    if (!resolved.id || resolved.idFromGraph === false) {
      return toolError(
        `Microsoft Graph's answer for ${folderLabel(resolved)} had no folder ID, so nothing was deleted.`,
        { nextStep: FOLDER_ID_NEXT_STEP }
      );
    }

    // The same guard on the folder itself, whatever name or ID led to it.
    let protectedLabel;
    try {
      protectedLabel = await protectedById(
        accessToken,
        resolved,
        sharedMailbox
      );
    } catch (checkError) {
      const what = `Couldn't check whether ${folderLabel(resolved)} is a protected folder, so nothing was deleted`;
      // Not `accessError`: the mailbox opened, only this read was refused.
      if (failureDetails(checkError).status === 403) {
        return toolError(`${what} (${failureLabel(checkError)}).`, {
          nextStep: PROTECTED_REFUSED_NEXT_STEP,
        });
      }
      return graphFailureError(checkError, what, {
        nextStep: PROTECTED_CHECK_NEXT_STEP,
      });
    }
    if (protectedLabel) {
      return protectedFolderError(resolved.path || resolved.id, protectedLabel);
    }

    // dryRun: say what would be lost; delete nothing.
    if (dryRun) {
      return await previewDeleteFolder(accessToken, resolved, sharedMailbox);
    }

    // Delete the folder
    uncertainNextStep =
      'The folder may have been deleted. Check its path and ID with `folders action=list` in the same mailbox before trying again.';
    await callGraphAPI(
      accessToken,
      'DELETE',
      `${prefix}/mailFolders/${idSegment(resolved.id)}`
    );
    return {
      content: [
        {
          type: 'text',
          text: `Folder ${folderLabel(resolved, '"')} deleted successfully.`,
        },
      ],
    };
  } catch (error) {
    return graphFailureError(error, 'Error deleting folder', {
      sharedMailbox,
      refused: 'folder deletion',
      uncertainNextStep,
      byStatus: FOLDER_ID_STEPS,
    });
  }
}

module.exports = handleDeleteFolder;
