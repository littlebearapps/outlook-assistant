/**
 * Categories module for Outlook Assistant server
 *
 * Manages Outlook master categories and Focused Inbox overrides.
 */
const {
  callGraphAPI,
  callGraphAPIBatch,
  MAX_BATCH_REQUESTS,
} = require('../utils/graph-api');
const { readFullList } = require('../utils/graph-lists');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { buildWriteMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const { toolMetadata } = require('../utils/risk-classes');
const { toolError, nextStepText } = require('../utils/tool-error');
const { stripODataKeys } = require('../utils/odata-helpers');
const {
  codeSpan,
  inlineText,
  itemText,
  tableCell,
} = require('../utils/response-formatter');
const {
  failureDetails,
  shortLabel,
  failureReason,
  uncertainWriteStep,
  batchNextSteps,
  itemLabel,
  failedItem,
  failureLines,
  batchFailureError,
  graphFailureError,
  missingIdError,
  acceptedUnconfirmed,
  isStaleWrite,
  nothingWritten,
  isGraphFailure,
  ownError,
  FRESH_MESSAGE_ID_NEXT_STEP,
} = require('../utils/graph-failure');

/** A 400 or 404 on a category: it was renamed or deleted (#408). */
const CATEGORY_NEXT_STEP =
  'Use manage-category with action=list to see current categories, then retry.';
const CATEGORY_STEPS = { 400: CATEGORY_NEXT_STEP, 404: CATEGORY_NEXT_STEP };
/** An update Graph accepted and then stored nothing of (#583). */
const NOT_APPLIED_NEXT_STEP =
  "Don't repeat the same update: tell the user the category kept the values above. They can change it in Outlook, or manage-category with action=create makes a new one.";
const UNCONFIRMED_NEXT_STEP =
  'Use manage-category with action=list to see what is stored before repeating the update.';
function categoryCheck(action) {
  return `The category may have been ${action}. Check the name and colour with \`manage-category action=list\` before trying again.`;
}
const CHECK_OVERRIDE =
  'The change may have been made. Check the address and classification with `manage-focused-inbox action=list` before trying again.';
const OVERRIDES_NEXT_STEP =
  'Use manage-focused-inbox with action=list to see the saved overrides, then pass the address of one as `emailAddress`.';
const MESSAGE_ID_STEPS = {
  400: FRESH_MESSAGE_ID_NEXT_STEP,
  404: FRESH_MESSAGE_ID_NEXT_STEP,
};

// Category color presets (Outlook uses these names)
const CATEGORY_COLORS = [
  'preset0',
  'preset1',
  'preset2',
  'preset3',
  'preset4',
  'preset5',
  'preset6',
  'preset7',
  'preset8',
  'preset9',
  'preset10',
  'preset11',
  'preset12',
  'preset13',
  'preset14',
  'preset15',
  'preset16',
  'preset17',
  'preset18',
  'preset19',
  'preset20',
  'preset21',
  'preset22',
  'preset23',
  'preset24',
];

// Map preset numbers to human-readable colors
const COLOR_NAMES = {
  preset0: 'Red',
  preset1: 'Orange',
  preset2: 'Brown',
  preset3: 'Yellow',
  preset4: 'Green',
  preset5: 'Teal',
  preset6: 'Olive',
  preset7: 'Blue',
  preset8: 'Purple',
  preset9: 'Cranberry',
  preset10: 'Steel',
  preset11: 'DarkSteel',
  preset12: 'Gray',
  preset13: 'DarkGray',
  preset14: 'Black',
  preset15: 'DarkRed',
  preset16: 'DarkOrange',
  preset17: 'DarkBrown',
  preset18: 'DarkYellow',
  preset19: 'DarkGreen',
  preset20: 'DarkTeal',
  preset21: 'DarkOlive',
  preset22: 'DarkBlue',
  preset23: 'DarkPurple',
  preset24: 'DarkCranberry',
};

/**
 * Format a category for display
 */
function formatCategory(category) {
  const colorName = COLOR_NAMES[category.color] || category.color;
  return {
    id: category.id,
    displayName: category.displayName,
    color: category.color,
    colorName: colorName,
  };
}

/**
 * List master categories handler
 */
async function handleListCategories(args) {
  const outputVerbosity = args.outputVerbosity || 'standard';

  try {
    const accessToken = await ensureAuthenticated();

    // Personal account, 31 Dec 2026 (#558): $top=2 returned all six
    // categories with no link. Larger lists were untested.
    const categories = await readFullList(
      accessToken,
      'me/outlook/masterCategories'
    );

    if (categories.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No categories found. Use manage-category with action=create to create your first category.',
          },
        ],
      };
    }

    // Format output based on verbosity
    const output = [];
    output.push(`# Master Categories (${categories.length})\n`);

    if (outputVerbosity === 'minimal') {
      output.push(
        categories.map((c) => `- ${itemText(c.displayName)}`).join('\n')
      );
    } else {
      output.push('| Category | Color | ID |');
      output.push('|----------|-------|-----|');
      categories.forEach((cat) => {
        const colorName = COLOR_NAMES[cat.color] || cat.color;
        // F-9: emit full IDs at standard verbosity. Truncated IDs were
        // unusable downstream (the ellipsis became part of the copy).
        output.push(
          `| ${tableCell(cat.displayName)} | ${colorName} | ${cat.id} |`
        );
      });
    }

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        count: categories.length,
        categories: categories.map(formatCategory),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error listing categories', {
      refused: 'category listing',
    });
  }
}

