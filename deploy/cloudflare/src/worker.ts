/**
 * Cloudflare front for the Sales CRM.
 *  - Static assets (apps/web/dist) are served by Cloudflare directly: the React app with SPA fallback.
 *  - API paths (/api, /auth, /public, /healthz, /readyz) go to ONE container running the existing Node API
 *    (the repository Dockerfile), through the CrmApi Durable Object.
 *  - The buyer site: on the buyer hostname, /p and /f serve buyer.html.
 *  - A cron trigger (every 5 minutes) pings the API so the container stays up and its in-process job loop runs
 *    (RUN_JOBS_IN_PROCESS=true: jobs every second, scheduled scans every 5 minutes).
 *
 * Secrets and settings are Worker variables/secrets; the Durable Object passes them to the container process as
 * environment variables. Nothing here logs a secret.
 */
import { DurableObject } from 'cloudflare:workers';

/** Settings the API container needs (non-secret vars in wrangler.jsonc, secrets via `wrangler secret put`). */
const CONTAINER_ENV_KEYS = [
  // non-secret
  'NODE_ENV',
  'APP_ORIGIN',
  'BUYER_ORIGIN',
  'RUN_JOBS_IN_PROCESS',
  'ALLOW_SIMULATED_PROVIDERS',
  'STORAGE_DRIVER',
  'R2_ACCOUNT_ID',
  'R2_BUCKET',
  'R2_ENDPOINT',
  'DB_POOL_MAX',
  'AI_PROVIDER',
  'AI_BASE_URL',
  'AI_MODEL_MAIN',
  'AI_MODEL_FAST',
  'AI_MODEL_JUDGE',
  'AI_REASONING_EFFORT',
  'AI_PRICES',
  'AI_PACING',
  'AI_FREE_TIER',
  'COPILOT_FAST_PATHS',
  'LOG_LEVEL',
  'MIGRATE_ON_START',
  // secrets
  'DATABASE_URL',
  'DATABASE_URL_MIGRATOR',
  'BETTER_AUTH_SECRET',
  'KEYRING_LOCAL_MASTER_KEY',
  'ESIGN_WEBHOOK_SECRET',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'AI_API_KEY',
] as const;

const API_PORT = 8080;
/** The container sleeps after this long without requests; the 5-minute cron keeps it awake (max 6 h allowed). */
const INACTIVITY_MS = 6 * 60 * 60 * 1000;

interface Env {
  ASSETS: Fetcher;
  CRM_API: DurableObjectNamespace<CrmApi>;
  BUYER_HOST?: string;
  [key: string]: unknown;
}

// biome-ignore lint/suspicious/noExplicitAny: the container API is typed loosely across workers-types versions
type ContainerApi = any;

export class CrmApi extends DurableObject<Env> {
  private starting: Promise<void> | undefined;

  private get container(): ContainerApi {
    return (this.ctx as unknown as { container: ContainerApi }).container;
  }

  override async fetch(request: Request): Promise<Response> {
    this.starting ??= this.ensureStarted().finally(() => {
      this.starting = undefined;
    });
    try {
      await this.starting;
    } catch {
      return new Response('The CRM is starting, please try again in a moment.', { status: 503, headers: { 'retry-after': '10' } });
    }
    // Keep the original hostname: the API uses the host header to keep internal pages off the buyer site. TLS ends
    // at Cloudflare, so the hop to the container is plain HTTP on the container's port.
    const url = new URL(request.url);
    url.protocol = 'http:';
    url.port = '';
    return this.container.getTcpPort(API_PORT).fetch(new Request(url, request));
  }

  private async ensureStarted(): Promise<void> {
    const c = this.container;
    if (!c.running) {
      const env: Record<string, string> = { PORT: String(API_PORT) };
      for (const key of CONTAINER_ENV_KEYS) {
        const value = this.env[key];
        if (typeof value === 'string' && value !== '') env[key] = value;
      }
      c.start({ image: c.images.base, instance: 'standard-1', enableInternet: true, env });
    }
    await c.setInactivityTimeout(INACTIVITY_MS);
    // Wait until the API answers its health check (cold start plus migrations can take a while).
    const port = c.getTcpPort(API_PORT);
    for (let i = 0; i < 300; i++) {
      try {
        const res = await port.fetch('http://container/healthz');
        if (res.ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('The API container did not become healthy in time');
  }
}

const API_PATHS = /^\/(api|auth|public)(\/|$)|^\/(healthz|readyz)$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Buyer site: the proposal and file links open the buyer app.
    if (env.BUYER_HOST && url.hostname === env.BUYER_HOST && (url.pathname === '/p' || url.pathname === '/f'))
      return env.ASSETS.fetch(new Request(new URL('/buyer.html', url), request));
    if (API_PATHS.test(url.pathname)) {
      const headers = new Headers(request.headers);
      // The API rate-limits by the first x-forwarded-for entry: set it from Cloudflare's verified client IP.
      headers.set('x-forwarded-for', request.headers.get('cf-connecting-ip') ?? '0.0.0.0');
      headers.set('x-forwarded-proto', url.protocol.replace(':', ''));
      headers.set('x-forwarded-host', url.host);
      const forwarded = new Request(request, { headers });
      return env.CRM_API.getByName('main').fetch(forwarded);
    }
    return env.ASSETS.fetch(request);
  },

  /** Every 5 minutes: keep the API container awake so background jobs and scheduled scans keep running. */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      env.CRM_API.getByName('main')
        .fetch('https://crm.internal/readyz')
        .then((r) => r.body?.cancel())
        .catch(() => undefined),
    );
  },
} satisfies ExportedHandler<Env>;
