import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import {
  createMcpHandler,
  isJsonContentType,
  isLegacyRequest,
  ProtocolError,
  Server,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
  type NodeMcpRequestHandler,
} from '@modelcontextprotocol/node';
import type { GatewayConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { UpstreamManager, type UpstreamStatus } from '../upstream/upstream-manager.js';
import { SERVICE_NAME, SERVICE_VERSION } from '../version.js';

const MCP_PATH = '/mcp';
const HEALTH_PATH = '/health';
const READY_PATH = '/ready';
const START_TIME = Date.now();

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

function writeJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
): void {
  writeJson(res, status, {
    jsonrpc: '2.0',
    id: null,
    error: { code, message },
  });
}

async function readBodyUnlimited(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export interface GatewayAddress {
  host: string;
  port: number;
  endpoint: string;
}

export class Gateway {
  private readonly upstream: UpstreamManager;
  private readonly handler: McpHttpHandler;
  private readonly nodeHandler: NodeMcpRequestHandler;
  private readonly httpServer: HttpServer;
  private stopping = false;

  constructor(
    private readonly config: GatewayConfig,
    private readonly logger: Logger,
  ) {
    this.upstream = new UpstreamManager(config, logger);

    this.handler = createMcpHandler(
      (context) => this.createDownstreamServer(context.era),
      {
        legacy: 'reject',
        responseMode: 'json',
        keepAliveMs: 0,
        maxRequestBodySize: Number.MAX_SAFE_INTEGER,
        logger: {
          debug: (...args: unknown[]) =>
            this.logger.debug('MCP server SDK diagnostic', { argumentCount: args.length }),
          warn: (...args: unknown[]) =>
            this.logger.debug('MCP server SDK diagnostic', { argumentCount: args.length }),
        },
        onerror: (error) => {
          this.logger.warn('downstream MCP handler error', {
            errorName: errorName(error),
          });
        },
      },
    );

    this.nodeHandler = toNodeHandler(this.handler, {
      onerror: (error) => {
        this.logger.error('downstream Node HTTP adapter error', {
          errorName: errorName(error),
        });
      },
    });

    this.httpServer = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.httpServer.requestTimeout = 0;
    this.httpServer.headersTimeout = 0;
    this.httpServer.timeout = 0;
    this.httpServer.keepAliveTimeout = 5_000;
    this.httpServer.maxRequestsPerSocket = 0;

    this.httpServer.on('clientError', (error, socket) => {
      this.logger.warn('HTTP client error', { errorName: errorName(error) });
      if (socket.writable) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      }
    });
  }

  private createDownstreamServer(era: 'legacy' | 'modern'): Server {
    const server = new Server(
      { name: SERVICE_NAME, version: SERVICE_VERSION },
      { capabilities: { tools: { listChanged: false } } },
    );

    server.onerror = (error) => {
      this.logger.warn('downstream MCP server error', {
        era,
        errorName: errorName(error),
        code: error instanceof ProtocolError ? error.code : undefined,
      });
    };

    server.setRequestHandler('tools/list', async () => ({
      tools: [...this.upstream.getTools()],
    }));

    server.setRequestHandler('tools/call', async (request) => {
      return this.upstream.callTool(request.params.name, request.params.arguments);
    });

    return server;
  }

  private async handleLegacyMcp(
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody: unknown,
  ): Promise<void> {
    const server = this.createDownstreamServer('legacy');
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await server.connect(transport);
    try {
      await transport.handleRequest(
        req as unknown as Parameters<typeof transport.handleRequest>[0],
        res as unknown as Parameters<typeof transport.handleRequest>[1],
        parsedBody,
      );
    } finally {
      await server.close().catch((error: unknown) => {
        this.logger.warn('legacy downstream server close failed', {
          errorName: errorName(error),
        });
      });
    }
  }

  async start(): Promise<GatewayAddress> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.httpServer.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.httpServer.off('error', onError);
        resolve();
      };
      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListening);
      this.httpServer.listen(this.config.port, this.config.host);
    });

    const address = this.httpServer.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Unable to determine gateway listen address');
    }

    this.upstream.start();
    const gatewayAddress: GatewayAddress = {
      host: this.config.host,
      port: address.port,
      endpoint: MCP_PATH,
    };
    this.logger.info('gateway listening', { ...gatewayAddress });
    return gatewayAddress;
  }

  getStatus(): UpstreamStatus {
    return this.upstream.getStatus();
  }

  async stop(): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.logger.info('gateway shutdown started', {
      activeCalls: this.upstream.getStatus().activeCalls,
    });

    this.upstream.beginShutdown();

    const closeHttp = new Promise<void>((resolve) => {
      this.httpServer.close((error) => {
        if (error !== undefined) {
          this.logger.warn('HTTP server close returned an error', {
            errorName: errorName(error),
          });
        }
        resolve();
      });
      this.httpServer.closeIdleConnections();
    });

    await Promise.all([closeHttp, this.upstream.waitForIdle()]);
    await this.handler.close();
    await this.upstream.stop();
    this.logger.info('gateway shutdown completed');
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (url.pathname === HEALTH_PATH) {
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const upstream = this.upstream.getStatus();
        writeJson(res, 200, {
          status: 'ok',
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
          upstream,
        });
        return;
      }

      if (url.pathname === READY_PATH) {
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const upstream = this.upstream.getStatus();
        writeJson(res, upstream.ready ? 200 : 503, {
          status: upstream.ready ? 'ready' : 'not_ready',
          service: SERVICE_NAME,
          upstream,
        });
        return;
      }

      if (url.pathname !== MCP_PATH) {
        writeJson(res, 404, { error: 'Not found' });
        return;
      }

      if (req.method === 'POST') {
        if (!isJsonContentType(req.headers['content-type'])) {
          writeJsonRpcError(res, 415, -32600, 'Content-Type must be application/json');
          return;
        }

        const body = await readBodyUnlimited(req);
        if (body.length === 0) {
          writeJsonRpcError(res, 400, -32700, 'Parse error');
          return;
        }

        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(body.toString('utf8'));
        } catch {
          writeJsonRpcError(res, 400, -32700, 'Parse error');
          return;
        }

        const webRequest = await toWebRequest(
          req as unknown as Parameters<typeof toWebRequest>[0],
          parsedBody,
        );
        if (await isLegacyRequest(webRequest, parsedBody)) {
          await this.handleLegacyMcp(req, res, parsedBody);
          return;
        }

        await this.nodeHandler(
          req as unknown as Parameters<NodeMcpRequestHandler>[0],
          res,
          parsedBody,
        );
        return;
      }

      const webRequest = await toWebRequest(
        req as unknown as Parameters<typeof toWebRequest>[0],
      );
      if (await isLegacyRequest(webRequest)) {
        await this.handleLegacyMcp(req, res, undefined);
        return;
      }

      await this.nodeHandler(
        req as unknown as Parameters<NodeMcpRequestHandler>[0],
        res,
      );
    } catch (error) {
      this.logger.error('unhandled HTTP request error', {
        errorName: errorName(error),
        method: req.method,
      });
      if (!res.headersSent && !res.writableEnded) {
        writeJsonRpcError(res, 500, -32603, 'Internal error');
      } else {
        res.destroy();
      }
    }
  }
}