/**
 * Create category handler
 */
async function handleCreateCategory(args) {
  const { displayName, color } = args;

  if (!displayName) {
    return toolError('Category name (displayName) is required.', {
      nextStep: 'Pass the new category name as `displayName`.',
    });
  }

  // Validate color if provided
  if (color && !CATEGORY_COLORS.includes(color)) {
    return toolError(
      `Invalid color. Valid options: ${CATEGORY_COLORS.join(', ')}\n\nColor names: ${Object.entries(
        COLOR_NAMES
      )
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')}`
    );
  }

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    const categoryData = {
      displayName: displayName,
      color: color || 'preset0', // Default to red
    };

    uncertainNextStep = categoryCheck('created');
    const response = await callGraphAPI(
      accessToken,
      'POST',
      'me/outlook/masterCategories',
      categoryData
    );

    const missing = missingIdError(response, 'a category', uncertainNextStep);
    if (missing) return missing;

    const colorName = COLOR_NAMES[response.color] || response.color;

    return {
      content: [
        {
          type: 'text',
          text: `Category created!\n\n**Name**: ${response.displayName}\n**Color**: ${colorName} (${response.color})\n**ID**: ${response.id}`,
        },
      ],
      _meta: {
        category: formatCategory(response),
      },
    };
  } catch (error) {
    if (
      (!isGraphFailure(error) || nothingWritten(error)) &&
      (failureDetails(error).status === 409 ||
        String(error?.message).includes('already exists'))
    ) {
      return toolError(`A category named "${displayName}" already exists.`, {
        nextStep: CATEGORY_NEXT_STEP,
      });
    }

    return graphFailureError(error, 'Error creating category', {
      uncertainNextStep,
      refused: 'category creation',
    });
  }
}

/**
 * Update category handler
 */
async function handleUpdateCategory(args) {
  // F-34: accept `categoryId` as a deprecated alias for `id`.
  const id = args.id || args.categoryId;
  const { displayName, color } = args;

  if (!id) {
    return toolError('Category ID is required.', {
      nextStep: CATEGORY_NEXT_STEP,
    });
  }

  if (!displayName && !color) {
    return toolError('At least one of displayName or color must be provided.', {
      nextStep: 'Pass the new `displayName`, a `color` preset or both.',
    });
  }

  // Validate color if provided
  if (color && !CATEGORY_COLORS.includes(color)) {
    return toolError(
      `Invalid color. Valid options: ${CATEGORY_COLORS.join(', ')}`
    );
  }

  let accepted = false;
  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    const updateData = {};
    if (displayName) updateData.displayName = displayName;
    if (color) updateData.color = color;

    uncertainNextStep = categoryCheck('changed');
    await callGraphAPI(
      accessToken,
      'PATCH',
      `me/outlook/masterCategories/${idSegment(id)}`,
      updateData
    );

    accepted = true;
    // F-35: Graph silently drops master-category color updates on
    // some account types. Re-fetch the category and diff requested
    // values against what Graph actually stored, so the caller
    // doesn't get a misleading "Category updated!" when nothing
    // changed.
    const fresh = await callGraphAPI(
      accessToken,
      'GET',
      `me/outlook/masterCategories/${idSegment(id)}`
    );
    // Without what was asked for in it, the answer confirms nothing.
    if ((color && !fresh?.color) || (displayName && !fresh?.displayName)) {
      throw new Error('the read-back left out a requested value');
    }

    const warnings = [];
    if (color && fresh.color !== color) {
      warnings.push(
        `Requested color \`${color}\` but Graph stored \`${fresh.color}\` (master-category colors may be immutable on this account type).`
      );
    }
    // Outer spaces Outlook trims off the requested name don't count.
    const nameStored =
      fresh.displayName === displayName ||
      fresh.displayName === displayName?.trim();
    if (displayName && !nameStored) {
      warnings.push(
        `Requested name \`${displayName}\` but Graph stored \`${fresh.displayName}\`.`
      );
    }

    const requested = [];
    if (color) requested.push(fresh.color === color);
    if (displayName) requested.push(nameStored);
    const applied = requested.some(Boolean);

    const { color: storedColor, displayName: storedName } = fresh;
    const lines = [
      storedName && `**Name**: ${storedName}`,
      storedColor &&
        `**Color**: ${COLOR_NAMES[storedColor] || storedColor} (${storedColor})`,
      `**ID**: ${fresh.id || id}`,
    ].filter(Boolean);
    let text = `${applied ? 'Category updated!' : 'Category update was not applied.'}\n\n${lines.join('\n')}`;
    if (warnings.length > 0) {
      text += `\n\n**⚠ Warning**:\n${warnings.map((w) => `- ${w}`).join('\n')}`;
    }

    return {
      ...(applied
        ? { content: [{ type: 'text', text }] }
        : toolError(text, { nextStep: NOT_APPLIED_NEXT_STEP })),
      _meta: { category: formatCategory(fresh) },
    };
  } catch (error) {
    if (accepted) {
      // Only reading or formatting the accepted change failed (#583, #570).
      return acceptedUnconfirmed(error, 'Category update', {
        details: `**ID**: ${id}`,
        nextStep: UNCONFIRMED_NEXT_STEP,
        meta: { categoryId: id },
      });
    }

    return graphFailureError(error, 'Error updating category', {
      safeToRepeat: true,
      uncertainNextStep,
      refused: 'category update',
      byStatus: CATEGORY_STEPS,
    });
  }
}

