/**
 * Email export functionality
 *
 * Export emails to disk in MIME, Markdown, or JSON format.
 * Supports single and batch export with attachment handling.
 */
const crypto = require('crypto');
const path = require('path');
const { callGraphAPI, callGraphAPIRaw } = require('../utils/graph-api');
const { readMatches } = require('../utils/graph-lists');
const { pageSizePastLimit } = require('../utils/scan-limit');
const { idSegment } = require('../utils/graph-path');
const { currentCall, throwIfCancelled } = require('../utils/cancellation');
const { ensureAuthenticated } = require('../auth');
const {
  formatEmailContent,
  formatDate,
  formatNumber,
  formatEmailsAsCSV,
  codeSpan,
  jsonText,
  inlineText,
  oneLine,
  tableCell,
  VERBOSITY,
} = require('../utils/response-formatter');
const { getEmailFields } = require('../utils/field-presets');
const { resolveFolderPath } = require('./folder-utils');
const { buildMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const { escapeODataString } = require('../utils/odata-helpers');
const { buildFromFilter, receivedFirstClauses } = require('./search');
const {
  attachmentBytes,
  isFileAttachment,
  safeAttachmentFilename,
} = require('./attachments');
const { FORMAT_EXTENSIONS, formatRefusal } = require('./export-formats');
const { createStopRule, exportInOrder } = require('./export-in-order');
const { searchCopied, trimSearchTerms } = require('./copied-text');
const {
  writeClaimedFile,
  writeExplicitFile,
  writeInDir,
  confineOutputDir,
  confineSavePath,
  outputDirFor,
  makeClaimedDir,
  removeIfEmpty,
  fileExistsError,
  pathEntryExists,
  OutputPathError,
} = require('../utils/safe-write');
const { clipText } = require('../utils/clip-text');
const { toolError, nextStepText } = require('../utils/tool-error');
const {
  graphFailureError,
  failureReason,
  batchNextSteps,
  batchFailureError,
  FRESH_MESSAGE_ID_NEXT_STEP,
  folderIdOptions,
  ownError,
  usableId,
} = require('../utils/graph-failure');
const { looksLikeFolderId, folderShown } = require('../folder/resolve');
const { log, redact } = require('../utils/logger');
const { readReceivedWindow } = require('../utils/date-filter');
const { spanOf, olderMail } = require('../utils/older-mail');

// Export format constants
const EXPORT_FORMATS = {
  MIME: 'mime',
  EML: 'eml', // Alias for MIME
  MARKDOWN: 'markdown',
  JSON: 'json',
  CSV: 'csv',
};

/** A message and a conversation both list the names the writer claimed (#563). */
function savedAttachmentLines(saved) {
  const limit = 50;
  const lines = saved
    .slice(0, limit)
    .map(
      (att) =>
        `- ${codeSpan(path.basename(att.path))} (${formatNumber(att.size)} bytes)`
    );
  if (saved.length > limit) {
    lines.push(`- ... and ${saved.length - limit} more`);
  }
  return lines;
}

/**
 * Export single email handler
 * @param {object} args - Tool arguments
 * @param {string} args.id - Email ID (required)
 * @param {string} [args.format] - Export format (mime, eml, markdown, json)
 * @param {string} [args.savePath] - File path or directory to save to (optional)
 * @param {string} [args.outputDir] - Directory to save to (optional)
 * @param {boolean} [args.overwrite] - Replace an existing savePath file (default: false)
 * @param {boolean} [args.includeAttachments] - Include attachments (default: true)
 * @returns {object} - MCP response with export status
 */
async function handleExportEmail(args) {
  const emailId = args.id;
  const format = (args.format || EXPORT_FORMATS.MARKDOWN).toLowerCase();
  const includeAttachments = args.includeAttachments !== false;
  const overwrite = args.overwrite === true;
  // Message IDs are mailbox-scoped: route to /users/{mailbox} for a shared/
  // delegated mailbox, else /me.
  const prefix = buildMailboxPrefix(namedMailbox(args));

  // A format this target can't write is refused before anything else (#447).
  const refusal = formatRefusal('message', format);
  if (refusal) return refusal;

  if (!emailId) {
    return toolError('Email ID is required.', {
      nextStep: FRESH_MESSAGE_ID_NEXT_STEP,
    });
  }

  // Where to write, checked before anything is fetched. F-27: `outputDir`
  // is always a directory. `savePath` names a directory or the file to write
  // (confineSavePath). With no path, a private folder in the system temp
  // directory is used (#589). Writes go to the resolved path, never the raw
  // one.
  let explicitFile = null;
  let requestedFile = null; // savePath as given, for messages
  let explicitBase = null; // allowed directory it is in
  let targetDir;
  try {
    if (args.outputDir) {
      targetDir = confineOutputDir(args.outputDir);
    } else if (args.savePath) {
      const target = confineSavePath(args.savePath);
      if (target.dir) {
        targetDir = target.dir;
      } else {
        explicitFile = target.file;
        requestedFile = target.requested;
        explicitBase = target.base;
        // Refuse early, before fetching; writeExplicitFile checks again.
        if (!overwrite && pathEntryExists(explicitFile)) {
          throw fileExistsError(requestedFile);
        }
      }
    } else {
      targetDir = outputDirFor();
    }
  } catch (error) {
    return outputPathError(error);
  }

  try {
    const accessToken = await ensureAuthenticated();

    // Get email metadata first (for filename and markdown export)
    const selectFields = getEmailFields(
      format === EXPORT_FORMATS.CSV ? 'export-csv' : 'export'
    );
    const email = await callGraphAPI(
      accessToken,
      'GET',
      `${prefix}/messages/${idSegment(emailId)}`,
      null,
      { $select: selectFields }
    );

    if (!email) {
      return toolError(`Email with ID ${emailId} not found.`, {
        nextStep: FRESH_MESSAGE_ID_NEXT_STEP,
      });
    }

    // Generate filename based on email metadata. The time matters: a
    // date-only name collides across any same-day reply chain, and the old
    // behaviour was to overwrite silently.
    const timestamp = filenameTimestamp(email.receivedDateTime);
    const safeSubject = sanitizeFilename(email.subject || 'no-subject');
    const extension = FORMAT_EXTENSIONS[format];
    const defaultBase = `${timestamp}_${safeSubject}`;

    // Paths claimed while writing this message (main file + attachments).
    const claimedPaths = new Set();

    // Export based on format
    const content = await messageContent(
      accessToken,
      email,
      emailId,
      format,
      prefix
    );
    let attachmentsSaved = [];
    let attachmentOutcome = { skipped: [] };

    // Save main file. Auto-create the directory so callers don't have to
    // pre-mkdir. An explicit file is created exclusively and replaces an
    // existing file only with overwrite: true. A directory means we choose
    // the name, so the write is exclusive (`wx`): it never clobbers an
    // existing file and never follows a planted symlink.
    let finalPath;
    let replaced = false;
    if (explicitFile) {
      ({ path: finalPath, replaced } = writeExplicitFile(
        explicitFile,
        content,
        {
          overwrite,
          encoding: 'utf8',
          displayPath: requestedFile,
          base: explicitBase,
        }
      ));
    } else {
      finalPath = writeInDir(targetDir, (folder) =>
        writeClaimedFile(
          folder,
          defaultBase,
          extension,
          claimedPaths,
          content,
          'utf8'
        )
      );
    }

    // Handle attachments
    if (includeAttachments && email.hasAttachments) {
      attachmentOutcome = await saveAttachments(
        accessToken,
        emailId,
        path.dirname(finalPath),
        prefix,
        claimedPaths
      );
      attachmentsSaved = attachmentOutcome.saved;
    }

    // Build response
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    let resultText = `## Export Complete\n\n`;
    resultText += `| Property | Value |\n`;
    resultText += `|----------|-------|\n`;
    resultText += `| File | ${tableCell(codeSpan(finalPath))} |\n`;
    if (replaced) resultText += `| Replaced | yes (existing file) |\n`;
    resultText += `| Format | ${format.toUpperCase()} |\n`;
    resultText += `| Size | ${formatNumber(sizeBytes)} bytes |\n`;
    resultText += `| Subject | ${tableCell(inlineText(email.subject) || '(no subject)')} |\n`;
    resultText += `| From | ${tableCell(inlineText(email.from?.emailAddress?.name || email.from?.emailAddress?.address || 'Unknown'))} |\n`;
    resultText += `| Date | ${tableCell(formatDate(email.receivedDateTime))} |\n`;

    if (attachmentsSaved.length > 0) {
      resultText += `\n### Attachments (${attachmentsSaved.length})\n\n`;
      resultText += `Saved in ${codeSpan(path.dirname(finalPath))}\n\n`;
      resultText += `${savedAttachmentLines(attachmentsSaved).join('\n')}\n`;
    }
    resultText += attachmentProblemsText(attachmentOutcome);

    return {
      content: [
        {
          type: 'text',
          text: resultText,
        },
      ],
      _meta: {
        filePath: finalPath,
        replaced,
        format: format,
        sizeBytes,
        attachmentsSaved: attachmentsSaved.length,
        attachmentPaths: attachmentsSaved.map((att) => att.path),
        ...(attachmentOutcome.error && {
          attachmentsError: attachmentOutcome.error,
        }),
        ...(attachmentOutcome.skipped.length > 0 && {
          attachmentsSkipped: attachmentOutcome.skipped,
        }),
        emailId: emailId,
      },
    };
  } catch (error) {
    if (error instanceof OutputPathError) {
      return outputPathError(error);
    }
    // Graph (incl. MIME) failures by status and code; a file-write failure
    // by its errno code, without the local path (#408).
    return graphFailureError(error, 'Export failed', {
      sharedMailbox: namedMailbox(args),
      refused: 'export',
      byStatus: {
        400: FRESH_MESSAGE_ID_NEXT_STEP,
        404: FRESH_MESSAGE_ID_NEXT_STEP,
      },
    });
  }
}

/**
 * Tool error for a refused output path; rethrows anything else.
 * @param {Error} error
 * @returns {object} MCP error response
 */
function outputPathError(error) {
  if (!(error instanceof OutputPathError)) throw error;
  return toolError(error.message, { nextStep: error.nextStep });
}

/**
 * Batch export emails handler
 * @param {object} args - Tool arguments
 * @param {string[]} [args.emailIds] - Array of email IDs to export
 * @param {object} [args.searchQuery] - Search query to find emails
 * @param {string} [args.format] - Export format (mime, markdown, json)
 * @param {string} args.outputDir - Output directory (required)
 * @param {boolean} [args.includeAttachments] - Include attachments (default: false for batch)
 * @returns {object} - MCP response with batch export status
 */
async function handleBatchExportEmails(args) {
  // Drop blanks before counting repeats or choosing a search (#458, #559).
  const given = args.emailIds || [];
  const ids = given.filter((id) => id.trim());
  const blanks = given.length - ids.length;
  const emailIds = [...new Set(ids)];
  const repeated = ids.length - emailIds.length;
  const blankNote = blankIdNote(blanks);
  const idNotes =
    repeatedNote(repeated) + (blankNote ? `\n> ${blankNote}\n` : '');

  // Keep the original text of invalid dates for the refusal, even when
  // exporting by ID (#402). A whitespace-only date is absent (#559).
  const searchQuery = Object.fromEntries(
    Object.entries(args.searchQuery || {}).filter(
      ([, value]) => typeof value !== 'string' || value.trim()
    )
  );
  const alias = args.query?.trim();
  if (!searchQuery.subject && alias) searchQuery.subject = alias;
  const dates = readReceivedWindow(searchQuery, 'searchQuery.', {
    ignoreZoneError: emailIds.length > 0,
  });
  if (dates.error) return dates.error;
  const format = (args.format || EXPORT_FORMATS.MARKDOWN).toLowerCase();
  const includeAttachments = args.includeAttachments === true; // Default false for batch
  // Scope the whole batch (search + per-message fetch + attachments) to a
  // shared/delegated mailbox when supplied.
  const mailbox = namedMailbox(args);
  const prefix = buildMailboxPrefix(mailbox);

  // Refused before the directory is created: this target used to write any
  // other format as JSON into `.md` files (#447).
  const refusal = formatRefusal('messages', format);
  if (refusal) return refusal;

  if (!args.outputDir) {
    return toolError('Output directory is required.', {
      nextStep:
        'Pass an allowed folder as `outputDir`, for example `~/Downloads`.',
    });
  }

  if (emailIds.length === 0) {
    if (Object.keys(searchQuery).length === 0) {
      const reason = blanks
        ? 'All entries in `emailIds` were blank.'
        : 'Provide emailIds or searchQuery.';
      return toolError(`No emails to export. ${reason}`, {
        nextStep:
          'Pass `emailIds` with message IDs from search-emails or give a non-blank field in `searchQuery`. For the newest mail, use `folder` or `maxResults`.',
      });
    }

    // Clients can fill an unused search limit with 0 beside IDs (#559).
    const { maxResults } = searchQuery;
    if (
      maxResults !== undefined &&
      (!Number.isInteger(maxResults) || maxResults < 1)
    ) {
      return toolError(
        `\`searchQuery.maxResults\` must be a whole number of at least 1 (got ${maxResults}).`,
        {
          nextStep:
            'Pass a whole number from 1 to 100, or leave it out for the default.',
        }
      );
    }
    const { from, subject } = trimSearchTerms(searchQuery);
    Object.assign(searchQuery, dates.window, { from, subject });
    searchQuery.folder = searchQuery.folder?.trim();
  }

  // Resolve and check the directory; write only to the resolved path. It is
  // created just before the first file is written (#451).
  let outputDir;
  try {
    outputDir = confineOutputDir(args.outputDir);
  } catch (error) {
    return outputPathError(error);
  }

  try {
    const accessToken = await ensureAuthenticated();
    let idsToExport = [...emailIds];
    let older = null;
    let search;
    // Named when the search took a shortcut such as `sent` (#539).
    const shown = folderShown(searchQuery.folder);
    const searchedIn =
      emailIds.length === 0 && shown !== searchQuery.folder ? shown : null;

    // If searchQuery provided, fetch matching emails
    if (emailIds.length === 0) {
      search = await searchCopied(
        searchQuery,
        ['from', 'subject'],
        (query) => searchEmailsForExport(accessToken, query, mailbox),
        (page) => page.value.length > 0
      );
      idsToExport = search.value.map(usableId);
      if (search.hasMore && !idsToExport.includes(null)) {
        older = olderThanExported(search.value, searchQuery);
      }
      // An empty match is a result, not an error.
      if (idsToExport.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: `No emails matched the search query${searchedIn ? ` in ${searchedIn}` : ''}; nothing was exported.`,
            },
          ],
        };
      }
    }

    // Limit batch size (per plan: max 100), and say so in the result (#279)
    const maxBatch = 100;
    const found = idsToExport.length;
    // Going on by date would skip the messages that weren't written (#530),
    // or whose attachments weren't tried (#532).
    const nextDate = ({ failed, notTried, attachments }) =>
      failed.length + notTried.length + (attachments?.notTried.length || 0) > 0
        ? null
        : older;
    const searchedRow = searchedIn
      ? `| Folder searched | ${tableCell(searchedIn)} |\n`
      : '';
    // A failed search can still leave messages to export (#558).
    const partial = Boolean(search?.failure);
    const searchError = search?.error;
    const stepsFor = (errors) =>
      batchNextSteps(
        searchError ? [searchError, ...errors] : errors,
        exportFailureOptions(mailbox, searchError)
      );
    const searchMeta = partial
      ? { partialCoverage: true, searchFailure: search.failure }
      : {};
    const limitNote = (run) => {
      if (partial) {
        return `\n> The search was cut short (${search.failure}). Only the matches read so far were available to export.\n`;
      }
      if (search && !search.hasMore) return '';
      return batchLimitNote(found, emailIds, searchQuery, run, nextDate(run));
    };
    if (idsToExport.length > maxBatch) {
      idsToExport = idsToExport.slice(0, maxBatch);
      log.debug(`Batch export limited to ${maxBatch} emails`);
    }
    const messages = idsToExport.map((id) => ({ id }));
    const missingIds = idsToExport.includes(null);

    // CSV batch export: aggregate all emails into a single CSV file
    if (format === EXPORT_FORMATS.CSV) {
      const selectFields = getEmailFields('export-csv');
      const emails = [];
      const withFiles = []; // Their IDs as asked for, and rows in the CSV
      const { failed, notTried, stopped } = await exportInOrder(
        messages,
        ({ id }) =>
          callGraphAPI(
            accessToken,
            'GET',
            `${prefix}/messages/${idSegment(id)}`,
            null,
            { $select: selectFields }
          ),
        (email, { id }) => {
          emails.push(email);
          if (email.hasAttachments) withFiles.push({ id, row: emails.length });
        }
      );

      // No message could be read: nothing to write, an error (#420).
      if (emails.length === 0) {
        return exportFailedError(
          { failed, notTried, searchError, blankNote },
          mailbox,
          { outputDir, format, total: messages.length, ...searchMeta },
          emailIds.length,
          limitNote({ failed, notTried })
        );
      }

      const csvContent = formatEmailsAsCSV(emails);
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const csvPath = writeInDir(outputDir, () =>
        writeClaimedFile(
          outputDir,
          `batch_export_${timestamp}`,
          'csv',
          null,
          csvContent,
          'utf8'
        )
      );
      const totalBytes = Buffer.byteLength(csvContent, 'utf8');
      // After the CSV itself, which an attachment failure can't undo.
      const attachments = includeAttachments
        ? await saveCsvAttachments(
            accessToken,
            withFiles,
            csvPath,
            prefix,
            stopped
          )
        : null;

      let resultText = batchHeading(
        partial || missingIds || notTried.length || attachments?.notTried.length
      );
      resultText += `| Metric | Value |\n`;
      resultText += `|--------|-------|\n`;
      resultText += searchedRow;
      resultText += `| Total | ${messages.length} |\n`;
      resultText += `| Successful | ${emails.length} |\n`;
      resultText += `| Failed | ${failed.length} |\n`;
      resultText += notTriedRow(notTried);
      resultText += `| Output File | ${tableCell(codeSpan(csvPath))} |\n`;
      resultText += `| Format | CSV |\n`;
      resultText += `| Total Size | ${(totalBytes / 1024).toFixed(1)} KB |\n`;
      if (attachments) {
        resultText += `| Attachments Saved | ${attachments.saved} |\n`;
        if (attachments.folder) {
          resultText += `| Attachments Folder | ${tableCell(codeSpan(attachments.folder))} |\n`;
        }
      }
      const run = { failed, notTried, attachments };
      resultText += limitNote(run) + idNotes;

      if (attachments) resultText += batchAttachmentsText(attachments);
      resultText += failedExportsText(failed, notTried);
      resultText += batchNextStep(
        stepsFor([
          ...failed.map((f) => f.cause),
          ...(attachments?.causes || []),
        ])
      );

      return {
        content: [{ type: 'text', text: resultText }],
        _meta: {
          outputDir,
          format,
          total: messages.length,
          ...searchMeta,
          successful: emails.length,
          failed: failed.length,
          ...failuresMeta(failed),
          ...(notTried.length > 0 && { notTried }),
          totalBytes,
          ...(nextDate(run)?.before && {
            nextReceivedBefore: older.before,
          }),
          ...(attachments && batchAttachmentsMeta(attachments)),
        },
      };
    }

    // Paths claimed so far, so that no two messages get the same one.
    const claimedPaths = new Set();
    const successful = [];
    const { failed, notTried } = await exportInOrder(
      messages,
      batchReader(accessToken, format, includeAttachments, prefix),
      (parts, { id }) =>
        successful.push(
          writeForBatch(parts, id, format, outputDir, claimedPaths)
        )
    );

    // No message could be exported: an error with a next step (#420).
    if (successful.length === 0) {
      return exportFailedError(
        { failed, notTried, searchError, blankNote },
        mailbox,
        { outputDir, format, total: messages.length, ...searchMeta },
        emailIds.length,
        limitNote({ failed, notTried })
      );
    }

    // Count only written messages, since a read ahead can be dropped (#562).
    const attachments = {
      saved: successful.reduce((sum, r) => sum + r.attachments, 0),
      errors: successful
        .filter((r) => r.attachmentError)
        .map((r) => ({ emailId: r.emailId, error: r.attachmentError })),
      skipped: successful.flatMap((r) => r.attachmentsSkipped),
      notTried: successful
        .filter((r) => r.attachmentsNotTried)
        .map((r) => r.emailId),
    };
    const run = { failed, notTried, attachments };
    let resultText = batchHeading(
      partial || missingIds || notTried.length || attachments.notTried.length
    );
    resultText += `| Metric | Value |\n`;
    resultText += `|--------|-------|\n`;
    resultText += searchedRow;
    resultText += `| Total | ${messages.length} |\n`;
    resultText += `| Successful | ${successful.length} |\n`;
    resultText += `| Failed | ${failed.length} |\n`;
    resultText += notTriedRow(notTried);
    resultText += `| Output Directory | ${tableCell(codeSpan(outputDir))} |\n`;
    resultText += `| Format | ${format.toUpperCase()} |\n`;

    // Total size
    const totalBytes = successful.reduce(
      (sum, r) => sum + (r.sizeBytes || 0),
      0
    );
    resultText += `| Total Size | ${(totalBytes / 1024).toFixed(1)} KB |\n`;
    if (includeAttachments) {
      resultText += `| Attachments Saved | ${attachments.saved} |\n`;
    }
    resultText += limitNote(run) + idNotes;

    // Requested id -> written path, so a caller can reconcile without
    // listing the directory. A batch that silently lost messages to
    // filename collisions still reported "Successful N / Failed 0", and the
    // loss was only ever caught by counting distinct Message-IDs by hand.
    const manifest = successful.map((r) => ({
      emailId: r.emailId,
      filePath: r.filePath,
    }));
    const renamed = successful.filter((r) => r.renamed).length;
    if (renamed > 0) {
      resultText += `\n> ${renamed} file name(s) were disambiguated with a numeric suffix — messages sharing a timestamp and subject, or names already present in the output directory. Nothing was overwritten.\n`;
    }

    if (includeAttachments) resultText += batchAttachmentsText(attachments);
    resultText += failedExportsText(failed, notTried);
    // One step for the failed messages and attachments together, so
    // throttles share the longest wait (P3).
    resultText += batchNextStep(
      stepsFor([
        ...failed.map((f) => f.cause),
        ...successful.flatMap((r) => r.attachmentCauses || []),
      ])
    );

    return {
      content: [
        {
          type: 'text',
          text: resultText,
        },
      ],
      _meta: {
        outputDir: outputDir,
        format: format,
        total: messages.length,
        ...searchMeta,
        successful: successful.length,
        failed: failed.length,
        ...failuresMeta(failed),
        ...(notTried.length > 0 && { notTried }),
        totalBytes: totalBytes,
        ...(nextDate(run)?.before && {
          nextReceivedBefore: older.before,
        }),
        ...(includeAttachments && batchAttachmentsMeta(attachments)),
        manifest,
      },
    };
  } catch (error) {
    if (error instanceof OutputPathError) {
      return outputPathError(error);
    }
    // Past the per-message lookups, a 404/400 is the search's folder: when
    // it was given as an ID, the step names `searchQuery.folder` (P4).
    return graphFailureError(error, 'Batch export failed', {
      sharedMailbox: mailbox,
      refused: 'export',
      ...folderIdOptions(
        looksLikeFolderId(searchQuery.folder),
        'searchQuery.folder'
      ),
    });
  }
}

