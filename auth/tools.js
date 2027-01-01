/**
 * Authentication-related tools for the Outlook Assistant server
 */
const config = require('../config');
const { getAuthErrorHints, authErrorLogLabel } = require('./auth-errors');
const tokenManager = require('./token-manager');
const { wasRefused, renewalProblem } = require('./graph-refusal');
const { signInScopes } = require('./sign-in-response');
const { readTokenFile, TOKEN_FILE_UNREADABLE } = require('./token-file');
const { CLIENT_ID_CHANGED, CLIENT_SECRET_REFUSED } = require('./token-storage');
const {
  CONFIG_FILE_NAME,
  isValidClientId,
  isSameClientId,
  loadSavedClientId,
  saveClientId,
  getEnvClientId,
  getClientIdSource,
} = require('./client-config');
const {
  initiateDeviceCodeFlow,
  pollForToken,
  isScopeConsentError,
  isConsentRequiredError,
} = require('./device-code');
const {
  signInId,
  getPendingCode,
  hasSignedInElsewhere,
  hasFinishedSignIn,
  isPending,
  hasNewerCode,
  savePendingCode,
  clearPendingCode,
  dropPendingCode,
} = require('./pending-code');
const { toolMetadata } = require('../utils/risk-classes');
const { toolError } = require('../utils/tool-error');
const { LIMIT_EXCEPTIONS } = require('../utils/session-limit-text');
const {
  describeSessionLimits,
  resolveSessionLimit,
  RATE_LIMITED_TOOLS,
  getRecipientAllowlist,
} = require('../utils/safety');
const { checkSendAsMailboxes } = require('../utils/mailbox');
const { log, redact } = require('../utils/logger');
const {
  tableCell,
  inlineText,
  inlineTimeZone,
} = require('../utils/response-formatter');
const {
  classifyFailure,
  failureLabel,
  isLongThrottle,
  isOwnError,
  throttleWait,
} = require('../utils/graph-failure');

const SETUP_GUIDE_URL =
  'https://github.com/littlebearapps/outlook-assistant/blob/main/docs/how-to/getting-started/connect-outlook-to-claude.md';
const SAVED_CONFIG_DISPLAY_PATH = `~/${CONFIG_FILE_NAME}`;

/**
 * Error shown when no client ID resolves (no env var, nothing saved). Written
 * for the AI client: it tells it what to ask the user and which call to make.
 * @param {string} [previousClientId] - The ID this sign-in replaced
 * @returns {Promise<object>} - MCP error response
 */
async function buildMissingClientIdResponse(previousClientId) {
  const message =
    'Error: OUTLOOK_CLIENT_ID is not configured, so sign-in cannot start.';
  if (previousClientId !== undefined) {
    const saved = await savedIdAdvice(previousClientId);
    return toolError(`${message}\n\n${saved}`, {
      nextStep: 'Check that this server can read the saved configuration file.',
    });
  }
  return toolError(message, {
    nextStep: [
      '1. Ask the user for the **Application (client) ID** of their Azure app registration (Azure portal → App registrations → their app → Overview). It is a GUID such as `00000000-0000-0000-0000-000000000000`.',
      `2. Call \`auth action=authenticate clientId=<id>\`. The ID is saved to \`${SAVED_CONFIG_DISPLAY_PATH}\` (it is not a secret) and device-code sign-in starts.`,
      '',
      'The client secret is not needed for device-code sign-in (the default); only the browser flow uses it.',
      `No app registration yet? Follow the setup guide: ${SETUP_GUIDE_URL}`,
      'Alternatively, set OUTLOOK_CLIENT_ID in the MCP server environment and restart it.',
    ].join('\n'),
  });
}

/**
 * Validate and save a client ID supplied via `auth action=authenticate`.
 * @param {unknown} clientId
 * @param {boolean} [force]
 * @returns {Promise<{error: object}|{previousClientId?: string}>}
 */
async function applyClientIdArg(clientId, force) {
  if (!isValidClientId(clientId)) {
    return {
      error: toolError(
        'Error: `clientId` is not a valid Azure Application (client) ID.',
        {
          nextStep: [
            'Use the GUID shown as **Application (client) ID** on the app registration Overview page in the Azure portal, e.g. `00000000-0000-0000-0000-000000000000`. Do not use the Directory (tenant) ID, the Object ID or a client secret.',
            `Setup guide: ${SETUP_GUIDE_URL}`,
          ].join('\n'),
        }
      ),
    };
  }

  const env = getEnvClientId();
  if (env && !isSameClientId(env.value, clientId)) {
    return {
      error: toolError(
        `Error: the ${env.name} environment variable is set to a different client ID, and it takes precedence over a saved one, so the \`clientId\` you supplied would be ignored. Nothing was saved.`,
        {
          nextStep: `To use the new ID, change or remove ${env.name} in the MCP server configuration, restart the server, then call \`auth action=authenticate force=true\`.`,
        }
      ),
    };
  }

  // A new ID skips the mailbox check, but only force lets us replace
  // a sign-in we couldn't read (#547).
  if (!force) await require('./index').tokenStorage?.getTokens();
  try {
    // #548: remember only a saved ID. An environment value always wins.
    const previous = env ? env.value : loadSavedClientId();
    const saved = saveClientId(clientId);
    return isSameClientId(previous, saved)
      ? {}
      : { previousClientId: previous };
  } catch (error) {
    return {
      error: toolError(
        `Error: could not save the client ID to ${SAVED_CONFIG_DISPLAY_PATH}: ${error.message}`,
        {
          nextStep:
            'Check that the server can write to its home directory, then try again.',
        }
      ),
    };
  }
}

