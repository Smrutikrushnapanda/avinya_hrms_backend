import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from 'typeorm';

export type PasskeyEnrollmentStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'COMPLETED';
export type PasskeyApprovalMethod = 'ADMIN' | 'EXISTING_PASSKEY';

@Entity('attendance_passkey_enrollment_requests')
@Index('idx_passkey_enrollment_org_user', ['organizationId', 'userId', 'status'])
export class AttendancePasskeyEnrollmentRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'session_fingerprint', type: 'varchar', length: 128 })
  sessionFingerprint: string;

  @Column({ name: 'rp_id', type: 'varchar', length: 255 })
  rpId: string;

  @Column({ name: 'device_label', type: 'varchar', length: 150 })
  deviceLabel: string;

  @Column({ type: 'varchar', length: 20, default: 'PENDING' })
  status: PasskeyEnrollmentStatus;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  @Column({ name: 'approved_by', type: 'uuid', nullable: true })
  approvedBy: string | null;

  @Column({ name: 'approval_method', type: 'varchar', length: 30, nullable: true })
  approvalMethod: PasskeyApprovalMethod | null;

  @Column({ name: 'approved_at', type: 'timestamptz', nullable: true })
  approvedAt: Date | null;

  @Column({ name: 'completed_at', type: 'timestamptz', nullable: true })
  completedAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
