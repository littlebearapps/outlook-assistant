/**
 * Risk-class map: the single source of truth for how risky each tool and
 * action is (#270).
 *
 * Every tool, and every value of its `action` enum, is mapped to one class:
 *   - read        no change anywhere
 *   - reversible  changes only the user's own data, and can be undone
 *   - outward     reaches other people (sends, invites, cancellations)
 *   - destructive deletes something that may not be recoverable
 *   - persistent  keeps acting after the call (rules, forwarding, auto-replies)
 *
 * Tool annotations are derived from this map (see riskAnnotations), so the
 * hints can't drift from the classes. The server instructions, read-only
 * mode, the plugin hook and the skill's risk table build on it too. A test
 * fails if any tool or action is unclassified, so new surfaces (OneDrive,
 * To Do, Teams) must be classified on purpose.
 *
 * Per-tool flags:
 *   - untrustedContent  results can carry content written by other people
 *                       (email bodies, attachments, directory data), which
 *                       makes the tool open-world (#92). The plugin's hook
 *                       adds its note after these tools; the ones left out
 *                       on purpose are in test/untrusted-content.test.js
 *   - idempotent        repeating a write with the same arguments has no
 *                       further effect (reads are always idempotent)
 *   - defaultAction     the action the handler runs when a call leaves
 *                       `action` out (only where the schema makes it
 *                       optional), so such calls classify correctly
 *   - requiresUserInteraction
 *                       publish Claude's `anthropic/requiresUserInteraction`
 *                       flag, so Claude clients always ask before running it.
 *                       Only for single-purpose tools whose every call reaches
 *                       other people; mixed read/write tools never get it (D1)
 *
 * Pure data with no requires, so any module can load it.
 */

const RISK_CLASSES = [
  'read',
  'reversible',
  'outward',
  'destructive',
  'persistent',
];

const TOOL_RISK = {
  auth: {
    // Sign-in only writes the local token file.
    actions: {
      status: 'read',
      authenticate: 'reversible',
      'device-code-complete': 'reversible',
      about: 'read',
    },
    defaultAction: 'status',
  },

  // Calendar
  // Event subjects and previews come from external organisers.
  'list-events': { default: 'read', untrustedContent: true },
  // Saving an event with attendees sends them invitations.
  'create-event': { default: 'outward', requiresUserInteraction: true },
  'manage-event': {
    actions: {
      // Organiser updates are sent to attendees.
      update: 'outward',
      decline: 'outward',
      cancel: 'outward',
      // Graph sends cancellations when an organiser deletes a meeting.
      delete: 'outward',
    },
    // Previews show the subject and organiser's name of someone else's event.
    untrustedContent: true,
  },

  // Email
  'search-emails': { default: 'read', untrustedContent: true },
  'read-email': { default: 'read', untrustedContent: true },
  // checkRecipients echoes recipients' out-of-office messages.
  'send-email': {
    default: 'outward',
    requiresUserInteraction: true,
    untrustedContent: true,
  },
  draft: {
    actions: {
      create: 'reversible',
      update: 'reversible',
      send: 'outward',
      delete: 'destructive',
      // reply/reply-all/forward only create a draft; nothing is sent.
      reply: 'reversible',
      'reply-all': 'reversible',
      forward: 'reversible',
    },
    // Reply and forward drafts quote the original message.
    untrustedContent: true,
  },
  'update-email': {
    actions: {
      'mark-read': 'reversible',
      'mark-unread': 'reversible',
      flag: 'reversible',
      unflag: 'reversible',
      complete: 'reversible',
    },
    idempotent: true,
  },
  attachments: {
    // download writes a new local file (never overwrites).
    actions: { list: 'read', view: 'read', download: 'reversible' },
    defaultAction: 'list',
    untrustedContent: true,
  },
  // Writes local files, and with overwrite: true can replace an existing one.
  export: { default: 'destructive', untrustedContent: true },
  // Echoes recipients' out-of-office messages.
  'get-mail-tips': { default: 'read', untrustedContent: true },

  // Folders
  folders: {
    actions: {
      list: 'read',
      create: 'reversible',
      // Moves emails between folders.
      move: 'reversible',
      stats: 'read',
      delete: 'destructive',
    },
    defaultAction: 'list',
  },

  // Rules: create/update/reorder change what happens to future mail,
  // including forwarding it to other people.
  'manage-rules': {
    actions: {
      list: 'read',
      create: 'persistent',
      update: 'persistent',
      reorder: 'persistent',
      delete: 'destructive',
    },
    defaultAction: 'list',
  },

  // Contacts
  'manage-contact': {
    actions: {
      list: 'read',
      'list-folders': 'read',
      search: 'read',
      get: 'read',
      create: 'reversible',
      update: 'reversible',
      delete: 'destructive',
    },
    defaultAction: 'list',
    // Notes, job titles and names can come from a contact card someone sent.
    untrustedContent: true,
  },
  'search-people': { default: 'read', untrustedContent: true },

  // Categories
  'manage-category': {
    actions: {
      list: 'read',
      create: 'reversible',
      update: 'reversible',
      set: 'reversible',
      delete: 'destructive',
    },
    defaultAction: 'list',
  },
  'apply-category': {
    actions: { set: 'reversible', add: 'reversible', remove: 'reversible' },
    defaultAction: 'set',
    idempotent: true,
  },
  'manage-focused-inbox': {
    actions: { list: 'read', set: 'reversible', delete: 'destructive' },
    defaultAction: 'list',
  },

  // Settings: auto-replies answer external senders until switched off.
  'mailbox-settings': {
    actions: {
      get: 'read',
      'set-auto-replies': 'persistent',
      'set-working-hours': 'reversible',
    },
    defaultAction: 'get',
    idempotent: true,
  },

  // Advanced
  'access-shared-mailbox': { default: 'read', untrustedContent: true },
  'find-meeting-rooms': { default: 'read' },
};