/**
 * The next step for an attachment the export couldn't list or save (#408,
 * #420): our own refusal's, else the one for its status (the long-429 wait,
 * the 403 and sign-in steps), else the filesystem step for a write error.
 * @param {unknown} error
 * @returns {string|null}
 */
function attachmentNextStep(error) {
  return batchNextSteps([error], exportFailureOptions(null))?.[0] || null;
}

/** Options for the failed messages' next step in a batch export. */
const exportFailureOptions = (mailbox, searchError) => (index) => ({
  sharedMailbox: mailbox,
  refused: 'export',
  // A failure on the search page says nothing about the message IDs (#558).
  byStatus:
    searchError && index === 0
      ? {}
      : {
          400: FRESH_MESSAGE_ID_NEXT_STEP,
          404: FRESH_MESSAGE_ID_NEXT_STEP,
        },
});

/** What a batch export says about attachments it didn't save, or ''. */
function batchAttachmentsText({ errors, skipped, notTried = [] }) {
  let text = '';
  if (errors.length > 0) {
    text += `\n> For ${errors.length} message(s), some or all attachments were not saved (the messages themselves were exported). To get them, use the \`attachments\` tool:\n`;
    for (const { emailId, error } of errors.slice(0, 10)) {
      text += `> - ID \`${emailId}\`: ${error}\n`;
    }
  }
  if (notTried.length > 0) {
    // A later list may already have been on its way (#562).
    text += `\n> The attachments of ${notTried.length} message(s) were not tried because the export stopped early. Export these messages again (\`_meta.attachmentsNotTried\` has all their IDs).\n`;
    for (const id of notTried.slice(0, 10)) {
      text += `> - ID ${idSpan(id)}\n`;
    }
    if (notTried.length > 10) {
      text += `> - ... and ${notTried.length - 10} more\n`;
    }
  }
  if (skipped.length > 0) {
    text += `\n> ${skipped.length} attachment(s) were not saved because they aren't files (a forwarded item or a cloud link):\n`;
    for (const { emailId, name } of skipped.slice(0, 10)) {
      text += `> - ID ${idSpan(emailId)}: ${skippedName(name)}\n`;
    }
    if (skipped.length > 10) {
      text += `> - ... and ${skipped.length - 10} more\n`;
    }
  }
  return text;
}

