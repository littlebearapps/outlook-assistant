/**
 * Attachment handling for Outlook Assistant server
 * Provides tools to list and download email attachments via Microsoft Graph API
 */
const _https = require('https'); // Reserved for future use
const path = require('path');
const _config = require('../config'); // Reserved for future use
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { buildMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const {
  writeClaimedFile,
  writeInDir,
  outputDirFor,
  OutputPathError,
} = require('../utils/safe-write');
const { decodeAttachment } = require('../utils/text-decoder');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');

/** A 400 or 404 on an attachment: the message or attachment ID is stale. */
const ATTACHMENT_ID_NEXT_STEP =
  'Take current IDs from `search-emails` (message) and `attachments` action=list (attachment), then retry. If the message belongs to a shared mailbox, pass the same `sharedMailbox`.';

/**
 * Any failure by status and code only (#408); a file-write failure by its
 * errno code, without the local path.
 */
function attachmentFailedError(error, args, what) {
  return graphFailureError(error, what, {
    sharedMailbox: namedMailbox(args),
    refused: 'attachment request',
    byStatus: { 400: ATTACHMENT_ID_NEXT_STEP, 404: ATTACHMENT_ID_NEXT_STEP },
  });
}
const { log } = require('../utils/logger');
const {
  codeBlock,
  countOf,
  inlineText,
  oneLine,
} = require('../utils/response-formatter');
const { fitFileName } = require('../utils/file-name');

/**
 * Reduce a sender-controlled attachment name to a safe basename.
 * Strips any directory part (either separator), control and reserved
 * characters, and leading dots, then caps the length in bytes (#449) while
 * keeping the extension. Falls back to "attachment" when nothing usable remains.
 * @param {string} name - Attachment name from Graph metadata
 * @returns {string} - Filename safe to join onto an output directory
 */
function safeAttachmentFilename(name) {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop()
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^\.+/, '');

  if (!base) return 'attachment';
  const ext = path.extname(base);
  return fitFileName(base.slice(0, base.length - ext.length), ext);
}

/**
 * The contents of a file attachment. An empty file is a file like any other
 * (#491): Graph sends its content as '', with a `size` of a few hundred bytes
 * of overhead, so `size` can't tell.
 * @param {object} att - Attachment from Graph
 * @returns {Buffer|null} null when Graph sent no content for it
 */
function attachmentBytes(att) {
  return typeof att.contentBytes === 'string'
    ? Buffer.from(att.contentBytes, 'base64')
    : null;
}

function missingContent() {
  return toolError('Error: No content found in attachment', {
    nextStep: 'Open the message in Outlook to check the attachment.',
  });
}

/** Whether an attachment is a file, not a forwarded item or a cloud link. */
function isFileAttachment(att) {
  return att['@odata.type'] === '#microsoft.graph.fileAttachment';
}

/** An attachment's name on one line, for the result. */
const shownName = (att) => inlineText(att.name) || 'attachment';

/** An attachment's content type on one line, for the result. */
const shownType = (att) =>
  inlineText(att.contentType) || 'application/octet-stream';

/**
 * Where a download was saved, as one line of the result (#591). A line
 * separator such as U+2028 stays in the name on disk; the path is then given
 * escaped, as a JSON string. Without the separator it could be the path of
 * another file.
 * @param {string} savedPath
 * @returns {string}
 */