/**
 * Delete category handler
 */
async function handleDeleteCategory(args) {
  // F-34: accept `categoryId` as a deprecated alias for `id`.
  const id = args.id || args.categoryId;

  if (!id) {
    return toolError('Category ID is required.', {
      nextStep: CATEGORY_NEXT_STEP,
    });
  }

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    uncertainNextStep = categoryCheck('deleted');
    await callGraphAPI(
      accessToken,
      'DELETE',
      `me/outlook/masterCategories/${idSegment(id)}`
    );

    return {
      content: [
        {
          type: 'text',
          text: `Category deleted successfully.`,
        },
      ],
    };
  } catch (error) {
    // By the Graph status, never by text in the message (#341, #408).
    if (failureDetails(error).status === 404 && nothingWritten(error)) {
      return toolError('Category not found.', {
        nextStep: CATEGORY_NEXT_STEP,
      });
    }

    return graphFailureError(error, 'Error deleting category', {
      uncertainNextStep,
      refused: 'category deletion',
    });
  }
}

/**
 * Which applied names aren't master categories (#376). Outlook still stores
 * them on the message but shows them without a colour. If the mailbox's
 * master list can't be read in full, nothing is reported.
 * @param {string} accessToken
 * @param {string} prefix - `me` or `users/{mailbox}`
 * @param {string[]} names - Category names that were applied
 * @returns {Promise<string[]>}
 */
async function findNonMasterCategories(accessToken, prefix, names) {
  if (names.length === 0) return [];
  let master;
  try {
    master = await readFullList(
      accessToken,
      `${prefix}/outlook/masterCategories`,
      { requireValue: true }
    );
  } catch {
    return [];
  }
  if (!Array.isArray(master)) return [];
  const known = new Set(
    master.map((c) => String(c.displayName || '').toLowerCase())
  );
  return [...new Set(names)].filter((n) => !known.has(n.toLowerCase()));
}

/**
 * The categories each message should end up with. `add` and `remove` build on
 * what the message has now, so one that can't be read gets an error instead:
 * writing without knowing would drop the categories already there. They also
 * carry the version read (`etag`), and whether the message is already right.
 * @returns {Promise<Array<{id: string, categories?: string[], etag?: string, alreadyRight?: boolean, error?: Error}>>}
 */
async function wantedCategories(accessToken, prefix, ids, categories, action) {
  if (action !== 'add' && action !== 'remove') {
    return ids.map((id) => ({ id, categories }));
  }
  const reads = await callGraphAPIBatch(
    accessToken,
    ids.map((id) => ({
      method: 'GET',
      path: `${prefix}/messages/${idSegment(id)}`,
      queryParams: { $select: 'categories' },
    }))
  );
  return reads.map(({ value, error }, index) => {
    const id = ids[index];
    if (error) return { id, error };
    const current = value?.categories;
    if (!Array.isArray(current)) {
      return {
        id,
        error: ownError(
          "its current categories couldn't be read, so nothing was changed",
          { nextStep: 'Retry the messages listed.' }
        ),
      };
    }
    const adding = action === 'add';
    const wanted = adding
      ? [...new Set([...current, ...categories])]
      : current.filter((c) => !categories.includes(c));
    return {
      id,
      categories: wanted,
      etag: value['@odata.etag'],
      alreadyRight: categories.every((c) => current.includes(c) === adding),
    };
  });
}

