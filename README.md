# MCP DevTools

**English** | [中文](./README.zh-CN.md)

A local observability panel for people who build MCP servers.

MCP DevTools sits between an MCP client and your servers as a transparent proxy. It records every message that crosses the wire — requests, responses, notifications, server logs, timing and errors — and shows them in a timeline you can search, inspect, replay and export.

```
MCP client  ──►  MCP DevTools  ──►  your MCP server
                 │ records
                 ▼
            http://127.0.0.1:9223
```

![Timeline and call detail](docs/screenshots/timeline.png)

## Why

When a tool call goes wrong, the client shows you "tool call failed". To find out why, you need the actual JSON that was sent, what came back, how long each step took and what the server printed on stderr. Today that means adding `console.log` to the server and re-running the whole conversation.

MCP DevTools makes that unnecessary:

- **See what the model actually sent.** Arguments, schema, result and structured content for every call, rendered or as raw JSON.
- **Reproduce a failure in isolation.** Replay any recorded request against the real server, optionally with edited arguments, and diff the new answer against the original.
- **Attach evidence to a bug.** Export a call (or a whole filtered timeline) as Markdown or JSON, with secrets redacted.
- **Keep working the way you do.** It works with any MCP client and speaks stdio, Streamable HTTP and the legacy HTTP+SSE transport.

## Features

