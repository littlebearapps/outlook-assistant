// The same actions in the instructions, startup log and auth about (#546).
const RATE_LIMITED_TOOLS = {
  'send-email': 'send-email and draft send',
  draft:
    'draft create, update, reply, reply-all and forward (draft send counts as send-email)',
  'create-event':
    'create-event and manage-event updates that add attendees or may send unsent invitations',
  'manage-rules': 'manage-rules create, update, reorder and delete',
};

const LIMIT_EXCEPTIONS =
  'Session limits never cover dry runs, draft delete or manage-rules list.';

/** Describe only the actions covered by the zero or invalid settings. */
function blockedNote(tools) {
  const actions = tools.map((tool) => RATE_LIMITED_TOOLS[tool]).join(' | ');
  return `Session limits block ${actions} (OUTLOOK_MAX_*_PER_SESSION is 0 or invalid). ${LIMIT_EXCEPTIONS}`;
}

module.exports = { RATE_LIMITED_TOOLS, LIMIT_EXCEPTIONS, blockedNote };