// #548: undefined means unchanged, an empty string means the first ID.
function savedIdNotice(previousClientId) {
  return previousClientId === undefined
    ? ''
    : `Saved your Azure Application (client) ID to \`${SAVED_CONFIG_DISPLAY_PATH}\`.`;
}

/**
 * Check the file at failure time. The user may already have restored the
 * right ID, or another sign-in may have replaced the session (#548).
 * @param {string} [previousClientId] - The ID this sign-in replaced
 * @returns {Promise<string>} What was saved and whether it affects renewal
 */
async function savedIdAdvice(previousClientId) {
  const saved = savedIdNotice(previousClientId);

  const { tokens } = await readTokenFile(config.AUTH_CONFIG.tokenStorePath);
  const current = config.AUTH_CONFIG.clientId;
  const issuedTo = tokens?.client_id;
  const restored =
    isValidClientId(previousClientId) &&
    isSameClientId(previousClientId, current);
  const notice = restored
    ? `${saved} The earlier ID is already in effect.`
    : saved;

  // A replaced ID might itself be a typo. Only the session knows its app (#548).
  if (!isValidClientId(issuedTo)) {
    if (!saved || restored) return notice;
    const replaced = isValidClientId(previousClientId)
      ? ` It replaced \`${previousClientId.trim()}\`.`
      : '';
    return `${saved}${replaced} To supply another ID, call \`auth action=authenticate clientId=<id>\`.`;
  }

  // Browser sessions have no auth_method and need this server's secret (#528).
  const canTry =
    tokens.refresh_token &&
    (tokens.auth_method === 'device-code' || config.AUTH_CONFIG.clientSecret);
  const check = 'Check with `auth action=status`.';
  if (isSameClientId(issuedTo, current)) {
    return saved && canTry
      ? `${notice} The saved session is still in place and can renew if it hasn't ended. ${check}`
      : notice;
  }

  const env = getEnvClientId();
  const restore = env
    ? `To go back, set ${env.name} to \`${issuedTo.trim()}\` and restart the server.`
    : `To go back, call \`auth action=authenticate clientId=${issuedTo.trim()}\`.`;
  const advice = canTry
    ? `The saved session can't be renewed with the new ID. ${restore} If it hasn't ended, it can renew again without finishing another sign-in. ${check}`
    : restore;
  return notice ? `${notice} ${advice}` : advice;
}

/**
 * Client ID row for `auth about`. The ID itself is never shown.
 * @returns {string}
 */
function describeClientIdStatus() {
  const source = getClientIdSource();
  if (source === 'env') {
    return `Configured (environment: ${getEnvClientId().name})`;
  }
  if (source === 'saved') {
    return `Configured (saved in ${SAVED_CONFIG_DISPLAY_PATH})`;
  }
  return 'Not set (run `auth action=authenticate clientId=<Application (client) ID>`)';
}

// Dynamic tool count — set by index.js after TOOLS array is built
let _toolCount = 0;
function setToolCount(count) {
  _toolCount = count;
}

/**
 * Prefer the current token's scope over the refresh list (#547).
 * Full-URI forms such as
 * `https://graph.microsoft.com/Mail.Read` are reduced to the bare scope name.
 * @param {object|null} tokens
 * @returns {string[]|null} - null when no token is stored
 */
function grantedScopesOf(tokens) {
  if (!tokens) return null;
  const raw = signInScopes(
    tokens.scope,
    Array.isArray(tokens.granted_scopes) ? tokens.granted_scopes : []
  );
  return raw.map((scope) => String(scope).split('/').pop()).filter(Boolean);
}

/**
 * Human-readable shared-mailbox status for `auth about`.
 * @param {string[]|null|undefined} granted - Granted scopes, null when
 *   signed out, undefined when the token store couldn't be read
 * @returns {string}
 */
function describeSharedMailboxStatus(granted) {
  if (config.SHARED_MAILBOX_MODE === 'off' || !config.SHARED_SCOPES.length) {
    return 'Disabled (opt-in, work/school only: set `OUTLOOK_SHARED_MAILBOX=read`, `=true` or `=send`, restart, then `auth action=authenticate force=true`)';
  }
  const lowerGranted = (granted || []).map((s) => s.toLowerCase());
  const parts = config.SHARED_SCOPES.map(
    (scope) =>
      `${scope} ${lowerGranted.includes(scope.toLowerCase()) ? 'granted' : 'not granted'}`
  );
  // The setting decides this, whatever the scopes are.
  const limit =
    config.SHARED_MAILBOX_MODE === 'read'
      ? '. Reading only: changes to shared mailboxes are refused'
      : '';
  if (granted === undefined) {
    return `Enabled (${config.SHARED_MAILBOX_MODE}): grants unknown (the stored token couldn't be read)${limit}`;
  }
  let status = `Enabled (${config.SHARED_MAILBOX_MODE}): ${parts.join(', ')}`;
  if (!granted) {
    status += ' (not signed in)';
  } else if (parts.some((p) => p.endsWith('not granted'))) {
    status +=
      ' (re-authenticate with `auth action=authenticate force=true`; personal accounts cannot be granted these)';
  }
  return `${status}${limit}`;
}

/**
 * OUTLOOK_SEND_AS_MAILBOXES status for `auth about`: whether a list is set
 * and how many valid addresses it has, never the addresses themselves.
 * @returns {string}
 */
function describeSendAsMailboxes() {
  const list = checkSendAsMailboxes();
  const problem = list?.problem ? `. ⚠ ${list.problem}` : '';
  if (config.SHARED_MAILBOX_MODE !== 'send') {
    return list
      ? `${list.valid} listed, not in use (only with OUTLOOK_SHARED_MAILBOX=send)${problem}`
      : 'Not in use (only with OUTLOOK_SHARED_MAILBOX=send)';
  }
  return list
    ? `${list.valid} listed (OUTLOOK_SEND_AS_MAILBOXES): send-email and draft may act only as those${problem}`
    : 'Not set: send-email and draft may act as any mailbox you hold Send As or Send on Behalf on (recommended: set OUTLOOK_SEND_AS_MAILBOXES)';
}
const NOT_SIGNED_IN = 'Not authenticated (run `auth action=authenticate`)';

