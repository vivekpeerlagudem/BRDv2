import pg from 'pg';
import type { Config } from './config/env.ts';
import { createAuth } from './modules/identity.ts';
import { BrowserPdfRenderer, FakeESignProvider, LocalFsStorage, LogEmail, StubPdfRenderer } from './platform/adapters.ts';
import { AnthropicAiProvider } from './platform/anthropic.ts';
import { type AppContext, createDb } from './platform/core.ts';
import { CsvOnlyEstimatesSource, GoogleSheetsEstimatesSource } from './platform/google-sheets.ts';
import { createLogger } from './platform/logging/logger.ts';
import { MockAiProvider } from './platform/mock-ai.ts';
import { OpenAiCompatibleProvider } from './platform/openai-compatible.ts';
import { R2Storage } from './platform/r2-storage.ts';
import { FileOnlyPublisher, GoogleSheetsPublisher } from './platform/sales-brief-sheets.ts';

/**
 * Composition root (ADR-001): the only place where concrete drivers are chosen. Every runtime role
 * (server, worker, CLI, tests) builds its context here, so all of them share the same services.
 */
export function buildContext(
  config: Config,
  overrides: Partial<Pick<AppContext, 'pdf' | 'now' | 'ai' | 'estimates' | 'sheets'>> & { databaseUrl?: string } = {},
) {
  const logger = createLogger(config.LOG_LEVEL);
  const pool = new pg.Pool({
    connectionString: overrides.databaseUrl ?? config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    connectionTimeoutMillis: 5_000,
    application_name: `sales-crm-${config.PROCESS_ROLE}`,
  });
  const db = createDb(pool);
  const storage =
    config.STORAGE_DRIVER === 'r2'
      ? new R2Storage({
          accountId: config.R2_ACCOUNT_ID ?? '',
          bucket: config.R2_BUCKET ?? '',
          accessKeyId: config.R2_ACCESS_KEY_ID ?? '',
          secretAccessKey: config.R2_SECRET_ACCESS_KEY ?? '',
          ...(config.R2_ENDPOINT ? { endpoint: config.R2_ENDPOINT } : {}),
        })
      : new LocalFsStorage(config.STORAGE_DIR);
  const ctx: AppContext = {
    db,
    config,
    logger,
    storage,
    esign: new FakeESignProvider(storage, config.ESIGN_WEBHOOK_SECRET),
    // Choosing "anthropic" without a key does NOT silently fall back to the simulator: the provider reports
    // "not configured" and AI calls fail with a clear error, so nobody mistakes template text for model output.
    ai:
      overrides.ai ??
      (config.AI_PROVIDER === 'anthropic'
        ? new AnthropicAiProvider({ apiKey: config.ANTHROPIC_API_KEY ?? config.AI_API_KEY })
        : config.AI_PROVIDER === 'openai'
          ? new OpenAiCompatibleProvider({
              baseUrl: config.AI_BASE_URL,
              apiKey: config.AI_API_KEY,
              defaultModel: config.AI_MODEL_MAIN,
              reasoningEffort: config.AI_REASONING_EFFORT,
              pacing: aiPacing(config),
            })
          : new MockAiProvider()),
    email: new LogEmail(logger),
    // Estimates sheets: CSV upload only by default; the read-only Google Sheets reader is an explicit switch.
    estimates:
      overrides.estimates ??
      (config.ESTIMATES_SOURCE === 'google'
        ? new GoogleSheetsEstimatesSource({ credentialsBase64: config.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 })
        : new CsvOnlyEstimatesSource()),
    sheets:
      overrides.sheets ??
      (config.SALES_BRIEF_SHEETS === 'google'
        ? new GoogleSheetsPublisher({ credentialsBase64: config.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64, spreadsheetId: config.SALES_BRIEF_SPREADSHEET_ID })
        : new FileOnlyPublisher()),
    pdf: overrides.pdf ?? (config.NODE_ENV === 'test' ? new StubPdfRenderer() : new BrowserPdfRenderer(config.PDF_BROWSER_CHANNEL)),
    now: overrides.now ?? (() => new Date()),
  };
  return { ctx, pool, auth: createAuth(db, config) };
}

/** Per-provider pacing (see AI_PACING): free tiers wait for their per-minute budget; a paid OpenAI key never waits. */
export function aiPacing(config: { AI_PACING: 'auto' | 'on' | 'off'; AI_FREE_TIER: 'true' | 'false'; AI_BASE_URL?: string | undefined }): boolean {
  if (config.AI_PACING !== 'auto') return config.AI_PACING === 'on';
  if (config.AI_FREE_TIER === 'true') return true;
  let host = '';
  try {
    host = new URL(config.AI_BASE_URL ?? '').host;
  } catch {}
  return host !== 'api.openai.com';
}
