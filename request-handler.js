/**
 * MCP request dispatcher for the Outlook Assistant server.
 *
 * Extracted from index.js so the dispatch + error-shaping logic is
 * unit-testable without starting the stdio transport. The SDK answers
 * `initialize` and `ping` itself and negotiates the protocol version; every
 * other request lands here.
 *
 * Two kinds of failure, kept apart (#276):
 * - Protocol errors are thrown as McpError, which the SDK sends as a real
 *   JSON-RPC error: unknown method (-32601), unknown tool (-32602), or a
 *   failure inside the dispatcher itself (-32603).
 * - Tool failures (bad arguments, a throwing handler) are returned as a
 *   visible tool-error result (`{ content: [...], isError: true }`) so the
 *   model can read them and correct itself. A content-less `{ error }` object
 *   would be coerced by the SDK into `{ content: [] }`, which clients render
 *   as EMPTY OUTPUT (#213).
 */
const { McpError, ErrorCode } = require('@modelcontextprotocol/sdk/types.js');
const config = require('./config');
const { coerceArgsAgainstSchema } = require('./utils/schema-coerce');
const { schemaProblems, capProblems } = require('./utils/validate-args');
const { checkActionFields } = require('./utils/action-fields');
const { argProblems } = require('./utils/arg-checks');
const { objectFields, withoutNulls } = require('./utils/without-nulls');
const { readOnlyRefusal } = require('./utils/read-only');
const { riskMeta, supportsDryRun, TOOL_RISK } = require('./utils/risk-classes');
const { DRY_RUN_LABEL } = require('./utils/safety');
const { toolError } = require('./utils/tool-error');
const {
  isGraphFailure,
  isOwnError,
  failureLabel,
} = require('./utils/graph-failure');
const { log, withCallContext, formatNoteValue } = require('./utils/logger');
const { runCancellable } = require('./utils/cancellation');
const { wellFormed, wellFormedValue } = require('./utils/clip-text');

/**
 * A visible tool-error result.
 * @param {string} text
 * @returns {{content: Array<{type: string, text: string}>, isError: true}}
 */
function toolErrorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * tools/list result: the public fields of every tool (never the handler).
 * @param {Array<object>} TOOLS
 */
function listTools(TOOLS) {
  log.debug(`tools/list: ${TOOLS.length} tools`);
  return {
    tools: TOOLS.map((tool) => {
      // Client-specific flags derived from the risk map (#271), e.g.
      // Claude's anthropic/requiresUserInteraction. Others ignore them.
      const meta = riskMeta(tool.name);
      return {
        name: tool.name,
        ...(tool.title && { title: tool.title }),
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.annotations && { annotations: tool.annotations }),
        ...(meta && { _meta: meta }),
      };
    }),
  };
}

/**
 * The refusal for `dryRun: true` on a call that doesn't honour it (#274), or
 * null. Handlers for those actions ignore the flag and really write, so the
 * call never reaches them.
 * @param {string} toolName
 * @param {object} args - validated arguments
 */
function dryRunRefusal(toolName, args) {
  if (args.dryRun !== true || supportsDryRun(toolName, args.action)) {
    return null;
  }
  const action = args.action ?? TOOL_RISK[toolName]?.defaultAction;
  const call = action ? `${toolName} action=${action}` : toolName;
  return toolError(
    `dryRun is not supported for ${call}; nothing was changed.`,
    {
      nextStep:
        'Describe the change to the user and ask for confirmation, then call it without dryRun.',
    }
  );
}

/**
 * Keep the preview label ahead of a field note, even when the handler
 * already labelled the result (#605).
 */
function labelResult(result, dryRun, { note, stray }) {
  if (!result || result.isError || (!dryRun && !note)) return result;
  const content = Array.isArray(result.content) ? [...result.content] : [];
  const first = content[0];
  if (first?.type === 'text') {
    const parts = [];
    let body = first.text;
    if (dryRun) {
      parts.push(DRY_RUN_LABEL);
      if (body.startsWith(DRY_RUN_LABEL)) {
        body = body.slice(DRY_RUN_LABEL.length).replace(/^\n\n?/, '');
      }
    }
    if (note) parts.push(note);
    content[0] = { ...first, text: [...parts, body].join('\n\n') };
  }
  const meta = { ...result._meta };
  if (dryRun) meta.dryRun = true;
  if (note) meta.unappliedFields = stray;
  return { ...result, content, _meta: meta };
}