/** The session can't be renewed because the client ID was changed (#484). */
function isClientIdChanged(error) {
  return isOwnError(error) && error.code === CLIENT_ID_CHANGED;
}

/** Microsoft refused to renew the session over the client secret (#528). */
function isSecretRefused(error) {
  return isOwnError(error) && error.code === CLIENT_SECRET_REFUSED;
}

/**
 * The session can't be renewed until a setting is fixed (#484, #528). It isn't
 * a sign-out, but a new sign-in may be the way out, so one must be able to
 * start.
 */
function needsSettingFixed(error) {
  return isClientIdChanged(error) || isSecretRefused(error);
}

/** The same while its access token still works, for `status` and `about`. */
const CLIENT_ID_CHANGED_NOTE =
  'The Azure Application (client) ID has changed since the last sign-in, so this session ends when its access token expires. To sign in with the new ID, call `auth action=authenticate force=true`; to keep this session, go back to the earlier ID.';

/**
 * Mailbox row for `auth about` when the token or `GET /me` failed (#411).
 * Only a missing token or a 401 means signed out; any other failure (an
 * outage, throttling, a 403) names its status and code, never the response
 * body, so a Graph outage doesn't send the caller to sign in again.
 * @param {unknown} error
 * @returns {string}
 */
function describeMailboxFailure(error) {
  if (error?.message === 'Authentication required') return NOT_SIGNED_IN;
  if (
    needsSettingFixed(error) ||
    (isOwnError(error) && error.code === TOKEN_FILE_UNREADABLE)
  ) {
    return `${error.message} ${error.nextStep}`;
  }
  const kind = classifyFailure(error);
  if (kind === 'auth') return NOT_SIGNED_IN;
  log.debug(`auth about: GET me failed: ${redact(error?.message)}`);
  const lead = `Couldn't read the mailbox (${failureLabel(error)}).`;
  if (kind === 'forbidden') {
    return `${lead} Microsoft Graph refused the request: a permission or policy decision, not a sign-out.`;
  }
  // Throttled for longer than the client waits: the wait Graph asked for
  // (#419, N3).
  const retry = isLongThrottle(error)
    ? `Microsoft Graph asked to wait ${throttleWait(error.retryAfter)}, so wait at least that long, then retry.`
    : 'retry in a minute.';
  return `${lead} Still signed in, so don't re-authenticate: ${retry}`;
}

/**
 * The signed-in mailbox, as "Name <address>". Asks Microsoft Graph, so it
 * also shows that the session works.
 * @returns {Promise<string>}
 */
async function readMailboxIdentity() {
  const { ensureAuthenticated } = require('./index');
  const { callGraphAPI } = require('../utils/graph-api');
  const token = await ensureAuthenticated();
  const me = await callGraphAPI(token, 'GET', 'me', null, {
    $select: 'userPrincipalName,mail,displayName',
  });
  const upn = me.mail || me.userPrincipalName;
  return me.displayName ? `${me.displayName} <${upn}>` : upn;
}

/**
 * Granted-scopes line for `auth about`.
 * @param {string[]|null|undefined} granted - undefined: token store unreadable
 * @returns {string}
 */
function describeGrantedScopes(granted) {
  if (granted === undefined) {
    return "unknown (the stored token couldn't be read)";
  }
  if (!granted) return 'not signed in';
  return (
    granted
      .filter((s) => s !== 'offline_access')
      .map((s) => inlineText(s))
      .join(', ') || 'none recorded'
  );
}

/**
 * About tool handler
 * @returns {object} - MCP response
 */
