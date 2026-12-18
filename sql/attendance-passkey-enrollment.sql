-- Apply before deploying the controlled PWA passkey enrollment backend.
-- Existing credentials and attendance records are preserved.
BEGIN;
CREATE TABLE IF NOT EXISTS attendance_passkey_enrollment_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL,
  session_fingerprint varchar(128) NOT NULL,
  rp_id varchar(255) NOT NULL,
  device_label varchar(150) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'PENDING',
  expires_at timestamptz NOT NULL,
  approved_by uuid,
  approval_method varchar(30),
  approved_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_passkey_enrollment_org_user
  ON attendance_passkey_enrollment_requests (organization_id, user_id, status);
ALTER TABLE attendance_verification_challenges
  ADD COLUMN IF NOT EXISTS enrollment_request_id uuid;
COMMIT;