/** `_meta` fields for a batch's attachments, named as in a conversation. */
const batchAttachmentsMeta = ({
  saved,
  folder,
  errors,
  skipped,
  notTried,
}) => ({
  attachmentsSaved: saved,
  ...(folder && { attachmentsFolder: folder }),
  ...(errors.length > 0 && { attachmentErrors: errors }),
  ...(skipped.length > 0 && { attachmentsSkipped: skipped }),
  ...(notTried.length > 0 && { attachmentsNotTried: notTried }),
});

/**
 * Save the attachments of a CSV batch (#532) in a folder named after the
 * file, each as `<row number>_<attachment name>`. The lists are read like the
 * messages were: a few at a time, saved in order, under the same stop rule.
 * @param {string} accessToken
 * @param {Array<{id: string, row: number}>} withFiles - Messages with
 *   attachments, in the CSV's order
 * @param {string} csvPath
 * @param {string} prefix - Mailbox resource prefix
 * @param {boolean} stopped - Reading the messages had to stop: ask for nothing
 */
async function saveCsvAttachments(
  accessToken,
  withFiles,
  csvPath,
  prefix,
  stopped
) {
  const result = {
    folder: null,
    saved: 0,
    skipped: [],
    errors: [],
    causes: [],
    notTried: [],
  };
  if (stopped) return { ...result, notTried: withFiles.map(({ id }) => id) };

  const { dir, name: csvName } = path.parse(csvPath);
  const folder = () =>
    (result.folder ??= makeClaimedDir(dir, `${csvName}_attachments`));
  const claimed = new Set();
  const outcomes = new Map(); // By message ID: attachments that failed
  const { failed, notTried } = await exportInOrder(
    withFiles,
    async ({ id }) => {
      const listed = await listAttachments(accessToken, id, prefix);
      if (listed.error) throw listed.error;
      return listed;
    },
    (listed, { id, row }) => {
      const outcome = writeAttachments(listed, folder, claimed, String(row));
      result.saved += outcome.saved.length;
      for (const name of outcome.skipped) {
        result.skipped.push({ emailId: id, name });
      }
      if (!outcome.error) return;
      outcomes.set(id, outcome);
      // Counts for the stop rule, as a full disk does for the messages.
      if (outcome.saved.length === 0) throw outcome.causes[0];
    }
  );
  for (const { emailId, cause } of failed) {
    if (!outcomes.has(emailId)) {
      outcomes.set(emailId, { error: failureReason(cause), causes: [cause] });
    }
  }
  for (const { id } of withFiles) {
    if (!outcomes.has(id)) continue;
    const { error, causes } = outcomes.get(id);
    result.errors.push({ emailId: id, error });
    result.causes.push(...causes);
  }
  if (result.folder && result.saved === 0) {
    removeIfEmpty(result.folder);
    result.folder = null;
  }
  return { ...result, notTried };
}