async function handleAbout() {
  const scopes = config.AUTH_CONFIG.scopes.filter(
    (s) => s !== 'offline_access'
  );
  const testMode = config.USE_TEST_MODE ? 'Enabled' : 'Disabled';
  // A cap on any rate-limited tool counts as configured (#302).
  const sessionLimits = describeSessionLimits();
  const rateLimitConfigured = Object.keys(RATE_LIMITED_TOOLS).some(
    (tool) => resolveSessionLimit(tool).limit !== null
  );
  // Match the normalization used by recipient enforcement: separators and
  // whitespace alone do not create an effective allowlist.
  const allowlistConfigured = Boolean(getRecipientAllowlist());
  const rateLimit = rateLimitConfigured
    ? `${sessionLimits.join('; ')}. ${LIMIT_EXCEPTIONS}`
    : 'Unlimited (no limit set; 0 would block)';
  const allowlist = allowlistConfigured
    ? process.env.OUTLOOK_ALLOWED_RECIPIENTS
    : 'None (all recipients allowed)';

  // F-2: surface the authenticated user's email so callers and AI
  // agents can confirm which mailbox is connected. Uses a single
  // GET /me round-trip when a valid token is available; degrades
  // gracefully when not authenticated.
  let identity;
  let mailboxError;
  try {
    identity = await readMailboxIdentity();
  } catch (error) {
    mailboxError = error;
    identity = describeMailboxFailure(error);
  }

  // The mailbox check may have just refreshed the scopes (#547).
  let granted;
  let clientIdNote = '';
  const { tokenStorage } = require('./index');
  if (mailboxError?.code !== TOKEN_FILE_UNREADABLE) {
    try {
      granted = grantedScopesOf(await tokenStorage?.getTokens());
      if (
        tokenStorage?.isClientIdChanged() &&
        !isClientIdChanged(mailboxError)
      ) {
        clientIdNote = `. ${CLIENT_ID_CHANGED_NOTE}`;
      }
    } catch (error) {
      log.debug(`Reading the token store failed: ${redact(error?.message)}`);
    }
  }

  const lines = [
    `# Outlook Assistant Server v${config.SERVER_VERSION}\n`,
    `Provides access to Microsoft Outlook email, calendar, and contacts through Microsoft Graph API.\n`,
    `## Diagnostics\n`,
    `| Setting | Value |`,
    `|---------|-------|`,
    `| Mailbox | ${tableCell(identity)} |`,
    `| Client ID | ${describeClientIdStatus()}${clientIdNote} |`,
    `| Audience | ${tableCell(config.AUTH_CONFIG.shownAudience)} |`,
    `| Tools | ${_toolCount} across 9 modules |`,
    `| Modules | auth, email, calendar, folder, rules, contacts, categories, settings, advanced |`,
    `| Timezone | ${tableCell(inlineTimeZone(config.DEFAULT_TIMEZONE))} |`,
    `| Test Mode | ${testMode} |`,
    `| Session limits | ${tableCell(rateLimit)} |`,
    `| Recipient Allowlist | ${tableCell(allowlist)} |`,
    `| Read-only mode | ${config.READ_ONLY ? 'On (OUTLOOK_READ_ONLY): only read tools and actions run' : 'Off (set OUTLOOK_READ_ONLY=true and restart to refuse every change)'} |`,
    `| Scopes | ${scopes.length} configured |`,
    `| Shared mailboxes | ${describeSharedMailboxStatus(granted)} |`,
    `| Send-as mailboxes | ${describeSendAsMailboxes()} |`,
    ``,
    `**Configured scopes**: ${scopes.join(', ')}`,
    `**Granted scopes**: ${describeGrantedScopes(granted)}`,
  ];

  // F-1 / F-48: warn when no safety belts are wired up. AI-assisted
  // sending is significantly safer with a session rate limit and a
  // recipient allowlist; both are off by default.
  if (!rateLimitConfigured || !allowlistConfigured) {
    const missingSafeguards = [
      ...(!rateLimitConfigured ? ['rate limit'] : []),
      ...(!allowlistConfigured ? ['recipient allowlist'] : []),
    ];
    lines.push('');
    lines.push('## ⚠ Safety Belts Not Configured\n');
    lines.push(
      `No ${missingSafeguards.join(' or ')} is set. For safer AI-assisted sending, add to your \`.mcp.json\` env block:`
    );
    lines.push('```');
    if (!rateLimitConfigured) {
      lines.push(
        'OUTLOOK_MAX_EMAILS_PER_SESSION=10   # 0 blocks sending; unset = no limit'
      );
    }
    if (!allowlistConfigured) {
      lines.push(
        'OUTLOOK_ALLOWED_RECIPIENTS=your-domain.com,trusted@example.com'
      );
    }
    lines.push('```');
  }

  return {
    content: [
      {
        type: 'text',
        text: lines.join('\n'),
      },
    ],
  };
}

/**
 * For `authenticate` without `force`: the `response` when a session already
 * works, or none when a sign-in is needed: nobody is signed in, the session
 * belongs to an earlier client ID or can't be renewed without a client secret
 * (`secretRefused` says why), or Microsoft Graph rejects the token. Other Graph
 * failures don't mean signed out.
 * @returns {Promise<{response?: object, secretRefused?: string}>}
 */
async function alreadySignedIn() {
  let who = '';
  try {
    who = ` as ${await readMailboxIdentity()}`;
  } catch (error) {
    if (isSecretRefused(error)) return { secretRefused: error.message };
    if (isClientIdChanged(error)) return {};
    // A read failure or outage needs attention before starting over (#547).
    if (isOwnError(error)) throw error;
    if (describeMailboxFailure(error) === NOT_SIGNED_IN) return {};
  }
  const text = `Already signed in${who}, so no new sign-in was started. To switch accounts, use a changed client ID, pick up new permissions or replace a session that isn't working, call \`auth action=authenticate force=true\`.`;
  return { response: { content: [{ type: 'text', text }] } };
}

