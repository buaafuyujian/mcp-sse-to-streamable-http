import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  INVALID_PARAMS,
  ProtocolError,
} from '@modelcontextprotocol/server';
import type { GatewayConfig } from '../src/config.js';
import { Logger } from '../src/logger.js';
import { Gateway } from '../src/server/gateway.js';
import { MockSseUpstream } from './mock-upstream.js';
import { disableClientRequestTimeouts } from '../src/upstream/no-timeout.js';

const TEST_AUTHORIZATION = 'Bearer test-token';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  description = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function waitForReady(endpoint: string, expected: boolean): Promise<void> {
  await waitUntil(
    async () => {
      const response = await fetch(`${endpoint}/ready`).catch(() => undefined);
      if (response === undefined) {
        return false;
      }
      return expected ? response.status === 200 : response.status === 503;
    },
    8_000,
    expected ? 'gateway readiness' : 'gateway not-ready state',
  );
}

function configFor(upstreamUrl: string): GatewayConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    upstreamSseUrl: new URL(upstreamUrl),
    upstreamHeaders: { Authorization: TEST_AUTHORIZATION },
    reconnectIntervalMs: 50,
    logLevel: 'silent',
  };
}

async function connectClient(
  endpoint: string,
  name: string,
  modern: boolean,
): Promise<Client> {
  const client = new Client(
    { name, version: '1.0.0' },
    modern ? { versionNegotiation: { mode: 'auto' } } : undefined,
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(`${endpoint}/mcp`)));
  return client;
}

test('disables the official client request timer', () => {
  const client = new Client({ name: 'timer-check', version: '1.0.0' });
  disableClientRequestTimeouts(client);
  const internals = client as unknown as {
    _setupTimeout: (...args: unknown[]) => void;
    _timeoutInfo: Map<unknown, unknown>;
  };
  internals._setupTimeout(1, 60_000, undefined, () => undefined, false);
  assert.equal(internals._timeoutInfo.size, 0);
});

