import {
  Client,
  SSEClientTransport,
  type CallToolResult,
  type FetchLike,
  type Tool,
} from '@modelcontextprotocol/client';
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  ProtocolError,
} from '@modelcontextprotocol/server';
import type { GatewayConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { SERVICE_NAME, SERVICE_VERSION } from '../version.js';
import { disableClientRequestTimeouts } from './no-timeout.js';
import { createUnlimitedFetch } from './unlimited-fetch.js';

export type UpstreamState =
  | 'starting'
  | 'connecting'
  | 'ready'
  | 'reconnecting'
  | 'stopping'
  | 'stopped';

export interface UpstreamStatus {
  state: UpstreamState;
  connected: boolean;
  ready: boolean;
  toolCount: number;
  activeCalls: number;
  reconnectAttempt: number;
  lastError?: string;
}

const MAX_RECONNECT_DELAY_MS = 30_000;

function errorCode(error: unknown): number | undefined {
  if (error instanceof ProtocolError) {
    return error.code;
  }
  const candidate = error as { code?: unknown };
  return typeof candidate.code === 'number' ? candidate.code : undefined;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function redactUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export class UpstreamManager {
  private state: UpstreamState = 'starting';
  private client: Client | undefined;
  private transport: SSEClientTransport | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private connectTask: Promise<void> | undefined;
  private generation = 0;
  private reconnectAttempt = 0;
  private stopping = false;
  private tools: Tool[] = [];
  private toolsByName = new Map<string, Tool>();
  private activeCalls = 0;
  private callSequence = 0;
  private idleWaiters = new Set<() => void>();
  private lastError: string | undefined;
  private readonly network = createUnlimitedFetch();

  constructor(
    private readonly config: GatewayConfig,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.state !== 'starting' || this.stopping) {
      return;
    }
    this.state = 'connecting';
    this.logger.info('connecting to upstream SSE MCP', {
      url: redactUrl(this.config.upstreamSseUrl),
    });
    this.beginConnect();
  }

  getTools(): readonly Tool[] {
    return this.tools;
  }

  getStatus(): UpstreamStatus {
    return {
      state: this.state,
      connected: this.client !== undefined && this.state === 'ready',
      ready: this.state === 'ready',
      toolCount: this.tools.length,
      activeCalls: this.activeCalls,
      reconnectAttempt: this.reconnectAttempt,
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    };
  }

  async callTool(
    name: string,
    args: Record<string, unknown> | undefined,
  ): Promise<CallToolResult> {
    const client = this.client;
    if (client === undefined || this.state !== 'ready') {
      throw new ProtocolError(INTERNAL_ERROR, 'Upstream MCP is not available');
    }
    if (!this.toolsByName.has(name)) {
      throw new ProtocolError(INVALID_PARAMS, `Unknown tool: ${name}`, { tool: name });
    }

    const callId = ++this.callSequence;
    this.activeCalls += 1;
    this.logger.info('upstream tool call started', {
      callId,
      tool: name,
      activeCalls: this.activeCalls,
    });

    try {
      const result = await client.request({
        method: 'tools/call',
        params: {
          name,
          ...(args === undefined ? {} : { arguments: args }),
        },
      });

      this.logger.info('upstream tool call completed', {
        callId,
        tool: name,
        isError: result.isError === true,
      });
      return result;
    } catch (error) {
      if (error instanceof ProtocolError) {
        this.logger.warn('upstream tool call returned a protocol error', {
          callId,
          tool: name,
          code: error.code,
        });
        throw error;
      }

      this.logger.error('upstream tool call failed', {
        callId,
        tool: name,
        errorName: errorName(error),
        code: errorCode(error),
      });
      throw new ProtocolError(INTERNAL_ERROR, 'Upstream tool call failed', {
        tool: name,
      });
    } finally {
      this.activeCalls -= 1;
      if (this.activeCalls === 0) {
        for (const resolve of this.idleWaiters) {
          resolve();
        }
        this.idleWaiters.clear();
      }
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.activeCalls === 0) {
      return;
    }
    await new Promise<void>((resolve) => this.idleWaiters.add(resolve));
  }

  beginShutdown(): void {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.generation += 1;
    this.clearReconnectTimer();
    this.state = 'stopping';
    this.logger.info('stopping upstream manager', { activeCalls: this.activeCalls });
  }

  async stop(): Promise<void> {
    this.beginShutdown();
    await this.closeCurrentConnection();
    await this.connectTask?.catch(() => undefined);
    await this.network.close();
    this.state = 'stopped';
  }

  private beginConnect(): void {
    if (this.stopping || this.connectTask !== undefined) {
      return;
    }

    this.connectTask = this.connectOnce()
      .catch((error: unknown) => {
        this.logger.error('unexpected upstream connection failure', {
          errorName: errorName(error),
        });
        this.scheduleReconnect();
      })
      .finally(() => {
        this.connectTask = undefined;
      });
  }

  private async connectOnce(): Promise<void> {
    if (this.stopping) {
      return;
    }

    const generation = ++this.generation;
    this.state = 'connecting';

    const requestHeaders = new Headers(this.config.upstreamHeaders);
    const fetchWithHeaders: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of requestHeaders) {
        headers.set(name, value);
      }
      return this.network.fetch(input, { ...(init ?? {}), headers });
    };

    const transport = new SSEClientTransport(this.config.upstreamSseUrl, {
      fetch: fetchWithHeaders,
      requestInit: { headers: this.config.upstreamHeaders },
      eventSourceInit: { fetch: fetchWithHeaders },
      redirectPolicy: 'follow',
    });

    const client = new Client(
      { name: SERVICE_NAME, version: SERVICE_VERSION },
      {
        capabilities: {},
        logger: {
          debug: (...args: unknown[]) =>
            this.logger.debug('MCP client SDK diagnostic', { argumentCount: args.length }),
          warn: (...args: unknown[]) =>
            this.logger.debug('MCP client SDK diagnostic', { argumentCount: args.length }),
        },
        listMaxPages: 0,
        versionNegotiation: { mode: 'legacy' },
        listChanged: {
          tools: {
            autoRefresh: true,
            debounceMs: 100,
            onChanged: (error, tools) => {
              if (generation !== this.generation) {
                return;
              }
              if (error !== null) {
                this.lastError = 'Upstream tool list refresh failed';
                this.logger.warn('upstream tool list refresh failed', {
                  errorName: errorName(error),
                });
                return;
              }
              if (tools !== null) {
                try {
                  this.refreshTools(tools, 'notification');
                } catch (refreshError) {
                  this.lastError = 'Invalid upstream tool snapshot';
                  this.logger.error('invalid upstream tool snapshot', {
                    errorName: errorName(refreshError),
                  });
                }
              }
            },
          },
        },
      },
    );

    disableClientRequestTimeouts(client);

    let connectionFailed = false;

    const failConnection = (error: unknown): void => {
      if (connectionFailed || generation !== this.generation || this.stopping) {
        return;
      }
      connectionFailed = true;
      this.state = 'reconnecting';
      this.lastError = 'Upstream SSE connection error';
      this.logger.warn('upstream SSE connection failed', {
        errorName: errorName(error),
        code: errorCode(error),
      });
      if (this.client === client) {
        this.client = undefined;
        this.transport = undefined;
      }
      this.scheduleReconnect();
      void client.close().catch(() => undefined);
    };

    client.onerror = (error) => {
      this.logger.warn('upstream MCP client error', {
        errorName: errorName(error),
        code: errorCode(error),
      });
    };

    transport.onerror = (error) => {
      failConnection(error);
    };

    client.onclose = () => {
      if (this.client !== client) {
        return;
      }
      this.client = undefined;
      this.transport = undefined;
      if (this.stopping) {
        this.state = 'stopped';
        return;
      }
      this.state = 'reconnecting';
      this.lastError = 'Upstream SSE connection closed';
      this.logger.warn('upstream SSE connection closed');
      this.scheduleReconnect();
    };

    this.client = client;
    this.transport = transport;

    try {
      await client.connect(transport);
      if (generation !== this.generation || this.stopping) {
        await client.close().catch(() => undefined);
        return;
      }

      const { tools } = await client.listTools();
      if (generation !== this.generation || this.stopping) {
        await client.close().catch(() => undefined);
        return;
      }

      this.refreshTools(tools, 'connect');
      this.state = 'ready';
      this.reconnectAttempt = 0;
      this.lastError = undefined;
      this.logger.info('upstream MCP is ready', { toolCount: this.tools.length });
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }

      this.lastError = 'Unable to initialize upstream MCP';
      this.logger.error('upstream MCP initialization failed', {
        errorName: errorName(error),
        code: errorCode(error),
        url: redactUrl(this.config.upstreamSseUrl),
      });

      if (this.client === client) {
        this.client = undefined;
        this.transport = undefined;
      }
      await client.close().catch(() => undefined);

      if (!this.stopping) {
        this.state = 'reconnecting';
        this.scheduleReconnect();
      }
    }
  }

  private refreshTools(tools: readonly Tool[], source: 'connect' | 'notification'): void {
    const names = new Set<string>();
    for (const tool of tools) {
      if (names.has(tool.name)) {
        const message = `Duplicate upstream tool name: ${tool.name}`;
        this.lastError = message;
        this.logger.error('duplicate upstream tool name', { tool: tool.name });
        throw new Error(message);
      }
      names.add(tool.name);
    }

    this.tools = tools.slice();
    this.toolsByName = new Map(this.tools.map((tool) => [tool.name, tool]));
    this.logger.info('upstream tool snapshot updated', {
      source,
      toolCount: this.tools.length,
    });
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer !== undefined) {
      return;
    }

    const exponent = Math.min(this.reconnectAttempt, 20);
    const delay = Math.min(
      this.config.reconnectIntervalMs * 2 ** exponent,
      Math.max(MAX_RECONNECT_DELAY_MS, this.config.reconnectIntervalMs),
    );
    this.reconnectAttempt += 1;
    this.state = 'reconnecting';

    this.logger.warn('scheduling upstream reconnect', {
      delayMs: delay,
      attempt: this.reconnectAttempt,
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopping) {
        return;
      }
      if (this.connectTask !== undefined) {
        this.scheduleReconnect();
        return;
      }
      this.beginConnect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private async closeCurrentConnection(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = undefined;
    this.transport = undefined;

    if (client !== undefined) {
      await client.close().catch(() => undefined);
    } else if (transport !== undefined) {
      await transport.close().catch(() => undefined);
    }
  }
}
