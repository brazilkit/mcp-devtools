# MCP DevTools

[English](./README.md) | **中文**

给 MCP 开发者的本地观测面板。

MCP DevTools 以透明代理的方式坐在 MCP 客户端和你的服务器之间，把线上往来的每一条消息都录下来——请求、响应、通知、服务器日志、耗时和错误——放进一个可以搜索、查看、回放、导出的时间线里。

```
MCP 客户端  ──►  MCP DevTools  ──►  你的 MCP 服务器
                   │ 录制
                   ▼
              http://127.0.0.1:9223
```

![时间线与调用详情](docs/screenshots/timeline.png)

## 为什么做它

工具调用出错时，客户端只会告诉你“工具调用失败”。想知道为什么，你得看到真正发出去的 JSON、返回了什么、每一步花了多久、服务器在 stderr 上打印了什么。现在为了拿到这些，你得往服务器里加 `console.log`，然后把整段对话重新跑一遍。

MCP DevTools 让这一步变得没有必要：

- **看清模型到底发了什么。** 每次调用的参数、输入 schema、返回值和 structured content，既可格式化查看，也可看原始 JSON。
- **把故障单独复现出来。** 把任意一条录到的请求重新发给真实服务器，参数可以先改，然后把新返回和旧的做 diff。
- **给 bug 附上证据。** 把一次调用（或筛选后的整段时间线）导出成 Markdown 或 JSON，密钥默认脱敏。
- **照原来的方式工作。** 它兼容任何 MCP 客户端，支持 stdio、Streamable HTTP 以及旧版 HTTP+SSE 传输。

## 功能

| | |
|---|---|
| **透明代理** | 原地包住一个 stdio 服务器，或用 HTTP 统一代理任意多个服务器。stdio 下消息逐字节透传，代理从不改写它转发的内容。 |
| **时间线** | 每次调用的状态、耗时和大小；按服务器、会话、方法、状态筛选；对参数和报错做全文搜索；列表和瀑布两种视图；p50 / p95 / 最大延迟。 |
| **调用详情** | 返回结果、请求（带工具的输入 schema）、原始消息，以及这次调用前后的通知、stderr 输出和传输层事件。图片会直接渲染。 |
| **回放** | 在一个新会话里、用同样的握手把录到的请求重发一遍，参数想改就改，再把新旧返回放在一起对比。回放本身也会被录下来。 |
| **Mock** | 把一段录制变成一个 stdio MCP 服务器，按录到的内容应答，用来在没有真实后端的情况下复现客户端侧的问题。 |
| **导出** | Markdown 用来贴 issue，JSON 交给工具处理。疑似密钥的值默认脱敏。 |
| **完全本地** | 没有账号、没有云端、没有遥测。所有数据都在本地一个 SQLite 文件里。 |

## 快速开始

```bash
npx @brazilkit/mcp-devtools demo
```

它会启动一个内置的示例 MCP 服务器，通过代理跑几段编排好的会话（快调用、慢调用、工具报错、进度通知、一张图片、一次崩溃），然后在 <http://127.0.0.1:9230> 打开面板。demo 使用独立的数据库，不会碰你真实的录制数据。

如果是从源码运行：`npm install && npm run build && node bin/mcp-devtools.js demo`。

## 接入你自己的服务器

### 包住一个 stdio 服务器（零配置）

把 `mcp-devtools run --` 放在你原本使用的命令前面：

```bash
mcp-devtools run -- npx -y @modelcontextprotocol/server-filesystem /tmp
```

stdin 和 stdout 原样透传，所以可以直接把它替换进任何客户端的配置。第一个包装进程会顺带在 <http://127.0.0.1:9223> 托管面板（如果面板已经在运行则复用），之后的包装进程共用同一个面板。

### 一次代理多个服务器

在项目目录下创建 `mcp-devtools.config.json`（或者放到 `~/.mcp-devtools/config.json`，对整台机器生效）：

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

然后启动 hub，并把客户端指向它：

```bash
mcp-devtools start
#   filesystem   http://127.0.0.1:9223/filesystem/mcp
#   github       http://127.0.0.1:9223/github/mcp
#   remote       http://127.0.0.1:9223/remote/mcp
```

每个配置的服务器都会得到一个 Streamable HTTP 端点。stdio 服务器由 hub 拉起，每个会话一个进程。

### 从客户端导入服务器

`import` 读取受支持客户端的 MCP 配置并帮你写好配置文件；`use` 打印出可以贴回客户端的配置，让客户端改连代理。

```bash
mcp-devtools import --client cursor     # 读取 ~/.cursor/mcp.json 或 .cursor/mcp.json
mcp-devtools use --client cursor        # 给支持 HTTP 的客户端生成 URL
mcp-devtools use --client claude-desktop --mode stdio   # 给其余客户端生成包装命令
```