/**
 * Run a tool's handler with validated arguments, unless read-only mode
 * (#271) or an unsupported dryRun (#274) refuses the call first. Read-only
 * mode is checked first, so it refuses even a supported dry run of a
 * non-read call.
 * @param {object} tool
 * @param {object} args
 * @param {AbortSignal} [signal] - Aborted when the client cancels the call
 */
async function runTool(tool, args, signal) {
  if (config.READ_ONLY) {
    const refusal = readOnlyRefusal(tool.name, args);
    if (refusal) return refusal;
  }
  const refusal = dryRunRefusal(tool.name, args);
  if (refusal) return refusal;
  const fields = checkActionFields(tool.name, args);
  if (fields.refusal) return fields.refusal;
  // Once the client cancels, the Graph client sends nothing more for this call
  // and no file is written (#506). A write already sent runs on, so
  // create-event reads the signal to know that nobody saw its result (#483),
  // and manage-event to say that it stopped before its write (#405).
  const result = await runCancellable(signal, () =>
    tool.handler(args, { signal })
  );
  return labelResult(result, args.dryRun === true, fields);
}

/**
 * The action to show on the call line: only a value from the tool's own
 * `action` enum, `?` for anything else, so free text never reaches the log.
 * @param {object|undefined} tool
 * @param {object} args
 * @returns {string|undefined}
 */
function loggableAction(tool, args) {
  const action = args && args.action;
  if (action === undefined || action === null) return undefined;
  const allowed = tool?.inputSchema?.properties?.action?.enum;
  return Array.isArray(allowed) && allowed.includes(action) ? action : '?';
}

/**
 * The one default-level line per tool call (#278): tool name, action,
 * outcome and duration, plus any notes (e.g. a Graph status) collected
 * during the call. Never the arguments.
 */
function logToolCall({ tool, action, outcome, startedAt, notes }) {
  const parts = [`tool=${tool}`];
  if (action !== undefined) parts.push(`action=${action}`);
  parts.push(`outcome=${outcome}`, `ms=${Date.now() - startedAt}`);
  for (const [key, value] of notes) {
    parts.push(`${key}=${formatNoteValue(value)}`);
  }
  log.info(parts.join(' '));
}

/**
 * tools/call: validate arguments, then run the tool's handler. Logs one
 * line per call (see logToolCall).
 * @param {Array<object>} TOOLS
 * @param {object} [params]
 * @param {AbortSignal} [signal]
 */
function callTool(TOOLS, params, signal) {
  const { name, arguments: args = {} } = params || {};
  const tool = TOOLS.find((t) => t.name === name);
  const startedAt = Date.now();

  return withCallContext(async (ctx) => {
    const line = {
      tool: tool ? name : '?',
      action: loggableAction(tool, args),
      startedAt,
      notes: ctx.notes,
    };
    if (!tool || !tool.handler) {
      logToolCall({ ...line, outcome: 'unknown-tool' });
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }
    log.debug(
      `tools/call ${name} args: ${Object.keys(args || {}).join(', ') || '(none)'}`
    );

    const { result, error } = await runToolCall(tool, name, args, signal);
    if (signal?.aborted) ctx.notes.set('cancelled', 'yes');
    if (error) {
      // Class name only (e.g. TypeError): the message can carry user data.
      const errorClass = /^[A-Za-z]{1,40}$/.test(error?.name)
        ? error.name
        : 'Error';
      ctx.notes.set('error', errorClass);
      logToolCall({ ...line, outcome: 'thrown' });
    } else {
      logToolCall({ ...line, outcome: result?.isError ? 'isError' : 'ok' });
    }
    return result;
  });
}