/**
 * Write each message's categories, if it is still the version that was read.
 * A failure is put on its message.
 */
async function patchCategories(accessToken, prefix, messages) {
  const writes = await callGraphAPIBatch(
    accessToken,
    messages.map(({ id, categories, etag }) => ({
      method: 'PATCH',
      path: `${prefix}/messages/${idSegment(id)}`,
      body: { categories },
      ...(etag && { headers: { 'If-Match': etag } }),
    }))
  );
  writes.forEach(({ error, unconfirmed }, index) => {
    if (error) Object.assign(messages[index], { error, unconfirmed });
  });
}

/** Graph answered 412: the message isn't the version that was read. */
const isConflict = ({ error, categories }) =>
  categories && failureDetails(error).status === 412;

/**
 * Why a message whose write conflicted wasn't updated the second time either,
 * and whether it may have been all the same.
 * @returns {{error: Error, unconfirmed?: boolean}}
 */
function secondFailure(first, second, mailbox) {
  const { error, unconfirmed } = second;
  if (second.categories && isStaleWrite(error) && !first.unconfirmed) {
    return {
      error: ownError(
        'it was changed somewhere else at the same moment, so nothing was changed here',
        {
          nextStep:
            'Repeat the call for the messages listed if the change is still wanted.',
        }
      ),
    };
  }
  // Only add/remove can see the change is still needed. Another 412
  // means the message changed again after that read (#570).
  const stillNeeded = second.alreadyRight === false;
  if (isConflict(second) || (first.unconfirmed && !stillNeeded)) {
    const label = shortLabel(error);
    return {
      error: ownError(
        `${label ? `${label}: ` : ''}the change may or may not have been made on the first attempt`,
        {
          nextStep: uncertainWriteStep(
            error,
            'Check whether the change was made before repeating the call.',
            mailbox
          ),
        }
      ),
      unconfirmed: true,
    };
  }
  return { error, unconfirmed };
}

/**
 * Write categories to at most one batch of messages. A message that changed
 * between its read and its write is read and written once more: only its
 * categories matter here, and it may just have been marked as read. The
 * change can also be this call's own, when the first attempt took effect but
 * was answered with a 5xx and sent again; then the second read shows it done.
 */
async function writeCategoryBatch(
  accessToken,
  prefix,
  mailbox,
  ids,
  ...change
) {
  const messages = await wantedCategories(accessToken, prefix, ids, ...change);
  await patchCategories(
    accessToken,
    prefix,
    messages.filter(({ error }) => !error)
  );

  const conflicts = messages.filter(isConflict);
  if (conflicts.length === 0) return messages;
  const again = await wantedCategories(
    accessToken,
    prefix,
    conflicts.map(({ id }) => id),
    ...change
  );
  await patchCategories(
    accessToken,
    prefix,
    again.filter(({ error, alreadyRight }) => !error && !alreadyRight)
  );
  const settled = new Map(
    conflicts.map((first, index) => {
      const second = again[index];
      return [
        first,
        second.error
          ? { ...second, ...secondFailure(first, second, mailbox) }
          : second,
      ];
    })
  );
  return messages.map((message) => settled.get(message) || message);
}

/**
 * Write categories to every message (#245), a batch of messages at a time, so
 * that little time passes between reading a message and writing it.
 * @returns {Promise<Array<{id: string, categories?: string[], error?: Error}>>}
 *   One per ID, in order; with an `error`, the message wasn't updated or may
 *   not have been
 */
async function writeCategories(
  accessToken,
  prefix,
  mailbox,
  ids,
  categories,
  action
) {
  const outcomes = [];
  for (let start = 0; start < ids.length; start += MAX_BATCH_REQUESTS) {
    outcomes.push(
      ...(await writeCategoryBatch(
        accessToken,
        prefix,
        mailbox,
        ids.slice(start, start + MAX_BATCH_REQUESTS),
        categories,
        action
      ))
    );
  }
  return outcomes;
}

/**
 * Apply category to message(s) handler
 */