/**
 * Which calls genuinely honour `dryRun: true` (#274): `true` for a
 * single-purpose tool, or the list of actions that return a preview and
 * change nothing. The dispatcher refuses `dryRun: true` on every other call
 * (including read actions) before the handler runs, so a "preview" can never
 * really send, delete or change anything, and the plugin hook lets only these
 * previews run without asking. A test checks this map against
 * every tool whose schema has a `dryRun` property.
 */
const DRY_RUN_ACTIONS = {
  'create-event': true,
  'manage-event': ['update', 'decline', 'cancel', 'delete'],
  'send-email': true,
  draft: ['create'],
  folders: ['delete'],
  'manage-rules': ['create', 'update'],
  'manage-contact': ['delete'],
  'mailbox-settings': ['set-auto-replies'],
};

/** Classes that make a tool destructive and need a human's confirmation. */
const HIGH_RISK = new Set(['outward', 'destructive', 'persistent']);
/** Classes whose effects reach people outside the mailbox. */
const REACHES_OTHERS = new Set(['outward', 'persistent']);

/**
 * Every class a tool can take, across all its actions.
 * @param {object} entry - TOOL_RISK entry
 * @returns {string[]}
 */
function classesOf(entry) {
  return entry.actions ? Object.values(entry.actions) : [entry.default];
}

/**
 * Risk class for a tool call.
 * @param {string} toolName
 * @param {string|null} [action] - the call's `action` argument, for action
 *   tools; when left out or null (handlers treat both alike), the tool's
 *   defaultAction (if any) is classified
 * @returns {string|undefined} the class, or undefined if unclassified
 */
function classify(toolName, action) {
  const entry = TOOL_RISK[toolName];
  if (!entry) return undefined;
  if (!entry.actions) return entry.default;
  const effective = effectiveAction(toolName, action);
  return Object.hasOwn(entry.actions, effective)
    ? entry.actions[effective]
    : undefined;
}

/**
 * The action a call runs: its `action` argument, or the tool's defaultAction
 * when that is left out or null (handlers treat both alike).
 * @param {string} toolName
 * @param {string|null} [action]
 * @returns {string|undefined}
 */
function effectiveAction(toolName, action) {
  return action ?? TOOL_RISK[toolName]?.defaultAction;
}

/**
 * Whether a call honours `dryRun: true` (see DRY_RUN_ACTIONS). Resolves a
 * missing or null action to the tool's defaultAction, like classify().
 * @param {string} toolName
 * @param {string|null} [action]
 * @returns {boolean}
 */
function supportsDryRun(toolName, action) {
  const supported = DRY_RUN_ACTIONS[toolName];
  if (supported === true) return true;
  if (!Array.isArray(supported)) return false;
  return supported.includes(effectiveAction(toolName, action));
}

/**
 * MCP annotations for a tool, derived from its risk classes (#277). All four
 * hints are always set explicitly.
 * @param {string} toolName
 * @param {string} title - display title
 * @returns {{title: string, readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean}}
 */
function riskAnnotations(toolName, title) {
  const entry = TOOL_RISK[toolName];
  if (!entry) {
    throw new Error(
      `Tool '${toolName}' has no risk class; add it to utils/risk-classes.js`
    );
  }
  const classes = classesOf(entry);
  const readOnly = classes.every((c) => c === 'read');
  return {
    title,
    readOnlyHint: readOnly,
    destructiveHint: classes.some((c) => HIGH_RISK.has(c)),
    idempotentHint: readOnly || entry.idempotent === true,
    openWorldHint:
      entry.untrustedContent === true ||
      classes.some((c) => REACHES_OTHERS.has(c)),
  };
}

/**
 * Top-level tool metadata: the spec's `title` plus derived annotations.
 * Spread into a tool definition: `{ name, ...toolMetadata(name, title), ... }`.
 * @param {string} toolName
 * @param {string} title
 * @returns {{title: string, annotations: object}}
 */
function toolMetadata(toolName, title) {
  return { title, annotations: riskAnnotations(toolName, title) };
}

/**
 * Tool-level `_meta` for tools/list, derived from the map (#271). Currently
 * only Claude's `anthropic/requiresUserInteraction`; other clients ignore it.
 * @param {string} toolName
 * @returns {object|undefined} the `_meta` object, or undefined for none
 */
function riskMeta(toolName) {
  const entry = TOOL_RISK[toolName];
  if (!entry || entry.requiresUserInteraction !== true) return undefined;
  return { 'anthropic/requiresUserInteraction': true };
}

module.exports = {
  DRY_RUN_ACTIONS,
  RISK_CLASSES,
  TOOL_RISK,
  classify,
  riskAnnotations,
  riskMeta,
  supportsDryRun,
  toolMetadata,
};
