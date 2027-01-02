/**
 * Create folder functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { resolveFolder, listChildFolders } = require('./resolve');
const { buildWriteMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const { toolError } = require('../utils/tool-error');
const {
  graphFailureError,
  isOwnError,
  missingIdError,
} = require('../utils/graph-failure');

/** A 400 or 404 on a folder: the ID is stale or malformed (#408). */
const FOLDER_ID_NEXT_STEP =
  'Use `folders` action=list to find the folder (its full path or ID), then retry.';
const FOLDER_ID_STEPS = { 400: FOLDER_ID_NEXT_STEP, 404: FOLDER_ID_NEXT_STEP };
const { log } = require('../utils/logger');

/**
 * Create folder handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleCreateFolder(args) {
  const folderName = (args.name || '').trim();
  const parentFolder = args.parentFolder || '';
  const parentFolderId = args.parentFolderId || '';
  const sharedMailbox = namedMailbox(args);

  if (!folderName) {
    return toolError('Folder name is required.', {
      nextStep: 'Pass the new folder name as `name`.',
    });
  }

  let uncertainNextStep;
  try {
    // Before sign-in and the parent lookup, so a refused change sends nothing.
    const prefix = buildWriteMailboxPrefix(sharedMailbox);
    const accessToken = await ensureAuthenticated();

    const result = await prepareFolder(accessToken, prefix, folderName, {
      name: parentFolder,
      id: parentFolderId,
      mailbox: sharedMailbox,
    });

    if (!result.success) {
      return toolError(result.message, { nextStep: result.nextStep });
    }

    uncertainNextStep =
      'The folder may have been created. Check its path with `folders action=list` in the same mailbox before trying again.';
    const response = await callGraphAPI(accessToken, 'POST', result.endpoint, {
      displayName: folderName,
    });
    const missing = missingIdError(response, 'a folder', uncertainNextStep);
    if (missing) return missing;
    return {
      content: [
        {
          type: 'text',
          text: `Successfully created folder "${folderName}" ${result.locationInfo}.\n\n**ID**: ${response.id}`,
        },
      ],
      _meta: { folderId: response.id },
    };
  } catch (error) {
    return graphFailureError(error, 'Error creating folder', {
      sharedMailbox,
      refused: 'folder creation',
      uncertainNextStep,
      byStatus: FOLDER_ID_STEPS,
    });
  }
}

/**
 * Resolve the parent and check for a duplicate before creating a folder
 * @param {string} accessToken - Access token
 * @param {string} prefix - `me` or `users/{mailbox}`, from buildWriteMailboxPrefix
 * @param {string} folderName - Name of the folder to create
 * @param {{name?: string, id?: string, mailbox?: string|null}} parentSpec - Parent folder name/path or ID, plus optional shared mailbox
 * @returns {Promise<object>} - Endpoint and location, or a refusal
 */
async function prepareFolder(accessToken, prefix, folderName, parentSpec) {
  const mailbox = parentSpec.mailbox || null;
  try {
    // Resolve the parent folder if one was specified (supports "Parent/Child"
    // paths and explicit IDs). Leaf name (folderName) is created, not
    // resolved. (#216)
    let parent = null;
    if (parentSpec.name || parentSpec.id) {
      try {
        // Its steps name this action's parameters (#416, live F5).
        parent = await resolveFolder(accessToken, {
          ...parentSpec,
          forChange: true,
          change: 'created',
          params: { path: 'parentFolder', id: 'parentFolderId' },
        });
      } catch (resolveError) {
        // A Graph failure goes to the handler, reported by status (#408).
        if (!isOwnError(resolveError)) throw resolveError;
        return {
          success: false,
          message: `Parent folder could not be resolved: ${resolveError.message}`,
          // The resolver's own step when it has one (an ambiguous name
          // lists the candidates to pick from), else where to find the parent.
          nextStep:
            resolveError.nextStep ||
            'Use `folders` action=list to find the parent, then retry with its full path in `parentFolder` or its ID in `parentFolderId`.',
        };
      }
    }

    // Duplicate check scoped to the TARGET parent (or the root), not the whole
    // mailbox — a name may legitimately exist under a different parent. (#216)
    const siblings = await listChildFolders(
      accessToken,
      parent ? parent.id : null,
      undefined,
      mailbox,
      { change: 'created' }
    );
    const lower = folderName.toLowerCase();
    if (siblings.some((f) => f.displayName.toLowerCase() === lower)) {
      return {
        success: false,
        message: `A folder named "${folderName}" already exists ${
          parent ? `under "${parent.path}"` : 'at the root level'
        }.`,
        nextStep:
          'Use `folders` action=list to find the existing folder or choose a different name.',
      };
    }

    const endpoint = parent
      ? `${prefix}/mailFolders/${idSegment(parent.id)}/childFolders`
      : `${prefix}/mailFolders`;

    return {
      success: true,
      endpoint,
      locationInfo: parent ? `inside "${parent.path}"` : 'at the root level',
    };
  } catch (error) {
    log.debug(`Error creating folder "${folderName}": ${error.message}`);
    throw error;
  }
}

module.exports = handleCreateFolder;