function savedToText(savedPath) {
  if (oneLine(savedPath) === savedPath) return `Saved to: ${savedPath}`;
  const exact = JSON.stringify(savedPath).replace(
    /[\x7f-\x9f\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
  return `Saved to (JSON string): ${exact}`;
}

/**
 * List attachments for a specific email
 * @param {object} args - Tool arguments
 * @param {string} args.messageId - The ID of the email message
 * @returns {object} - MCP response with attachment list
 */
async function handleListAttachments(args) {
  const messageId = args.messageId;
  // Attachment IDs live under a mailbox-scoped message ID; route to the owning
  // shared/delegated mailbox when supplied, else the signed-in account.
  const prefix = buildMailboxPrefix(namedMailbox(args));

  if (!messageId) {
    return toolError('Error: messageId is required');
  }

  try {
    const accessToken = await ensureAuthenticated();

    // Personal account, 31 Dec 2026 (#558): no next link in 600 messages.
    // Graph ignored $top=1 and returned up to 23 files with or without $select.
    const endpoint = `${prefix}/messages/${idSegment(messageId)}/attachments`;
    const params = {
      $select: 'id,name,contentType,size,isInline',
    };

    log.debug(`Fetching attachments for message: ${messageId}`);
    const response = await callGraphAPI(
      accessToken,
      'GET',
      endpoint,
      null,
      params
    );

    if (!response.value || response.value.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No attachments found for this email.',
          },
        ],
      };
    }

    // Format attachment list
    const attachmentList = response.value
      .map((att, index) => {
        const sizeKB = (att.size / 1024).toFixed(1);
        const inline = att.isInline ? ' [inline]' : '';
        return `${index + 1}. **${shownName(att)}**${inline}\n   Type: ${shownType(att)}\n   Size: ${sizeKB} KB\n   ID: ${att.id}`;
      })
      .join('\n\n');

    return {
      content: [
        {
          type: 'text',
          text: `Found ${countOf(response.value.length, 'attachment')}:\n\n${attachmentList}`,
        },
      ],
    };
  } catch (error) {
    return attachmentFailedError(error, args, 'Error listing attachments');
  }
}

/**
 * Download a specific attachment
 * @param {object} args - Tool arguments
 * @param {string} args.messageId - The ID of the email message
 * @param {string} args.attachmentId - The ID of the attachment
 * @param {string} args.savePath - Deprecated alias for outputDir (absolute or ~/…; default: a private folder in the system temp directory)
 * @returns {object} - MCP response with download result
 */
async function handleDownloadAttachment(args) {
  // F-19: accept both `outputDir` (canonical) and `savePath` (legacy
  // alias). Previously the silent-ignore-unknown-param behaviour
  // dropped `outputDir` and fell through to cwd, polluting the source
  // tree with downloaded files.
  const { messageId, attachmentId } = args;
  const savePath = args.outputDir || args.savePath;
  const prefix = buildMailboxPrefix(namedMailbox(args));

  if (!messageId || !attachmentId) {
    return toolError('Error: Both messageId and attachmentId are required', {
      nextStep: ATTACHMENT_ID_NEXT_STEP,
    });
  }

  // Determine save location before fetching anything. F-19: default to the
  // temp directory instead of cwd so attachments don't silently land in the
  // source tree when the caller forgets to pass outputDir; there they go into
  // a private folder (#589). The directory must be inside an allowed base;
  // write only to the resolved path.
  let outputDir;
  try {
    outputDir = outputDirFor(savePath);
  } catch (error) {
    if (!(error instanceof OutputPathError)) throw error;
    return toolError(error.message, { nextStep: error.nextStep });
  }

  try {
    const accessToken = await ensureAuthenticated();

    // First, get attachment metadata to get the filename and content
    const metadataEndpoint = `${prefix}/messages/${idSegment(messageId)}/attachments/${idSegment(attachmentId)}`;
    log.debug(`Fetching attachment metadata: ${attachmentId}`);

    const metadata = await callGraphAPI(
      accessToken,
      'GET',
      metadataEndpoint,
      null,
      {}
    );

    if (!metadata) {
      return toolError('Error: Attachment not found', {
        nextStep: ATTACHMENT_ID_NEXT_STEP,
      });
    }

    // For file attachments, the content is base64 encoded in contentBytes
    if (isFileAttachment(metadata)) {
      const buffer = attachmentBytes(metadata);

      if (!buffer) return missingContent();

      // The filename is sender-controlled (GHSA-755c-c45g-69rv): reduce it
      // to a safe basename and never overwrite or follow a symlink.
      const safeName = safeAttachmentFilename(metadata.name);
      const ext = path.extname(safeName);
      const outputPath = writeInDir(outputDir, (folder) =>
        writeClaimedFile(
          folder,
          safeName.slice(0, safeName.length - ext.length),
          ext.slice(1),
          null,
          buffer
        )
      );

      const sizeKB = (buffer.length / 1024).toFixed(1);

      return {
        content: [
          {
            type: 'text',
            text: `Successfully downloaded attachment:\n\nFilename: ${shownName(metadata)}\nType: ${shownType(metadata)}\nSize: ${sizeKB} KB\n${savedToText(outputPath)}`,
          },
        ],
        _meta: { savedPath: outputPath },
      };
    } else if (metadata['@odata.type'] === '#microsoft.graph.itemAttachment') {
      // Item attachments (embedded emails, calendar items) need different handling
      return toolError(
        `This is an embedded item attachment (${shownName(metadata)}). Item attachments cannot be downloaded as files directly. They contain embedded Outlook items like emails or calendar events.`,
        { nextStep: 'Open the embedded item in Outlook.' }
      );
    } else if (
      metadata['@odata.type'] === '#microsoft.graph.referenceAttachment'
    ) {
      // Reference attachments are links to cloud files
      return {
        content: [
          {
            type: 'text',
            text: `This is a reference attachment (cloud link):\n\nName: ${shownName(metadata)}\nThis attachment is a link to a file stored in the cloud and cannot be downloaded directly.`,
          },
        ],
      };
    } else {
      return toolError(
        `Unknown attachment type: ${inlineText(metadata['@odata.type'])}`,
        { nextStep: 'Open the message in Outlook to check the attachment.' }
      );
    }
  } catch (error) {
    if (error instanceof OutputPathError) {
      return toolError(error.message, { nextStep: error.nextStep });
    }
    return attachmentFailedError(error, args, 'Error downloading attachment');
  }
}