/** A batch export's heading: whether it got through every message. */
const batchHeading = (stopped) =>
  `## Batch Export ${stopped ? 'Stopped Early' : 'Complete'}\n\n`;

/** The table row counting the messages not tried, or '' when all were. */
const notTriedRow = (notTried) =>
  notTried.length > 0 ? `| Not Tried | ${notTried.length} |\n` : '';

/**
 * Says which messages weren't tried, or ''. They are always the last ones, so
 * the first ID and the count name them all.
 * @param {string[]} notTried - IDs, in the order exported
 */
function notTriedText(notTried) {
  if (notTried.length === 0) return '';
  const which =
    notTried.length === 1
      ? `1 message (ID \`${notTried[0]}\`) was`
      : `${notTried.length} messages, from ID \`${notTried[0]}\` on, were`;
  return `${which} not tried after that failure.`;
}

// Quote IDs whose surrounding spaces would disappear in a code span (#563).
const idSpan = (id) => codeSpan(id.trim() === id ? id : jsonText(id));

const failureName = ({ emailId, number }) =>
  emailId ? `ID ${idSpan(emailId)}` : `Message ${number}`;

/** Every failed message for `_meta`: the text lists only the first ten. */
const failuresMeta = (failed) =>
  failed.length > 0 && {
    failures: failed.map(({ emailId, number, cause }) => ({
      emailId,
      ...(!emailId && { number }),
      error: failureReason(cause),
    })),
  };

