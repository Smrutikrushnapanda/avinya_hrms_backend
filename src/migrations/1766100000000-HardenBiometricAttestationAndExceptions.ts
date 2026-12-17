import { MigrationInterface, QueryRunner } from 'typeorm';

export class HardenBiometricAttestationAndExceptions1766100000000
  implements MigrationInterface
{
  name = 'HardenBiometricAttestationAndExceptions1766100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE attendance_auth_credentials
        ADD COLUMN IF NOT EXISTS rp_id varchar(255),
        ADD COLUMN IF NOT EXISTS attestation_status varchar(40),
        ADD COLUMN IF NOT EXISTS security_level varchar(40);
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS attendance_biometric_exceptions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid NOT NULL,
        user_id uuid NOT NULL,
        reason varchar(255) NOT NULL,
        approved_by_user_id uuid,
        expires_at timestamptz,
        is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        updated_at timestamptz NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_att_bio_exc_org_user
        ON attendance_biometric_exceptions (organization_id, user_id);
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS attendance_biometric_exceptions;`,
    );
    await queryRunner.query(`
      ALTER TABLE attendance_auth_credentials
        DROP COLUMN IF EXISTS rp_id,
        DROP COLUMN IF EXISTS attestation_status,
        DROP COLUMN IF EXISTS security_level;
    `);
  }
}
