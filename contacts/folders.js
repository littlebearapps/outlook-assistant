/**
 * Contact folders (#250): list them, check a folder ID, resolve a name.
 *
 * `GET me/contactFolders` returns the folders inside the default Contacts
 * folder (not the default folder itself); each folder's own child folders
 * come from `me/contactFolders/{id}/childFolders`. Contact folders have no
 * child count, so the walk asks every folder, level by level, to a bounded
 * depth and total.
 */
const { callGraphAPIPaginated } = require('../utils/graph-api');
const { toolError } = require('../utils/tool-error');

/** Deepest level listed (top-level folders are level 1). */
const MAX_FOLDER_DEPTH = 5;
/** Most folders listed in one call. */
const MAX_FOLDERS = 250;
/** Most candidates named in a not-found error. */
const MAX_CANDIDATES = 25;

const FOLDER_PARAMS = { $select: 'id,displayName,parentFolderId', $top: 100 };

const PATH_SEPARATOR = ' / ';

const LIST_FOLDERS_HINT =
  'Run `manage-contact` action=`list-folders` to see folder names and IDs.';

/** Decode percent-encoding until it stops changing (bounded). */
function decodeRepeatedly(value) {
  let current = value;
  for (let i = 0; i < 5; i++) {
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

/**
 * Why a contact folder ID can't be used as one Graph path segment, or null
 * if it can. `utils/graph-api.js` encodes each `/`-separated segment, so an
 * ID must not contain `/` (it would become two segments) and must not be a
 * dot segment (graph-api refuses those too; this says why, in tool terms).
 * @param {*} id
 * @returns {string|null}
 */
function folderIdProblem(id) {
  if (typeof id !== 'string' || id.trim() === '') {
    return 'The folder ID is empty.';
  }
  const decoded = decodeRepeatedly(id).trim();
  if (id.includes('/') || decoded.includes('/')) {
    return 'A folder ID never contains "/".';
  }
  if (decoded === '.' || decoded === '..') {
    return 'A folder ID can\'t be "." or "..".';
  }
  return null;
}

/** Tool error for a folder ID that can't be used. */
function badFolderIdError(problem) {
  return toolError(`Invalid contact folder ID: ${problem}`, {
    nextStep: `${LIST_FOLDERS_HINT} Pass an ID from there as \`folder\`, or a name as \`folderName\`.`,
  });
}

/**
 * Every contact folder below the default Contacts folder, with its path.
 * @param {string} accessToken
 * @returns {Promise<{folders: Array<{id: string, displayName: string, parentFolderId?: string, path: string, depth: number}>, truncated: boolean}>}
 */
async function collectContactFolders(accessToken) {
  const folders = [];
  let truncated = false;

  const top = await callGraphAPIPaginated(
    accessToken,
    'GET',
    'me/contactFolders',
    FOLDER_PARAMS,
    MAX_FOLDERS
  );
  if (top?.hasMore) truncated = true;
  let level = (top?.value || []).map((f) => ({
    ...f,
    path: f.displayName || '(no name)',
    depth: 1,
  }));
  folders.push(...level);

  for (let depth = 2; level.length > 0; depth++) {
    if (depth > MAX_FOLDER_DEPTH || folders.length >= MAX_FOLDERS) {
      // These folders' children were never asked for
      truncated = true;
      break;
    }
    const children = await Promise.all(
      level.map(async (parent) => {
        if (folderIdProblem(parent.id)) return [];
        const page = await callGraphAPIPaginated(
          accessToken,
          'GET',
          `me/contactFolders/${parent.id}/childFolders`,
          FOLDER_PARAMS,
          MAX_FOLDERS
        );
        if (page?.hasMore) truncated = true;
        return (page?.value || []).map((f) => ({
          ...f,
          path: `${parent.path}${PATH_SEPARATOR}${f.displayName || '(no name)'}`,
          depth,
        }));
      })
    );
    level = children.flat();
    const room = MAX_FOLDERS - folders.length;
    if (level.length > room) {
      level = level.slice(0, room);
      truncated = true;
    }
    folders.push(...level);
  }

  folders.sort((a, b) =>
    a.path.localeCompare(b.path, undefined, { sensitivity: 'base' })
  );
  return { folders, truncated };
}

/** Why the list may be incomplete. */
const TRUNCATED_NOTE = `Only the first ${MAX_FOLDERS} folders, up to ${MAX_FOLDER_DEPTH} levels deep, were checked; deeper or later folders aren't shown.`;

/** Fold case (and compatibility forms) for a case-insensitive exact match. */
function foldName(name) {
  return String(name ?? '')
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase();
}

/** One folder as a list line: path and ID. */
function folderLine(folder) {
  return `- **${folder.path}**: \`${folder.id}\``;
}

/**
 * Resolve `folderName` to a folder ID. Exactly one folder at any level must
 * have that display name (case-insensitive); "Contacts" with no folder of
 * that name means the default folder.
 * @param {string} accessToken
 * @param {string} folderName
 * @returns {Promise<{folder: object|null}|{error: object}>} folder null = default folder
 */
async function resolveContactFolderName(accessToken, folderName) {
  const wanted = foldName(folderName);
  if (!wanted) {
    return {
      error: toolError('`folderName` is empty.', {
        nextStep: LIST_FOLDERS_HINT,
      }),
    };
  }

  const { folders, truncated } = await collectContactFolders(accessToken);
  const matches = folders.filter((f) => foldName(f.displayName) === wanted);

  if (matches.length === 1) return { folder: matches[0] };

  if (matches.length > 1) {
    return {
      error: toolError(
        `More than one contact folder is named "${folderName}":\n${matches.map(folderLine).join('\n')}`,
        { nextStep: 'Pass the one you mean as `folder` (its ID).' }
      ),
    };
  }

  if (wanted === 'contacts') return { folder: null };

  let message;
  if (folders.length === 0) {
    message = `No contact folder named "${folderName}". There are no contact folders besides the default Contacts folder.`;
  } else {
    const shown = folders.slice(0, MAX_CANDIDATES).map((f) => `- ${f.path}`);
    const more =
      folders.length > MAX_CANDIDATES
        ? `\n- … and ${folders.length - MAX_CANDIDATES} more`
        : '';
    message = `No contact folder named "${folderName}". Contact folders:\n${shown.join('\n')}${more}`;
  }
  if (truncated) message += `\n\n${TRUNCATED_NOTE}`;
  return {
    error: toolError(message, {
      nextStep: `Use one of these names (the last part of the path) as \`folderName\`, or omit it for the default Contacts folder. ${LIST_FOLDERS_HINT}`,
    }),
  };
}

/**
 * action=list-folders: every contact folder with its path and ID.
 * @param {string} accessToken
 * @returns {Promise<object>} MCP result
 */
async function listContactFolders(accessToken) {
  const { folders, truncated } = await collectContactFolders(accessToken);

  const output = ['# Contact Folders', ''];
  if (folders.length === 0) {
    output.push(
      'There are no contact folders besides the default Contacts folder, which `list` reads when no `folder` or `folderName` is given.'
    );
  } else {
    output.push(
      `**Found**: ${folders.length}, plus the default Contacts folder (read when no \`folder\` or \`folderName\` is given). Paths show parent folders.`,
      ''
    );
    output.push(...folders.map(folderLine));
  }
  if (truncated) output.push('', TRUNCATED_NOTE);

  return {
    content: [{ type: 'text', text: output.join('\n') }],
    _meta: {
      count: folders.length,
      truncated,
      folders: folders.map((f) => ({
        id: f.id,
        name: f.displayName,
        path: f.path,
      })),
    },
  };
}

module.exports = {
  MAX_FOLDER_DEPTH,
  MAX_FOLDERS,
  collectContactFolders,
  folderIdProblem,
  badFolderIdError,
  resolveContactFolderName,
  listContactFolders,
};
