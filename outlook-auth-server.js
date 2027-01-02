#!/usr/bin/env node
const http = require('http');
const crypto = require('crypto');
const url = require('url');
const querystring = require('querystring');
const https = require('https');

/**
 * Escapes HTML special characters to prevent XSS in rendered responses.
 */
function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Security headers for all HTML responses
const SECURITY_HEADERS = {
  'Content-Type': 'text/html',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
};

// Limit for the whole token exchange, as in auth/token-storage.js
const TOKEN_REQUEST_TIMEOUT_MS = 15000;

// Pending OAuth state tokens for CSRF validation: state -> when it was issued
const pendingStates = new Map();
const STATE_LIFETIME_MS = 10 * 60 * 1000;

/** Use a state up and return its issue time only while valid (#550). */
function consumeState(state) {
  const issuedAt = pendingStates.get(state);
  pendingStates.delete(state);
  if (issuedAt !== undefined && Date.now() - issuedAt <= STATE_LIFETIME_MS) {
    return issuedAt;
  }
}

// Load environment variables from .env file
require('dotenv').config();

// Import scopes and token path from central config to stay in sync
const { AUTH_CONFIG: centralAuth, TENANT_GUID_CHARS } = require('./config');
// Console output never includes the secret, the CSRF state or an auth code,
// and Azure error text is redacted (it can carry the user's address) (#278).
const { redact } = require('./utils/logger');
const {
  maskSecrets,
  readReply,
  parseReply,
  requireAccessToken,
  signInScopes,
} = require('./auth/sign-in-response');
const {
  clientSecretProblem,
  describeSecretProblem,
} = require('./auth/auth-errors');
const { saveSignIn } = require('./auth/token-file');
const { isTestMode } = require('./utils/test-mode');

// Test mode has no real sign-in (#425)
if (isTestMode()) {
  console.error(
    'USE_TEST_MODE=true: the server uses mock data, so there is no Microsoft sign-in to do. Unset USE_TEST_MODE to sign in.'
  );
  process.exit(1);
}

// Log to console
console.log('Starting Outlook Authentication Server');

// Authentication configuration — scopes, tokenStorePath, and audience-driven
// endpoints sourced from config.js (single source of truth).
const AUTH_CONFIG = {
  clientId: process.env.OUTLOOK_CLIENT_ID || process.env.MS_CLIENT_ID || '',
  clientSecret:
    process.env.OUTLOOK_CLIENT_SECRET || process.env.MS_CLIENT_SECRET || '',
  redirectUri: centralAuth.redirectUri,
  scopes: centralAuth.scopes,
  tokenStorePath: centralAuth.tokenStorePath,
  authorizeEndpoint: centralAuth.authorizeEndpoint,
  tokenEndpoint: centralAuth.tokenEndpoint,
};

/** Whether a link's client_id, which may be left out or repeated, is ours. */
function isOwnClientId(linkId) {
  const own = AUTH_CONFIG.clientId.trim().toLowerCase();
  return [linkId]
    .flat()
    .every((id) => !id?.trim() || id.trim().toLowerCase() === own);
}

