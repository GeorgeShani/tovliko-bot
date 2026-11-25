import pino from 'pino';
import type { Env } from '../config/env.js';

/**
 * Structured logger. Secrets must never be logged: bot token, API keys and
 * database credentials are redacted defensively even if passed by mistake.
 */
export function createLogger(env: Pick<Env, 'LOG_LEVEL' | 'NODE_ENV' | 'APP_NAME'>) {
  return pino({
    level: env.LOG_LEVEL,
    base: { app: env.APP_NAME },
    redact: {
      paths: [
        'botToken',
        'token',
        'apiKey',
        'openaiApiKey',
        'databaseUrl',
        'password',
        '*.botToken',
        '*.token',
        '*.apiKey',
        '*.databaseUrl',
        '*.password',
      ],
      censor: '[REDACTED]',
    },
    ...(env.NODE_ENV === 'development'
      ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
      : {}),
  });
}

export type Logger = ReturnType<typeof createLogger>;
