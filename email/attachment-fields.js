/** Only download saves a file (#605). */
const DESTINATION = ['outputDir', 'savePath'];
const ATTACHMENT_ACTION_FIELDS = {
  tool: 'attachments',
  common: ['action', 'messageId', 'sharedMailbox', 'email'],
  actions: {
    list: [],
    view: ['attachmentId'],
    download: ['attachmentId', ...DESTINATION],
  },
  note: (stray) =>
    stray.some((name) => DESTINATION.includes(name))
      ? ' Nothing was saved. Use action=download with an attachment ID to save a file.'
      : '',
};

module.exports = { ATTACHMENT_ACTION_FIELDS };
