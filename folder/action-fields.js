/** A move destination cannot tell create where to put a folder (#605). */
const FOLDER_ACTION_FIELDS = {
  tool: 'folders',
  common: ['action', 'sharedMailbox', 'email'],
  actions: {
    list: ['includeItemCounts', 'includeChildren'],
    create: ['name', 'parentFolder', 'parentFolderId'],
    move: ['emailIds', 'targetFolder', 'targetFolderId', 'sourceFolder'],
    stats: ['folder', 'folderId', 'outputVerbosity'],
    delete: ['folderName', 'folderId', 'dryRun'],
  },
  // A move works by message ID, wherever the message is.
  ignored: { move: ['sourceFolder'] },
  defaults: { outputVerbosity: 'standard' },
  hint: (action, stray) => {
    const namesFolder = stray.some(
      (name) => name === 'name' || /folder/i.test(name)
    );
    if (!namesFolder) return null;
    if (action === 'delete') {
      return 'Check which folder the user means. Preview the deletion with `folderName` or `folderId` and `dryRun: true`.';
    }
    if (action === 'move') {
      return 'Check which destination the user means and pass it as `targetFolder` or `targetFolderId`.';
    }
    if (action === 'create') {
      return 'Use `parentFolder` (name or path) or `parentFolderId` for action=create. Without a parent the folder goes at the top level.';
    }
    return null;
  },
};

module.exports = { FOLDER_ACTION_FIELDS };
