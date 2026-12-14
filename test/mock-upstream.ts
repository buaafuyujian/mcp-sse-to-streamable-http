import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

interface ActiveConnection {
  server: Server;
  transport: SSEServerTransport;
}

async function readBodyUnlimited(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export class MockSseUpstream {
  readonly tools: Tool[] = [
    {
      name: 'echo',
      description: 'Echo text back to the caller.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'measure',
      description: 'Measure UTF-8 text bytes without returning the payload.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'slow',
      description: 'Wait for the requested duration, then report completion.',
      inputSchema: {
        type: 'object',
        properties: {
          durationMs: { type: 'number', minimum: 0 },
          marker: { type: 'string' },
        },
        required: ['durationMs'],
        additionalProperties: false,
      },
    },
    {
      name: 'tool_error',
      description: 'Return a tool-level error result.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    },
    {
      name: 'protocol_error',
      description: 'Return a JSON-RPC protocol error.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    },
  ];

  slowStarted = 0;
  slowCompleted = 0;
  lastEchoText: string | undefined;
  lastEchoBytes = 0;

  private httpServer: HttpServer | undefined;
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly createdServers = new Set<Server>();
  private expectedAuthorization: string | undefined = 'Bearer test-token';

  async start(port = 0, host = '127.0.0.1'): Promise<string> {
    if (this.httpServer !== undefined) {
      throw new Error('Mock upstream already started');
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end('mock upstream error');
        } else {
          res.destroy();
        }
      });
    });
    this.httpServer = server;
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.timeout = 0;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Unable to determine mock upstream address');
    }
    return `http://${host}:${address.port}/sse`;
  }

  setTools(tools: Tool[]): void {
    this.tools.splice(0, this.tools.length, ...tools);
    for (const connection of this.connections.values()) {
      void connection.server.sendToolListChanged().catch(() => undefined);
    }
  }

  async stop(): Promise<void> {
    const connections = [...this.connections.values()];
    this.connections.clear();

    await Promise.allSettled(
      connections.map(async ({ server, transport }) => {
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }),
    );

    for (const server of this.createdServers) {
      await server.close().catch(() => undefined);
    }
    this.createdServers.clear();

    const server = this.httpServer;
    this.httpServer = undefined;
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }

  private isAuthorized(req: IncomingMessage): boolean {
    return (
      this.expectedAuthorization === undefined ||
      req.headers.authorization === this.expectedAuthorization
    );
  }

  private createMcpServer(): Server {
    const server = new Server(
      { name: 'mock-sse-upstream', version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } },
    );
    this.createdServers.add(server);

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...this.tools],
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
      const args = request.params.arguments ?? {};
      switch (request.params.name) {
        case 'echo': {
          const text = typeof args.text === 'string' ? args.text : '';
          this.lastEchoText = text;
          this.lastEchoBytes = Buffer.byteLength(text);
          return {
            content: [{ type: 'text', text }],
            structuredContent: { text },
          };
        }
        case 'measure': {
          const text = typeof args.text === 'string' ? args.text : '';
          this.lastEchoBytes = Buffer.byteLength(text);
          return {
            content: [{ type: 'text', text: String(this.lastEchoBytes) }],
          };
        }
        case 'slow': {
          const durationMs = typeof args.durationMs === 'number' ? args.durationMs : 0;
          this.slowStarted += 1;
          await new Promise<void>((resolve) => setTimeout(resolve, durationMs));
          this.slowCompleted += 1;
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  completed: true,
                  marker: typeof args.marker === 'string' ? args.marker : null,
                }),
              },
            ],
          };
        }
        case 'tool_error':
          return {
            isError: true,
            content: [{ type: 'text', text: 'mock tool failure' }],
          };
        case 'protocol_error':
          throw new McpError(ErrorCode.InvalidParams, 'mock protocol error', {
            source: 'mock',
          });
        default:
          throw new McpError(
            ErrorCode.InvalidParams,
            `Unknown tool: ${request.params.name}`,
          );
      }
    });

    return server;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isAuthorized(req)) {
      res.statusCode = 401;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Unauthorized');
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/sse') {
      const server = this.createMcpServer();
      const transport = new SSEServerTransport('/messages', res);
      const connection = { server, transport };
      this.connections.set(transport.sessionId, connection);
      transport.onclose = () => {
        this.connections.delete(transport.sessionId);
      };
      await server.connect(transport);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/messages') {
      const sessionId = url.searchParams.get('sessionId');
      if (sessionId === null) {
        res.statusCode = 400;
        res.end('Missing sessionId');
        return;
      }
      const connection = this.connections.get(sessionId);
      if (connection === undefined) {
        res.statusCode = 404;
        res.end('Unknown session');
        return;
      }

      const body = await readBodyUnlimited(req);
      const parsedBody = JSON.parse(body.toString('utf8')) as unknown;
      await connection.transport.handlePostMessage(req, res, parsedBody);
      return;
    }

    res.statusCode = 404;
    res.end('Not found');
  }
}