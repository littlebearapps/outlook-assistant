/**
 * For sweeps that give every tool all its arguments: `draft`, `manage-event`
 * and `mailbox-settings` refuse a field their action doesn't take (#505,
 * #536), so leave those out, or the call would stop there and the sweep would
 * prove nothing.
 */
const { TOOL_RISK } = require('../../utils/risk-classes');
const { DRAFT_ACTION_FIELDS } = require('../../email/draft-fields');
const { EVENT_ACTION_FIELDS } = require('../../calendar/event-fields');
const { SETTINGS_ACTION_FIELDS } = require('../../settings/action-fields');

const SPECS = [
  DRAFT_ACTION_FIELDS,
  EVENT_ACTION_FIELDS,
  SETTINGS_ACTION_FIELDS,
];

/** Whether a tool takes an argument on an action (left out: its default). */
function takesArg(tool, action, name) {
  const spec = SPECS.find((s) => s.tool === tool);
  const runs = action ?? TOOL_RISK[tool]?.defaultAction;
  return !spec || [...spec.common, ...spec.actions[runs]].includes(name);
}

/** The arguments without those the action doesn't take. */
function takenArgs(tool, action, args) {
  return Object.fromEntries(
    Object.entries(args).filter(([name]) => takesArg(tool, action, name))
  );
}

module.exports = { takenArgs };