支持的客户端：`zcode`、`claude-desktop`、`claude-code`、`cursor`、`vscode`、`cline`、`windsurf`。也可以指定别的文件：`mcp-devtools import --path path/to/mcp.json`。

如果某个服务器带有环境变量或请求头，`import` 会改写到 `mcp-devtools.config.local.json`，让密钥默认不进 git。

## 面板

![回放，并与原始返回做 diff](docs/screenshots/replay.png)

- **列表与详情并排。** 点一次调用即可打开；`↑` `↓` 在列表中移动，`Esc` 关闭详情，`/` 聚焦搜索框。
- **回放标签页。** 改一改参数，重新发给真实服务器，然后看 diff。回放会被录成一次独立调用并关联到原调用；勾选 *include replays* 可以在列表里看到回放。
- **日志标签页。** 这次调用前后的通知、进度、服务器 stderr 和生命周期事件——通常这是看出调用*为什么*失败最快的方式。
- **瀑布图。** 所有调用放在同一条时间轴上，方便找出慢的和并发的调用。

  ![瀑布图](docs/screenshots/waterfall.png)

- **实时。** 面板会跟随新到达的流量；点暂停按钮可以定住画面。

![一次崩溃调用前后的日志](docs/screenshots/logs.png)

深色模式跟随系统设置。

![深色模式](docs/screenshots/dark.png)

### HTTP API

面板展示的一切都可以通过 `/api` 访问，方便写脚本或做编辑器集成：

| 端点 | |
|---|---|
| `GET /api/overview?name=` | 服务器、会话和延迟 |
| `GET /api/exchanges?name=&session=&method=&status=&q=&origin=&limit=&before=` | 时间线（keyset 分页） |
| `GET /api/exchanges/:id` | 单次调用，含前后事件和工具 schema |
| `GET /api/events?session=` | 通知和日志 |
| `GET /api/updates?since=` | 面板轮询的变更流 |
| `GET /api/export?format=json\|markdown&id=&redact=0&maxBody=` | 导出 |
| `POST /api/replay` `{ exchangeId, params?, timeoutMs? }` | 回放一次调用 |

## 回放与 mock

回放面向服务器侧：“同样的请求、同样的服务器，*现在*得到的是什么？”改一改参数就能验证修复，而不必把导致失败的那整段对话重跑一遍。每次回放都会开一个新会话、走同样的握手，所以服务器看到的是一段规整的序列：`initialize`、`notifications/initialized`，然后才是请求。

mock 面向客户端侧：`mcp-devtools mock` 会运行一个按录制内容应答的 stdio MCP 服务器。把客户端指向它，就能在没有真实后端、网络和 API key 的情况下复现一个 prompt 或 agent 循环的问题。

```bash
mcp-devtools list                          # 找到会话 id
mcp-devtools mock --session <id>           # 一个按该会话应答的 stdio 服务器
```

mock 用录到的握手结果应答 `initialize`；对其余请求，返回方法与参数都相同的那条录到的响应，找不到就退而返回该工具最近一次录到的响应。没见过的请求一律返回 JSON-RPC 错误。

## 导出

- **面板里：** *Export ▸* 按当前筛选导出 JSON 或 Markdown；单次调用上也有 *export .md*。
- **脚本里：** `curl "http://127.0.0.1:9223/api/export?format=markdown&status=error" > failures.md`

Markdown 是为 issue 跟踪系统准备的：每个会话先有一张汇总表，然后是每次调用的请求和响应代码块。超过 20 KB 的消息体会被省略并注明；可以用 `maxBody=<字节数>` 调高上限。

键名看起来像密钥的值（`token`、`apiKey`、`authorization` 等），以及常见格式的令牌（`sk-…`、`ghp_…`、JWT 等）会被替换成 `[REDACTED]`。脱敏是尽力而为的，它不可能认识每一种密钥，所以**公开张贴之前请先看一眼导出内容**。传 `redact=0` 可以拿到原始载荷。

## 命令行参考

| 命令 | |
|---|---|
| `mcp-devtools` / `mcp-devtools start` | 按配置文件启动 hub 和面板 |
| `mcp-devtools run -- <服务器命令>` | 包住一个 stdio 服务器 |
| `mcp-devtools <服务器命令>` | `run --` 的简写 |
| `mcp-devtools ui` | 只启动面板，展示其他代理进程录下的内容 |
| `mcp-devtools demo` | 内置示例服务器和编排好的流量 |
| `mcp-devtools mock --session <id>` | 按录制应答的 stdio 服务器 |
| `mcp-devtools import --client <id> \| --path <file>` | 从客户端配置导入服务器 |
| `mcp-devtools use --client <id>` | 打印指向代理的客户端配置 |
| `mcp-devtools list` | 已录制的会话 |
| `mcp-devtools clear [--yes]` | 删除录制 |

通用选项：`--config <file>`、`--db <file>`、`--port <n>`、`--host <addr>`、`--no-open`。运行 `mcp-devtools help` 查看完整列表。