/**
 * Authentication tool handler — supports browser redirect and device code flow.
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleAuthenticate(args) {
  // For test mode, create a test token
  if (config.USE_TEST_MODE) {
    tokenManager.createTestTokens();
    return {
      content: [
        {
          type: 'text',
          text: 'Successfully authenticated with Microsoft Graph API (test mode)',
        },
      ],
    };
  }

  // Optional runtime client ID (for clients that can't set env vars, e.g.
  // plugin marketplaces): validate, refuse if an env var would override it,
  // save, then carry on with the normal flow.
  // null / blank counts as not supplied: some clients send empty optionals.
  let applied;
  const suppliedClientId = args?.clientId;
  if (
    suppliedClientId !== undefined &&
    suppliedClientId !== null &&
    String(suppliedClientId).trim() !== ''
  ) {
    applied = await applyClientIdArg(suppliedClientId, args.force);
    if (applied.error) return applied.error;
  }

  let secretRefused;
  if (args?.force) {
    // Keep the old session until sign-in finishes (#430). Renewing it
    // still requires its original client ID (#548).
    await dropPendingCode();
  } else if (!applied) {
    // Supplying a client ID asks for a sign-in with it, whatever the current
    // session was issued to.
    const session = await alreadySignedIn();
    if (session.response) return session.response;
    ({ secretRefused } = session);
  }

  const method = args?.method || config.AUTH_CONFIG.defaultAuthMethod;

  if (method === 'device-code') {
    return handleDeviceCodeAuth(applied?.previousClientId);
  }

  // Browser redirect flow (existing behaviour)
  const clientId = config.AUTH_CONFIG.clientId;
  if (!clientId) {
    return buildMissingClientIdResponse(applied?.previousClientId);
  }
  const authUrl = `${config.AUTH_CONFIG.authServerUrl}/auth?client_id=${encodeURIComponent(clientId)}`;
  const lines = [];
  const savedPrefix = savedIdNotice(applied?.previousClientId);
  if (savedPrefix) {
    lines.push(savedPrefix, '');
  }
  lines.push(
    `Authentication required. Please visit the following URL to authenticate with Microsoft: ${authUrl}\n\nAfter authentication, you will be redirected back to this application.\n\nNote: The auth server must be running on port 3333. If working remotely, consider using method=device-code instead.`
  );
  // The link works whatever this server's secret is, but the session it gives
  // can't be renewed without the right one (#528).
  const secretProblem =
    secretRefused ||
    (!config.AUTH_CONFIG.clientSecret &&
      'OUTLOOK_CLIENT_SECRET is not set for this MCP server.');
  if (secretProblem) {
    lines.push(
      '',
      `${secretProblem} The auth server signs the user in with its own copy, and this server needs the same one to renew the session: until that is corrected, a browser sign-in stops working after about an hour. Ask the user to set the secret's Value in this server's settings and restart it (not to paste it in the chat), or use method=device-code, which needs no secret.`
    );
  }
  if (getClientIdSource() !== 'env') {
    lines.push(
      '',
      'The browser flow also needs the client secret: the auth server (`npm run auth-server`) reads OUTLOOK_CLIENT_ID and OUTLOOK_CLIENT_SECRET from its own environment, not the saved client ID. Its client ID must be the same as the saved one, or it refuses this link. Device-code sign-in (the default) needs only the client ID.'
    );
  }
  return {
    content: [
      {
        type: 'text',
        text: lines.join('\n'),
      },
    ],
  };
}

/**
 * Device code flow step 1 — request a code for the user to enter.
 * Returns the code + URL immediately. Call device-code-complete to finish.
 * @param {string} [previousClientId] - The ID this sign-in replaced (#548)
 * @returns {Promise<object>} - MCP response
 */
function handleDeviceCodeAuth(previousClientId) {
  log.debug('[AUTH] Starting device code flow...');
  return initiateDeviceCode(
    config.AUTH_CONFIG.clientId,
    'full',
    previousClientId
  );
}

/**
 * Request a device code and keep it for completion.
 * @param {string} clientId - The app that started this sign-in, even on fallback (#548)
 * @param {'full'|'base'} scopesUsed - Configured scopes or standard permissions only
 * @param {string} [previousClientId] - The ID this sign-in replaced
 * @param {object} [replaces] - The pending code rejected at completion. Only
 *   replace that code, keeping any newer sign-in intact (#427).
 * @returns {Promise<object>} MCP sign-in instructions or a tool error
 */
async function initiateDeviceCode(
  clientId,
  scopesUsed,
  previousClientId,
  replaces
) {
  if (!clientId) return buildMissingClientIdResponse(previousClientId);
  const scopes =
    scopesUsed === 'base'
      ? config.AUTH_CONFIG.fallbackScopes
      : config.AUTH_CONFIG.scopes;

  // Catch request errors here so clients see the cause and how to fix it
  // even when a connector blocks the request before sign-in (#213).
  let response;
  try {
    response = await initiateDeviceCodeFlow(clientId, scopes);
  } catch (error) {
    // The `.Shared` scopes can also be rejected when the code is requested
    // (before sign-in). Same single fallback as at completion.
    if (
      config.SHARED_SCOPES.length > 0 &&
      scopesUsed === 'full' &&
      !isConsentRequiredError(error) &&
      isScopeConsentError(error)
    ) {
      log.debug(
        '[AUTH] Shared-mailbox scopes rejected at device-code request; retrying with base scopes.'
      );
      return initiateDeviceCode(clientId, 'base', previousClientId);
    }
    return buildDeviceCodeErrorResponse(error, {
      scopesUsed,
      previousClientId,
    });
  }

  // Store in memory and persist to disk. The client ID is recorded because
  // the device code is bound to it: completion must poll with the same one.
  const code = {
    deviceCode: response.deviceCode,
    interval: response.interval,
    expiresIn: response.expiresIn,
    expiresAt: Date.now() + response.expiresIn * 1000,
    // A fallback continues the original sign-in, even after restart (#550).
    signInStartedAt: replaces?.signInStartedAt ?? replaces?.issuedAt,
    scopesUsed,
    clientId,
    previousClientId,
  };
  const state = await savePendingCode(code, replaces);
  if (state === 'replaced') {
    return deviceCodeFailure(
      'This sign-in was replaced by a later one.',
      replaces,
      {
        nextStep:
          'If you still need to sign in, call `auth` with action=authenticate.',
      }
    );
  }

  // Never log the user code: it is for the user (via the tool result) only.
  log.debug(
    `[AUTH] Device code issued (${scopesUsed} scopes), expires in ${response.expiresIn}s`
  );

  const lines = [];
  const saved = savedIdNotice(previousClientId);
  if (saved) lines.push(saved, '');
  if (scopesUsed === 'base') {
    lines.push(
      replaces
        ? "Your account doesn't support shared-mailbox access; enter this new code to finish signing in."
        : "Your account doesn't support shared-mailbox access; signing in with the standard scopes instead.",
      ''
    );
  }
  if (state === 'memory') {
    lines.push(
      "This code couldn't be saved. It works only until this server restarts. Finish signing in during this session.",
      ''
    );
  }
  lines.push(
    `## Device Code Authentication\n`,
    `Visit: **${response.verificationUri}**`,
    `Enter code: **${response.userCode}**\n`,
    `The code expires in ${Math.floor(response.expiresIn / 60)} minutes.\n`,
    // Microsoft's email page drops the device code when a personal account's
    // passkey is picked there, then redirects to the app's own address (#480).
    'Tell the user, along with the code:',
    "- On Microsoft's email page, type the email address and select **Next**. Don't pick a passkey suggested on that page: sign-in can stop before it finishes. Using a passkey on the next page is fine.",
    '- A page saying it "could be a sign of a phishing attempt", or "This is not the right page", usually means sign-in didn\'t finish. Open the link again, enter the same code and type the email address. If the code has expired or `device-code-complete` returned an error, get a new code with `action=authenticate`.\n',
    `After entering the code and signing in, call this tool again with \`action=device-code-complete\` to finish authentication.`
  );

  return {
    content: [
      {
        type: 'text',
        text: lines.join('\n'),
      },
    ],
  };
}