async function handleApplyCategory(args) {
  const { messageId, messageIds, categories, action } = args;
  const mailbox = namedMailbox(args);

  // Support single ID or array
  const ids = messageIds || (messageId ? [messageId] : []);

  if (ids.length === 0) {
    return toolError('Message ID (messageId) or IDs (messageIds) required.', {
      nextStep: FRESH_MESSAGE_ID_NEXT_STEP,
    });
  }

  const applyAction = action || 'set'; // 'set', 'add', 'remove'

  if (!categories || !Array.isArray(categories)) {
    return toolError(
      'Categories array is required. Provide category display names.'
    );
  }

  // Empty array is only valid for action=set (clears all categories)
  if (categories.length === 0 && applyAction !== 'set') {
    return toolError('Categories array cannot be empty for add/remove.', {
      nextStep:
        'Pass the category names in `categories`. To clear all categories, use action=set with an empty array.',
    });
  }

  try {
    // Inside the try so an invalid mailbox returns the handler's normal
    // error object instead of a rejected promise.
    const prefix = buildWriteMailboxPrefix(mailbox);
    const accessToken = await ensureAuthenticated();

    const results = [];
    const errors = [];
    const failures = [];

    const outcomes = await writeCategories(
      accessToken,
      prefix,
      mailbox,
      ids,
      categories,
      applyAction
    );
    // One outcome per ID, in the order given.
    const changed = [];
    outcomes.forEach((outcome, index) => {
      const { id, categories: written, error, unconfirmed } = outcome;
      const position = index + 1;
      if (!error) {
        results.push({ id, success: true, categories: written });
        const label = itemLabel('Message', position, id);
        changed.push(`- ${label}: [${inlineText(written.join(', '))}]`);
        return;
      }
      // Status and code only, never the Graph body (#408).
      errors.push({
        id,
        error: failureReason(error),
        ...(unconfirmed && { unconfirmed }),
      });
      failures.push({
        ...failedItem('Message', position, id, error, unconfirmed),
        // Only a PATCH has the categories it tried to set (#564).
        write: Boolean(written),
      });
    });

    // Every message failed: an error with the failures' next step (#420).
    // A failed read and an uncertain write can have the same status (#570).
    const failureOptions = (index) => ({
      refused: 'category update',
      sharedMailbox: mailbox,
      write: failures[index].write,
      byStatus: MESSAGE_ID_STEPS,
      safeToRepeat: true,
      uncertainNextStep: errors[index].unconfirmed
        ? 'The categories may have been changed. Check those messages in Outlook before trying again.'
        : undefined,
    });
    if (results.length === 0 && failures.length > 0) {
      const verb = applyAction === 'remove' ? 'remove' : 'apply';
      const where = applyAction === 'remove' ? 'from' : 'to';
      const object =
        ids.length === 1 ? 'the message' : `any of the ${ids.length} messages`;
      return {
        ...batchFailureError(
          `Couldn't ${verb} categories ${where} ${object}`,
          failures,
          failureOptions
        ),
        _meta: {
          successful: 0,
          failed: errors.length,
          action: applyAction,
          results,
          errors,
        },
      };
    }

    const notInMasterList =
      results.length > 0 && applyAction !== 'remove'
        ? await findNonMasterCategories(accessToken, prefix, categories)
        : [];

    const output = [];

    if (results.length > 0) {
      output.push(
        `Categories ${applyAction === 'remove' ? 'removed from' : 'applied to'} ${results.length} message(s)\n`
      );

      if (ids.length <= 5) output.push(...changed);
    }

    if (notInMasterList.length > 0) {
      const names = notInMasterList.map((n) => `"${inlineText(n)}"`).join(', ');
      const one = notInMasterList.length === 1;
      const verb = one ? "isn't" : "aren't";
      const it = one ? 'it' : 'them';
      // manage-category edits only the signed-in user's list, so the create
      // advice would be wrong for a shared mailbox (#376 review).
      const list = mailbox
        ? `the master category list of ${mailbox}`
        : 'the master category list';
      const advice = mailbox
        ? ''
        : ` To give ${it} a colour, create ${it} with \`manage-category\` action=create.`;
      output.push(
        `\n**Note**: ${names} ${verb} in ${list}, so Outlook shows ${it} without a colour.${advice}`
      );
    }

    if (errors.length > 0) {
      output.push(`\n${errors.length} error(s):`);
      output.push(...failureLines(failures));
      const step = nextStepText(
        batchNextSteps(
          failures.map((f) => f.error),
          failureOptions
        )
      );
      if (step) output.push(`\n${step}`);
    }

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        successful: results.length,
        failed: errors.length,
        action: applyAction,
        results,
        errors,
        ...(notInMasterList.length > 0 && { notInMasterList }),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error applying categories', {
      refused: 'category update',
      sharedMailbox: mailbox,
      byStatus: MESSAGE_ID_STEPS,
    });
  }
}

/** The sender an override is for: the name saved with it, and the address. */
const overrideSender = ({ name, address }) =>
  `**${inlineText(name) || inlineText(address)}** ${inlineText(`<${address}>`)}`;

/**
 * Get Focused Inbox overrides handler
 */