/** The section on the messages a batch export is missing, or ''. */
function failedExportsText(failed, notTried) {
  if (failed.length === 0) return '';
  let text = `\n### Failed Exports\n\n`;
  for (const f of failed.slice(0, 10)) {
    // By status and code only (#408).
    text += `- ${failureName(f)}: ${failureReason(f.cause)}\n`;
  }
  if (failed.length > 10) text += `- ... and ${failed.length - 10} more\n`;
  if (notTried.length > 0) text += `- ${notTriedText(notTried)}\n`;
  return text;
}

/**
 * The tool error for a batch export that wrote nothing (#420).
 * @param {{failed: Array<{emailId: string, cause: unknown}>, notTried: string[], searchError?: Error, blankNote: string}} run
 * @param {string|null} mailbox
 * @param {object} meta - `outputDir`, `format` and `total` for `_meta`
 * @param {number} requested - IDs the caller passed; past the 100-message
 *   cap the error says which were never tried (review)
 * @param {string} [limitNote] - `batchLimitNote`'s note: a search that
 *   stopped at `searchQuery.maxResults` still says so (P7)
 */
function exportFailedError(
  { failed, notTried, searchError, blankNote },
  mailbox,
  meta,
  requested = 0,
  limitNote = ''
) {
  const { total } = meta;
  const summary =
    total === 1
      ? "Couldn't export the message; no file was written"
      : `Couldn't export any of the ${total} messages; no file was written`;
  const overLimit = requested - total;
  // The ID-cap note is said in its own words below; a search's note is
  // kept, without its Markdown quote marker.
  const searchNote =
    requested === 0 && !searchError
      ? limitNote.trim().replace(/^>\s*/, '')
      : '';
  const covered =
    notTried.length > 0
      ? `This call covered the first ${total} of ${requested} requested messages`
      : `Only the first ${total} of ${requested} requested messages were tried`;
  const limit =
    overLimit > 0
      ? `${covered} (limit 100 per call); the remaining ${overLimit} IDs need another call.`
      : searchNote;
  const note = [notTriedText(notTried), limit, blankNote]
    .filter(Boolean)
    .join('\n\n');
  const failures = failed.map((f) => ({
    label: failureName(f),
    error: f.cause,
  }));
  if (searchError) {
    failures.unshift({ label: 'Search cut short', error: searchError });
  }
  return {
    ...batchFailureError(
      summary,
      failures,
      exportFailureOptions(mailbox, searchError),
      note
    ),
    _meta: {
      ...meta,
      successful: 0,
      failed: failed.length,
      ...failuresMeta(failed),
      ...(notTried.length > 0 && { notTried }),
    },
  };
}

