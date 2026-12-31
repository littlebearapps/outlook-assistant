/** Only create and update take the rule's settings (#605). */
const SETTINGS = [
  ...['name', 'displayName', 'isEnabled', 'sequence', 'dryRun'],
  ...[
    'fromAddresses',
    'containsSubject',
    'bodyContains',
    'bodyOrSubjectContains',
  ],
  ...[
    'senderContains',
    'recipientContains',
    'sentToAddresses',
    'hasAttachments',
  ],
  ...['importance', 'sensitivity', 'sentToMe', 'sentOnlyToMe', 'sentCcMe'],
  ...['isAutomaticReply', 'moveToFolder', 'copyToFolder', 'markAsRead'],
  ...['markImportance', 'forwardTo', 'redirectTo', 'assignCategories'],
  ...['stopProcessingRules', 'deleteMessage', 'exceptFromAddresses'],
  ...['exceptSubjectContains', 'exceptSenderContains', 'exceptBodyContains'],
  'exceptHasAttachments',
];
const TARGET = ['ruleId', 'ruleName'];

const RULE_ACTION_FIELDS = {
  tool: 'manage-rules',
  common: ['action'],
  actions: {
    list: ['includeDetails'],
    create: SETTINGS,
    update: [...TARGET, ...SETTINGS],
    reorder: [...TARGET, 'sequence'],
    delete: TARGET,
  },
  // False asks to turn a rule off, even when sent as 0.
  defaults: { isEnabled: true },
  hint: (action, stray) => {
    if (
      ['delete', 'reorder'].includes(action) &&
      (stray.includes('displayName') || stray.includes('name'))
    ) {
      return 'Check which rule the user means. Pass its `ruleId` or `ruleName`.';
    }
    return null;
  },
};

module.exports = { RULE_ACTION_FIELDS };