// Consent is remediable at either step. A fallback code never requested
// shared permissions, even when shared mailboxes are enabled (#548).
function consentAdvice(scopesUsed) {
  const shared = scopesUsed === 'full' && config.SHARED_SCOPES.length > 0;
  const scopes = shared
    ? ` for the shared-mailbox scopes (${config.SHARED_SCOPES.join(', ')})`
    : '';
  const advice = `An administrator may need to grant consent${scopes}, or re-run \`auth action=authenticate force=true\` and approve every requested permission.`;
  return shared
    ? `${advice} If your organisation will not consent to them, unset OUTLOOK_SHARED_MAILBOX and restart the server to sign in with the standard scopes. No scopes were changed — your configured capability is unchanged.`
    : advice;
}

/**
 * Give the same advice for a failed code request or poll (#548).
 * @param {Error} error - The sign-in failure, with OAuth details when available
 * @param {object} flow - The pending code or the request's scopesUsed and previousClientId
 * @returns {Promise<object>} MCP tool error with the next step
 */
function buildDeviceCodeErrorResponse(error, flow) {
  const raw = error.message || String(error);
  const env = getEnvClientId();
  // Only a validated GUID is safe to match as a case-insensitive pattern.
  const hidden = isValidClientId(env?.value)
    ? new RegExp(env.value, 'gi')
    : env?.value;
  const msg = hidden ? raw.replaceAll(hidden, '<id>') : raw;
  const code = error.code;
  const step = flow.deviceCode ? 'device-code-complete' : 'device-code';
  log.note('auth', authErrorLogLabel(`${step}-failed`, error));
  log.debug(`[AUTH] ${step} failed: ${msg}`);

  if (isOwnError(error)) {
    return deviceCodeFailure(msg, flow, { nextStep: error.nextStep });
  }
  if (isConsentRequiredError(error)) {
    return deviceCodeFailure(
      'Authentication failed: consent was not granted (AADSTS65001).',
      flow,
      { hints: consentAdvice(flow.scopesUsed) }
    );
  }

  const oauth = error.oauth?.error;
  const hints = getAuthErrorHints(
    typeof oauth === 'string' ? `${oauth} ${msg}` : msg,
    { deviceCode: true }
  );

  if (
    code === 'ENOTFOUND' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    /timed out|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ECONNRESET|network|could not be read/i.test(
      msg
    )
  ) {
    hints.push(
      'Could not reach `login.microsoftonline.com`. Outbound network access may be blocked in this environment (e.g. a sandboxed connector or corporate proxy). Check egress/firewall/proxy settings.'
    );
  }

  // The caller needs the app, trace and correlation IDs for support (#548).
  const detail = inlineText(redact(msg, { keepId: isValidClientId }));
  const message = flow.deviceCode
    ? `Authentication failed: ${detail}`
    : `## Device Code Authentication Failed\n\nError: ${detail}`;
  return deviceCodeFailure(message, flow, { hints });
}

/** Make the session the tools share read the token file at its next use. */
function forgetSharedSession() {
  const { tokenStorage } = require('./index');
  tokenStorage?.forgetCachedSession();
}

/**
 * The answer once the sign-in with `code` is saved. A newer code is kept: it
 * may be for another account or client ID, or already entered (#427).
 * @param {object} code
 * @param {string} [replacedMethod] - A sign-in completed meanwhile (#550)
 * @returns {object} - MCP response
 */
function deviceCodeSuccess(code, replacedMethod) {
  const overlap = replacedMethod
    ? ` This replaced a ${replacedMethod} sign-in completed while the code was pending. Run \`auth action=about\` to see which mailbox is in use now.`
    : '';
  const newerNote = hasNewerCode(code)
    ? ' This was an earlier device code: a newer one is still waiting. Ignore it, unless it was meant for a different account or client ID; then finish it with `auth` action=device-code-complete.'
    : '';
  return {
    content: [
      {
        type: 'text',
        text: `Authentication successful! Tokens saved. You can now use Outlook tools.${overlap}${newerNote}`,
      },
    ],
  };
}

/**
 * The error for a sign-in that ended without tokens. If a newer code was
 * issued meanwhile, that one can still be finished (#427).
 * @param {string} message
 * @param {object} code - The code this sign-in used
 * @param {object} [options]
 * @returns {Promise<object>} MCP error response
 */
async function deviceCodeFailure(message, code, { nextStep, hints } = {}) {
  const saved = await savedIdAdvice(code.previousClientId);
  if (code.deviceCode && hasNewerCode(code)) {
    nextStep =
      'A newer device code is waiting: once the user has entered that one, call `auth` with action=device-code-complete.';
  }
  if (!nextStep && !hints?.length) {
    nextStep =
      'Check the sign-in error with the user before starting `auth action=authenticate` again.';
  }
  return toolError(saved ? `${message}\n\n${saved}` : message, {
    nextStep: [nextStep, hints],
  });
}