/** How many messages an export's search asks for, at most. */
const exportSearchLimit = (searchQuery) =>
  Math.min(searchQuery.maxResults ?? 25, 100);

/**
 * How to export what is older than a search that stopped at its limit (#530).
 * @param {Array<object>} found - The messages it matched, newest first
 * @param {object} searchQuery
 * @returns {object|null} - From `olderMail`; null when it didn't stop there
 */
function olderThanExported(found, searchQuery) {
  const limit = exportSearchLimit(searchQuery);
  return olderMail(spanOf(found), {
    raise: limit < 100 ? 'raise `searchQuery.maxResults` (up to 100)' : '',
    param: 'searchQuery.receivedBefore',
    repeated: ', so the last email may be exported again',
  });
}

/**
 * Says when a batch export was cut short, and how to get the rest (#279).
 * target=messages exports at most 100 messages per call, and a search stops
 * at searchQuery.maxResults (default 25, max 100).
 * @param {number} found - IDs given or matched before the cap
 * @param {string[]} emailIds - IDs the caller passed (empty for a search)
 * @param {object} searchQuery - The search used when emailIds is empty
 * @param {{failed: Array<object>, notTried: string[], attachments?: object|null}} run -
 *   What this call missed: not said to be exported, and to be exported first
 * @param {object|null} older - From `olderThanExported`; null when any was
 * @returns {string} - Markdown note, or '' when nothing was left out
 */
function batchLimitNote(found, emailIds, searchQuery, run, older) {
  if (emailIds.length > 0) {
    if (found <= 100) return '';
    return `\n> This call covered the first 100 of ${found} requested messages (limit 100 per call). Export the remaining ${found - 100} ${found === 101 ? 'ID' : 'IDs'} in another call.\n`;
  }
  const searchLimit = exportSearchLimit(searchQuery);
  const raise =
    searchLimit < 100 && !older?.raiseOnly
      ? 'raise `searchQuery.maxResults` (up to 100) or '
      : '';
  const next = older
    ? older.advice
    : 'export in date ranges with `searchQuery.receivedAfter`/`receivedBefore`';
  const missed = [
    (run.failed.some((f) => f.emailId) || run.notTried.length > 0) &&
      'those this call missed (`emailIds`; their IDs are in `_meta`)',
    run.attachments?.notTried.length > 0 &&
      'those whose attachments were not tried (`emailIds`; their IDs are in `_meta.attachmentsNotTried`)',
  ].filter(Boolean);
  const first =
    missed.length > 0 ? `first export ${missed.join(' and ')}, then ` : '';
  return `\n> The search stopped at ${searchLimit} messages, the \`searchQuery.maxResults\` limit (default 25, max 100 per call), so more may match. To get the rest, ${first}${raise}${next}.\n`;
}

function blankIdNote(blanks) {
  if (blanks === 0) return '';
  const were = blanks === 1 ? 'entry was' : 'entries were';
  return `${blanks} blank ${were} ignored in \`emailIds\`.`;
}

/** Says that IDs given more than once were counted once, or ''. */
function repeatedNote(repeated) {
  if (repeated === 0) return '';
  const were =
    repeated === 1 ? 'ID in `emailIds` was' : 'IDs in `emailIds` were';
  return `\n> ${repeated} repeated ${were} counted once.\n`;
}

/**
 * Search emails for batch export
 * @param {string} accessToken
 * @param {object} query
 * @param {string|null} [mailbox] - Shared mailbox email, or null for the signed-in user
 */
async function searchEmailsForExport(accessToken, query, mailbox = null) {
  const folder = query.folder || 'inbox';
  const maxResults = exportSearchLimit(query);

  // One `$filter`, built from the same predicates search-emails uses: `from`
  // via buildFromFilter, `subject` via contains(). The old `$search` wrapped
  // `from:x subject:y` in a single quoted phrase, so Graph matched that
  // literal text rather than the two fields, and a date window added a
  // `$filter` that Graph rejects next to `$search` (SearchWithFilter). (#263)
  //
  // `receivedDateTime` comes first: Graph allows `$orderby` only when the
  // sorted property leads the filter (otherwise 400 InefficientFilter), so
  // without `receivedAfter` an always-true lower bound stands in.
  const filterParts = receivedFirstClauses(query);
  if (query.from) {
    filterParts.push(buildFromFilter(query.from));
  }
  if (query.subject) {
    filterParts.push(
      `contains(subject, '${escapeODataString(query.subject)}')`
    );
  }

  const params = {
    $select: 'id,receivedDateTime',
    // A full last page also has a link. Ask for one extra ID to tell
    // whether the limit left anything out (#486, #558).
    $top: pageSizePastLimit(maxResults, 100),
    $filter: filterParts.join(' and '),
    $orderby: 'receivedDateTime desc',
  };

  // resolveFolderPath handles well-known names, custom/localized names, nested
  // paths, and raw IDs, scoped to the signed-in user or the shared mailbox.
  const endpoint = await resolveFolderPath(
    accessToken,
    folder,
    mailbox,
    'searchQuery.folder'
  );
  return readMatches(accessToken, endpoint, params, maxResults);
}

