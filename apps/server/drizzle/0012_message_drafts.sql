-- Saved e-mail drafts (2026-12-01): a draft lives on a deal, lead, person or company, is written by a person or by the
-- Copilot ("Draft (AI)"), can be edited and copied or opened in the user's own mail program. The CRM never sends it.
-- Additive only.
CREATE TABLE message_draft (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  related_type text NOT NULL CHECK (related_type IN ('deal', 'lead', 'contact', 'company')),
  related_id uuid NOT NULL,
  to_contact_id uuid REFERENCES contact(id) ON DELETE SET NULL,
  to_name text,
  to_email text,
  subject text NOT NULL,
  body text NOT NULL,
  template text NOT NULL CHECK (template IN ('follow_up', 'proposal_reminder', 'meeting_recap', 'intro', 'custom')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'discarded')),
  source text NOT NULL CHECK (source IN ('ai', 'user')),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL REFERENCES app_user_profile(user_id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES app_user_profile(user_id),
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX message_draft_related_idx ON message_draft (related_type, related_id, created_at DESC);
GRANT SELECT, INSERT, UPDATE ON message_draft TO crm_app;
