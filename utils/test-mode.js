/**
 * Test mode (USE_TEST_MODE=true) keeps to itself (#425): its own sign-in
 * files, and no network. Reads the environment, not config.js, which depends
 * on auth/client-config.js, a user of this file.
 */

/** @returns {boolean} */
function isTestMode() {
  return process.env.USE_TEST_MODE === 'true';
}

/**
 * Name of a sign-in file in the home directory.
 * @param {'tokens'|'pending-auth'|'config'} kind
 * @param {boolean} [testMode]
 * @returns {string}
 */
function stateFileName(kind, testMode = isTestMode()) {
  return `.outlook-assistant-${testMode ? 'test-' : ''}${kind}.json`;
}

/**
 * Last line of defence, called right before a request is sent. Test mode
 * answers from mock data long before this.
 * @throws {Error} In test mode
 */
function refuseNetworkInTestMode() {
  if (isTestMode()) {
    throw new Error('Test mode (USE_TEST_MODE) sends no network requests.');
  }
}

/** Tokens for the mock mailbox, valid for an hour. */
function newTestSession() {
  const now = Date.now();
  return {
    access_token: `test_access_token_${now}`,
    refresh_token: `test_refresh_token_${now}`,
    expires_at: now + 3600 * 1000,
  };
}

module.exports = {
  isTestMode,
  stateFileName,
  refuseNetworkInTestMode,
  newTestSession,
};
