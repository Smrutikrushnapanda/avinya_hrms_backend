import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';
import {
  AttendanceVerificationAction,
  AttendanceVerificationMethod,
  AttendanceVerificationPurpose,
} from './attendance-verification.types';

@Entity('attendance_verification_challenges')
@Index('idx_att_verif_challenge_user', ['organizationId', 'userId'])
@Index('idx_att_verif_proof_hash', ['proofTokenHash'])
export class AttendanceVerificationChallenge {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'session_fingerprint', type: 'varchar', length: 128 })
  sessionFingerprint: string;

  @Column({ name: 'purpose', type: 'varchar', length: 40 })
  purpose: AttendanceVerificationPurpose;

  @Column({ name: 'action', type: 'varchar', length: 20 })
  action: AttendanceVerificationAction;

  @Column({ name: 'challenge', type: 'varchar', length: 255, unique: true })
  challenge: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  @Column({ name: 'enrollment_request_id', type: 'uuid', nullable: true })
  enrollmentRequestId: string | null;

  @Column({ name: 'consumed_at', type: 'timestamptz', nullable: true })
  consumedAt: Date | null;

  @Column({ name: 'verified_at', type: 'timestamptz', nullable: true })
  verifiedAt: Date | null;

  @Column({
    name: 'verification_method',
    type: 'varchar',
    length: 40,
    nullable: true,
  })
  verificationMethod: AttendanceVerificationMethod | null;

  @Column({ name: 'credential_id', type: 'text', nullable: true })
  credentialId: string | null;

  @Column({
    name: 'proof_token_hash',
    type: 'varchar',
    length: 128,
    nullable: true,
  })
  proofTokenHash: string | null;

  @Column({ name: 'proof_expires_at', type: 'timestamptz', nullable: true })
  proofExpiresAt: Date | null;

  @Column({ name: 'proof_consumed_at', type: 'timestamptz', nullable: true })
  proofConsumedAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
