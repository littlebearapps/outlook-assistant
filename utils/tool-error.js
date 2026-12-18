/**
 * Tool-error results (#275).
 *
 * A failed tool call must come back as `{ content, isError: true }`.
 * Without the flag, clients and models read the failure as a success.
 * Every handler error goes through these helpers, and should say what to do
 * next.
 */

/** What to do when a call fails because nobody is signed in. */
const AUTH_NEXT_STEP =
  'Sign in with the `auth` tool with action=authenticate, then retry this call.';

/**
 * The next-step line(s) of a result (P9): "Next step: …" for one step, or
 * "Next steps:" and one "- …" line per step, each step once, when a batch
 * failed in different ways. '' when there is no step.
 * @param {string|Array<string|null|undefined>|null|undefined} steps
 * @returns {string}
 */
function nextStepText(steps) {
  const list = [steps].flat(2).filter(Boolean);
  const unique = [...new Set(list)];
  if (unique.length === 0) return '';
  if (unique.length === 1) return `Next step: ${unique[0]}`;
  return `Next steps:\n${unique.map((step) => `- ${step}`).join('\n')}`;
}

/**
 * A visible MCP tool error.
 * @param {string} message - what went wrong
 * @param {{nextStep?: string|string[]}} [options] - what the caller should
 *   do next (several steps go on their own lines)
 * @returns {{content: Array<{type: 'text', text: string}>, isError: true}}
 */
function toolError(message, { nextStep } = {}) {
  const line = nextStepText(nextStep);
  const text = line ? `${message}\n\n${line}` : message;
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * The error for a call made while signed out (or with a rejected token).
 * @returns {{content: Array<{type: 'text', text: string}>, isError: true}}
 */
function authRequiredError() {
  return toolError('Authentication required.', { nextStep: AUTH_NEXT_STEP });
}

module.exports = { toolError, nextStepText, authRequiredError, AUTH_NEXT_STEP };
