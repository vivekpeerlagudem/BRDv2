-- Kensium Copilot speed (2026-11-29): precomputed role home data, and the route each run took.
-- Additive only.

-- My Day / My Team / Company view data per user, precomputed by the nightly and event jobs and reused while the CRM
-- data it was built from is unchanged (fingerprint = the latest change to the tables it reads).
CREATE TABLE copilot_home_cache (
  user_id uuid PRIMARY KEY REFERENCES app_user_profile(user_id) ON DELETE CASCADE,
  kind text NOT NULL,
  data jsonb NOT NULL,
  fingerprint text NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON copilot_home_cache TO crm_app;

-- How a run was answered: 'fast:template' (tools chosen by routing, answer written by code), 'fast:phrase' (tools
-- chosen by routing, one fast-model step to word it), 'main' (the model planned the tools). Metadata only.
ALTER TABLE agent_run ADD COLUMN route text;
ALTER TABLE agent_run ADD COLUMN cache_write_tokens integer NOT NULL DEFAULT 0;
