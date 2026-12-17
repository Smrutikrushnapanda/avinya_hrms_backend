import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAttendanceBiometricVerification1766000000000
  implements MigrationInterface
{
  name = 'AddAttendanceBiometricVerification1766000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE attendance_settings
        ADD COLUMN IF NOT EXISTS enable_biometric_verification boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS require_biometric_on_checkin boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS require_biometric_on_checkout boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS allow_selfie_fallback_on_biometric_unavailable boolean NOT NULL DEFAULT true;
    `);

    await queryRunner.query(`
      ALTER TABLE attendance_logs
        ADD COLUMN IF NOT EXISTS verification_method varchar(40),
        ADD COLUMN IF NOT EXISTS verification_status varchar(30),
        ADD COLUMN IF NOT EXISTS verified_at timestamptz,
        ADD COLUMN IF NOT EXISTS credential_reference varchar(255),
        ADD COLUMN IF NOT EXISTS verification_fallback_reason varchar(255);
    `);

    await queryRunner.query(`
      ALTER TABLE attendance
        ADD COLUMN IF NOT EXISTS in_verification_method varchar(40),
        ADD COLUMN IF NOT EXISTS in_verification_status varchar(30),
        ADD COLUMN IF NOT EXISTS in_verified_at timestamptz,
        ADD COLUMN IF NOT EXISTS in_credential_reference varchar(255),
        ADD COLUMN IF NOT EXISTS in_fallback_reason varchar(255),
        ADD COLUMN IF NOT EXISTS out_verification_method varchar(40),
        ADD COLUMN IF NOT EXISTS out_verification_status varchar(30),
        ADD COLUMN IF NOT EXISTS out_verified_at timestamptz,
        ADD COLUMN IF NOT EXISTS out_credential_reference varchar(255),
        ADD COLUMN IF NOT EXISTS out_fallback_reason varchar(255);
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS attendance_auth_credentials (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid NOT NULL REFERENCES organizations(organization_id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        credential_type varchar(32) NOT NULL,
        credential_id text NOT NULL,
        public_key text NOT NULL,
        counter bigint NOT NULL DEFAULT 0,
        transports jsonb,
        device_type varchar(50),
        backed_up boolean NOT NULL DEFAULT false,
        aaguid varchar(64),
        device_label varchar(150),
        is_revoked boolean NOT NULL DEFAULT false,
        revoked_at timestamptz,
        revoked_reason varchar(255),
        last_used_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        updated_at timestamptz NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_att_auth_cred_org_user
        ON attendance_auth_credentials (organization_id, user_id);
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_att_auth_cred_unique_id
        ON attendance_auth_credentials (credential_type, credential_id);
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS attendance_verification_challenges (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid NOT NULL,
        user_id uuid NOT NULL,
        session_fingerprint varchar(128) NOT NULL,
        purpose varchar(40) NOT NULL,
        action varchar(20) NOT NULL,
        challenge varchar(255) NOT NULL UNIQUE,
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz,
        verified_at timestamptz,
        verification_method varchar(40),
        credential_id text,
        proof_token_hash varchar(128),
        proof_expires_at timestamptz,
        proof_consumed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_att_verif_challenge_user
        ON attendance_verification_challenges (organization_id, user_id);
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_att_verif_proof_hash
        ON attendance_verification_challenges (proof_token_hash);
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS attendance_verification_challenges;`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS attendance_auth_credentials;`,
    );
    await queryRunner.query(`
      ALTER TABLE attendance
        DROP COLUMN IF EXISTS in_verification_method,
        DROP COLUMN IF EXISTS in_verification_status,
        DROP COLUMN IF EXISTS in_verified_at,
        DROP COLUMN IF EXISTS in_credential_reference,
        DROP COLUMN IF EXISTS in_fallback_reason,
        DROP COLUMN IF EXISTS out_verification_method,
        DROP COLUMN IF EXISTS out_verification_status,
        DROP COLUMN IF EXISTS out_verified_at,
        DROP COLUMN IF EXISTS out_credential_reference,
        DROP COLUMN IF EXISTS out_fallback_reason;
    `);
    await queryRunner.query(`
      ALTER TABLE attendance_logs
        DROP COLUMN IF EXISTS verification_method,
        DROP COLUMN IF EXISTS verification_status,
        DROP COLUMN IF EXISTS verified_at,
        DROP COLUMN IF EXISTS credential_reference,
        DROP COLUMN IF EXISTS verification_fallback_reason;
    `);
    await queryRunner.query(`
      ALTER TABLE attendance_settings
        DROP COLUMN IF EXISTS enable_biometric_verification,
        DROP COLUMN IF EXISTS require_biometric_on_checkin,
        DROP COLUMN IF EXISTS require_biometric_on_checkout,
        DROP COLUMN IF EXISTS allow_selfie_fallback_on_biometric_unavailable;
    `);
  }
}
