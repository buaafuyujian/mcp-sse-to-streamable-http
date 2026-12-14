export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export type LogFields = Record<string, unknown>;

function serializableError(error: Error): Record<string, unknown> {
  const candidate = error as Error & { code?: unknown };
  return {
    name: error.name,
    ...(candidate.code === undefined ? {} : { code: candidate.code }),
  };
}

function normalizeFields(fields: LogFields): LogFields {
  const normalized: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    normalized[key] = value instanceof Error ? serializableError(value) : value;
  }
  return normalized;
}

export class Logger {
  constructor(private readonly level: LogLevel) {}

  debug(event: string, fields: LogFields = {}): void {
    this.write('debug', event, fields);
  }

  info(event: string, fields: LogFields = {}): void {
    this.write('info', event, fields);
  }

  warn(event: string, fields: LogFields = {}): void {
    this.write('warn', event, fields);
  }

  error(event: string, fields: LogFields = {}): void {
    this.write('error', event, fields);
  }

  private write(level: Exclude<LogLevel, 'silent'>, event: string, fields: LogFields): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) {
      return;
    }

    const line = JSON.stringify({
      time: new Date().toISOString(),
      level,
      event,
      ...normalizeFields(fields),
    });

    if (level === 'error') {
      console.error(line);
    } else {
      console.log(line);
    }
  }
}