// Create HTTP server
const server = http.createServer((req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  console.log(`Request received: ${redact(pathname)}`);

  if (pathname === '/auth/callback') {
    const query = parsedUrl.query;

    if (query.error) {
      const [error, description] = [query.error, query.error_description].map(
        (text) =>
          maskSecrets(String(text ?? ''), [
            AUTH_CONFIG.clientSecret,
            query.code,
          ])
      );
      console.error(redact(`Authentication error: ${error} - ${description}`));
      res.writeHead(400, SECURITY_HEADERS);
      res.end(`
        <html>
          <head>
            <title>Authentication Error</title>
            <style>
              body { font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; }
              h1 { color: #d9534f; }
              .error-box { background-color: #f8d7da; border: 1px solid #f5c6cb; padding: 15px; border-radius: 4px; }
            </style>
          </head>
          <body>
            <h1>Authentication Error</h1>
            <div class="error-box">
              <p><strong>Error:</strong> ${escapeHtml(error)}</p>
              <p><strong>Description:</strong> ${escapeHtml(description || 'No description provided')}</p>
            </div>
            <p>Please close this window and try again.</p>
          </body>
        </html>
      `);
      return;
    }

    if (query.code) {
      // Validate OAuth state parameter for CSRF protection
      const startedAt = consumeState(query.state);
      if (startedAt === undefined) {
        console.error('Invalid or missing OAuth state parameter');
        res.writeHead(403, SECURITY_HEADERS);
        res.end(`
            <html>
              <head>
                <title>Invalid State</title>
                <style>
                  body { font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; }
                  h1 { color: #d9534f; }
                  .error-box { background-color: #f8d7da; border: 1px solid #f5c6cb; padding: 15px; border-radius: 4px; }
                </style>
              </head>
              <body>
                <h1>Invalid Request</h1>
                <div class="error-box">
                  <p>The OAuth state parameter is invalid or expired. This may indicate a CSRF attempt.</p>
                </div>
                <p>Please close this window and try authenticating again.</p>
              </body>
            </html>
          `);
        return;
      }
      console.log('Authorization code received, exchanging for tokens...');

      // Exchange code for tokens
      exchangeCodeForTokens(query.code, startedAt)
        .then((_tokens) => {
          console.log('Token exchange successful');
          res.writeHead(200, SECURITY_HEADERS);
          res.end(`
            <html>
              <head>
                <title>Authentication Successful</title>
                <style>
                  body { font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; }
                  h1 { color: #5cb85c; }
                  .success-box { background-color: #d4edda; border: 1px solid #c3e6cb; padding: 15px; border-radius: 4px; }
                </style>
              </head>
              <body>
                <h1>Authentication Successful!</h1>
                <div class="success-box">
                  <p>You have successfully authenticated with Microsoft Graph API.</p>
                  <p>The access token has been saved securely.</p>
                </div>
                <p>You can now close this window and return to your AI assistant.</p>
              </body>
            </html>
          `);
        })
        .catch((error) => {
          console.error(redact(`Token exchange error: ${error.message}`));
          // Our own text for a refused secret (#528), never Microsoft's reply,
          // and only when its code says so for certain.
          const secret =
            error.secretProblem?.code &&
            describeSecretProblem(error.secretProblem, 'the auth server');
          if (secret) console.error(secret.fix);
          const reason = secret
            ? [
                `Token exchange failed: ${secret.message}`,
                `${secret.fix} Then open the sign-in link again.`,
                "Your AI assistant's MCP server needs the same secret in its own settings, to renew the sign-in every hour or so.",
              ]
            : ['Token exchange failed. Please try authenticating again.'];
          res.writeHead(500, SECURITY_HEADERS);
          res.end(`
            <html>
              <head>
                <title>Token Exchange Error</title>
                <style>
                  body { font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; }
                  h1 { color: #d9534f; }
                  .error-box { background-color: #f8d7da; border: 1px solid #f5c6cb; padding: 15px; border-radius: 4px; }
                </style>
              </head>
              <body>
                <h1>Token Exchange Error</h1>
                <div class="error-box">
                  ${reason.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n                  ')}
                </div>
                <p>Please close this window and try again.</p>
              </body>
            </html>
          `);
        });
    } else {
      console.error('No authorization code provided');
      res.writeHead(400, SECURITY_HEADERS);
      res.end(`
        <html>
          <head>
            <title>Missing Authorization Code</title>
            <style>
              body { font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; }
              h1 { color: #d9534f; }
              .error-box { background-color: #f8d7da; border: 1px solid #f5c6cb; padding: 15px; border-radius: 4px; }
            </style>
          </head>
          <body>
            <h1>Missing Authorization Code</h1>
            <div class="error-box">
              <p>No authorization code was provided in the callback.</p>
            </div>
            <p>Please close this window and try again.</p>
          </body>
        </html>
      `);
    }
  } else if (pathname === '/auth') {
    // Handle the /auth route - redirect to Microsoft's OAuth authorization endpoint
    console.log('Auth request received, redirecting to Microsoft login...');

    // Verify credentials are set
    if (!AUTH_CONFIG.clientId || !AUTH_CONFIG.clientSecret) {
      res.writeHead(500, SECURITY_HEADERS);
      res.end(`
        <html>
          <head>
            <title>Configuration Error</title>
            <style>
              body { font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; }
              h1 { color: #d9534f; }
              .error-box { background-color: #f8d7da; border: 1px solid #f5c6cb; padding: 15px; border-radius: 4px; }
              code { background: #f4f4f4; padding: 2px 4px; border-radius: 4px; }
            </style>
          </head>
          <body>
            <h1>Configuration Error</h1>
            <div class="error-box">
              <p>Microsoft Graph API credentials are not set. Please set the following environment variables:</p>
              <ul>
                <li><code>OUTLOOK_CLIENT_ID</code></li>
                <li><code>OUTLOOK_CLIENT_SECRET</code></li>
              </ul>
              <p style="margin-top: 10px; font-size: 0.9em; color: #666;">Legacy names <code>MS_CLIENT_ID</code> / <code>MS_CLIENT_SECRET</code> are also accepted.</p>
            </div>
          </body>
        </html>
      `);
      return;
    }

    // The secret here only works for this server's own app, so a link made for
    // another one would fail after the user has signed in (#513).
    if (!isOwnClientId(parsedUrl.query.client_id)) {
      console.error(
        'Sign-in link refused: it was made with a different client ID'
      );
      res.writeHead(400, SECURITY_HEADERS);
      res.end(`
        <html>
          <head>
            <title>Different Client ID</title>
            <style>
              body { font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; }
              h1 { color: #d9534f; }
              .error-box { background-color: #f8d7da; border: 1px solid #f5c6cb; padding: 15px; border-radius: 4px; }
              code { background: #f4f4f4; padding: 2px 4px; border-radius: 4px; }
            </style>
          </head>
          <body>
            <h1>Different Client ID</h1>
            <div class="error-box">
              <p>This sign-in link is for a different Azure app from the one this auth server is set up with, so signing in would fail.</p>
              <p>Set <code>OUTLOOK_CLIENT_ID</code> and <code>OUTLOOK_CLIENT_SECRET</code> for the auth server to the same app your AI assistant uses, restart the auth server and open the link again.</p>
              <p>Or ask your assistant to sign in with a device code, which needs neither the auth server nor a secret.</p>
            </div>
          </body>
        </html>
      `);
      return;
    }

    // Generate cryptographically secure state for CSRF protection
    const state = crypto.randomUUID();
    pendingStates.set(state, Date.now());

    // Clean up expired states
    for (const [key, timestamp] of pendingStates) {
      if (Date.now() - timestamp > STATE_LIFETIME_MS) pendingStates.delete(key);
    }

    // Build the authorization URL
    const authParams = {
      client_id: AUTH_CONFIG.clientId,
      response_type: 'code',
      redirect_uri: AUTH_CONFIG.redirectUri,
      scope: AUTH_CONFIG.scopes.join(' '),
      response_mode: 'query',
      state,
    };

    // Use the audience from config (defaults to "common"; configurable via
    // OUTLOOK_AUTH_AUDIENCE for personal-only / single-tenant Azure apps).
    const authUrl = `${AUTH_CONFIG.authorizeEndpoint}?${querystring.stringify(authParams)}`;
    // Keep even a mistyped tenant GUID visible in the log (#546).
    const endpoint = TENANT_GUID_CHARS.test(centralAuth.audience)
      ? AUTH_CONFIG.authorizeEndpoint
      : redact(AUTH_CONFIG.authorizeEndpoint);
    console.log(`Redirecting to Microsoft sign-in: ${endpoint}`);

    // Redirect to Microsoft's login page
    res.writeHead(302, { Location: authUrl });
    res.end();
  } else if (pathname === '/') {
    // Root path - provide instructions
    res.writeHead(200, SECURITY_HEADERS);
    res.end(`
      <html>
        <head>
          <title>Outlook Authentication Server</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; }
            h1 { color: #0078d4; }
            .info-box { background-color: #e7f6fd; border: 1px solid #b3e0ff; padding: 15px; border-radius: 4px; }
            code { background: #f4f4f4; padding: 2px 4px; border-radius: 4px; }
          </style>
        </head>
        <body>
          <h1>Outlook Authentication Server</h1>
          <div class="info-box">
            <p>This server is running to handle Microsoft Graph API authentication callbacks.</p>
            <p>Don't navigate here directly. Instead, use the <code>auth</code> tool (with <code>action=authenticate</code>) in your AI assistant to start the authentication process.</p>
            <p>Make sure you've set the <code>OUTLOOK_CLIENT_ID</code> and <code>OUTLOOK_CLIENT_SECRET</code> environment variables.</p>
          </div>
          <p>Server is running at http://localhost:3333</p>
        </body>
      </html>
    `);
  } else {
    // Not found
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  }
});

