# Contributing to Outlook Assistant Server

Thank you for your interest in contributing! This document provides guidelines and instructions.

## Code of Conduct

This project adheres to a [Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code.

## How to Contribute

### Reporting Bugs

Before creating a bug report, please check existing issues to avoid duplicates.

Issues are public. Remove names, email addresses, allowlist entries, message text, file paths and IDs, including your client ID and tenant ID. Paths can reveal your username. Check masked `OUTLOOK_DEBUG` logs too. If you use `auth action=about`, copy only the version and relevant settings. The output can include your mailbox and full recipient allowlist.

When creating a bug report, include:
- Node.js version (`node --version`)
- Operating system
- Steps to reproduce
- Expected vs actual behaviour
- Relevant error messages or logs with personal details removed

Use the [bug report template](https://github.com/littlebearapps/outlook-assistant/issues/new?template=bug_report.yml) when opening an issue.

### Suggesting Features

Feature requests are welcome! Use the [feature request template](https://github.com/littlebearapps/outlook-assistant/issues/new?template=feature_request.yml) and include:
- Clear description of the feature
- Use case / problem it solves
- Proposed implementation (if any)
- Alternatives considered

### Pull Requests

1. **Fork the repository** and create your branch from `main` (`feature/…`, `fix/…` or `docs/…`)
2. **Install dependencies**: `npm install`
3. **Make your changes** following the code style below
4. **Add tests** for new functionality
5. **Run tests**: `npm test`
6. **Run linting**: `npm run lint`
7. **Check formatting**: `npm run format:check` (CI runs this; `npm run format` fixes it)
8. **Update documentation** if needed
9. **Submit a pull request** using the PR template

## Development Setup

The server runs on Node.js 18.18+, but the development tooling needs a newer one: the lint-staged pre-commit hook needs **22.22.1 or newer**, and `npm run inspect` needs **22.23.4 or newer in 22.x, 24.22.1 or newer in 24.x, or 26.12.1 or newer**.

```bash
# Clone your fork
git clone https://github.com/YOUR_USERNAME/outlook-assistant.git
cd outlook-assistant

# Install dependencies
npm install

# Run tests
npm test

# Start in test mode (no real API calls); call auth action=authenticate first
npm run test-mode

# Interactive testing with MCP Inspector
npm run inspect
```

## Code Style

- Use consistent indentation (2 spaces)
- Use meaningful variable and function names
- Add JSDoc comments for public functions
- Keep functions focused and small
- Handle errors appropriately

## Project Structure

When adding new tools:

1. Create a new module directory if needed (e.g. `tasks/`)
2. Implement tool handlers in separate files. Put IDs into Graph paths with `idSegment` (`utils/graph-path.js`); a test fails otherwise. A tool that changes a mailbox builds its path with `buildWriteMailboxPrefix` (`utils/mailbox.js`), before sign-in, so that `OUTLOOK_SHARED_MAILBOX=read` refuses it
3. Export tool definitions from the module's `index.js` — prefer consolidating related operations into a single tool with an `action` parameter (STRAP pattern)
4. Classify the tool, and each of its actions, in `utils/risk-classes.js` (`TOOL_RISK`) as `read`, `reversible`, `outward`, `destructive` or `persistent`, then spread `...toolMetadata(name, title)` into the definition. The annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) are derived from the class, and a test fails on anything unclassified — see the [Tools Reference](docs/quickrefs/tools-reference.md#safety-annotations). If an action returns a preview for `dryRun: true`, add it to `DRY_RUN_ACTIONS` in the same file. Classify strings in `test/dispatcher/text-and-lists.test.js` and register comma-separated fields in `utils/schema-coerce.js`. Add parameters to the relevant action table in `DISPATCH_FIELDS` (`utils/action-fields.js`), `email/draft-fields.js`, `calendar/event-fields.js` or `settings/action-fields.js`
5. Run `node scripts/sync-risk-map.js` after changing risk classes, parameters, action fields, the hook or the hard rules. This updates the hook's `plugins/outlook-assistant/hooks/risk-map.json` (classes, text and object fields, and fields per action), the skill's risk table and the Hermes guard's copies in `plugins/outlook-assistant-guard/` (`--check` reports drift; a test fails while any is stale)
6. For any new `outward`, `destructive` or `persistent` action, add a reason to `describe()` in `plugins/outlook-assistant/hooks/outlook-gate.js` that says exactly who is notified or what is lost (a test fails on the generic fallback)
7. Update the skill reference for that surface under `plugins/outlook-assistant/skills/using-outlook-assistant/references/`; a new Microsoft surface gets its own reference file and a row in the `SKILL.md` routing table
8. Add the module's tools to `TOOLS` in `tools.js`, and return errors with `toolError()` from `utils/tool-error.js` and a `nextStep`
9. Add tests in the `test/` directory
10. Update `docs/quickrefs/tools-reference.md`
11. Run the checks: `npm test`, `npm run lint`, `npm run format:check` and `claude plugin validate --strict plugins/outlook-assistant`

Optionally, `node scripts/skill-evals.js` runs the prompt-injection evals against the skill and hook. It needs a signed-in `claude` CLI and spends real model tokens.

For changes to the Hermes guard plugin, also run `python3 -m unittest discover -s test/hermes` (no Hermes needed). CI validates both plugins with Hermes itself.

The full checklist for plugin, skill and hook changes is in [`.claude/rules/plugin-and-skill-maintenance.md`](.claude/rules/plugin-and-skill-maintenance.md).

## Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add conversation export to MBOX format
fix: resolve folder stats API error
docs: update installation instructions
test: add tests for contacts module
```

Keep each line to 100 characters or fewer, in the message body too. A git hook checks your messages with commitlint (it needs Node 22.12 or newer), and CI checks every commit in the pull request.

## Checks on Your Pull Request

These run on a pull request to `main`:

- **Lint & Format**: `npm run lint` and `npm run format:check`
- **Test**: `npm test` on Node 18, 20, 22 and 24
- **Commit Lint**: every commit message
- **Security Audit** and **Dependency Review**: fail on high-severity advisories
- **Docker Build & Smoke Test**: builds the image and lists its tools
- **Lint Workflows** (actionlint) and **CodeQL**
- **Hermes Agent**: validates both plugins, only when the plugins or the code they call change

[CodeRabbit](https://coderabbit.ai/) also reviews pull requests. Fix each comment, or reply with the reason it doesn't apply: it can be wrong. `main` doesn't merge while a review thread is open. It skips pull requests with more than 100 files, so split a bigger change.

## Testing

- Use `expectLinear` from `test/helpers/linear-time.js` for new timing tests on received or caller text (#609).
- Write tests for new functionality
- Ensure existing tests pass: `npm test`
- Use test mode for development: `USE_TEST_MODE=true npm start`
- Shared-mailbox code paths are opt-in; tests that exercise them switch the setting on with `test/helpers/shared-mailbox.js`

### Checking a fresh server

```bash
node scripts/docker-smoke.js -- node index.js
USE_TEST_MODE=true node scripts/e2e-stdio.js --expect-error read-email '{}'
```

Both scripts exit 0 when the check passes, 1 when it fails and 2 for bad usage.
The smoke test checks the server name, version, tool count and exit status.
Use `--image outlook-assistant:ci` in place of `-- node index.js` to check a built image.

The second command checks that `read-email` refuses a missing ID. The script prints
the whole result or error on one line. Pass the tool arguments as a JSON object
or omit them for `{}`. A tool or JSON-RPC error normally exits 1. With
`--expect-error` it exits 0 and a good result exits 1. A timeout or a server
that stops before replying always exits 1.

## Releases

On the release branch, run `npm version patch --no-git-tag-version` (or
substitute the intended version). The version hook stages `server.json` and,
for a stable release, the plugin manifests, launcher pins, skill and Hermes
guard version file. It stages each file in full, including any unfinished
edits in it. Review `git diff --cached` and include `package.json` and
`package-lock.json` in the release PR. Run `npm run version:check` to check
the versions without staging anything.

When the version increases on `main`, [auto-tag](.github/workflows/auto-tag.yml)
tags the push, creates the GitHub Release and starts publishing. Re-run the
original job after a failure to finish the missing steps. If the tag points
to another commit, cancel its publish run first, even if you have already
deleted the tag. Check npm before deleting the tag and re-running auto-tag.
Only do this if nothing was released from it. If the wrong commit's publish
run succeeded or npm already has that version, release the next version.

Auto-tag checks each publish run's `headSha` against the original push.
Only a running or successful publish for that commit counts. A failed or
cancelled run for another commit is ignored. If auto-tag can't identify
a run's commit, check the run in GitHub Actions before retrying.

[Publish](.github/workflows/publish.yml) also runs on a tag push or a manual
dispatch. The tag must match `v<package.json version>` and point to a commit
on the first-parent line of `main`, including for prereleases. For a merged
release branch, tag the merge commit. Earlier commits within the branch
can lack the final fixes. Older releases on that line can still be re-run
after `main` advances.

## Questions?

If you have questions, feel free to [open a discussion](https://github.com/littlebearapps/outlook-assistant/discussions).

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