/**
 * Get attachment content as base64 (useful for viewing in Claude)
 * @param {object} args - Tool arguments
 * @param {string} args.messageId - The ID of the email message
 * @param {string} args.attachmentId - The ID of the attachment
 * @returns {object} - MCP response with attachment content
 */
async function handleGetAttachmentContent(args) {
  const { messageId, attachmentId } = args;
  const prefix = buildMailboxPrefix(namedMailbox(args));

  if (!messageId || !attachmentId) {
    return toolError('Error: Both messageId and attachmentId are required', {
      nextStep: ATTACHMENT_ID_NEXT_STEP,
    });
  }

  try {
    const accessToken = await ensureAuthenticated();

    const endpoint = `${prefix}/messages/${idSegment(messageId)}/attachments/${idSegment(attachmentId)}`;
    log.debug(`Fetching attachment content: ${attachmentId}`);

    const response = await callGraphAPI(accessToken, 'GET', endpoint, null, {});

    if (!response) {
      return toolError('Error: Attachment not found', {
        nextStep: ATTACHMENT_ID_NEXT_STEP,
      });
    }

    const contentType = String(response.contentType || '')
      .trim()
      .toLowerCase();
    const name = shownName(response);
    const type = shownType(response);
    const sizeBytes = response.size || 0;
    const sizeKB = (sizeBytes / 1024).toFixed(1);

    // For file attachments, return metadata and indicate content is available
    if (isFileAttachment(response)) {
      // Check if it's a text-based file we can display
      const textTypes = [
        'text/',
        'application/json',
        'application/xml',
        'application/javascript',
      ];
      const isText = textTypes.some((t) => contentType.startsWith(t));

      const bytes = attachmentBytes(response);
      if (!bytes) return missingContent();
      if (bytes.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: `Attachment: ${name}\nType: ${type}\nSize: ${sizeKB} KB\n\nThis file is empty.`,
            },
          ],
        };
      }

      if (isText) {
        const content = decodeAttachment(bytes, contentType);
        return {
          content: [
            {
              type: 'text',
              text: `Attachment: ${name}\nType: ${type}\nSize: ${sizeKB} KB\n\n--- Content ---\n${codeBlock(content)}`,
            },
          ],
        };
      }

      // For binary files, just return metadata
      return {
        content: [
          {
            type: 'text',
            text: `Attachment: ${name}\nType: ${type}\nSize: ${sizeKB} KB\n\nThis is a binary file. Use \`attachments\` action=\`download\` to save it to disk.`,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: `Attachment: ${name}\nType: ${oneLine(response['@odata.type'])}\nSize: ${sizeKB} KB`,
        },
      ],
    };
  } catch (error) {
    return attachmentFailedError(
      error,
      args,
      'Error getting attachment content'
    );
  }
}

module.exports = {
  handleListAttachments,
  handleDownloadAttachment,
  handleGetAttachmentContent,
  // Shared with email/export.js so exported attachments get the same
  // GHSA-755c-c45g-69rv filename hardening.
  safeAttachmentFilename,
  attachmentBytes,
  isFileAttachment,
};
