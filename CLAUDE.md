Copilot work: read COPILOT-HANDOFF.md and COPILOT-PRD.md first.

# Kensium Sales CRM

TypeScript monorepo: Hono API (`apps/server`), React web app (`apps/web`), shared types (`packages/shared`),
PostgreSQL with Drizzle. Product and design documents live in `docs/` (do not edit them).

- Checks: `pnpm verify` (typecheck, lint, tests, build). One test file: `pnpm exec vitest run apps/server/src/<file>`.
- Never print, log or commit API keys, passwords or `.env.local` values. Never weaken tests. Do not push unless asked.
