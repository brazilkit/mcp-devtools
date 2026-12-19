# Contributing to MCP DevTools

Thanks for taking the time. This document covers what you need to get set up, how the code is organized, and where help is most welcome. [中文说明](./README.zh-CN.md) lives in the README; feel free to open issues in English or Chinese.

## Getting set up

You need Node.js 22.18 or later (the project runs TypeScript directly, without a build step, for tests and development) and npm.

```bash
git clone https://github.com/brazilkit/mcp-devtools.git
cd mcp-devtools
npm install
npm test
```

`npm test` runs the unit and integration suites straight from the TypeScript sources. `npm run build` compiles the CLI and the web panel into `dist/`, which is what `node bin/mcp-devtools.js` runs. `npm run typecheck` checks both the Node and the web projects; CI runs all three on Linux, macOS and Windows.

While working on the panel, run `npm run dev` in one terminal (the CLI, restarting on change) and `npm run dev:ui` in another: it serves the panel with hot reload and proxies `/api` to the hub on port 9223. `node bin/mcp-devtools.js demo` gives you realistic traffic to look at.

## How the code is organized

A recording flows through four layers. Knowing which one owns what will save you time.

```
client ─► proxy/ ─► record/ ─► store/ ─► panel/ ─► web/
                        │
                        ├─► replay/
                        └─► export/
```

| Directory | Owns |
|---|---|
| `src/proxy/` | Transports. `stdio.ts` is the byte-exact tap for stdio servers; `http/ingress.ts` speaks Streamable HTTP to the client; `http/upstream.ts` speaks Streamable HTTP or legacy SSE to the server; `hub.ts` mounts servers at `/<name>/mcp`; `session.ts` glues both ends of one session together. |
| `src/record/` | Pairs each request with its response by JSON-RPC id, decides a call's status, and writes the compact summaries the list shows. |
| `src/store/` | SQLite schema, migrations (`PRAGMA user_version`) and every query. |
| `src/panel/` | The HTTP API (`router.ts`), static files, and the request guard that keeps the panel local. |
| `src/replay/`, `src/mock/`, `src/export/` | The three things you can do with a recording. |
| `src/cli/`, `src/config/` | The command line and the config file, including the client presets used by `import` and `use`. |
| `web/` | The React panel. It only talks to `/api`. |
| `test/` | `test/unit` for pure logic, `test/integration` for processes, sockets and the CLI. |

## Principles

These are the decisions we would like you to preserve. If a change needs to break one, open an issue first so we can talk it through.

**The proxy is transparent.** Bytes that pass through the stdio tap must come out unchanged; over HTTP, messages are forwarded as they arrived. The only messages the proxy ever invents are `-32603` errors for requests the server can no longer answer after it went away. Anything else — resuming, retrying, caching — belongs outside the proxy.

**No MCP SDK at runtime.** The official SDK validates with strict schemas, which would make the proxy reject messages a real client and server accept. The SDK is a dev dependency and is used in the tests as a reference client and server. That is also why `src/` compiles with `erasableSyntaxOnly`: no enums, no parameter properties, no decorators, so Node can strip types and run the sources directly.

**Server secrets stay out of exports.** `SessionRow.upstream` holds the env vars and headers a server was started or reached with, because replay needs them to reconnect. It is stored, never sent to the panel, and never exported. When you add a field, decide which side of that line it is on.

**The panel is local-only.** Bind to loopback, reject foreign `Host` and `Origin` headers, and require a JSON content type for anything that changes state.

**Node-free code is shared with the web panel.** Anything under `src/util/format.ts` is imported by `web/` and must not import Node modules.

## Writing tests

- Unit tests live next to a module's concern in `test/unit` and use an in-memory store where one is needed. They must not open ports or spawn processes.
- Integration tests spawn real processes and listen on ephemeral ports (port `0`). Always register cleanup with `t.after(...)` so a failing assertion cannot leave a server running — the runner would otherwise wait for the test timeout.
- If you fix a bug, add the test that fails without the fix.

## Committing

- Run `npm run typecheck && npm test` before you push.
- Conventional commit prefixes (`fix:`, `feat:`, `docs:`, …) are appreciated; a clear first line matters more than the format.
- Keep unrelated changes out of the same pull request.

## Releasing

CI runs on every push and pull request; publishing is triggered by a tag alone, so pushing to `main` never publishes. To cut a release, set the version and tag the commit on `main` with that version prefixed by `v`:

```bash
npm version 0.2.0            # updates package.json and package-lock.json, commits, tags v0.2.0
git push origin main v0.2.0  # pushing the tag is what publishes
```

The [Release workflow](.github/workflows/release.yml) refuses a tag that does not match the version in `package.json`, then typechecks, builds, runs the tests and publishes to npm with a provenance attestation.

Publishing authenticates through [npm trusted publishing](https://docs.npmjs.com/trusted-publishers): the workflow exchanges the run's OIDC token for a short-lived npm token, so there is no long-lived token to leak. It works only when three things agree on `brazilkit/mcp-devtools` and `release.yml`: the trusted publisher in the package's settings on npmjs.com (with direct publishing allowed), `repository.url` in `package.json`, and the workflow itself. Until that is set up, npm falls back to the `NPM_TOKEN` repository secret; delete the secret and revoke the token once the first trusted publish has succeeded.

## Good first issues

These are real gaps, each small enough to finish in an evening. Comment on the issue you want to take so we do not do it twice.

1. **Logs in exports.** Markdown and JSON exports contain the calls but not the notifications and stderr lines around them, which are often the most useful evidence in a bug report. Add them per call in `src/export/export.ts` (events are available from `Store.listEvents`).
2. **Keep truncated bodies parseable.** `serializeBody` in `src/util/json.ts` cuts a large message at a byte offset, which leaves invalid JSON. Shrink the largest string values instead (base64 images, long texts), so the UI can still render the structure and show where content was dropped.
3. **More client presets.** `src/config/clients.ts` knows seven clients. Add the ones you use (editor plugins, desktop apps, agent CLIs), with the config file locations for each platform and a test in `test/unit/config.test.ts`.
4. **Copy as `curl`.** A button in the detail pane that copies the raw JSON-RPC request as a `curl` command against the hub's `/api` or the server's HTTP endpoint.
5. **Schema diff.** When a server changes a tool's input schema between two `tools/list` calls, show what changed.
6. **Panel translations.** The panel's strings are English-only; the README is bilingual. Extracting them so the panel can follow would be welcome.
7. **`mcp-devtools doctor`.** Diagnose the common setups that go wrong: port already in use, a client still pointed at the original server, a stale session id.
8. **Recording import.** Let a JSON export be loaded back into a database, so a recording can be attached to an issue and opened by someone else.

For anything bigger, open an issue with the problem you have and a sketch of the solution. Bug reports that include a Markdown export (with `redact` on) are fixed much faster.
