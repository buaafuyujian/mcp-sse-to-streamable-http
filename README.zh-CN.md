# MCP SSE to Streamable HTTP

[English](README.md) | **简体中文**

一个面向 MCP 工具服务的协议网关：将已有旧版 SSE MCP Server 转换为无状态 Streamable HTTP MCP Endpoint。

[![CI](https://github.com/buaafuyujian/mcp-sse-to-streamable-http/actions/workflows/ci.yml/badge.svg)](https://github.com/buaafuyujian/mcp-sse-to-streamable-http/actions/workflows/ci.yml)
[![CodeQL](https://github.com/buaafuyujian/mcp-sse-to-streamable-http/actions/workflows/codeql.yml/badge.svg)](https://github.com/buaafuyujian/mcp-sse-to-streamable-http/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.12-339933?logo=node.js&logoColor=white)](package.json)

> [!WARNING]
> 本项目不提供下游鉴权，也不限制并发、请求体大小、工具结果大小或工具执行时间。默认监听 `0.0.0.0`，只能部署在受控网络中。不要将端口直接暴露到公网；请使用 VPN、防火墙、网络 ACL，或在可信反向代理后增加鉴权与限流。

## 目录

- [项目简介](#项目简介)
- [适用场景](#适用场景)
- [核心特性](#核心特性)
- [架构与工作方式](#架构与工作方式)
- [快速开始](#快速开始)
- [配置项](#配置项)
- [Docker](#docker)
- [HTTP 接口](#http-接口)
- [客户端接入](#客户端接入)
- [协议兼容性](#协议兼容性)
- [运行行为与边界](#运行行为与边界)
- [项目结构](#项目结构)
- [开发与测试](#开发与测试)
- [常见问题](#常见问题)
- [安全说明](#安全说明)
- [贡献与许可证](#贡献与许可证)

## 项目简介

许多已有 MCP 服务仍然只提供旧版 SSE Transport，而新的 MCP 客户端已经逐步使用 Streamable HTTP。

本项目位于两者之间：

- 南向连接已有 SSE MCP Server。
- 北向提供无状态的 Streamable HTTP MCP endpoint。
- 网关启动时连接上游、完成初始化，并缓存上游工具列表。
- 所有下游客户端共享同一个上游 MCP Client。

它不复制或代理任意 HTTP 请求，只处理 MCP 的 `tools/list` 和 `tools/call` 能力。

## 适用场景

- 已有 SSE MCP Server，希望让只支持 Streamable HTTP 的客户端接入。
- 不希望修改原 MCP Server，只增加一层轻量协议适配。
- 部署在受控内网或 VPN 中，由可信客户端访问。
- 需要保留上游工具名称、描述、输入 Schema 和调用结果。
- 需要长时间运行工具，不接受 60 秒默认请求超时。

## 核心特性

- 同时支持 Streamable HTTP `2025-11-25` 系列和 `2026-07-28` 协议。
- 下游默认无状态，不依赖 `Mcp-Session-Id`。
- 下游返回普通 `application/json`，不建立长连接响应流。
- 保留上游工具的名称、描述、`inputSchema` 和调用结果。
- 原样透传工具级 `isError` 结果。
- 原样透传 JSON-RPC 协议错误及错误 data。
- 上游断线后自动指数退避重连。
- 重连成功后重新初始化 MCP Client，并刷新工具列表。
- 支持上游 `notifications/tools/list_changed` 自动刷新本地工具快照。
- 下游请求断开后，已提交的上游工具调用继续执行。
- 不主动设置工具调用超时，不自动重试工具调用。
- 不设置应用层并发、请求体大小或工具结果大小限制。
- 提供 `/health` 和 `/ready` 两个运维接口。
- 支持 `SIGTERM` / `SIGINT` 优雅关闭。
- 日志使用逐行 JSON，便于容器和日志系统采集。

## 架构与工作方式

```text
MCP Client A ─┐
MCP Client B ─┼─ Streamable HTTP + JSON ──> Gateway ── SSE MCP ──> Upstream MCP
MCP Client C ─┘
```

### 启动流程

1. 网关启动 Node.js HTTP Server。
2. 使用 `UPSTREAM_SSE_URL` 连接上游 SSE MCP。
3. 完成 MCP 初始化和版本协商。
4. 调用 `tools/list`，在内存中建立工具快照。
5. 上游进入 `ready` 状态，`/ready` 开始返回 `200`。

### 下游请求

- `tools/list` 从网关内存中的工具快照返回工具。
- `tools/call` 通过共享的上游 MCP Client 调用实际工具。
- 每个旧版下游请求创建一个轻量 MCP Server 实例，但不会为每个请求建立独立上游连接。
- 2026 系列请求使用对应协议规定的逐请求元数据信封。

### 上游断线

- 网关将状态切换为 `reconnecting`。
- 已缓存的工具列表继续可读。
- 新工具调用会返回“上游不可用”错误。
- 网关按指数退避重新连接，成功后重新初始化和刷新工具。

## 快速开始

### 环境要求

- Node.js `>=20.12`
- 推荐 Node.js 24 LTS
- npm
- 可访问的 SSE MCP 上游地址
- Docker 仅用于容器运行方式，不是必需项

### 1. 获取代码

```powershell
git clone https://github.com/buaafuyujian/mcp-sse-to-streamable-http.git
cd mcp-sse-to-streamable-http
```

### 2. 创建本地配置

```powershell
Copy-Item .env.example .env
```

编辑 `.env`：

```dotenv
PORT=3001
HOST=0.0.0.0
UPSTREAM_SSE_URL=https://your-upstream.example/sse
UPSTREAM_HEADERS_JSON={"Authorization":"Bearer example-token"}
RECONNECT_INTERVAL=5000
LOG_LEVEL=info
```

`UPSTREAM_HEADERS_JSON` 必须是一个 JSON 对象，所有值都必须是字符串。

不要把真实 URL、Token 或其他凭据提交到 Git。`.env` 已被 `.gitignore` 忽略。

### 3. 安装并启动

```powershell
npm ci
npm run check
npm start
```

默认访问地址：

```text
http://127.0.0.1:3001/mcp
```

开发模式：

```powershell
npm run dev
```

## 配置项

| 环境变量 | 必填 | 默认值 | 说明 |
|---|---:|---:|---|
| `PORT` | 否 | `3001` | HTTP 监听端口，允许 `0` 到 `65535` 的整数 |
| `HOST` | 否 | `0.0.0.0` | 监听地址；`0.0.0.0` 表示监听所有网络接口 |
| `UPSTREAM_SSE_URL` | 是 | - | 上游旧版 SSE MCP 地址，只允许 `http` 或 `https` |
| `UPSTREAM_HEADERS_JSON` | 否 | `{}` | 发往上游 SSE 连接和消息请求的 Header JSON 对象 |
| `RECONNECT_INTERVAL` | 否 | `5000` | 首次重连间隔，单位毫秒；后续按指数增长 |
| `LOG_LEVEL` | 否 | `info` | `debug`、`info`、`warn`、`error` 或 `silent` |

### 重连间隔

默认情况下：

```text
5s -> 10s -> 20s -> 30s -> 30s -> ...
```

计算方式是 `RECONNECT_INTERVAL * 2^n`，默认最大延迟为 30 秒。若把
`RECONNECT_INTERVAL` 设置得大于 30 秒，则该值同时作为退避上限。

### `.env` 加载

应用启动时会尝试加载当前工作目录下的 `.env`，文件不存在时继续使用进程环境变量。
Docker Compose 也会自动读取项目目录下的 `.env`。

## Docker

### 构建镜像

```powershell
docker build --file Dockerfile --tag mcp-sse-to-streamable-http:1.0.0 .
```

### 使用 Docker Compose

1. 复制配置：

```powershell
Copy-Item .env.example .env
```

2. 编辑 `.env`，至少设置有效的 `UPSTREAM_SSE_URL`。

3. 启动：

```powershell
docker compose up -d
docker compose logs -f
```

4. 停止：

```powershell
docker compose down
```

Compose 将容器端口 `3001` 映射到宿主机所有网络接口。生产环境必须通过防火墙、
安全组或反向代理限制来源。

Docker 镜像使用非 root 的 `node` 用户运行，并内置 `/health` 健康检查。

## HTTP 接口

| 方法 | 路径 | 状态 | 说明 |
|---|---|---|---|
| `POST` | `/mcp` | `200` / MCP 错误 | Streamable HTTP MCP Endpoint |
| `GET` | `/health` | 始终 `200` | 进程存活状态和上游运行状态 |
| `GET` | `/ready` | `200` / `503` | 上游是否已经完成初始化 |

### `/mcp`

- 请求体必须是 JSON。
- `Content-Type` 必须是 `application/json`。
- 下游响应模式固定为 JSON。
- 不创建下游会话 ID。
- 不提供 CORS 响应头。
- 不转发工具执行进度通知，只返回最终结果。

### `/health`

进程仍能处理请求时返回 `200`。响应包含服务版本、运行时间以及详细的上游状态：

```json
{
  "status": "ok",
  "service": "mcp-sse-to-streamable-http",
  "version": "1.0.0",
  "uptimeSeconds": 120,
  "upstream": {
    "state": "ready",
    "connected": true,
    "ready": true,
    "toolCount": 5,
    "activeCalls": 0,
    "reconnectAttempt": 0
  }
}
```

### `/ready`

上游已经连接、完成初始化并获取工具列表时返回 `200`，否则返回 `503`。
它适合作为容器编排系统的 readiness probe。

## 客户端接入

通用 Streamable HTTP 配置示例：

```json
{
  "mcpServers": {
    "sse-to-streamable-http": {
      "type": "http",
      "url": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

部分客户端使用 `streamableHttp` 或 `streamable-http` 作为传输类型名称。
请保留各客户端要求的字段名，URL 始终指向 `/mcp`。

## 协议兼容性

| 项目 | 支持情况 |
|---|---|
| 下游 2025 系列 Streamable HTTP | 支持，已验证 `2025-11-25` |
| 下游 2026 系列 Streamable HTTP | 支持，已验证 `2026-07-28` |
| 下游 SSE 响应流 | 不支持，固定 JSON 响应 |
| 下游会话 ID | 不使用，无状态 |
| 上游旧版 SSE Transport | 支持 |
| `tools/list` | 支持 |
| `tools/call` | 支持 |
| 工具列表变更通知 | 上游支持自动刷新；网关不向客户端推送下游 listChanged |
| 工具执行进度通知 | 不转发 |
| Resources / Prompts | 不代理 |

## 运行行为与边界

### 工具快照

- 工具列表只保存在进程内存中。
- 上游工具名称必须唯一；出现重复名称时工具快照会被拒绝。
- 上游断线期间，`tools/list` 仍返回最后一次成功快照。
- 上游断线期间，`tools/call` 返回内部错误。

### 超时与重试

本项目会禁用多层默认超时：

- Node.js HTTP Server 的请求、Header 和 Socket 超时。
- 官方 MCP Client 默认的 60 秒请求计时器。
- Undici 的 connect、Header 和 body 传输超时。

因此单次工具调用不会因为网关默认超时被主动终止。工具调用失败后也不会自动重试。

实际运行仍受操作系统、Node.js 可用内存、网络设备和上游服务状态约束。

### 请求断开与并发

- 下游客户端断开后，已经发出的上游工具调用不会因此取消。
- 网关不会建立应用层并发队列。
- 网关不会主动限制请求体或工具结果大小。
- 上游工具列表刷新由 SDK 监听 `notifications/tools/list_changed` 完成。

### 关闭流程

收到 `SIGTERM` 或 `SIGINT` 后：

1. 停止接受新的 HTTP 连接。
2. 等待正在执行的上游工具调用结束。
3. 关闭 MCP handler 和上游连接。
4. 退出进程。

再次发送关闭信号会强制退出。

## 项目结构

```text
src/
├── config.ts                     # 环境变量解析与配置校验
├── index.ts                      # 进程入口、启动和信号处理
├── logger.ts                     # JSON 行日志
├── version.ts                    # 服务名和版本
├── server/
│   └── gateway.ts                # HTTP 路由、MCP handler 和下游 Server
└── upstream/
    ├── upstream-manager.ts       # SSE 上游连接、重连和工具快照
    ├── no-timeout.ts             # 禁用 MCP Client 默认请求计时器
    └── unlimited-fetch.ts        # 禁用 Undici 传输超时

test/
├── e2e.test.ts                   # 本地 Mock 上游端到端测试
└── mock-upstream.ts              # 测试用 SSE MCP Server

.github/
├── workflows/ci.yml              # 类型检查、测试和构建
├── workflows/codeql.yml          # CodeQL 扫描
└── dependabot.yml                # 依赖更新
```

## 开发与测试

### 安装依赖

```powershell
npm ci
```

### 类型检查

```powershell
npm run typecheck
```

### 运行测试

```powershell
npm test
```

### 构建

```powershell
npm run build
```

### 一次执行全部检查

```powershell
npm run check
```

自动化测试使用本地 Mock SSE 上游，不依赖真实内网服务。测试覆盖：

- 2025 和 2026 Streamable HTTP 客户端连接
- 工具发现、工具 Schema 和工具调用结果
- 工具级错误和 JSON-RPC 协议错误
- 超过 4 MiB 的请求参数
- 并发工具调用
- 下游请求断开后上游继续执行
- 上游工具列表刷新
- 上游断线、缓存工具快照和自动重连
- `/health` 和 `/ready`

## 常见问题

### `/ready` 一直返回 `503`

检查：

- `UPSTREAM_SSE_URL` 是否可访问。
- `UPSTREAM_HEADERS_JSON` 是否为合法 JSON 对象。
- 上游是否需要额外的认证 Header。
- 网关日志中的 `lastError`、`reconnectAttempt` 和连接错误。

### `tools/list` 有结果，但 `tools/call` 报“Upstream MCP is not available”

这表示网关保留了最后一次工具快照，但当前上游连接尚未恢复。等待 `/ready`
恢复为 `200` 后再调用工具。

### 启动时报 `UPSTREAM_SSE_URL is required`

确认已经设置环境变量，或者从 `.env.example` 创建了 `.env` 并填写
`UPSTREAM_SSE_URL`。

### 启动时报 `UPSTREAM_HEADERS_JSON must be valid JSON`

Header 值必须是一个 JSON 字符串，例如：

```dotenv
UPSTREAM_HEADERS_JSON={"Authorization":"Bearer example-token"}
```

## 安全说明

本项目的默认配置适合受控内网，不适合直接暴露到公网：

- 不提供下游客户端鉴权。
- 不限制并发和请求体大小。
- 不限制工具结果大小。
- 不设置工具执行超时。
- 默认监听 `0.0.0.0`。
- Compose 默认将端口映射到宿主机所有网络接口。

部署时至少应做到：

- 使用 VPN、专线、防火墙或网络 ACL 限制来源。
- 在反向代理层增加认证、访问控制和限流。
- 不要把真实上游 Token 写入源码、README、日志或 Git 历史。
- 定期轮换上游凭据。

更多信息见 [SECURITY.md](SECURITY.md)。

## 贡献与许可证

提交代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，并运行：

```powershell
npm run check
```

本项目采用 [MIT License](LICENSE)。
