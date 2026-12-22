/**
 * Answers for the well-known folder reads `folders` delete makes to check
 * that its target isn't a system folder (#442).
 */
const WELL_KNOWN_READ =
  /\/mailFolders\/(inbox|drafts|sentitems|deleteditems|junkemail|archive|outbox)$/;

/** The well-known folder a Graph call reads, or null. */
function wellKnownFolder(method, path) {
  const match = method === 'GET' ? WELL_KNOWN_READ.exec(path) : null;
  if (!match) return null;
  return {
    id: `well-known-${match[1]}`,
    displayName: match[1],
    parentFolderId: 'well-known-root',
  };
}

/**
 * Make a `callGraphAPI` mock answer those reads, and every other call with
 * `value`.
 */
function answerWellKnown(callGraphAPI, value) {
  callGraphAPI.mockImplementation((_token, method, path) =>
    Promise.resolve(wellKnownFolder(method, path) || value)
  );
}

module.exports = { wellKnownFolder, answerWellKnown };