/**
 * The contents of one message's file. Single and batch exports share it, so
 * a message exports the same either way (#485).
 * @param {string} accessToken
 * @param {object} email - The message, with the `export` field preset
 * @param {string} emailId
 * @param {string} format
 * @param {string} prefix - Mailbox resource prefix
 * @returns {string|Promise<Buffer>} A promise for MIME, which is downloaded
 *   and written as the bytes Graph sent (#487)
 */
function messageContent(accessToken, email, emailId, format, prefix) {
  switch (format) {
    case EXPORT_FORMATS.MIME:
    case EXPORT_FORMATS.EML: // raw RFC 822
      return callGraphAPIRaw(accessToken, emailId, prefix);
    case EXPORT_FORMATS.MARKDOWN:
      return formatEmailContent(email, VERBOSITY.FULL, {
        includeHeaders: true,
        includeAllHeaders: true,
        forFile: true,
      });
    case EXPORT_FORMATS.CSV:
      return formatEmailsAsCSV(email);
    default: // JSON
      return JSON.stringify(email, null, 2);
  }
}

/** Stop attachment lists independently of the messages they belong to (#562). */
function batchReader(accessToken, format, includeAttachments, prefix) {
  const message = (id) => readForBatch(accessToken, id, format, prefix);
  if (!includeAttachments) return ({ id }) => message(id);

  const reads = [];
  let stopped = false;
  return async ({ id }) => {
    const read = { pending: true };
    reads.push(read);
    try {
      const parts = await message(id);
      if (!parts.email.hasAttachments) return parts;
      throwIfCancelled(currentCall());
      if (stopped) return { ...parts, attachmentsNotTried: true };
      const attachments = await listAttachments(accessToken, id, prefix);
      read.pending = false;
      read.error = attachments.error;
      return { ...parts, attachments };
    } finally {
      // Check in message order as replies arrive. A pending read separates
      // outages until we know whether the message has attachments.
      if (read.pending) reads.splice(reads.indexOf(read), 1);
      const shouldStop = createStopRule();
      stopped ||= reads.some((r) => shouldStop(r.error));
      // Keep just the last result before the four reads in progress.
      while (reads.length > 1 && !reads[0].pending && !reads[1].pending) {
        reads.shift();
      }
    }
  };
}

/** The message itself, including its raw bytes for EML. */
async function readForBatch(accessToken, emailId, format, prefix) {
  const email = await callGraphAPI(
    accessToken,
    'GET',
    `${prefix}/messages/${idSegment(emailId)}`,
    null,
    { $select: getEmailFields('export') }
  );
  const content = await messageContent(
    accessToken,
    email,
    emailId,
    format,
    prefix
  );
  return { email, content };
}

/**
 * Write what `batchReader` gave: the message's file, then its attachments.
 * @returns {object} What was written, for the batch result
 */
function writeForBatch(
  { email, content, attachments, attachmentsNotTried },
  emailId,
  format,
  outputDir,
  claimedPaths
) {
  const timestamp = filenameTimestamp(email.receivedDateTime);
  const safeSubject = sanitizeFilename(email.subject || 'no-subject');
  const extension = FORMAT_EXTENSIONS[format];
  const base = `${timestamp}_${safeSubject}`;
  const filePath = writeInDir(outputDir, () =>
    writeClaimedFile(outputDir, base, extension, claimedPaths, content, 'utf8')
  );
  const outcome = attachments
    ? writeAttachments(
        attachments,
        outputDir,
        claimedPaths,
        messageTag(emailId)
      )
    : { saved: [], skipped: [] };

  return {
    emailId,
    filePath,
    // The writer adds a suffix when the name it was asked for is taken.
    renamed: path.basename(filePath) !== `${base}.${extension}`,
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    attachments: outcome.saved.length,
    attachmentsNotTried,
    attachmentsSkipped: outcome.skipped.map((name) => ({ emailId, name })),
    ...(outcome.error && { attachmentError: outcome.error }),
    ...(outcome.causes && { attachmentCauses: outcome.causes }),
  };
}

/** Longest name shown for an attachment that isn't a file. */
const MAX_SKIPPED_NAME = 200;

// Keep the full name in metadata (#563).
const skippedName = (name) =>
  codeSpan(clipText(oneLine(name), { units: MAX_SKIPPED_NAME }));

/**
 * Save email attachments to directory
 * @param {string} accessToken
 * @param {string} emailId
 * @param {string|(() => string)} outputDir - The directory, or a function
 *   giving it that is called only when there is a file to write
 * @param {string} [prefix] - Mailbox resource prefix (`me` or `users/{email}`)
 * @param {Set<string>} [claimedPaths] - Paths already claimed by this export
 * @param {string} [tag] - Start of each file name (default: from a hash of
 *   the message ID)
 * @returns {Promise<{saved: object[], skipped: string[], error?: string, nextStep?: string[]|null}>}
 *   `skipped` names attachments that aren't files (forwarded items, cloud
 *   links); `error` is set when the list couldn't be read or a file couldn't
 *   be written (#365), and `nextStep` when our own code refused it
 */
async function saveAttachments(
  accessToken,
  emailId,
  outputDir,
  prefix = 'me',
  claimedPaths,
  tag = messageTag(emailId)
) {
  const listed = await listAttachments(accessToken, emailId, prefix);
  return writeAttachments(listed, outputDir, claimedPaths, tag);
}

/**
 * A message's attachments, contents included.
 * @returns {Promise<{list?: object[], error?: unknown}>} `error` when Graph
 *   didn't give the list
 */
async function listAttachments(accessToken, emailId, prefix) {
  try {
    if (!usableId({ id: emailId })) {
      throw ownError('Microsoft Graph returned no usable message ID.', {
        nextStep: 'Retry the search or check the message in Outlook.',
      });
    }
    // Personal account, 31 Dec 2026 (#558): no next link in 600 messages.
    // Graph ignored $top=1 even with file contents, up to 23 in one reply.
    // No $select: `contentBytes` exists only on fileAttachment, and Graph
    // rejects it on the base attachment type with a 400 (#365).
    const response = await callGraphAPI(
      accessToken,
      'GET',
      `${prefix}/messages/${idSegment(emailId)}/attachments`
    );
    if (!Array.isArray(response?.value)) {
      throw ownError('Microsoft Graph returned no attachment list.', {
        nextStep: 'Retry the export or check the attachments in Outlook.',
      });
    }
    return { list: response.value };
  } catch (error) {
    return { error };
  }
}

