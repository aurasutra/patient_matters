-- Offline Appointment Token Queue & Cash Payment Option
ALTER TABLE appointments
  ADD COLUMN IF NOT EXISTS queue_status TEXT DEFAULT 'waiting',
  ADD COLUMN IF NOT EXISTS estimated_start_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS payment_method TEXT DEFAULT 'online',
  ADD COLUMN IF NOT EXISTS cash_collected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cash_collected_by UUID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_doctor_date_token
  ON appointments (did, scheduled_date, token_number)
  WHERE token_number IS NOT NULL;

CREATE TABLE IF NOT EXISTS doctor_queue_state (
  did UUID NOT NULL REFERENCES doctors(did) ON DELETE CASCADE,
  queue_date DATE NOT NULL,
  current_token INT NOT NULL DEFAULT 0,
  last_issued_token INT NOT NULL DEFAULT 0,
  avg_consult_minutes INT NOT NULL DEFAULT 15,
  is_paused BOOLEAN NOT NULL DEFAULT false,
  session_started_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (did, queue_date)
);

-- Backfill existing offline appointments with sequential tokens where missing
WITH ranked AS (
  SELECT
    aid,
    did,
    scheduled_date,
    ROW_NUMBER() OVER (PARTITION BY did, scheduled_date ORDER BY scheduled_time ASC, created_at ASC) AS seq
  FROM appointments
  WHERE mode = 'offline' AND token_number IS NULL
)
UPDATE appointments a
SET
  token_number = r.seq,
  queue_status = CASE
    WHEN a.status = 'completed' THEN 'completed'
    WHEN a.status = 'cancelled' THEN 'skipped'
    WHEN a.status = 'in_progress' THEN 'in_consultation'
    ELSE 'waiting'
  END
FROM ranked r
WHERE a.aid = r.aid;
