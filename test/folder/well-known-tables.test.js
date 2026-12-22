/**
 * Two tables name the well-known folders: folder/resolve.js (alias → Graph
 * name) and email/folder-utils.js (alias → messages endpoint). A folder known
 * to one tool and not another, or meaning two different folders, is a bug
 * (#458).
 */
const { WELL_KNOWN } = require('../../folder/resolve');
const { WELL_KNOWN_FOLDERS } = require('../../email/folder-utils');

test('both tables have the same aliases for the same folders', () => {
  const fromEndpoints = Object.fromEntries(
    Object.entries(WELL_KNOWN_FOLDERS).map(([alias, endpoint]) => {
      const match = /^me\/mailFolders\/(\w+)\/messages$/.exec(endpoint);
      return [alias, match && match[1].toLowerCase()];
    })
  );
  expect(fromEndpoints).toEqual(WELL_KNOWN);
});
