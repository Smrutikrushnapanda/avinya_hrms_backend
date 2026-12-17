import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { Organization } from 'src/modules/auth-core/entities/organization.entity';
import { User } from 'src/modules/auth-core/entities/user.entity';
import {
  AttendanceAttestationStatus,
  AttendanceCredentialType,
  AttendanceKeySecurityLevel,
} from './attendance-verification.types';

@Entity('attendance_auth_credentials')
@Index('idx_att_auth_cred_org_user', ['organizationId', 'userId'])
@Index('idx_att_auth_cred_unique_id', ['credentialType', 'credentialId'], {
  unique: true,
})
export class AttendanceAuthCredential {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organization_id' })
  organization: Organization;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user: User;

  @Column({ name: 'credential_type', type: 'varchar', length: 32 })
  credentialType: AttendanceCredentialType;

  @Column({ name: 'credential_id', type: 'text' })
  credentialId: string;

  @Column({ name: 'public_key', type: 'text' })
  publicKey: string;

  @Column({
    name: 'counter',
    type: 'bigint',
    default: 0,
    transformer: {
      to: (value: number) => value ?? 0,
      from: (value: string | number | null) =>
        value === null || value === undefined ? 0 : Number(value),
    },
  })
  counter: number;

  @Column({ name: 'transports', type: 'jsonb', nullable: true })
  transports: string[] | null;

  @Column({ name: 'device_type', type: 'varchar', length: 50, nullable: true })
  deviceType: string | null;

  @Column({ name: 'backed_up', type: 'boolean', default: false })
  backedUp: boolean;

  @Column({ name: 'aaguid', type: 'varchar', length: 64, nullable: true })
  aaguid: string | null;

  @Column({ name: 'rp_id', type: 'varchar', length: 255, nullable: true })
  rpId: string | null;

  @Column({
    name: 'attestation_status',
    type: 'varchar',
    length: 32,
    default: 'UNVERIFIED',
  })
  attestationStatus: AttendanceAttestationStatus;

  @Column({
    name: 'security_level',
    type: 'varchar',
    length: 32,
    default: 'UNVERIFIED',
  })
  securityLevel: AttendanceKeySecurityLevel;

  @Column({
    name: 'device_label',
    type: 'varchar',
    length: 150,
    nullable: true,
  })
  deviceLabel: string | null;

  @Column({ name: 'is_revoked', type: 'boolean', default: false })
  isRevoked: boolean;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt: Date | null;

  @Column({
    name: 'revoked_reason',
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  revokedReason: string | null;

  @Column({ name: 'last_used_at', type: 'timestamptz', nullable: true })
  lastUsedAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