function exchangeCodeForTokens(code, startedAt) {
  return new Promise((resolve, reject) => {
    const postData = querystring.stringify({
      client_id: AUTH_CONFIG.clientId,
      client_secret: AUTH_CONFIG.clientSecret,
      code: code,
      redirect_uri: AUTH_CONFIG.redirectUri,
      grant_type: 'authorization_code',
      scope: AUTH_CONFIG.scopes.join(' '),
    });

    // Same audience-driven path as the authorize URL above.
    const tokenUrl = new URL(AUTH_CONFIG.tokenEndpoint);
    const options = {
      hostname: tokenUrl.hostname,
      // Preserve any query string on the endpoint (none today, but future-safe
      // if Microsoft ever adds hint params to the token URL).
      path: tokenUrl.pathname + tokenUrl.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData),
      },
      // Show the error page if the token endpoint never answers (#428).
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    };

    const req = https.request(options, (res) => {
      const { statusCode } = res;
      const done = async (data) => {
        try {
          const reply = parseReply(data, statusCode, postData);
          if (statusCode < 200 || statusCode >= 300) {
            // The OAuth fields only, never the body.
            const reason = [reply.error, reply.error_description]
              .filter((field) => typeof field === 'string')
              .map((field) => `: ${field}`)
              .join('');
            throw Object.assign(
              new Error(
                `Token exchange failed with status ${statusCode}${reason}`
              ),
              {
                secretProblem: clientSecretProblem(
                  reply,
                  AUTH_CONFIG.clientSecret
                ),
              }
            );
          }
          const tokens = {
            ...requireAccessToken(reply),
            granted_scopes: signInScopes(reply.scope, AUTH_CONFIG.scopes),
            // Easier to check than expires_in
            expires_at: Date.now() + reply.expires_in * 1000,
            // The only app that can renew them (#484)
            client_id: AUTH_CONFIG.clientId,
            sign_in_started_at: startedAt,
          };
          await saveSignIn(AUTH_CONFIG.tokenStorePath, tokens);
          console.log(`Tokens saved to ${redact(AUTH_CONFIG.tokenStorePath)}`);
          resolve(tokens);
        } catch (error) {
          reject(error);
        }
      };
      readReply(res, done, reject);
    });

    req.on('error', reject);

    req.write(postData);
    req.end();
  });
}

// Start server
const PORT = 3333;
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Authentication server running at http://localhost:${PORT}`);
  console.log(
    `Waiting for authentication callback at ${AUTH_CONFIG.redirectUri}`
  );
  console.log(`Token will be stored at: ${redact(AUTH_CONFIG.tokenStorePath)}`);

  if (!AUTH_CONFIG.clientId || !AUTH_CONFIG.clientSecret) {
    console.log('\n⚠️  WARNING: Microsoft Graph API credentials are not set.');
    console.log(
      '   Please set the OUTLOOK_CLIENT_ID and OUTLOOK_CLIENT_SECRET environment variables.'
    );
  }
});

// Handle termination
process.on('SIGINT', () => {
  console.log('Authentication server shutting down');
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('Authentication server shutting down');
  process.exit(0);
});
