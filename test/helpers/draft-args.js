/**
 * For sweeps that give every tool all its arguments: `draft` refuses a field
 * its action doesn't take (#505), so leave those out, or the call would stop
 * there and the sweep would prove nothing.
 */
const { ACTION_FIELDS } = require('../../email/draft-fields');

/** Whether a tool takes an argument on an action. */
function takesArg(tool, action, name) {
  return tool !== 'draft' || ACTION_FIELDS[action].includes(name);
}

module.exports = { takesArg };