async function handleGetFocusedInboxOverrides(args) {
  const outputVerbosity = args.outputVerbosity || 'standard';

  try {
    const accessToken = await ensureAuthenticated();

    // The personal account had no overrides on 31 Dec 2026 (#558), so
    // we couldn't tell whether Graph splits a longer list.
    const overrides = await readFullList(
      accessToken,
      'me/inferenceClassification/overrides'
    );

    if (overrides.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No Focused Inbox overrides configured.\n\nUse manage-focused-inbox with action=set to choose Focused or Other for specific senders.',
          },
        ],
      };
    }

    const output = [];
    output.push(`# Focused Inbox Overrides (${overrides.length})\n`);

    // Group by classification
    const focused = overrides.filter((o) => o.classifyAs === 'focused');
    const other = overrides.filter((o) => o.classifyAs === 'other');

    if (focused.length > 0) {
      output.push('## Focused');
      focused.forEach((o) => {
        const addr = o.senderEmailAddress;
        if (outputVerbosity === 'minimal') {
          output.push(`- ${itemText(addr.address)}`);
        } else {
          output.push(`- ${overrideSender(addr)}`);
          if (outputVerbosity === 'full') {
            output.push(`  - ID: ${o.id}`);
          }
        }
      });
      output.push('');
    }

    if (other.length > 0) {
      output.push('## Other');
      other.forEach((o) => {
        const addr = o.senderEmailAddress;
        if (outputVerbosity === 'minimal') {
          output.push(`- ${itemText(addr.address)}`);
        } else {
          output.push(`- ${overrideSender(addr)}`);
          if (outputVerbosity === 'full') {
            output.push(`  - ID: ${o.id}`);
          }
        }
      });
    }

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        count: overrides.length,
        focused: focused.length,
        other: other.length,
        overrides: stripODataKeys(overrides),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error getting Focused Inbox overrides', {
      refused: 'Focused Inbox read',
    });
  }
}

/** Where a classification sends mail, as the replies name it. */
function destinationName(classification) {
  return classification === 'other' ? 'Other' : 'Focused inbox';
}

/**
 * A note naming the overrides still saved for an address, or '' for none.
 * An old override may have been saved with spaces around its address, so one
 * sender can have two.
 * @param {object[]} others
 */
function otherOverridesNote(others) {
  if (others.length === 0) return '';
  const saved = others.map(
    (o) =>
      `**${destinationName(o.classifyAs)}**${hasOuterSpaces(o) ? ' (saved with extra spaces)' : ''}`
  );
  return `Another override for this address is still there: ${saved.join(', ')}.`;
}

/** Whether an override's address was saved with spaces around it. */
function hasOuterSpaces({ senderEmailAddress: { address } }) {
  return address !== address.trim();
}

/**
 * Set Focused Inbox override handler
 */