/**
 * Write listed attachments to files: see `saveAttachments`.
 * @param {{list?: object[], error?: unknown}} listed - `listAttachments` result
 */
function writeAttachments(listed, outputDir, claimedPaths, tag) {
  const saved = [];
  const skipped = [];
  // Attachments that couldn't be written: each is reported and the rest are
  // still saved (#418).
  const failed = [];

  if (!listed.list) {
    const { error } = listed;
    // A Graph failure: status and code only in the result, the detail in
    // the debug log (#408).
    log.debug(`Failed to list attachments: ${redact(error?.message)}`);
    return {
      saved,
      skipped,
      failed,
      error: failureReason(error),
      nextStep: attachmentNextStep(error),
      causes: [error],
    };
  }

  for (const att of listed.list) {
    const buffer = attachmentBytes(att);
    if (!buffer && !isFileAttachment(att)) {
      skipped.push(att.name || att.id || 'unnamed attachment');
      continue;
    }
    // The attachment name is sender-controlled (GHSA-755c-c45g-69rv):
    // reduce it to a safe basename. The per-message tag is a message number
    // or a hash of the id, never the raw caller-supplied id, so it can't
    // carry path characters; uniqueness comes from the exclusive write.
    const safeFilename = safeAttachmentFilename(att.name);
    try {
      if (!buffer) {
        throw ownError('Microsoft Graph sent no content for this file', {
          nextStep:
            'Retry with the `attachments` tool, or open the message in Outlook to check the file.',
        });
      }
      const { base, extension } = splitExtension(safeFilename);
      const filePath = writeClaimedFile(
        typeof outputDir === 'function' ? outputDir() : outputDir,
        `${tag}_${base}`,
        extension,
        claimedPaths,
        buffer
      );
      saved.push({
        filename: safeFilename,
        path: filePath,
        size: buffer.length,
      });
    } catch (error) {
      // A write error names a local path: our own refusal's text or the
      // errno code only, the detail in the debug log (#408).
      log.debug(`Failed to save an attachment: ${redact(error?.message)}`);
      failed.push({
        filename: safeFilename,
        reason: failureReason(error),
        nextStep: attachmentNextStep(error),
        cause: error,
      });
    }
  }

  if (failed.length === 0) return { saved, skipped, failed };
  const steps = [...new Set(failed.map((f) => f.nextStep).filter(Boolean))];
  return {
    saved,
    skipped,
    failed,
    error: failed.map((f) => `${codeSpan(f.filename)}: ${f.reason}`).join('; '),
    nextStep: steps.length > 0 ? steps : null,
    causes: failed.map((f) => f.cause),
  };
}

/**
 * The next steps of a batch, each once (#416 review), as a closing
 * `Next step:` line, or `Next steps:` with one line each (P9); '' when
 * there are none.
 * @param {Array<string|string[]|null|undefined>} steps
 * @returns {string}
 */
function batchNextStep(steps) {
  const text = nextStepText(steps);
  return text ? `\n${text}\n` : '';
}

/**
 * Markdown lines saying which attachments are missing from an export (#365).
 * @param {{skipped: string[], error?: string, nextStep?: string[]|null}} outcome
 * @returns {string} '' when every attachment was saved
 */
function attachmentProblemsText({
  saved = [],
  skipped = [],
  failed = [],
  error,
  nextStep,
} = {}) {
  let text = '';
  if (failed.length > 0) {
    // Each attachment that couldn't be written; the others were saved (#418).
    const tried = saved.length + failed.length;
    text += `\n> ${failed.length} of ${tried} attachment${tried === 1 ? '' : 's'} ${failed.length === 1 ? 'was' : 'were'} not saved (the message itself was exported). To get ${failed.length === 1 ? 'it' : 'them'}, use the \`attachments\` tool:\n`;
    for (const f of failed) {
      text += `> - ${codeSpan(f.filename)}: ${f.reason}\n`;
    }
  } else if (error) {
    text += `\n> Some or all attachments were not saved: ${error}. The message itself was exported. To get them, use the \`attachments\` tool.\n`;
  }
  if (error && nextStep) text += `\n${nextStepText(nextStep)}\n`;
  if (skipped.length > 0) {
    text += `\n> ${skipped.length} attachment(s) were not saved because they aren't files (a forwarded item or a cloud link): ${skipped.map(skippedName).join(', ')}.\n`;
  }
  return text;
}

/**
 * Format a message timestamp for use in a filename.
 *
 * Date-only was the collision: a same-day reply chain is extremely common, and
 * every message in it normalises to the same `<date>_<subject>` name. Keeping
 * the time disambiguates the realistic case. Mirrors the sanitisation #82
 * applied to the aggregated CSV name.
 *
 * @param {string} isoDateTime - Message receivedDateTime
 * @returns {string} - e.g. `2023-06-15T01-26-00`
 */
function filenameTimestamp(isoDateTime) {
  // A null date would otherwise name the file after the epoch (#587).
  const parsed = new Date(isoDateTime ?? NaN);
  if (Number.isNaN(parsed.getTime())) return 'undated';
  return parsed.toISOString().slice(0, 19).replace(/[:.]/g, '-');
}

/**
 * Short, filesystem-safe tag for a message id. Graph ids in one mailbox share
 * a long common prefix and are caller-supplied, so neither a raw prefix nor
 * the id itself is usable in a filename.
 * @param {string} emailId
 * @returns {string} - 8 hex characters
 */
function messageTag(emailId) {
  return crypto
    .createHash('sha256')
    .update(String(emailId))
    .digest('hex')
    .slice(0, 8);
}

/**
 * Split a filename into base and extension for collision-safe claiming.
 * @param {string} name - Sanitised filename, possibly with an extension
 * @returns {{base: string, extension: string}}
 */
function splitExtension(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { base: name, extension: '' };
  return { base: name.slice(0, dot), extension: name.slice(dot + 1) };
}

/**
 * Sanitize filename for filesystem
 */
function sanitizeFilename(name) {
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') // Replace illegal chars including control chars
    .replace(/\s+/g, '_') // Replace spaces
    .replace(/_+/g, '_'); // Collapse multiple underscores
  // Limit length, then remove leading/trailing dots/underscores
  return clipText(cleaned, { units: 50 }).replace(/^[._]+|[._]+$/g, '');
}

module.exports = {
  handleExportEmail,
  handleBatchExportEmails,
  saveAttachments,
  savedAttachmentLines,
  skippedName,
  EXPORT_FORMATS,
};
