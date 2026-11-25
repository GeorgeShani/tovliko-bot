import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';

const base = { BOT_TOKEN: 'x', DATABASE_URL: 'postgres://u:p@localhost:5432/db' };

describe('loadEnv', () => {
  it('applies defaults', () => {
    const env = loadEnv(base);
    expect(env.DEFAULT_TIMEZONE).toBe('Asia/Tbilisi');
    expect(env.DEFAULT_CURRENCY).toBe('GEL');
    expect(env.AI_ENABLED).toBe(false);
    expect(env.AI_MAX_STEPS).toBe(5);
  });

  it('requires bot token and database url', () => {
    expect(() => loadEnv({})).toThrow(/BOT_TOKEN/);
    expect(() => loadEnv({ BOT_TOKEN: 'x' })).toThrow(/DATABASE_URL/);
  });

  it('treats empty strings as unset', () => {
    const env = loadEnv({ ...base, OPENAI_API_KEY: '', AI_ENABLED: 'false' });
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it('requires OpenAI config only when AI is enabled', () => {
    expect(() => loadEnv({ ...base, AI_ENABLED: 'true' })).toThrow(/OPENAI_API_KEY/);
    const env = loadEnv({
      ...base,
      AI_ENABLED: 'true',
      OPENAI_API_KEY: 'k',
      AI_ASSISTANT_MODEL: 'm1',
      AI_GIFT_MODEL: 'm2',
      AI_STRUCTURED_MODEL: 'm3',
    });
    expect(env.AI_ENABLED).toBe(true);
  });

  it('requires webhook config only for webhook transport', () => {
    expect(() => loadEnv({ ...base, BOT_TRANSPORT: 'webhook' })).toThrow(/WEBHOOK_URL/);
    expect(() => loadEnv({ ...base, BOT_TRANSPORT: 'polling' })).not.toThrow();
  });
});
