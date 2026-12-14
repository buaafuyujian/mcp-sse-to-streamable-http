import type { FetchLike } from '@modelcontextprotocol/client';
import { Agent, fetch as undiciFetch } from 'undici';

export interface UnlimitedFetch {
  fetch: FetchLike;
  close(): Promise<void>;
}

/**
 * Creates a fetch implementation with all Undici transfer timers disabled.
 * The MCP client has its own request timer; see no-timeout.ts.
 */
export function createUnlimitedFetch(): UnlimitedFetch {
  const agent = new Agent({
    bodyTimeout: 0,
    headersTimeout: 0,
    connectTimeout: 0,
  });

  const fetchImpl: FetchLike = async (input, init) => {
    const response = await undiciFetch(
      input as Parameters<typeof undiciFetch>[0],
      {
        ...(init ?? {}),
        dispatcher: agent,
      } as Parameters<typeof undiciFetch>[1],
    );
    return response as unknown as Response;
  };

  return {
    fetch: fetchImpl,
    close: async () => {
      await agent.close();
    },
  };
}