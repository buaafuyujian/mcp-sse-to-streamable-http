# MCP SSE to Streamable HTTP

**English** | [简体中文](README.zh-CN.md)

A lightweight protocol gateway that turns an existing legacy SSE MCP server into a stateless Streamable HTTP MCP endpoint.

[![CI](https://github.com/buaafuyujian/mcp-sse-to-streamable-http/actions/workflows/ci.yml/badge.svg)](https://github.com/buaafuyujian/mcp-sse-to-streamable-http/actions/workflows/ci.yml)
[![CodeQL](https://github.com/buaafuyujian/mcp-sse-to-streamable-http/actions/workflows/codeql.yml/badge.svg)](https://github.com/buaafuyujian/mcp-sse-to-streamable-http/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.12-339933?logo=node.js&logoColor=white)](package.json)

> [!WARNING]
> This project does not provide downstream authentication and does not limit concurrency, request body size, tool result size, or tool execution time. It listens on `0.0.0.0` by default and must only be deployed in a controlled network. Never expose the port directly to the public Internet. Use a VPN, firewall, network ACL, or a trusted reverse proxy with authentication and rate limiting.

## Contents

- [Overview](#overview)
- [Why Use It](#why-use-it)
- [Features](#features)
- [How It Works](#how-it-works)
- [Quick Start](#quick-start)
- [Configuration](#configuration)
- [Docker](#docker)
- [HTTP API](#http-api)
- [Client Configuration](#client-configuration)
- [Protocol Compatibility](#protocol-compatibility)
- [Runtime Behavior](#runtime-behavior)
- [Project Layout](#project-layout)
- [Development and Testing](#development-and-testing)
- [Troubleshooting](#troubleshooting)
- [Security](#security)
- [Contributing and License](#contributing-and-license)

## Overview

Many existing MCP servers still expose only the legacy SSE transport, while newer MCP clients increasingly expect Streamable HTTP.

This project sits between the two transports:

- It connects to an existing upstream MCP server over SSE.
- It exposes a stateless Streamable HTTP MCP endpoint to downstream clients.
- It initializes the upstream connection at startup and caches the upstream tool list.
- All downstream clients share one upstream MCP client.

It is not a generic HTTP reverse proxy. It only handles the MCP `tools/list` and `tools/call` capabilities.

## Why Use It

- You already have an SSE MCP server and do not want to modify it.
- Your client only supports Streamable HTTP.
- You need tool names, descriptions, input schemas, and results to remain unchanged.
- You need long-running tool calls without the MCP client's default 60-second request timer.
- You want a small gateway that does not require Redis, a database, or a web framework such as Express.

## Features

- Supports Streamable HTTP `2025-11-25`-series clients and the `2026-07-28` protocol.
- Uses stateless downstream requests without `Mcp-Session-Id`.
- Returns regular `application/json` responses instead of downstream SSE streams.
- Preserves upstream tool names, descriptions, `inputSchema`, and results.
- Passes through tool-level `isError` results.
- Passes through JSON-RPC protocol errors and error data.
- Reconnects automatically to the upstream with exponential backoff.
- Reinitializes the MCP client and refreshes tools after reconnecting.
- Refreshes the local tool snapshot after upstream `notifications/tools/list_changed`.
- Keeps an upstream tool call running after the downstream request disconnects.
- Does not impose an application-level tool timeout or automatically retry tool calls.
- Does not impose application-level concurrency, request-body, or tool-result limits.
- Provides `/health` and `/ready` operational endpoints.
- Supports graceful shutdown on `SIGTERM` and `SIGINT`.
- Emits newline-delimited JSON logs for containers and log collectors.

## How It Works

```text
MCP Client A ─┐
MCP Client B ─┼─ Streamable HTTP + JSON ──> Gateway ── SSE MCP ──> Upstream MCP
MCP Client C ─┘
```

### Startup sequence

1. The gateway starts its Node.js HTTP server.
2. It connects to the upstream SSE MCP server using `UPSTREAM_SSE_URL`.
3. It completes MCP initialization and version negotiation.
4. It calls `tools/list` and stores the tool snapshot in memory.
5. The upstream enters the `ready` state and `/ready` starts returning `200`.

### Downstream requests

- `tools/list` reads from the gateway's in-memory tool snapshot.
- `tools/call` reaches the actual tool through the shared upstream MCP client.
- Each legacy downstream request gets a lightweight MCP server instance, but does not get a dedicated upstream connection.
- Requests using the 2026 protocol use the per-request metadata envelope required by that protocol.

### Upstream disconnection

- The gateway switches to the `reconnecting` state.
- Cached tools remain readable.
- New tool calls return an "upstream not available" error.
- The gateway reconnects with exponential backoff and refreshes its tool snapshot after success.

## Quick Start

### Requirements

- Node.js `>=20.12`
- Node.js 24 LTS recommended
- npm
- A reachable upstream SSE MCP URL
- Docker is optional

### 1. Clone the repository

```powershell
git clone https://github.com/buaafuyujian/mcp-sse-to-streamable-http.git
cd mcp-sse-to-streamable-http
```

### 2. Create the local configuration

```powershell
Copy-Item .env.example .env
```

Edit `.env`:

```dotenv
PORT=3001
HOST=0.0.0.0
UPSTREAM_SSE_URL=https://your-upstream.example/sse
UPSTREAM_HEADERS_JSON={"Authorization":"Bearer example-token"}
RECONNECT_INTERVAL=5000
LOG_LEVEL=info
```

`UPSTREAM_HEADERS_JSON` must be a JSON object whose values are strings.

Never commit real URLs, tokens, or other credentials. `.env` is ignored by Git.

### 3. Install, verify, and start

```powershell
npm ci
npm run check
npm start
```

The default endpoint is:

```text
http://127.0.0.1:3001/mcp
```

Development mode:

```powershell
npm run dev
```

## Configuration

| Variable | Required | Default | Description |
|---|---:|---:|---|
| `PORT` | No | `3001` | HTTP port; integer from `0` to `65535` |
| `HOST` | No | `0.0.0.0` | Listen address; `0.0.0.0` means all network interfaces |
| `UPSTREAM_SSE_URL` | Yes | - | Legacy SSE MCP URL; must use `http` or `https` |
| `UPSTREAM_HEADERS_JSON` | No | `{}` | JSON object of headers for the upstream SSE connection and message requests |
| `RECONNECT_INTERVAL` | No | `5000` | Initial reconnect interval in milliseconds |
| `LOG_LEVEL` | No | `info` | `debug`, `info`, `warn`, `error`, or `silent` |

### Reconnect interval

With the default value, reconnect delays follow:

```text
5s -> 10s -> 20s -> 30s -> 30s -> ...
```

The delay is calculated as `RECONNECT_INTERVAL * 2^n`, with a default 30-second cap. If `RECONNECT_INTERVAL` is greater than 30 seconds, the configured value is used as the cap.

### `.env` loading

At startup, the application tries to load `.env` from the current working directory. If the file does not exist, process environment variables are used.

Docker Compose also loads the project's `.env` file automatically.

## Docker

### Build the image

```powershell
docker build --file Dockerfile --tag mcp-sse-to-streamable-http:1.0.0 .
```

### Run with Docker Compose

1. Create the configuration:

```powershell
Copy-Item .env.example .env
```

2. Edit `.env` and provide a valid `UPSTREAM_SSE_URL`.

3. Start the service:

```powershell
docker compose up -d
docker compose logs -f
```

4. Stop the service:

```powershell
docker compose down
```

Compose publishes container port `3001` on all host network interfaces. In production, restrict access with a firewall, security group, or reverse proxy.

The Docker image runs as the non-root `node` user and includes a `/health` health check.

## HTTP API

| Method | Path | Status | Description |
|---|---|---|---|
| `POST` | `/mcp` | `200` / MCP error | Streamable HTTP MCP endpoint |
| `GET` | `/health` | Always `200` | Process liveness and upstream status |
| `GET` | `/ready` | `200` / `503` | Whether the upstream is initialized |

### `/mcp`

- The request body must be JSON.
- `Content-Type` must be `application/json`.
- Downstream responses use JSON mode.
- No downstream session ID is created.
- No CORS response headers are added.
- Tool execution progress notifications are not forwarded; only the final result is returned.

### `/health`

Returns `200` while the process can handle requests. The response includes service version, uptime, and detailed upstream status:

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

Returns `200` when the upstream is connected, initialized, and has a tool list. Otherwise it returns `503`.

This endpoint is suitable for container readiness probes.

## Client Configuration

Generic Streamable HTTP configuration:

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

Some clients call the transport type `streamableHttp` or `streamable-http`. Use the field name required by your client; the URL still points to `/mcp`.

## Protocol Compatibility

| Item | Support |
|---|---|
| Downstream 2025 Streamable HTTP | Yes, verified with `2025-11-25` |
| Downstream 2026 Streamable HTTP | Yes, verified with `2026-07-28` |
| Downstream SSE response streams | No; responses use JSON |
| Downstream session IDs | Not used; stateless |
| Upstream legacy SSE transport | Yes |
| `tools/list` | Yes |
| `tools/call` | Yes |
| Tool list changes | Upstream refreshes the snapshot; the gateway does not push downstream `listChanged` notifications |
| Tool execution progress | Not forwarded |
| Resources / Prompts | Not proxied |

## Runtime Behavior

### Tool snapshot

- The tool list exists only in process memory.
- Upstream tool names must be unique. A snapshot with duplicate names is rejected.
- While the upstream is offline, `tools/list` still returns the last successful snapshot.
- While the upstream is offline, `tools/call` returns an internal error.

### Timeouts and retries

The gateway disables several default timeout layers:

- Node.js HTTP server request, header, and socket timeouts.
- The official MCP client's default 60-second request timer.
- Undici connect, header, and body transfer timeouts.

As a result, a tool call is not terminated by a gateway timeout. Failed tool calls are not retried automatically.

The process is still constrained by the operating system, available Node.js memory, network equipment, and the upstream service.

### Disconnects and concurrency

- A downstream disconnect does not cancel an upstream tool call that has already started.
- The gateway does not add an application-level concurrency queue.
- The gateway does not impose request-body or tool-result size limits.
- The upstream tool list is refreshed through the SDK's `notifications/tools/list_changed` handling.

### Shutdown

After receiving `SIGTERM` or `SIGINT`, the gateway:

1. Stops accepting new HTTP connections.
2. Waits for active upstream tool calls to finish.
3. Closes the MCP handler and upstream connection.
4. Exits the process.

A second shutdown signal forces an immediate exit.

## Project Layout

```text
src/
├── config.ts                     # Environment parsing and validation
├── index.ts                      # Process entry point and signal handling
├── logger.ts                     # JSON line logger
├── version.ts                    # Service name and version
├── server/
│   └── gateway.ts                # HTTP routes, MCP handler, and downstream server
└── upstream/
    ├── upstream-manager.ts       # SSE connection, reconnect logic, and tool snapshot
    ├── no-timeout.ts             # Disables the MCP client request timer
    └── unlimited-fetch.ts        # Disables Undici transfer timeouts

test/
├── e2e.test.ts                   # End-to-end tests with a local mock upstream
└── mock-upstream.ts              # Test SSE MCP server

.github/
├── workflows/ci.yml              # Type checking, tests, and build
├── workflows/codeql.yml          # CodeQL analysis
└── dependabot.yml                # Dependency updates
```

## Development and Testing

### Install dependencies

```powershell
npm ci
```

### Type check

```powershell
npm run typecheck
```

### Run tests

```powershell
npm test
```

### Build

```powershell
npm run build
```

### Run all checks

```powershell
npm run check
```

The automated tests use a local mock SSE upstream and do not depend on a real internal service. Coverage includes:

- 2025 and 2026 Streamable HTTP client connections
- Tool discovery, tool schemas, and tool results
- Tool-level errors and JSON-RPC protocol errors
- Request arguments larger than 4 MiB
- Concurrent tool calls
- Upstream work continuing after a downstream disconnect
- Upstream tool list refresh
- Disconnect, cached tools, and automatic reconnect
- `/health` and `/ready`

## Troubleshooting

### `/ready` keeps returning `503`

Check:

- Whether `UPSTREAM_SSE_URL` is reachable.
- Whether `UPSTREAM_HEADERS_JSON` is a valid JSON object.
- Whether the upstream requires additional authentication headers.
- The `lastError`, `reconnectAttempt`, and connection error fields in the gateway logs.

### `tools/list` works but `tools/call` reports "Upstream MCP is not available"

The gateway still has the last successful tool snapshot, but the upstream connection is not ready. Wait until `/ready` returns `200` before calling tools again.

### Startup reports `UPSTREAM_SSE_URL is required`

Set the environment variable or create `.env` from `.env.example` and provide `UPSTREAM_SSE_URL`.

### Startup reports `UPSTREAM_HEADERS_JSON must be valid JSON`

Header values must be represented as a JSON object:

```dotenv
UPSTREAM_HEADERS_JSON={"Authorization":"Bearer example-token"}
```

## Security

The default configuration is intended for a controlled internal network:

- No downstream client authentication.
- No concurrency or request-body limit.
- No tool-result size limit.
- No tool execution timeout.
- Default `0.0.0.0` listener.
- Compose publishes the port on all host interfaces.

At minimum:

- Restrict access with a VPN, private network, firewall, or network ACL.
- Add authentication, access control, and rate limiting at a trusted reverse proxy.
- Never commit real upstream tokens to source code, README files, logs, or Git history.
- Rotate upstream credentials regularly.

See [SECURITY.md](SECURITY.md) for more information.

## Contributing and License

Please read [CONTRIBUTING.md](CONTRIBUTING.md) before contributing, then run:

```powershell
npm run check
```

This project is licensed under the [MIT License](LICENSE).