| | |
|---|---|
| **Transparent proxy** | Wraps a stdio server in place, or fronts any number of servers over HTTP. Messages pass through byte-for-byte on stdio; the proxy never rewrites what it forwards. |
| **Timeline** | Every call with status, duration and size; filter by server, session, method and status; full-text search over arguments and errors; list and waterfall views; p50 / p95 / max latency. |
| **Call detail** | Result, request (with the tool's input schema), raw messages, and the notifications, stderr lines and transport events around the call. Images render. |
| **Replay** | Re-send a recorded request in a fresh session with the same handshake, edit the arguments first if you like, and compare the new response with the old one. Replays are recorded too. |
| **Mock** | Turn a recording into a stdio MCP server that answers from what it saw, for reproducing a client-side bug without the real backend. |
| **Export** | Markdown for issues, JSON for tooling. Secret-looking values are redacted by default. |
| **Works offline** | No account, no cloud, no telemetry. Everything stays in a local SQLite file. |

## Quick start

```bash
npx @brazilkit/mcp-devtools demo
```

This starts a bundled example MCP server, drives a few scripted sessions through the proxy (fast calls, slow calls, tool errors, progress notifications, an image, a crash) and opens the panel at <http://127.0.0.1:9230>. It uses its own database, so it never touches your real recordings.

To run from a checkout instead: `npm install && npm run build && node bin/mcp-devtools.js demo`.

## Use it with your own servers

### Wrap one stdio server (zero config)

Put `mcp-devtools run --` in front of the command you already use:

```bash
mcp-devtools run -- npx -y @modelcontextprotocol/server-filesystem /tmp
```

stdin and stdout are passed through untouched, so you can drop this into any client's config in place of the original command. The first wrapper also hosts the panel at <http://127.0.0.1:9223> (unless one is already running); further wrappers share it.

### Front several servers at once

Create `mcp-devtools.config.json` next to your project (or `~/.mcp-devtools/config.json` for everything on the machine):

```json
{
  "servers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "${env:GITHUB_TOKEN}" }
    },
    "remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:EXAMPLE_TOKEN}" }
    }
  }
}
```

Then start the hub and point your client at it:

```bash
mcp-devtools start
#   filesystem   http://127.0.0.1:9223/filesystem/mcp
#   github       http://127.0.0.1:9223/github/mcp
#   remote       http://127.0.0.1:9223/remote/mcp
```

Each configured server gets a Streamable HTTP endpoint. stdio servers are spawned by the hub, one process per session.

### Import servers from a client

`import` reads the MCP config of a supported client and writes a config file for you; `use` prints the config to paste back into the client so it talks to the proxy.

```bash
mcp-devtools import --client cursor     # from ~/.cursor/mcp.json or .cursor/mcp.json
mcp-devtools use --client cursor        # URLs for clients that speak HTTP
mcp-devtools use --client claude-desktop --mode stdio   # wrapper commands for the rest
```

Clients: `zcode`, `claude-desktop`, `claude-code`, `cursor`, `vscode`, `cline`, `windsurf`. A different file works too: `mcp-devtools import --path path/to/mcp.json`.

`import` writes `mcp-devtools.config.local.json` instead when a server carries env vars or headers, so secrets stay out of git by default.

## The panel

![Replay with a diff against the original](docs/screenshots/replay.png)

- **List and detail side by side.** Click a call to open it; `↑` `↓` move through the list, `Esc` closes the detail, `/` focuses search.
- **Replay tab.** Edit the parameters, send them to the real server again and read the diff. The replay is recorded as its own call, linked to the original; tick *include replays* to see replays in the list.
- **Logs tab.** Notifications, progress, server stderr and lifecycle events around the call — usually the fastest way to see *why* a call failed.
- **Waterfall.** All calls on one time axis, to spot the slow ones and the overlapping ones.

  ![Waterfall](docs/screenshots/waterfall.png)

- **Live.** The panel follows new traffic as it arrives; hit the pause button to freeze it.

![Logs around a crashed call](docs/screenshots/logs.png)

Dark mode follows your system setting.

![Dark mode](docs/screenshots/dark.png)

### HTTP API

Everything the panel shows is available under `/api`, for scripts and editor integrations:

| Endpoint | |
|---|---|
| `GET /api/overview?name=` | servers, sessions and latency |
| `GET /api/exchanges?name=&session=&method=&status=&q=&origin=&limit=&before=` | the timeline (keyset pagination) |
| `GET /api/exchanges/:id` | one call, with nearby events and the tool schema |
| `GET /api/events?session=` | notifications and logs |
| `GET /api/updates?since=` | change feed the panel polls |
| `GET /api/export?format=json\|markdown&id=&redact=0&maxBody=` | export |
| `POST /api/replay` `{ exchangeId, params?, timeoutMs? }` | replay a call |

## Replay and mock

Replay is for the server side: "same request, same server, what do I get *now*?" Change the arguments to test a fix without re-running the whole conversation that led to the failing call. Each replay opens a fresh session with the same handshake, so the server sees a well-formed sequence: `initialize`, `notifications/initialized`, then the request.

Mock is for the client side: `mcp-devtools mock` runs a stdio MCP server that answers from a recording. Point your client at it to reproduce a prompt or agent-loop bug without the real backend, network or API keys.

```bash
mcp-devtools list                          # find the session id
mcp-devtools mock --session <id>           # a stdio server answering from that session
```

A mock answers `initialize` with the recorded handshake, and answers a request with the recorded response for the same method and parameters — or, failing that, the latest response recorded for that tool. Anything it has not seen is answered with a JSON-RPC error.

## Export

- **From the panel:** *Export ▸* JSON or Markdown for the current filters, or *export .md* on a single call.
- **From scripts:** `curl "http://127.0.0.1:9223/api/export?format=markdown&status=error" > failures.md`

Markdown is written for issue trackers: per session, a summary table first, then each call with its request and response in fenced code blocks. Bodies larger than 20 KB are left out with a note; raise the limit with `maxBody=<bytes>`.

Values under keys that look like secrets (`token`, `apiKey`, `authorization`, …) and common token formats (`sk-…`, `ghp_…`, JWTs, …) are replaced with `[REDACTED]`. The redaction is best-effort: it cannot know every secret, so **read an export before you post it publicly**. Pass `redact=0` to get the raw payload.

## CLI reference

| Command | |
|---|---|
| `mcp-devtools` / `mcp-devtools start` | Hub and panel, using the config file |
| `mcp-devtools run -- <server command>` | Wrap one stdio server |
| `mcp-devtools <server command>` | Shorthand for `run --` |
| `mcp-devtools ui` | Panel only, showing what other proxies recorded |
| `mcp-devtools demo` | Bundled example server with scripted traffic |
| `mcp-devtools mock --session <id>` | stdio server that answers from a recording |
| `mcp-devtools import --client <id> \| --path <file>` | Import servers from a client config |
| `mcp-devtools use --client <id>` | Print the client config that points at the proxy |
| `mcp-devtools list` | Recorded sessions |
| `mcp-devtools clear [--yes]` | Delete recordings |

Common options: `--config <file>`, `--db <file>`, `--port <n>`, `--host <addr>`, `--no-open`. Run `mcp-devtools help` for the full list.

## Configuration

`mcp-devtools.config.json` in the current directory, or `~/.mcp-devtools/config.json`. The global file is loaded first, then every project file that exists, each overriding the previous one; servers are merged by name. In a project directory the precedence is `.mcp-devtools.json` < `mcp-devtools.config.json` < `mcp-devtools.config.local.json`, so a git-ignored local file can adjust a committed config instead of replacing it.

```json
{
  "port": 9223,
  "host": "127.0.0.1",
  "open": true,
  "retentionDays": 30,
  "maxBodyBytes": 1048576,
  "idleTimeoutMs": 1800000,
  "servers": { "...": "see above" }
}
```

| Key | Default | |
|---|---|---|
| `port` | `9223` | Panel and proxy port |
| `host` | `127.0.0.1` | Bind address. Changing it exposes your servers and recordings to whoever can reach the port. |
| `open` | `true` | Open the panel in a browser on start |
| `retentionDays` | `30` | Delete finished sessions older than this; `0` keeps everything |
| `maxBodyBytes` | `1048576` | Largest message stored in full; larger ones are cut with a marker |
| `idleTimeoutMs` | `1800000` | HTTP sessions with no traffic for this long are closed; `0` disables |

Servers accept the same shape as common client configs, so you can paste an `mcpServers` block in directly. A server with `command` is stdio (`args`, `env`, `cwd` optional); a server with `url` is Streamable HTTP, or legacy SSE when `"type": "sse"` is set. `${env:NAME}` and `${env:NAME:-default}` in strings are expanded from the environment.

`import` also writes each server's client-side settings, such as a client's own `timeoutMs`, under `clientOptions`; the proxy ignores them and `use` puts them back, so switching a client to the proxy does not change its timeouts.

## Security and privacy

- **Local by default.** The panel and proxy bind to `127.0.0.1`. Requests with a foreign `Host` or `Origin` header are rejected, so a web page you happen to visit cannot drive the proxy.
- **Recordings are sensitive.** They contain prompts, tool arguments and results. Everything is stored in `~/.mcp-devtools/records.db`; delete it with `mcp-devtools clear`, or set `retentionDays`.
- **Server secrets stay out of exports.** Env vars and auth headers used to reach your servers are kept in the database so that replay can reconnect; they are never sent to the panel or written to an export.

## Limitations

- The proxy forwards **messages**, not transport details. Over HTTP, the client's headers (including `Authorization`) are not forwarded upstream; configure `headers` on the server instead. OAuth-protected remote servers are not supported yet.
- Replays hit the real server. Replaying a destructive tool call runs it again.
- Bodies above `maxBodyBytes` are stored truncated.
- Requires Node.js 22.18 or later (it uses the built-in `node:sqlite`). Tested on Node 24 and 26; Node 24 or newer is recommended.

## Development

```bash
npm install
npm run build        # web UI (Vite) + TypeScript -> dist/
npm test             # unit + integration tests, straight from TypeScript
npm run typecheck
npm run dev          # CLI with restart on change
npm run dev:ui       # panel with hot reload, proxying /api to :9223
```

```
src/
  proxy/       transports: stdio tap, Streamable HTTP ingress, HTTP/SSE upstreams, hub
  record/      pairs requests with responses, summarizes for the list
  store/       SQLite schema and queries (node:sqlite)
  panel/       HTTP API and static file server for the UI
  replay/      re-sends a recorded request
  mock/        stdio server answering from a recording
  export/      JSON / Markdown export and redaction
  cli/         command line
  demo/        the bundled example server and scripted traffic
  web/         React panel (the TypeScript sources live in `web/src`)
  test/        unit and integration tests
```

There is no runtime dependency besides `cross-spawn`; the MCP SDK is a dev dependency used only by the tests as a reference client and server. See [CONTRIBUTING.md](CONTRIBUTING.md) for how the code is organized and where to start.

## Roadmap

Not in this version, in the order we would tackle them:

- OAuth support for remote servers
- server logs (stderr, notifications) in exports, next to the calls they belong to
- diffing a tool's input schema between two `tools/list` calls
- import of recordings from elsewhere (HAR-like)
- a small library for assertions on recordings in tests

Accounts, cloud sync and multi-user features are out of scope by design.

## License

[MIT](LICENSE)