/**
 * Device code flow step 2 — poll until the user completes authentication.
 * Uses the code this process issued last, or else the one in the shared file.
 * Another may be issued while this one is polled, so only this one is cleared
 * at the end (#427).
 * @returns {object} - MCP response
 */
async function handleDeviceCodeComplete() {
  const pending = await getPendingCode();
  if (!pending && (await hasFinishedSignIn())) {
    const { tokenStorage: shared } = require('./index');
    // The code was used, but the session it gave may have ended (#547).
    const token = await shared.getValidAccessToken();
    if (wasRefused(token)) return refusedTokenError(token, shared);
    if (!token) {
      return toolError(
        'This device code has been used and the session it gave has ended.',
        {
          nextStep: 'Sign in again with `auth action=authenticate`.',
        }
      );
    }
    return {
      content: [
        {
          type: 'text',
          text: 'Sign-in already worked: the saved session came from this device code. You can now use Outlook tools.',
        },
      ],
    };
  }
  if (!pending) {
    return toolError('No pending device code flow.', {
      nextStep: 'Start one with the `auth` tool with action=authenticate.',
    });
  }

  if (Date.now() > pending.expiresAt) {
    await clearPendingCode(pending);
    return deviceCodeFailure('Device code has expired.', pending, {
      nextStep:
        'If you still need to sign in, call `auth action=authenticate` (add force=true to replace a session that still works).',
    });
  }

  // Poll with the client ID the code was issued to (older state files don't
  // record it, so fall back to the current one).
  const clientId = pending.clientId || config.AUTH_CONFIG.clientId;
  if (!clientId) {
    await clearPendingCode(pending);
    return buildMissingClientIdResponse(pending.previousClientId);
  }
  const scopesUsed = pending.scopesUsed || 'full';
  // The scopes we attempted — used as the granted_scopes fallback when the
  // token response omits `scope`.
  const attemptedScopes =
    scopesUsed === 'base'
      ? config.AUTH_CONFIG.fallbackScopes
      : config.AUTH_CONFIG.scopes;

  try {
    log.debug('[AUTH] Polling for device code completion...');
    const tokenResponse = await pollForToken(
      clientId,
      pending.deviceCode,
      pending.interval,
      (pending.expiresAt - Date.now()) / 1000
    );

    // Save tokens using TokenStorage — mark as device-code auth
    const TokenStorage = require('./token-storage');
    const tokenStorage = new TokenStorage({
      clientId,
      clientSecret: config.AUTH_CONFIG.clientSecret,
      tokenStorePath: config.AUTH_CONFIG.tokenStorePath,
      scopes: config.AUTH_CONFIG.scopes,
      tokenEndpoint: config.AUTH_CONFIG.tokenEndpoint,
    });

    // Persist the GRANTED scopes so token refresh re-requests exactly what was
    // granted (not the full configured set) — otherwise a base-only fallback
    // would re-request `.Shared` on refresh ~1h later and log the user out.
    const grantedScopes = signInScopes(tokenResponse.scope, attemptedScopes);

    tokenStorage.tokens = {
      access_token: tokenResponse.access_token,
      refresh_token: tokenResponse.refresh_token,
      expires_in: tokenResponse.expires_in,
      expires_at: Date.now() + tokenResponse.expires_in * 1000,
      scope: tokenResponse.scope,
      granted_scopes: grantedScopes,
      token_type: tokenResponse.token_type,
      auth_method: 'device-code',
      client_id: clientId,
      sign_in_id: signInId(pending),
      sign_in_started_at: pending.signInStartedAt ?? pending.issuedAt,
    };
    // First: the code has been used, so these are the only tokens it gives.
    const saved = await tokenStorage._saveTokensToFile({ pending });
    await clearPendingCode(pending);

    if (saved === false) {
      const method =
        tokenStorage.tokens.auth_method === 'device-code'
          ? 'device-code'
          : 'browser';
      return deviceCodeFailure(
        `This older device code was discarded. The newer ${method} sign-in was kept. Check it with \`auth action=status\`.`,
        pending,
        {
          hints:
            'To switch accounts, call `auth action=authenticate force=true` and finish only that new code.',
        }
      );
    }

    // A discarded code must leave an unsaved refresh in memory (#430, #550).
    forgetSharedSession();
    log.debug('[AUTH] Device code flow completed successfully.');

    return deviceCodeSuccess(pending, pending.replacedMethod);
  } catch (error) {
    // Another call polled the same code and was given the tokens (#490).
    if (await hasSignedInElsewhere(pending, error)) {
      await clearPendingCode(pending);
      forgetSharedSession();
      return deviceCodeSuccess(pending);
    }

    // Scope-consent rejection while attempting the FULL set → re-issue with
    // base scopes. This is the personal-account path: one extra device code.
    // Only meaningful when shared-mailbox support is on: with the flag off the
    // attempted set already IS the base set, so there is nothing to drop.
    // Consent-required (AADSTS65001) is checked first: it is remediable and
    // must surface below, never trigger a silent downgrade.
    if (
      config.SHARED_SCOPES.length > 0 &&
      scopesUsed === 'full' &&
      !isConsentRequiredError(error) &&
      isScopeConsentError(error) &&
      isPending(pending)
    ) {
      log.debug(
        '[AUTH] Shared-mailbox scopes rejected; falling back to base scopes.'
      );
      // Not cleared here: initiateDeviceCode replaces it.
      try {
        const fallbackResponse = await initiateDeviceCode(
          clientId,
          'base',
          pending.previousClientId,
          pending
        );
        // initiateDeviceCode reports its own failures as { isError: true }
        // instead of throwing. Clear the rejected full-scope pending state so
        // a later completion attempt doesn't retry it.
        if (fallbackResponse && fallbackResponse.isError) {
          await clearPendingCode(pending);
        }
        return fallbackResponse;
      } catch (reissueError) {
        await clearPendingCode(pending);
        return buildDeviceCodeErrorResponse(reissueError, {
          ...pending,
          scopesUsed: 'base',
        });
      }
    }

    await clearPendingCode(pending);
    return buildDeviceCodeErrorResponse(error, pending);
  }
}