async function handleSetFocusedInboxOverride(args) {
  const { name, classifyAs } = args;
  const rawEmailAddress = args.emailAddress;
  const emailAddress =
    typeof rawEmailAddress === 'string'
      ? rawEmailAddress.trim()
      : rawEmailAddress;
  // Note: args.action is used by the consolidated dispatcher and also checked here for 'delete'
  const overrideAction = args.action;

  if (typeof emailAddress !== 'string' || !emailAddress) {
    return toolError('Email address is required.', {
      nextStep: "Pass the sender's address as `emailAddress`, then retry.",
    });
  }

  const classification = classifyAs || 'focused';
  if (!['focused', 'other'].includes(classification)) {
    return toolError("classifyAs must be 'focused' or 'other'.");
  }

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    // Check if override already exists
    const overrides = await readFullList(
      accessToken,
      'me/inferenceClassification/overrides',
      { requireValue: true }
    );

    // Every override for this address, with or without spaces around it.
    const saved = overrides.filter(
      (o) =>
        typeof o.senderEmailAddress?.address === 'string' &&
        o.senderEmailAddress.address.trim().toLowerCase() ===
          emailAddress.toLowerCase()
    );
    const savedAs = (value) =>
      saved.find(
        (o) =>
          o.senderEmailAddress.address.toLowerCase() === value.toLowerCase()
      );
    // Set only ever writes the clean address. Delete can also remove an old
    // override saved with spaces: the one typed, else the clean one, else
    // the only one there is (#583).
    const clean = savedAs(emailAddress);
    const chosen =
      overrideAction === 'delete' ? savedAs(rawEmailAddress) || clean : clean;
    const existing =
      chosen || (overrideAction === 'delete' ? saved[0] : undefined);
    const others = otherOverridesNote(saved.filter((o) => o !== existing));

    // Handle delete action
    if (overrideAction === 'delete') {
      if (!existing) {
        return toolError(`No override found for ${emailAddress}.`, {
          nextStep: OVERRIDES_NEXT_STEP,
        });
      }
      if (!chosen && saved.length > 1) {
        // Quoted, because a code span alone would lose the spaces.
        const lines = saved.map(
          (o) =>
            `- ${codeSpan(JSON.stringify(o.senderEmailAddress.address))} (${destinationName(o.classifyAs)})`
        );
        return toolError(
          `${saved.length} overrides for ${emailAddress} differ only in the spaces around the address, so none was removed:\n${lines.join('\n')}`,
          {
            nextStep:
              'Ask the user which one to remove, then pass its address as `emailAddress` exactly as it is between the quotes, spaces included.',
          }
        );
      }

      uncertainNextStep = CHECK_OVERRIDE;
      await callGraphAPI(
        accessToken,
        'DELETE',
        `me/inferenceClassification/overrides/${idSegment(existing.id)}`
      );

      return {
        content: [
          {
            type: 'text',
            text: `Removed override for ${emailAddress}${hasOuterSpaces(existing) ? ' (saved with extra spaces)' : ''}. ${
              others
                ? `${others} Repeat the call to remove it too.`
                : 'Emails will now follow normal Focused Inbox rules.'
            }`,
          },
        ],
      };
    }

    // Create or update override. An update sends a name only when the caller
    // gave one: Graph then keeps the stored name (#487).
    const senderName = name || (existing ? undefined : emailAddress);
    const overrideData = {
      classifyAs: classification,
      senderEmailAddress: {
        address: emailAddress,
        ...(senderName && { name: senderName }),
      },
    };

    uncertainNextStep = CHECK_OVERRIDE;
    let response;
    if (existing) {
      // Update existing
      response = await callGraphAPI(
        accessToken,
        'PATCH',
        `me/inferenceClassification/overrides/${idSegment(existing.id)}`,
        overrideData
      );
    } else {
      // Create new
      response = await callGraphAPI(
        accessToken,
        'POST',
        'me/inferenceClassification/overrides',
        overrideData
      );
      const missing = missingIdError(
        response,
        'an override',
        'The override may have been created. Check the address and classification with `manage-focused-inbox action=list` before trying again.'
      );
      if (missing) return missing;
    }

    const sender = overrideSender({
      name:
        response.senderEmailAddress?.name ||
        name ||
        existing?.senderEmailAddress.name,
      address: emailAddress,
    });
    const actionWord = existing ? 'Updated' : 'Created';
    const destination = destinationName(response.classifyAs || classification);
    const requestedDestination = destinationName(classification);
    const notes = [
      destination !== requestedDestination &&
        `**⚠ Warning**: **${requestedDestination}** was asked for, but Microsoft Graph saved **${destination}**.`,
      '**Note**: on a personal account, the override can be saved without changing where new mail lands.',
      others && `**Note**: ${others}`,
    ].filter(Boolean);

    return {
      content: [
        {
          type: 'text',
          text: `${actionWord} override!\n\n${sender} was saved for **${destination}**.\n\n${notes.join('\n\n')}`,
        },
      ],
      _meta: {
        action: existing ? 'updated' : 'created',
        override: stripODataKeys(response),
      },
    };
  } catch (error) {
    const removing = overrideAction === 'delete';
    const operation = removing ? 'removing' : 'setting';
    return graphFailureError(
      error,
      `Error ${operation} Focused Inbox override`,
      {
        safeToRepeat: overrideAction === 'set',
        uncertainNextStep,
        refused: removing
          ? 'Focused Inbox override removal'
          : 'Focused Inbox update',
      }
    );
  }
}

