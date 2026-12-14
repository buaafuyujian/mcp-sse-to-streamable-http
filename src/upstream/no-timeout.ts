import type { Client } from '@modelcontextprotocol/client';

interface ClientTimeoutInternals {
  _setupTimeout: (...args: unknown[]) => void;
  _cleanupTimeout: (...args: unknown[]) => void;
}

/**
 * The official Client always arms a request timer and defaults to 60 seconds.
 * There is no public "no timeout" option. The SDK stores that timer in these
 * instance hooks, so replace them after construction and before connect().
 * The client SDK version is pinned and this behavior is covered by tests.
 */
export function disableClientRequestTimeouts(client: Client): void {
  const internals = client as unknown as Partial<ClientTimeoutInternals>;
  if (
    typeof internals._setupTimeout !== 'function' ||
    typeof internals._cleanupTimeout !== 'function'
  ) {
    throw new Error('Unsupported @modelcontextprotocol/client timeout implementation');
  }

  Object.defineProperty(client, '_setupTimeout', {
    configurable: true,
    value: () => undefined,
  });
  Object.defineProperty(client, '_cleanupTimeout', {
    configurable: true,
    value: () => undefined,
  });
}