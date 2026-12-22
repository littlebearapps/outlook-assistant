/**
 * Which formats each file-writing `export` target can produce (#447), and
 * the refusal for any other. Handlers check this before signing in or
 * creating a directory; the tool's `format` description lists the same table.
 */
const { toolError } = require('../utils/tool-error');

/** Formats by `target`. `mime` is an alias for `eml`. */
const TARGET_FORMATS = {
  message: ['mime', 'eml', 'markdown', 'json', 'csv'],
  messages: ['mime', 'eml', 'markdown', 'json', 'csv'],
  conversation: ['eml', 'mbox', 'markdown', 'json', 'html', 'csv'],
};

/** File extension of each format. */
const FORMAT_EXTENSIONS = {
  mime: 'eml',
  eml: 'eml',
  mbox: 'mbox',
  markdown: 'md',
  json: 'json',
  html: 'html',
  csv: 'csv',
};

/**
 * The refusal for a format `target` can't write, or null when it can.
 * @param {'message'|'messages'|'conversation'} target
 * @param {string} format - Lower-case format name
 * @returns {object|null} MCP error response
 */
function formatRefusal(target, format) {
  const supported = TARGET_FORMATS[target];
  if (supported.includes(format)) return null;
  const elsewhere = Object.keys(TARGET_FORMATS).filter((t) =>
    TARGET_FORMATS[t].includes(format)
  );
  const message =
    elsewhere.length > 0
      ? `Format '${format}' is not available for target=${target}. Nothing was exported.`
      : `Unknown format: ${format}. Nothing was exported.`;
  const also =
    elsewhere.length > 0
      ? ` '${format}' is written by ${elsewhere.map((t) => `target=${t}`).join(' and ')}.`
      : '';
  return toolError(message, {
    nextStep: `For target=${target}, retry with \`format\` set to one of: ${supported.join(', ')}.${also}`,
  });
}

module.exports = { TARGET_FORMATS, FORMAT_EXTENSIONS, formatRefusal };