/**
 * The refusal for arguments that don't fit the tool, naming each wrong field
 * (#288).
 * @param {string} name
 * @param {string} problems
 */
function invalidArguments(name, problems) {
  return toolError(`Invalid arguments for tool '${name}':\n${problems}`, {
    nextStep: `Correct what is named above, then call \`${name}\` again. Nothing was sent to Microsoft Graph.`,
  });
}

/**
 * Coerce and validate the arguments, then run the handler.
 * @returns {Promise<{result: object, error?: Error}>}
 */
async function runToolCall(tool, name, args, signal) {
  try {
    // Coerce + validate args against the tool's inputSchema before
    // dispatching. Catches array-as-string, boolean-as-string, unknown
    // params, and out-of-enum action values at the MCP boundary so
    // handlers receive properly-typed JS values. (#160, #162) Then the
    // whole schema, nested values included, and the checks a schema can't
    // carry (#288). A null argument is dropped first, so everything from
    // here on, the gates included, sees it as left out (#494).
    const objects = objectFields(tool.inputSchema);
    const given = withoutNulls(args, objects);
    if (tool.inputSchema) {
      const coerced = coerceArgsAgainstSchema(given, tool.inputSchema, name);
      if (coerced.error) {
        return { result: invalidArguments(name, coerced.error) };
      }
      // Once more, for nulls inside an object that was sent as JSON text, and
      // for the fillers coercion turned into null.
      const checked = withoutNulls(coerced.args, objects);
      let problems = schemaProblems(checked, tool.inputSchema);
      if (problems.length === 0) problems = argProblems(name, checked);
      if (problems.length > 0) {
        const lines = capProblems(problems).join('\n');
        return { result: invalidArguments(name, lines) };
      }
      return { result: await runTool(tool, checked, signal) };
    }
    return { result: await runTool(tool, given, signal) };
  } catch (error) {
    log.debug('Error in tools/call:', error);
    // Our own refusal (`ownError`, e.g. the #338 shared-mailbox opt-in or an
    // invalid mailbox) is an answer, not a crash: show it with its next step,
    // the same from every tool, and log it as an error result.
    if (isOwnError(error)) {
      return {
        result: toolError(error.message, { nextStep: error.nextStep }),
      };
    }
    // A Graph failure that escaped its handler: status and code only, never
    // the response body (#408). Other thrown messages are our own text.
    const text = isGraphFailure(error)
      ? `Error processing tool call (${failureLabel(error)}).`
      : `Error processing tool call: ${error.message}`;
    return { result: toolErrorResult(text), error };
  }
}

/**
 * Build the MCP fallbackRequestHandler for a given tool set.
 * @param {Array<{name: string, title?: string, description?: string, inputSchema?: object, annotations?: object, handler?: Function}>} TOOLS
 * @returns {(request: object, extra?: {signal?: AbortSignal}) => Promise<object>}
 */
function createRequestHandler(TOOLS) {
  const answer = async (request, extra) => {
    const { method, params, id } = request;
    log.debug(`REQUEST: ${method} [${id}]`);

    try {
      if (method === 'tools/list') return listTools(TOOLS);
      if (method === 'tools/call') {
        return await callTool(TOOLS, params, extra?.signal);
      }
    } catch (error) {
      if (error instanceof McpError) throw error;
      log.info(`Error in fallbackRequestHandler: ${error.name || 'Error'}`);
      log.debug('Error in fallbackRequestHandler:', error);
      throw new McpError(
        ErrorCode.InternalError,
        `Error processing request: ${error.message}`
      );
    }

    throw new McpError(ErrorCode.MethodNotFound, `Method not found: ${method}`);
  };

  // The last check on everything that leaves here, results and errors alike
  // (#529): a lone surrogate, which Graph can send and a caller can pass, makes
  // strict JSON parsers refuse the whole answer.
  return async (request, extra) => {
    try {
      return wellFormedValue(await answer(request, extra));
    } catch (error) {
      error.message = wellFormed(error.message);
      throw error;
    }
  };
}

module.exports = { createRequestHandler };
