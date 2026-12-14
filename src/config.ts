import { loadEnvFile } from 'node:process';
import type { LogLevel } from './logger.js';

export interface GatewayConfig {
  host: string;
  port: number;
  upstreamSseUrl: URL;
  upstreamHeaders: Readonly<Record<string, string>>;
  reconnectIntervalMs: number;
  logLevel: LogLevel;
}

const LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error', 'silent']);

export function loadDotEnv(path = '.env'): void {
  try {
    loadEnvFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

function parseInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  if (!/^[0-9]+$/.test(value)) {
    throw new Error(`${name} must be an integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function parseHeaders(value: string | undefined): Readonly<Record<string, string>> {
  if (value === undefined || value.trim() === '') {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('UPSTREAM_HEADERS_JSON must be valid JSON');
  }

  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('UPSTREAM_HEADERS_JSON must be a JSON object');
  }

  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(parsed)) {
    if (typeof headerValue !== 'string') {
      throw new Error(`UPSTREAM_HEADERS_JSON.${name} must be a string`);
    }
    headers[name] = headerValue;
  }
  return headers;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const port = parseInteger(env.PORT, 3001, 'PORT', 0, 65535);
  const reconnectIntervalMs = parseInteger(
    env.RECONNECT_INTERVAL,
    5000,
    'RECONNECT_INTERVAL',
    1,
    Number.MAX_SAFE_INTEGER,
  );

  const upstreamUrlValue = env.UPSTREAM_SSE_URL;
  if (upstreamUrlValue === undefined || upstreamUrlValue.trim() === '') {
    throw new Error('UPSTREAM_SSE_URL is required');
  }

  let upstreamSseUrl: URL;
  try {
    upstreamSseUrl = new URL(upstreamUrlValue);
  } catch {
    throw new Error('UPSTREAM_SSE_URL must be a valid URL');
  }
  if (upstreamSseUrl.protocol !== 'http:' && upstreamSseUrl.protocol !== 'https:') {
    throw new Error('UPSTREAM_SSE_URL must use http or https');
  }

  const logLevelValue = (env.LOG_LEVEL ?? 'info').toLowerCase() as LogLevel;
  if (!LOG_LEVELS.has(logLevelValue)) {
    throw new Error('LOG_LEVEL must be debug, info, warn, error, or silent');
  }

  return {
    host: env.HOST?.trim() || '0.0.0.0',
    port,
    upstreamSseUrl,
    upstreamHeaders: parseHeaders(env.UPSTREAM_HEADERS_JSON),
    reconnectIntervalMs,
    logLevel: logLevelValue,
  };
}