test('streamable HTTP bridge end-to-end behavior', async () => {
  let upstream = new MockSseUpstream();
  let gateway: Gateway | undefined;
  const clients: Client[] = [];

  try {
    const upstreamUrl = await upstream.start();
    const upstreamPort = Number(new URL(upstreamUrl).port);
    gateway = new Gateway(configFor(upstreamUrl), new Logger('silent'));
    const address = await gateway.start();
    const endpoint = `http://127.0.0.1:${address.port}`;
    await waitForReady(endpoint, true);

    const health = await fetch(`${endpoint}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('access-control-allow-origin'), null);
    const healthBody = (await health.json()) as {
      upstream: { ready: boolean; toolCount: number };
    };
    assert.equal(healthBody.upstream.ready, true);
    assert.equal(healthBody.upstream.toolCount, 5);

    const client2025 = await connectClient(endpoint, 'client-2025', false);
    clients.push(client2025);
    assert.match(client2025.getNegotiatedProtocolVersion() ?? '', /^2025-/);

    const tools2025 = await client2025.listTools();
    assert.deepEqual(
      tools2025.tools.map((tool) => tool.name),
      ['echo', 'measure', 'slow', 'tool_error', 'protocol_error'],
    );
    assert.deepEqual(tools2025.tools[0]?.inputSchema, {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    });

    const echo = await client2025.callTool({
      name: 'echo',
      arguments: { text: 'hello through the bridge' },
    });
    assert.equal(echo.isError, undefined);
    assert.equal(echo.content[0]?.type, 'text');
    assert.equal(
      echo.content[0]?.type === 'text' ? echo.content[0].text : undefined,
      'hello through the bridge',
    );

    const toolError = await client2025.callTool({
      name: 'tool_error',
      arguments: {},
    });
    assert.equal(toolError.isError, true);

    await assert.rejects(
      client2025.callTool({ name: 'protocol_error', arguments: {} }),
      (error: unknown) => {
        assert.ok(error instanceof ProtocolError);
        assert.equal(error.code, INVALID_PARAMS);
        assert.deepEqual(error.data, { source: 'mock' });
        return true;
      },
    );

    const largeText = 'x'.repeat(6 * 1024 * 1024);
    const measured = await client2025.callTool({
      name: 'measure',
      arguments: { text: largeText },
    });
    assert.equal(
      measured.content[0]?.type === 'text' ? measured.content[0].text : undefined,
      String(Buffer.byteLength(largeText)),
    );

    const client2026 = await connectClient(endpoint, 'client-2026', true);
    clients.push(client2026);
    assert.equal(client2026.getNegotiatedProtocolVersion(), '2026-07-28');
    const tools2026 = await client2026.listTools();
    assert.equal(tools2026.tools.length, 5);
    const modernEcho = await client2026.callTool({
      name: 'echo',
      arguments: { text: 'hello from 2026' },
    });
    assert.equal(
      modernEcho.content[0]?.type === 'text' ? modernEcho.content[0].text : undefined,
      'hello from 2026',
    );

    const directHeaders = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initializeResponse = await fetch(`${endpoint}/mcp`, {
      method: 'POST',
      headers: directHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'direct-2025', version: '1.0.0' },
        },
      }),
    });
    assert.equal(initializeResponse.status, 200);
    assert.match(initializeResponse.headers.get('content-type') ?? '', /^application\/json/);
    const initializeText = await initializeResponse.text();
    assert.equal(initializeText.trimStart().startsWith('{'), true);

    const listResponse = await fetch(`${endpoint}/mcp`, {
      method: 'POST',
      headers: { ...directHeaders, 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
    });
    assert.equal(listResponse.status, 200);
    assert.match(listResponse.headers.get('content-type') ?? '', /^application\/json/);
    const listBody = (await listResponse.json()) as {
      result?: { tools?: unknown[] };
      error?: unknown;
    };
    assert.equal(listBody.error, undefined);
    assert.equal(listBody.result?.tools?.length, 5);

    const slowBefore = upstream.slowCompleted;
    const abortController = new AbortController();
    const abortedRequest = fetch(`${endpoint}/mcp`, {
      method: 'POST',
      headers: { ...directHeaders, 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'slow',
          arguments: { durationMs: 600, marker: 'disconnect-check' },
        },
      }),
      signal: abortController.signal,
    });
    setTimeout(() => abortController.abort(), 150);
    await assert.rejects(abortedRequest, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'AbortError');
      return true;
    });
    await waitUntil(
      () => upstream.slowCompleted >= slowBefore + 1,
      3_000,
      'disconnected tool call to complete upstream',
    );

    const concurrent = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        client2025.callTool({
          name: 'slow',
          arguments: { durationMs: 50, marker: `parallel-${index}` },
        }),
      ),
    );
    assert.equal(concurrent.length, 20);
    assert.equal(
      concurrent.every(
        (result) =>
          result.content[0]?.type === 'text' &&
          result.content[0].text.includes('"completed":true'),
      ),
      true,
    );

    const refreshedTools = upstream.tools.map((tool) => ({ ...tool }));
    refreshedTools.push({
      name: 'added_later',
      description: 'Added after a list changed notification.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    });
    upstream.setTools(refreshedTools);
    await waitUntil(
      () => gateway?.getStatus().toolCount === 6,
      3_000,
      'tool list refresh',
    );

    const refreshClient = await connectClient(endpoint, 'refresh-client', false);
    clients.push(refreshClient);
    const refreshedList = await refreshClient.listTools();
    assert.equal(refreshedList.tools.some((tool) => tool.name === 'added_later'), true);

    await upstream.stop();
    await waitForReady(endpoint, false);

    const offlineClient = await connectClient(endpoint, 'offline-client', false);
    clients.push(offlineClient);
    const cachedTools = await offlineClient.listTools();
    assert.equal(cachedTools.tools.length, 6);
    await assert.rejects(
      offlineClient.callTool({ name: 'echo', arguments: { text: 'offline' } }),
      /Upstream MCP is not available/,
    );

    const replacement = new MockSseUpstream();
    const replacementUrl = await replacement.start(upstreamPort);
    upstream = replacement;
    await waitForReady(endpoint, true);

    const reconnectClient = await connectClient(endpoint, 'reconnect-client', false);
    clients.push(reconnectClient);
    const reconnectedTools = await reconnectClient.listTools();
    assert.equal(reconnectedTools.tools.length, 5);
    assert.match(replacementUrl, new RegExp(`:${upstreamPort}/sse$`));
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    await gateway?.stop().catch(() => undefined);
    await upstream.stop().catch(() => undefined);
  }
});