// A 401 alone cannot tell us whether the session has ended (#547).
function refusedTokenError(token, storage) {
  const problem = renewalProblem(token);
  const message = 'Microsoft Graph refused the access token on the last call.';
  if (problem === 'invalid_grant') {
    return toolError(`${message} Microsoft refused to renew the session.`, {
      nextStep: 'Sign in again with `auth action=authenticate`.',
    });
  }
  const retry = problem ? 'Wait a minute and retry' : 'Try again';
  const advice = storage.isClientIdChanged()
    ? CLIENT_ID_CHANGED_NOTE
    : 'If it keeps happening, sign in again with `auth action=authenticate force=true`.';
  return toolError(problem ? `${message} ${problem.message}` : message, {
    nextStep: `${retry} or run \`auth action=about\` to check the mailbox. ${advice}`,
  });
}

/**
 * Check local status and renew if due, without calling Graph (#547).
 * @returns {object} - MCP response
 */
async function handleCheckAuthStatus() {
  log.debug('[CHECK-AUTH-STATUS] Starting authentication status check');

  // The session every tool uses, refreshed if it has expired. A separate
  // instance could use up a refresh token this one still needs (#424).
  const { tokenStorage } = require('./index');
  const accessToken = await tokenStorage.getValidAccessToken();

  if (!accessToken) {
    log.debug('[CHECK-AUTH-STATUS] No valid access token');
    const text =
      getClientIdSource() === 'none'
        ? `Not authenticated. No Azure Application (client) ID is configured yet: ask the user for the Application (client) ID of their Azure app registration, then call \`auth action=authenticate clientId=<id>\`. Setup guide: ${SETUP_GUIDE_URL}`
        : 'Not authenticated';
    return {
      content: [{ type: 'text', text }],
    };
  }

  if (wasRefused(accessToken)) {
    return refusedTokenError(accessToken, tokenStorage);
  }

  const expiresAt = tokenStorage.getExpiryTime();
  const expiresIn = expiresAt
    ? Math.round((expiresAt - Date.now()) / 60000)
    : 'unknown';

  log.debug(
    `[CHECK-AUTH-STATUS] Authenticated, token expires in ~${expiresIn} min`
  );

  const note = tokenStorage.isClientIdChanged()
    ? `\n\n${CLIENT_ID_CHANGED_NOTE}`
    : '';
  return {
    content: [
      {
        type: 'text',
        text: `Authenticated and ready (token expires in ~${expiresIn} minutes)${note}`,
      },
    ],
  };
}

// Tool definitions
const authTools = [
  {
    name: 'auth',
    description:
      'Manage authentication with the Microsoft Graph API. action=`status` (default) returns the current auth state, renewing an expired access token or trying to renew one Graph refused; call it first to check before other tools. action=`authenticate` starts sign-in: `method: "device-code"` (default, works headlessly) returns a code + URL for the user to visit; `method: "browser"` uses the local auth server on :3333 (run `npm run auth-server` first). With a working session, pass `clientId` or `force: true` to start sign-in again. Only force drops any pending code first. If sign-in reports that OUTLOOK_CLIENT_ID is not configured, ask the user for their Azure Application (client) ID and pass it as `clientId`. action=`device-code-complete` finishes device-code sign-in once the browser shows it succeeded. action=`about` returns server version, configured audience, scope list and other diagnostics. Tokens persist to `~/.outlook-assistant-tokens.json` and survive server restarts.',
    ...toolMetadata('auth', 'Authentication'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'authenticate', 'device-code-complete', 'about'],
          description: 'Action to perform (default: status)',
        },
        method: {
          type: 'string',
          enum: ['device-code', 'browser'],
          description:
            'Auth method for action=authenticate. device-code (default): no auth server needed, works remotely. browser: traditional OAuth redirect via port 3333.',
        },
        force: {
          type: 'boolean',
          description:
            'Start over and drop the pending device code (action=authenticate only). The current session stays until a sign-in finishes and can only renew with its original client ID. A poll already running can still sign you in while a newer code is waiting. It reports any overlapping sign-in it keeps or replaces. To switch accounts, finish only the new code.',
        },
        clientId: {
          type: 'string',
          description:
            "Optional, action=authenticate only. The user's Azure Application (client) ID (a GUID from the app registration's Overview page). Saved to `~/.outlook-assistant-config.json` before sign-in, even if sign-in then fails. It is not a secret. The OUTLOOK_CLIENT_ID environment variable takes precedence when set.",
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: async (args) => {
      const action = args.action || 'status';
      switch (action) {
        case 'authenticate':
          return handleAuthenticate(args);
        case 'device-code-complete':
          return handleDeviceCodeComplete();
        case 'about':
          return handleAbout();
        case 'status':
          return handleCheckAuthStatus();
        default:
          return toolError(
            `Unknown action '${action}'. Valid actions: status, authenticate, device-code-complete, about.`
          );
      }
    },
  },
];

module.exports = {
  authTools,
  setToolCount,
  handleAbout,
  handleAuthenticate,
  handleDeviceCodeAuth,
  handleDeviceCodeComplete,
  handleCheckAuthStatus,
};
