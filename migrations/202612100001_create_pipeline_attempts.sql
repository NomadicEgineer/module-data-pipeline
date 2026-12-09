-- Up Migration
-- Pipeline-owned journal. Invalid/failed attempts never enter product_extractions.
CREATE TABLE public.pipeline_attempts (
  attempt_id uuid PRIMARY KEY,
  scan_id uuid NOT NULL,
  extraction_id uuid NOT NULL UNIQUE,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  state text NOT NULL CHECK (state IN ('processing', 'ready', 'failed')),
  image_evidence jsonb,
  raw_response_ref text,
  record jsonb,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'ready' AND jsonb_typeof(record) = 'object' AND record IS NOT NULL)
      OR (state <> 'ready' AND record IS NULL))
);
REVOKE ALL ON public.pipeline_attempts FROM PUBLIC;