// Consolidated tool definitions (7 → 3)
const categoriesTools = [
  {
    name: 'manage-category',
    description:
      "Manage the user's master category list (the colour-coded labels available across mail/calendar/contacts). action=`list` (default) returns categories with id/displayName/color. action=`create` adds a new category — `displayName` required, `color` optional (preset0-preset24, e.g. preset0=Red, preset7=Blue). action=`update` (alias `set` — deprecated) changes name/colour by `id`. action=`delete` removes a category — this does NOT untag messages already labelled with it; existing messages retain the orphaned label until manually cleaned. Use `apply-category` to tag/untag specific messages.",
    ...toolMetadata('manage-category', 'Master Categories'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'update', 'set', 'delete'],
          description:
            "Action to perform (default: list). 'set' is a deprecated alias for 'update'.",
        },
        // list params
        outputVerbosity: {
          type: 'string',
          enum: ['minimal', 'standard', 'full'],
          description: 'Output detail level (action=list, default: standard)',
        },
        // create/update params
        displayName: {
          type: 'string',
          description:
            'Category name (action=create required, action=update optional)',
        },
        color: {
          type: 'string',
          enum: CATEGORY_COLORS,
          description:
            'Color preset, e.g. preset0=Red, preset7=Blue (action=create/update)',
        },
        // update/delete params
        id: {
          type: 'string',
          description: 'Category ID (action=update/delete, required)',
        },
        categoryId: {
          type: 'string',
          description:
            'DEPRECATED: alias for `id`. Will be removed in a future release.',
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: async (args) => {
      const action = args.action || 'list';
      switch (action) {
        case 'create':
          return handleCreateCategory(args);
        case 'set': {
          // Deprecated alias: works, but say so (#306), also when Graph took
          // the update and stored nothing of it (only then has an error _meta).
          const result = await handleUpdateCategory(args);
          if ((!result.isError || result._meta) && result.content?.[0]?.text) {
            result.content[0].text +=
              '\n\nNote: action=`set` is a deprecated alias for `update`; use `update`.';
          }
          return result;
        }
        case 'update':
          return handleUpdateCategory(args);
        case 'delete':
          return handleDeleteCategory(args);
        case 'list':
          return handleListCategories(args);
        default:
          return toolError(
            `Unknown action '${action}'. Valid actions: list, create, update, delete.`
          );
      }
    },
  },
  {
    name: 'apply-category',
    description:
      "Tag or untag email messages with categories, by display name. action=`set` (default) replaces the message's category set with the supplied `categories` array. action=`add` appends categories to whatever's already on the message. action=`remove` removes only the named categories, leaving the rest. Accepts either `messageId` (single) or `messageIds` (batch: up to 20 messages per Graph `$batch` request). Any name is applied. If the full master list can be read, the result notes missing names, which Outlook shows without a colour. `manage-category` adds names to the signed-in account's master list only, not a shared mailbox's. Pass `sharedMailbox` (or alias `email`) to categorise messages in a shared/delegated mailbox (default: the signed-in account; requires Mail.ReadWrite.Shared + delegate access). Returns per-message confirmation.",
    ...toolMetadata('apply-category', 'Apply Categories'),
    inputSchema: {
      type: 'object',
      properties: {
        messageId: {
          type: 'string',
          description: 'Single message ID to categorise',
        },
        messageIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of message IDs to categorise (batch operation)',
        },
        categories: {
          type: 'array',
          items: { type: 'string' },
          description: 'Category display names to apply/remove (required)',
        },
        action: {
          type: 'string',
          enum: ['set', 'add', 'remove'],
          description:
            'set (replace all), add (append), remove (remove specific). Default: set',
        },
        sharedMailbox: {
          type: 'string',
          description:
            'Email address of the shared/delegated mailbox whose messages to categorise (default: the signed-in account). Requires delegate access + Mail.ReadWrite.Shared. Work/school only; needs the server opt-in setting OUTLOOK_SHARED_MAILBOX=true or send (otherwise, read mode included, the call is refused with setup guidance).',
        },
        email: {
          type: 'string',
          description: 'Alias for `sharedMailbox`.',
        },
      },
      additionalProperties: false,
      required: ['categories'],
    },
    handler: handleApplyCategory,
  },
  {
    name: 'manage-focused-inbox',
    description:
      'Manage Focused Inbox sender overrides — explicit rules that force messages from a given sender into Focused or Other regardless of the ML classifier. action=`list` (default) returns existing overrides with id/sender/classifyAs. action=`set` creates or updates an override for `emailAddress` (optional `name`), routing future mail to `focused` (default) or `other`; on a personal account it can be saved without changing where mail lands. action=`delete` removes the override for `emailAddress`. Spaces around the address are ignored. Note: this only works on accounts that have Focused Inbox enabled — personal Outlook.com accounts without it return an empty list.',
    ...toolMetadata('manage-focused-inbox', 'Focused Inbox'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'set', 'delete'],
          description: 'Action to perform (default: list)',
        },
        // list params
        outputVerbosity: {
          type: 'string',
          enum: ['minimal', 'standard', 'full'],
          description: 'Output detail level (action=list, default: standard)',
        },
        // set/delete params
        emailAddress: {
          type: 'string',
          description:
            'Required for set and delete. For set, give one plain email address without the name. For delete, give the saved address.',
        },
        name: {
          type: 'string',
          description:
            'Sender display name (action=set). Left out when updating an existing override, its stored name is kept.',
        },
        classifyAs: {
          type: 'string',
          enum: ['focused', 'other'],
          description:
            'Where to put emails from this sender (action=set, default: focused)',
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: async (args) => {
      const action = args.action || 'list';
      switch (action) {
        case 'set':
          return handleSetFocusedInboxOverride(args);
        case 'delete':
          return handleSetFocusedInboxOverride(args);
        case 'list':
          return handleGetFocusedInboxOverrides(args);
        default:
          return toolError(
            `Unknown action '${action}'. Valid actions: list, set, delete.`
          );
      }
    },
  },
];

module.exports = {
  categoriesTools,
  handleListCategories,
  handleCreateCategory,
  handleUpdateCategory,
  handleDeleteCategory,
  handleApplyCategory,
  handleGetFocusedInboxOverrides,
  handleSetFocusedInboxOverride,
  CATEGORY_COLORS,
  COLOR_NAMES,
};