## 配置

配置文件可以是当前目录下的 `mcp-devtools.config.json`，也可以是 `~/.mcp-devtools/config.json`。全局文件最先加载，随后是项目目录下存在的每一个配置文件，后者依次覆盖前者；服务器按名称合并。在项目目录内的优先级为 `.mcp-devtools.json` < `mcp-devtools.config.json` < `mcp-devtools.config.local.json`，这样一个被 git 忽略的本地文件可以对已提交的配置做微调，而不是整个替换掉。

```json
{
  "port": 9223,
  "host": "127.0.0.1",
  "open": true,
  "retentionDays": 30,
  "maxBodyBytes": 1048576,
  "idleTimeoutMs": 1800000,
  "servers": { "…": "见上文" }
}
```

| 键 | 默认值 | |
|---|---|---|
| `port` | `9223` | 面板和代理的端口 |
| `host` | `127.0.0.1` | 绑定地址。改了它，凡是能访问到这个端口的人就能访问你的服务器和录制数据。 |
| `open` | `true` | 启动时在浏览器里打开面板 |
| `retentionDays` | `30` | 删除早于这么多天的已结束会话；`0` 表示全部保留 |
| `maxBodyBytes` | `1048576` | 完整保存的最大消息体；更大的会被截断并加上标记 |
| `idleTimeoutMs` | `1800000` | 这么久没有流量的 HTTP 会话会被关闭；`0` 表示不关闭 |

服务器的写法和常见客户端配置一致，可以直接把一段 `mcpServers` 原样粘进来。带 `command` 的是 stdio 服务器（`args`、`env`、`cwd` 可选）；带 `url` 的是 Streamable HTTP 服务器，写了 `"type": "sse"` 则是旧版 SSE。字符串里的 `${env:NAME}` 和 `${env:NAME:-default}` 会从环境变量展开。

`import` 还会把每个服务器在客户端一侧的设置（比如客户端自己的 `timeoutMs`）记在 `clientOptions` 下；代理不使用它们，`use` 会把它们放回去，所以把客户端切到代理不会改变它的超时时间。

## 安全与隐私

- **默认只在本机。** 面板和代理绑定在 `127.0.0.1`。带有外来 `Host` 或 `Origin` 请求头的请求会被拒绝，所以你碰巧打开的网页无法操控这个代理。
- **录制数据是敏感的。** 其中包含 prompt、工具参数和结果。所有数据都存在 `~/.mcp-devtools/records.db`；用 `mcp-devtools clear` 删除，或者设置 `retentionDays`。
- **服务器的密钥不会进入导出。** 为了让回放能够重新连接，访问你的服务器所用的环境变量和认证请求头会保存在数据库里，但既不会发给面板，也绝不会写进导出文件。

## 局限

- 代理转发的是**消息**，而不是传输层的细节。在 HTTP 下，客户端的请求头（包括 `Authorization`）不会转发给上游；请在服务器配置里写 `headers`。暂不支持 OAuth 保护的远程服务器。
- 回放打的是真实服务器。回放一个有破坏性的工具调用，它会再执行一次。
- 超过 `maxBodyBytes` 的消息体按截断后保存。
- 需要 Node.js 22.18 或更高版本（用到了内置的 `node:sqlite`）。已在 Node 24 和 26 上测试；推荐 Node 24 及以上。

## 开发

```bash
npm install
npm run build        # Web 界面 (Vite) + TypeScript -> dist/
npm test             # 单元 + 集成测试，直接跑 TypeScript
npm run typecheck
npm run dev          # CLI，改动后自动重启
npm run dev:ui       # 带热更新的面板，/api 代理到 :9223
```

```
src/
  proxy/       传输层：stdio 分接、Streamable HTTP 入口、HTTP/SSE 上游、hub
  record/      请求与响应配对，为列表生成摘要
  store/       SQLite schema 与查询（node:sqlite）
  panel/       面板的 HTTP API 与静态文件服务
  replay/      重发一条录到的请求
  mock/        按录制应答的 stdio 服务器
  export/      JSON / Markdown 导出与脱敏
  cli/         命令行
  demo/        内置示例服务器与编排的流量
  web/         React 面板（TypeScript 源码在 `web/src`）
  test/        单元测试与集成测试
```

除 `cross-spawn` 之外没有运行时依赖；MCP SDK 只是开发依赖，在测试里充当参照用的客户端和服务器。代码如何组织、从哪里入手，见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 路线图

以下不在当前版本内，按我们打算处理的顺序排列：

- 远程服务器的 OAuth 支持
- 在导出中带上服务器日志（stderr、通知），并放到所属调用旁边
- 对比两次 `tools/list` 之间工具输入 schema 的变化
- 从别处导入录制（类 HAR 格式）
- 一个小库，用于在测试里对录制做断言

账号、云同步和多人协作从设计上就不在范围内。

## 许可证

[MIT](LICENSE)
