import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, MoreThan, Repository } from 'typeorm';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import type { Request } from 'express';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  RegistrationResponseJSON,
  VerifiedAuthenticationResponse,
  VerifiedRegistrationResponse,
} from '@simplewebauthn/server';
import {
  AttendanceAuthCredential,
  AttendancePasskeyEnrollmentRequest,
  AttendanceBiometricException,
  AttendanceSettings,
  AttendanceVerificationChallenge,
} from './entities';
import { User } from '../auth-core/entities/user.entity';
import {
  ALLOWED_CLIENT_FALLBACK_REASONS,
  type AttendanceVerificationAction,
  type AttendanceVerificationFallbackReason,
  type AttendanceVerificationMethod,
  type AttendanceVerificationPurpose,
} from './entities';
import { verifyAndroidKeyAttestation } from './android-key-attestation.util';

interface RawChallengeRow {
  id: string;
  organization_id: string;
  user_id: string;
  session_fingerprint: string;
  purpose: AttendanceVerificationPurpose;
  action: AttendanceVerificationAction;
  challenge: string;
  expires_at: string | Date;
  enrollment_request_id?: string | null;
  consumed_at: string | Date | null;
  verified_at: string | Date | null;
  verification_method: AttendanceVerificationMethod | null;
  credential_id: string | null;
  proof_token_hash: string | null;
  proof_expires_at: string | Date | null;
  proof_consumed_at: string | Date | null;
  created_at: string | Date;
}

export interface AuthenticatedAttendanceActor {
  userId: string;
  organizationId: string;
  email?: string;
  userName?: string;
  firstName?: string;
  lastName?: string;
  roles?: Array<{ roleName: string }>;
}

export interface VerificationProofConsumptionResult {
  verificationMethod: AttendanceVerificationMethod;
  verifiedAt: Date;
  credentialId: string | null;
}

const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const PROOF_TTL_MS = 3 * 60 * 1000;
const ENROLLMENT_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_WEB_PASSKEYS = 2;

const DEFAULT_ALLOWED_ORIGINS = [
  'https://avinyahrms.duckdns.org',
  'https://avinya-hrms.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

const DISALLOWED_PUBLIC_RP_IDS = new Set([
  'vercel.app',
  'duckdns.org',
  'netlify.app',
  'herokuapp.com',
  'github.io',
]);

@Injectable()
export class AttendanceVerificationService {
  private readonly logger = new Logger(AttendanceVerificationService.name);

  constructor(
    @InjectRepository(AttendanceAuthCredential)
    private readonly credentialRepo: Repository<AttendanceAuthCredential>,
    @InjectRepository(AttendanceVerificationChallenge)
    private readonly challengeRepo: Repository<AttendanceVerificationChallenge>,
    @InjectRepository(AttendanceSettings)
    private readonly settingsRepo: Repository<AttendanceSettings>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(AttendanceBiometricException)
    private readonly exceptionRepo: Repository<AttendanceBiometricException>,
    @InjectRepository(AttendancePasskeyEnrollmentRequest)
    private readonly enrollmentRepo: Repository<AttendancePasskeyEnrollmentRequest>,
  ) {}

  /**
   * Computes a SHA-256 session fingerprint from the caller's JWT token so
   * challenges and verification proofs are strictly bound to the active session.
   */
  extractSessionFingerprint(
    req?: Request,
    actor?: AuthenticatedAttendanceActor,
  ): string {
    const authHeader: unknown = req?.headers?.authorization;
    const rawCookies: unknown = (req as { cookies?: unknown } | undefined)
      ?.cookies;
    const cookieToken: unknown =
      rawCookies && typeof rawCookies === 'object'
        ? (rawCookies as Record<string, unknown>).token
        : undefined;
    let rawToken: string | undefined;
    if (
      typeof authHeader === 'string' &&
      authHeader.toLowerCase().startsWith('bearer ')
    ) {
      rawToken = authHeader.slice(7).trim();
    } else if (typeof cookieToken === 'string' && cookieToken.length > 0) {
      rawToken = cookieToken;
    }

    if (rawToken) {
      return crypto.createHash('sha256').update(rawToken).digest('hex');
    }

    if (actor?.userId && actor?.organizationId) {
      return crypto
        .createHash('sha256')
        .update(`session-fallback:${actor.organizationId}:${actor.userId}`)
        .digest('hex');
    }

    throw new UnauthorizedException('Authenticated session context is missing');
  }

  private getAllowedOrigins(): Set<string> {
    const extra = (process.env.WEBAUTHN_ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
  }

  resolveWebAuthnRpAndOrigin(req?: Request): {
    origin: string;
    rpID: string;
    rpName: string;
  } {
    const originHeader: unknown = req?.headers?.origin;
    const origin =
      typeof originHeader === 'string'
        ? originHeader
        : Array.isArray(originHeader) && typeof originHeader[0] === 'string'
          ? originHeader[0]
          : undefined;

    if (!origin) {
      throw new BadRequestException(
        'Missing Origin header for WebAuthn verification',
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new BadRequestException('Invalid Origin header for WebAuthn');
    }

    const isLocalhost =
      parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !isLocalhost) {
      throw new ForbiddenException('WebAuthn requires a secure HTTPS origin');
    }

    const allowedOrigins = this.getAllowedOrigins();
    if (!allowedOrigins.has(origin)) {
      throw new ForbiddenException(
        `Origin "${origin}" is not permitted for WebAuthn`,
      );
    }

    const normalizedHostname = parsed.hostname.toLowerCase();
    if (DISALLOWED_PUBLIC_RP_IDS.has(normalizedHostname)) {
      throw new ForbiddenException(
        `Shared domain "${parsed.hostname}" cannot be used as WebAuthn RP ID`,
      );
    }

    const configuredRpId = (process.env.WEBAUTHN_RP_ID || '').trim();
    let rpID = parsed.hostname;
    if (configuredRpId) {
      const normalizedConfigured = configuredRpId.toLowerCase();
      if (DISALLOWED_PUBLIC_RP_IDS.has(normalizedConfigured)) {
        this.logger.warn(
          `Ignoring disallowed public suffix WEBAUTHN_RP_ID="${configuredRpId}"; using hostname "${parsed.hostname}" instead`,
        );
      } else {
        const validDomainMatch =
          normalizedHostname === normalizedConfigured ||
          normalizedHostname.endsWith(`.${normalizedConfigured}`);
        if (validDomainMatch) {
          rpID = configuredRpId;
        }
      }
    }

    return {
      origin,
      rpID,
      rpName: (process.env.WEBAUTHN_RP_NAME || 'Avinya HRMS').trim(),
    };
  }

  private resolveOptionalRpId(req?: Request): string | null {
    const originHeader: unknown = req?.headers?.origin;
    const hasOrigin =
      (typeof originHeader === 'string' && originHeader.trim().length > 0) ||
      (Array.isArray(originHeader) && typeof originHeader[0] === 'string');
    if (hasOrigin) {
      return this.resolveWebAuthnRpAndOrigin(req).rpID;
    }

    // Fallback for same-origin or GET requests where Origin may be omitted: derive
    // origin safely from Referer so status checks still filter by exact PWA hostname.
    const refererHeader: unknown = req?.headers?.referer;
    const referer =
      typeof refererHeader === 'string'
        ? refererHeader
        : Array.isArray(refererHeader) && typeof refererHeader[0] === 'string'
          ? refererHeader[0]
          : undefined;
    if (referer) {
      try {
        const refOrigin = new URL(referer).origin;
        return this.resolveWebAuthnRpAndOrigin({
          headers: { origin: refOrigin },
        } as unknown as Request).rpID;
      } catch {
        return null;
      }
    }
    return null;
  }

  private isUsablePlatformCredential(
    cred: Pick<
      AttendanceAuthCredential,
      'credentialType' | 'isRevoked' | 'transports'
    >,
  ): boolean {
    if (cred.credentialType !== 'WEBAUTHN' || cred.isRevoked) {
      return false;
    }
    if (!Array.isArray(cred.transports) || cred.transports.length === 0) {
      return true;
    }
    return cred.transports.includes('internal');
  }

  private assertAdminOrHrActor(actor: AuthenticatedAttendanceActor): void {
    const roles = (actor.roles || []).map((r) =>
      String(r?.roleName || '').toUpperCase(),
    );
    const allowed = roles.some((role) =>
      ['ADMIN', 'HR', 'ORG_ADMIN', 'SUPERADMIN', 'SUPER_ADMIN'].includes(role),
    );
    if (!allowed || !actor.organizationId) {
      throw new ForbiddenException(
        'Only HR or Admin users can manage biometric attendance security',
      );
    }
  }

  async getActiveBiometricException(
    organizationId: string,
    userId: string,
  ): Promise<AttendanceBiometricException | null> {
    const now = new Date();
    const row = await this.exceptionRepo.findOne({
      where: {
        organizationId,
        userId,
        isActive: true,
      },
      order: { createdAt: 'DESC' },
    });
    if (!row) {
      return null;
    }
    if (row.expiresAt && row.expiresAt <= now) {
      return null;
    }
    return row;
  }

  async getVerificationStatus(
    actor: AuthenticatedAttendanceActor,
    req?: Request,
  ) {
    const settings = await this.settingsRepo.findOne({
      where: { organizationId: actor.organizationId },
    });

    const currentRpId = this.resolveOptionalRpId(req);

    const credentials = await this.credentialRepo.find({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        isRevoked: false,
      },
      order: { createdAt: 'DESC' },
    });

    const webauthnCredsAll = credentials
      .filter((c) => c.credentialType === 'WEBAUTHN')
      .map((c) => {
        const matchesRp = currentRpId ? c.rpId === currentRpId : true;
        const isUsableOnCurrentRpId =
          matchesRp && this.isUsablePlatformCredential(c);
        return {
          id: c.id,
          credentialId: c.credentialId,
          deviceLabel: c.deviceLabel,
          deviceType: c.deviceType,
          backedUp: c.backedUp,
          isSyncedPasskey: Boolean(c.backedUp),
          rpId: c.rpId,
          transports: c.transports,
          isUsableOnCurrentRpId,
          createdAt: c.createdAt,
          lastUsedAt: c.lastUsedAt,
        };
      });

    const usableWebauthnCreds = webauthnCredsAll.filter(
      (c) => c.isUsableOnCurrentRpId,
    );

    const nativeCreds = credentials
      .filter((c) => c.credentialType === 'ANDROID_KEYSTORE')
      .map((c) => ({
        id: c.id,
        credentialId: c.credentialId,
        deviceLabel: c.deviceLabel,
        attestationStatus: c.attestationStatus,
        securityLevel: c.securityLevel,
        createdAt: c.createdAt,
        lastUsedAt: c.lastUsedAt,
      }));

    const usableNativeCreds = nativeCreds.filter(
      (c) => c.attestationStatus === 'HARDWARE_ATTESTED',
    );

    const activeException = await this.getActiveBiometricException(
      actor.organizationId,
      actor.userId,
    );

    return {
      policy: {
        enableBiometricVerification:
          settings?.enableBiometricVerification ?? false,
        requireBiometricOnCheckin: settings?.requireBiometricOnCheckin ?? false,
        requireBiometricOnCheckout:
          settings?.requireBiometricOnCheckout ?? false,
        allowSelfieFallbackOnBiometricUnavailable:
          settings?.allowSelfieFallbackOnBiometricUnavailable ?? true,
      },
      exception: activeException
        ? {
            id: activeException.id,
            reason: activeException.reason,
            expiresAt: activeException.expiresAt,
          }
        : null,
      webauthn: {
        currentRpId,
        hasActiveCredential: usableWebauthnCreds.length > 0,
        maxActiveCredentials: MAX_ACTIVE_WEB_PASSKEYS,
        activeCredentialCount: webauthnCredsAll.length,
        credentials: webauthnCredsAll,
      },
      nativeBiometric: {
        hasActiveCredential: usableNativeCreds.length > 0,
        credentials: nativeCreds,
      },
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Android Keystore ECDSA P-256 Biometric Verification
  // ───────────────────────────────────────────────────────────────────────────

  async createNativeRegistrationChallenge(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
  ) {
    const challenge = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);

    const row = this.challengeRepo.create({
      organizationId: actor.organizationId,
      userId: actor.userId,
      sessionFingerprint,
      purpose: 'NATIVE_KEY_ATTESTATION',
      action: 'register',
      challenge,
      expiresAt,
    });
    const saved = await this.challengeRepo.save(row);

    return {
      challengeId: saved.id,
      challenge: saved.challenge,
      expiresAt: saved.expiresAt.toISOString(),
    };
  }

  async registerNativeBiometricKey(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
    dto: {
      credentialId: string;
      publicKeySpkiBase64: string;
      challengeId?: string;
      attestationCertificateChainBase64?: string[];
      deviceLabel?: string;
    },
  ) {
    let publicKeyObj: crypto.KeyObject;
    try {
      const derBuffer = Buffer.from(dto.publicKeySpkiBase64, 'base64');
      publicKeyObj = crypto.createPublicKey({
        key: derBuffer,
        format: 'der',
        type: 'spki',
      });
    } catch {
      throw new BadRequestException(
        'Invalid SPKI public key format for biometric credential',
      );
    }

    if (
      publicKeyObj.asymmetricKeyType !== 'ec' ||
      publicKeyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    ) {
      throw new BadRequestException(
        'Biometric credential must use ECDSA P-256 (prime256v1)',
      );
    }

    if (!dto.challengeId) {
      throw new BadRequestException(
        'Android Keystore attestation challengeId is required',
      );
    }

    const challengeRow = await this.consumeChallengeAtomically({
      challengeId: dto.challengeId,
      userId: actor.userId,
      organizationId: actor.organizationId,
      sessionFingerprint,
      purpose: 'NATIVE_KEY_ATTESTATION',
    });

    const attestationResult = await verifyAndroidKeyAttestation({
      expectedChallenge: challengeRow.challenge,
      publicKeySpkiBase64: dto.publicKeySpkiBase64,
      attestationCertificateChainBase64: dto.attestationCertificateChainBase64,
    });

    if (!attestationResult.verified) {
      this.logger.warn(
        `Rejected unattested Android biometric key registration for user ${actor.userId}: ${attestationResult.reason || 'unknown'}`,
      );
      throw new ForbiddenException(
        attestationResult.reason ||
          'Android Keystore hardware attestation could not be verified. Software or unverified keys cannot be registered.',
      );
    }

    const existingSame = await this.credentialRepo.findOne({
      where: {
        credentialType: 'ANDROID_KEYSTORE',
        credentialId: dto.credentialId,
      },
    });

    if (
      existingSame &&
      (existingSame.userId !== actor.userId ||
        existingSame.organizationId !== actor.organizationId)
    ) {
      throw new ForbiddenException(
        'Credential identifier belongs to a different account',
      );
    }

    // Revoke previous active Android Keystore keys for this user so stale
    // keys from prior enrollments cannot remain active.
    await this.credentialRepo
      .createQueryBuilder()
      .update(AttendanceAuthCredential)
      .set({
        isRevoked: true,
        revokedAt: new Date(),
        revokedReason: 'Replaced by new biometric key registration',
      })
      .where('organization_id = :orgId', { orgId: actor.organizationId })
      .andWhere('user_id = :userId', { userId: actor.userId })
      .andWhere('credential_type = :type', { type: 'ANDROID_KEYSTORE' })
      .andWhere('credential_id != :credId', { credId: dto.credentialId })
      .andWhere('is_revoked = false')
      .execute();

    if (existingSame) {
      existingSame.publicKey = dto.publicKeySpkiBase64;
      existingSame.deviceLabel = dto.deviceLabel || existingSame.deviceLabel;
      existingSame.attestationStatus = attestationResult.attestationStatus;
      existingSame.securityLevel = attestationResult.securityLevel;
      existingSame.isRevoked = false;
      existingSame.revokedAt = null;
      existingSame.revokedReason = null;
      const saved = await this.credentialRepo.save(existingSame);
      return {
        registered: true,
        credential: {
          id: saved.id,
          credentialId: saved.credentialId,
          deviceLabel: saved.deviceLabel,
          attestationStatus: saved.attestationStatus,
          securityLevel: saved.securityLevel,
          createdAt: saved.createdAt,
        },
      };
    }

    const created = this.credentialRepo.create({
      organizationId: actor.organizationId,
      userId: actor.userId,
      credentialType: 'ANDROID_KEYSTORE',
      credentialId: dto.credentialId,
      publicKey: dto.publicKeySpkiBase64,
      counter: 0,
      deviceType: 'android-keystore',
      backedUp: false,
      attestationStatus: attestationResult.attestationStatus,
      securityLevel: attestationResult.securityLevel,
      deviceLabel: dto.deviceLabel || 'Android Biometric Key',
      isRevoked: false,
    });
    const saved = await this.credentialRepo.save(created);
    return {
      registered: true,
      credential: {
        id: saved.id,
        credentialId: saved.credentialId,
        deviceLabel: saved.deviceLabel,
        attestationStatus: saved.attestationStatus,
        securityLevel: saved.securityLevel,
        createdAt: saved.createdAt,
      },
    };
  }

  async revokeNativeBiometricKey(
    actor: AuthenticatedAttendanceActor,
    dto: { credentialId?: string; reason?: string },
  ) {
    const qb = this.credentialRepo
      .createQueryBuilder()
      .update(AttendanceAuthCredential)
      .set({
        isRevoked: true,
        revokedAt: new Date(),
        revokedReason: dto.reason || 'Revoked by device/user',
      })
      .where('organization_id = :orgId', { orgId: actor.organizationId })
      .andWhere('user_id = :userId', { userId: actor.userId })
      .andWhere('credential_type = :type', { type: 'ANDROID_KEYSTORE' })
      .andWhere('is_revoked = false');

    if (dto.credentialId) {
      qb.andWhere('credential_id = :credId', { credId: dto.credentialId });
    }

    const result = await qb.execute();
    return { revokedCount: result.affected ?? 0 };
  }

  async createNativeBiometricChallenge(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
    dto: { action: 'check-in' | 'check-out'; credentialId: string },
  ) {
    const cred = await this.credentialRepo.findOne({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        credentialType: 'ANDROID_KEYSTORE',
        credentialId: dto.credentialId,
        isRevoked: false,
      },
    });

    if (!cred) {
      throw new NotFoundException(
        'Biometric key is not registered or has been revoked. Please re-register.',
      );
    }
    if (cred.attestationStatus !== 'HARDWARE_ATTESTED') {
      throw new ForbiddenException(
        'Biometric credential lacks hardware key attestation and cannot produce strong biometric proof.',
      );
    }

    const challenge = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);

    const row = this.challengeRepo.create({
      organizationId: actor.organizationId,
      userId: actor.userId,
      sessionFingerprint,
      purpose: 'NATIVE_BIOMETRIC_ATTENDANCE',
      action: dto.action,
      challenge,
      expiresAt,
      credentialId: cred.credentialId,
    });
    const saved = await this.challengeRepo.save(row);

    return {
      challengeId: saved.id,
      challenge: saved.challenge,
      expiresAt: saved.expiresAt.toISOString(),
    };
  }

  async verifyNativeBiometricChallenge(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
    dto: { challengeId: string; credentialId: string; signatureBase64: string },
  ) {
    const challengeRow = await this.consumeChallengeAtomically({
      challengeId: dto.challengeId,
      userId: actor.userId,
      organizationId: actor.organizationId,
      sessionFingerprint,
      purpose: 'NATIVE_BIOMETRIC_ATTENDANCE',
    });

    if (
      challengeRow.credentialId &&
      challengeRow.credentialId !== dto.credentialId
    ) {
      throw new ForbiddenException(
        'Credential mismatch for biometric challenge',
      );
    }

    const cred = await this.credentialRepo.findOne({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        credentialType: 'ANDROID_KEYSTORE',
        credentialId: dto.credentialId,
        isRevoked: false,
      },
    });

    if (!cred) {
      throw new UnauthorizedException(
        'Biometric credential is missing or revoked',
      );
    }
    if (cred.attestationStatus !== 'HARDWARE_ATTESTED') {
      throw new ForbiddenException(
        'Biometric credential lacks hardware key attestation and cannot be trusted',
      );
    }

    let isValid = false;
    try {
      const publicKeyObj = crypto.createPublicKey({
        key: Buffer.from(cred.publicKey, 'base64'),
        format: 'der',
        type: 'spki',
      });
      isValid = crypto.verify(
        'sha256',
        Buffer.from(challengeRow.challenge, 'utf8'),
        publicKeyObj,
        Buffer.from(dto.signatureBase64, 'base64'),
      );
    } catch (err) {
      this.logger.warn(
        `Native biometric signature parse/verify error for user ${actor.userId}: ${(err as Error).message}`,
      );
      isValid = false;
    }

    if (!isValid) {
      throw new UnauthorizedException(
        'Biometric cryptographic signature verification failed',
      );
    }

    const now = new Date();
    await this.credentialRepo.update(cred.id, { lastUsedAt: now });

    return this.issueProofToken(
      challengeRow.id,
      'NATIVE_BIOMETRIC',
      cred.credentialId,
      now,
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // WebAuthn (Mobile PWA) Registration & Authentication
  // ───────────────────────────────────────────────────────────────────────────

  private async assertPasskeyCapacity(actor: AuthenticatedAttendanceActor, repo = this.credentialRepo) {
    const count = await repo.count({ where: {
      organizationId: actor.organizationId, userId: actor.userId,
      credentialType: 'WEBAUTHN', isRevoked: false,
    } });
    if (count >= MAX_ACTIVE_WEB_PASSKEYS) {
      throw new ForbiddenException('Two active passkeys are already registered. Ask HR/Admin to revoke an unused passkey before adding another.');
    }
  }

  private enrollmentView(row: AttendancePasskeyEnrollmentRequest, fp?: string) {
    return {
      id: row.id, userId: row.userId, rpId: row.rpId, deviceLabel: row.deviceLabel,
      status: row.expiresAt <= new Date() && ['PENDING', 'APPROVED'].includes(row.status) ? 'EXPIRED' : row.status,
      isCurrentSession: fp ? row.sessionFingerprint === fp : undefined,
      approvedAt: row.approvedAt, approvalMethod: row.approvalMethod,
      expiresAt: row.expiresAt, createdAt: row.createdAt,
    };
  }

  private async requireEnrollment(
    actor: AuthenticatedAttendanceActor,
    id: string,
    status: 'PENDING' | 'APPROVED',
    rpID?: string,
    fp?: string,
    repo = this.enrollmentRepo,
  ) {
    if (!id) throw new ForbiddenException('An approved passkey enrollment request is required.');
    const row = await repo.findOne({ where: { id, organizationId: actor.organizationId, userId: actor.userId } });
    if (!row || row.status !== status || row.expiresAt <= new Date() ||
        (rpID && row.rpId !== rpID) || (fp && row.sessionFingerprint !== fp)) {
      throw new ForbiddenException('Passkey enrollment request is not valid for this session, domain or approval state.');
    }
    return row;
  }

  async listMyPasskeyEnrollmentRequests(actor: AuthenticatedAttendanceActor, fp: string) {
    const rows = await this.enrollmentRepo.find({
      where: { organizationId: actor.organizationId, userId: actor.userId, status: In(['PENDING', 'APPROVED']), expiresAt: MoreThan(new Date()) },
      order: { createdAt: 'DESC' }, take: 20,
    });
    return rows.map((row) => this.enrollmentView(row, fp));
  }

  private async employeeNames(organizationId: string, userIds: string[]) {
    if (!userIds.length) return new Map<string, string>();
    const users = await this.userRepo.find({
      where: { organizationId, id: In([...new Set(userIds)]) },
      select: ['id', 'firstName', 'lastName', 'userName'],
    });
    return new Map(users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ') || u.userName || u.id]));
  }

  async listAdminPasskeyEnrollmentRequests(actor: AuthenticatedAttendanceActor) {
    this.assertAdminOrHrActor(actor);
    const rows = await this.enrollmentRepo.find({
      where: { organizationId: actor.organizationId, status: 'PENDING', expiresAt: MoreThan(new Date()) },
      order: { createdAt: 'DESC' }, take: 100,
    });
    const names = await this.employeeNames(actor.organizationId, rows.map((row) => row.userId));
    return rows.map((row) => ({ ...this.enrollmentView(row), employeeName: names.get(row.userId) || row.userId }));
  }

  async listAdminPasskeyCredentials(actor: AuthenticatedAttendanceActor, page: number) {
    this.assertAdminOrHrActor(actor);
    const safePage = Math.max(1, Math.min(10000, Number.isFinite(page) ? Math.floor(page) : 1));
    const [rows, total] = await this.credentialRepo.findAndCount({
      where: { organizationId: actor.organizationId, credentialType: 'WEBAUTHN', isRevoked: false },
      order: { createdAt: 'DESC' }, skip: (safePage - 1) * 50, take: 50,
    });
    const names = await this.employeeNames(actor.organizationId, rows.map((row) => row.userId));
    return { total, page: safePage, credentials: rows.map((c) => ({
      id: c.id, userId: c.userId, employeeName: names.get(c.userId) || c.userId,
      deviceLabel: c.deviceLabel, rpId: c.rpId, backedUp: c.backedUp,
      createdAt: c.createdAt, lastUsedAt: c.lastUsedAt,
    })) };
  }

  async reviewPasskeyEnrollmentRequest(actor: AuthenticatedAttendanceActor, requestId: string, approve: boolean) {
    this.assertAdminOrHrActor(actor);
    const request = await this.enrollmentRepo.findOne({ where: {
      id: requestId, organizationId: actor.organizationId, status: 'PENDING',
      expiresAt: MoreThan(new Date()),
    } });
    if (!request) throw new NotFoundException('Pending passkey enrollment request not found.');
    if (request.userId === actor.userId) throw new ForbiddenException('An admin cannot approve their own enrollment request.');
    if (approve) {
      const employee = await this.userRepo.findOne({ where: { id: request.userId, organizationId: actor.organizationId, isActive: true } });
      if (!employee) throw new ForbiddenException('Employee account is not active.');
      await this.assertPasskeyCapacity({ userId: request.userId, organizationId: request.organizationId });
    }
    const result = await this.enrollmentRepo.update(
      { id: request.id, organizationId: actor.organizationId, status: 'PENDING', expiresAt: MoreThan(new Date()) },
      { status: approve ? 'APPROVED' : 'REJECTED', approvedBy: actor.userId, approvalMethod: 'ADMIN', approvedAt: new Date() },
    );
    if (result.affected !== 1) throw new BadRequestException('Enrollment request was already reviewed or expired.');
    return { approved: approve, id: request.id };
  }

  async generatePasskeyApprovalOptions(actor: AuthenticatedAttendanceActor, fp: string, requestId: string, req?: Request) {
    const { rpID } = this.resolveWebAuthnRpAndOrigin(req);
    const request = await this.requireEnrollment(actor, requestId, 'PENDING', rpID);
    await this.assertPasskeyCapacity(actor);
    const creds = (await this.credentialRepo.find({ where: {
      organizationId: actor.organizationId, userId: actor.userId, credentialType: 'WEBAUTHN', rpId: rpID, isRevoked: false,
    } })).filter((c) => this.isUsablePlatformCredential(c));
    if (!creds.length) throw new ForbiddenException('No existing passkey is available for approval on this domain. Ask HR/Admin to approve.');
    const options = await generateAuthenticationOptions({
      rpID, timeout: CHALLENGE_TTL_MS, userVerification: 'required',
      allowCredentials: creds.map((c) => ({ id: c.credentialId, transports: ['internal'] as AuthenticatorTransport[] })),
    });
    const row = await this.challengeRepo.save(this.challengeRepo.create({
      organizationId: actor.organizationId, userId: actor.userId, sessionFingerprint: fp,
      purpose: 'WEBAUTHN_ENROLLMENT_APPROVAL', action: 'register',
      enrollmentRequestId: request.id, challenge: options.challenge,
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    }));
    return { challengeId: row.id, options: { ...options, hints: ['client-device' as const] } };
  }

  async verifyPasskeyEnrollmentApproval(
    actor: AuthenticatedAttendanceActor, fp: string, requestId: string,
    dto: { challengeId: string; response: AuthenticationResponseJSON }, req?: Request,
  ) {
    const { origin, rpID } = this.resolveWebAuthnRpAndOrigin(req);
    const challenge = await this.consumeChallengeAtomically({
      challengeId: dto.challengeId, organizationId: actor.organizationId, userId: actor.userId,
      sessionFingerprint: fp, purpose: 'WEBAUTHN_ENROLLMENT_APPROVAL',
    });
    if (challenge.enrollmentRequestId !== requestId) throw new ForbiddenException('Approval challenge belongs to a different enrollment request.');
    const request = await this.requireEnrollment(actor, requestId, 'PENDING', rpID);
    await this.assertPasskeyCapacity(actor);
    const credential = await this.verifyExistingWebAuthnAssertion(actor, challenge, dto.response, origin, rpID);
    const result = await this.enrollmentRepo.update(
      { id: request.id, organizationId: actor.organizationId, userId: actor.userId, status: 'PENDING', expiresAt: MoreThan(new Date()) },
      { status: 'APPROVED', approvedBy: actor.userId, approvalMethod: 'EXISTING_PASSKEY', approvedAt: new Date() },
    );
    if (result.affected !== 1) throw new BadRequestException('Enrollment request was already reviewed or expired.');
    // Audit the authenticator used for approval; this is NOT an attendance proof.
    await this.challengeRepo.update(challenge.id, { verifiedAt: new Date(), credentialId: credential.credentialId });
    return { approved: true, id: request.id };
  }

  async generateWebAuthnRegistrationOptions(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
    req?: Request,
    enrollmentRequestId?: string,
  ) {
    const { rpID, rpName } = this.resolveWebAuthnRpAndOrigin(req);
    const enrollment = await this.requireEnrollment(actor, enrollmentRequestId ?? '', 'APPROVED', rpID, sessionFingerprint);
    await this.assertPasskeyCapacity(actor);

    const existingCreds = await this.credentialRepo.find({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        credentialType: 'WEBAUTHN',
        rpId: rpID,
        isRevoked: false,
      },
    });

    const userName =
      actor.email || actor.userName || `employee-${actor.userId.slice(0, 8)}`;
    const userDisplayName =
      [actor.firstName, actor.lastName].filter(Boolean).join(' ').trim() ||
      userName;

    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userName,
      userDisplayName,
      userID: Uint8Array.from(Buffer.from(actor.userId, 'utf8')),
      timeout: CHALLENGE_TTL_MS,
      attestationType: 'none',
      excludeCredentials: existingCreds
        .filter((c) => this.isUsablePlatformCredential(c))
        .map((c) => ({
          id: c.credentialId,
          transports: ['internal'] as AuthenticatorTransport[],
        })),
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        residentKey: 'required',
        userVerification: 'required',
      },
      preferredAuthenticatorType: 'localDevice',
    });

    const row = this.challengeRepo.create({
      organizationId: actor.organizationId,
      userId: actor.userId,
      sessionFingerprint,
      purpose: 'WEBAUTHN_REGISTRATION',
      action: 'register',
      enrollmentRequestId: enrollment.id,
      challenge: options.challenge,
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    });
    const saved = await this.challengeRepo.save(row);

    return {
      challengeId: saved.id,
      options,
    };
  }

  async verifyWebAuthnRegistration(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
    dto: {
      challengeId: string;
      response: RegistrationResponseJSON;
      deviceLabel?: string;
    },
    req?: Request,
  ) {
    const { origin, rpID } = this.resolveWebAuthnRpAndOrigin(req);

    const challengeRow = await this.consumeChallengeAtomically({
      challengeId: dto.challengeId,
      userId: actor.userId,
      organizationId: actor.organizationId,
      sessionFingerprint,
      purpose: 'WEBAUTHN_REGISTRATION',
    });
    await this.requireEnrollment(actor, challengeRow.enrollmentRequestId ?? '', 'APPROVED', rpID, sessionFingerprint);

    let verification: VerifiedRegistrationResponse;
    try {
      verification = await verifyRegistrationResponse({
        response: dto.response,
        expectedChallenge: challengeRow.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
    } catch (err) {
      throw new BadRequestException(
        `WebAuthn registration verification failed: ${(err as Error).message}`,
      );
    }

    if (!verification.verified || !verification.registrationInfo) {
      throw new ForbiddenException('WebAuthn registration was not verified');
    }

    const { registrationInfo } = verification;
    if (!registrationInfo.userVerified) {
      throw new ForbiddenException(
        'Device user verification (biometric or screen lock) is required',
      );
    }

    if (
      dto.response.authenticatorAttachment &&
      dto.response.authenticatorAttachment !== 'platform'
    ) {
      throw new ForbiddenException(
        'Cross-platform authenticators are not permitted. Register using built-in device biometrics (Face ID, Touch ID, or device lock).',
      );
    }

    const reportedTransports = registrationInfo.credential.transports || [];
    if (
      reportedTransports.length > 0 &&
      !reportedTransports.includes('internal')
    ) {
      throw new ForbiddenException(
        'Registered passkey must support internal platform verification on this device',
      );
    }
    const storedPlatformTransports: AuthenticatorTransport[] = ['internal'];

    return this.credentialRepo.manager.transaction(async (manager) => {
      const user = await manager.getRepository(User).findOne({
        where: { id: actor.userId, organizationId: actor.organizationId, isActive: true },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) throw new ForbiddenException('Employee account is not active.');
      const requests = manager.getRepository(AttendancePasskeyEnrollmentRequest);
      const credentials = manager.getRepository(AttendanceAuthCredential);
      const enrollment = await this.requireEnrollment(actor, challengeRow.enrollmentRequestId ?? '', 'APPROVED', rpID, sessionFingerprint, requests);
      await this.assertPasskeyCapacity(actor, credentials);
      const existing = await credentials.findOne({
        where: {
          credentialType: 'WEBAUTHN',
          credentialId: registrationInfo.credential.id,
        },
      });

      if (
        existing &&
        (existing.userId !== actor.userId ||
          existing.organizationId !== actor.organizationId)
      ) {
        throw new ForbiddenException(
          'This passkey credential is already registered to another user',
        );
      }

      const publicKeyBase64Url = Buffer.from(
        registrationInfo.credential.publicKey,
      ).toString('base64url');

      const credEntity = existing
        ? Object.assign(existing, {
            publicKey: publicKeyBase64Url,
            counter: registrationInfo.credential.counter,
            transports: storedPlatformTransports,
            deviceType: registrationInfo.credentialDeviceType,
            backedUp: registrationInfo.credentialBackedUp,
            aaguid: registrationInfo.aaguid,
            rpId: rpID,
            attestationStatus: 'WEBAUTHN_VERIFIED' as const,
            securityLevel: 'WEBAUTHN_PLATFORM' as const,
            deviceLabel:
              enrollment.deviceLabel || existing.deviceLabel || 'Mobile Browser Passkey',
            isRevoked: false,
            revokedAt: null,
            revokedReason: null,
          })
        : credentials.create({
            organizationId: actor.organizationId,
            userId: actor.userId,
            credentialType: 'WEBAUTHN',
            credentialId: registrationInfo.credential.id,
            publicKey: publicKeyBase64Url,
            counter: registrationInfo.credential.counter,
            transports: storedPlatformTransports,
            deviceType: registrationInfo.credentialDeviceType,
            backedUp: registrationInfo.credentialBackedUp,
            aaguid: registrationInfo.aaguid,
            rpId: rpID,
            attestationStatus: 'WEBAUTHN_VERIFIED',
            securityLevel: 'WEBAUTHN_PLATFORM',
            deviceLabel: enrollment.deviceLabel || 'Mobile Browser Passkey',
            isRevoked: false,
          });

      const saved = await credentials.save(credEntity);
      enrollment.status = 'COMPLETED';
      enrollment.completedAt = new Date();
      await requests.save(enrollment);

      return {
        verified: true,
        credential: {
          id: saved.id,
          credentialId: saved.credentialId,
          deviceLabel: saved.deviceLabel,
          deviceType: saved.deviceType,
          backedUp: saved.backedUp,
          isSyncedPasskey: Boolean(saved.backedUp),
          rpId: saved.rpId,
          createdAt: saved.createdAt,
        },
      };
    });
  }

  async generateWebAuthnAuthenticationOptions(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
    dto: { action: 'check-in' | 'check-out' },
    req?: Request,
  ) {
    const { rpID } = this.resolveWebAuthnRpAndOrigin(req);

    const activeCreds = await this.credentialRepo.find({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        credentialType: 'WEBAUTHN',
        rpId: rpID,
        isRevoked: false,
      },
    });
    const usableCreds = activeCreds.filter((c) =>
      this.isUsablePlatformCredential(c),
    );

    if (usableCreds.length === 0) {
      return {
        hasRegisteredCredential: false,
        challengeId: null,
        options: null,
      };
    }

    const baseOptions = await generateAuthenticationOptions({
      rpID,
      timeout: CHALLENGE_TTL_MS,
      allowCredentials: usableCreds.map((c) => ({
        id: c.credentialId,
        // Strictly restrict transports to 'internal' so iOS Safari / installed PWA
        // invokes local Face ID / Touch ID instead of the cross-device hybrid QR sheet.
        transports: ['internal'] as AuthenticatorTransport[],
      })),
      userVerification: 'required',
    });
    const options = {
      ...baseOptions,
      hints: ['client-device' as const],
    };

    const row = this.challengeRepo.create({
      organizationId: actor.organizationId,
      userId: actor.userId,
      sessionFingerprint,
      purpose: 'WEBAUTHN_ATTENDANCE',
      action: dto.action,
      challenge: options.challenge,
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    });
    const saved = await this.challengeRepo.save(row);

    return {
      hasRegisteredCredential: true,
      challengeId: saved.id,
      options,
    };
  }

  async verifyWebAuthnAuthentication(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
    dto: { challengeId: string; response: AuthenticationResponseJSON },
    req?: Request,
  ) {
    const { origin, rpID } = this.resolveWebAuthnRpAndOrigin(req);

    const challengeRow = await this.consumeChallengeAtomically({
      challengeId: dto.challengeId,
      userId: actor.userId,
      organizationId: actor.organizationId,
      sessionFingerprint,
      purpose: 'WEBAUTHN_ATTENDANCE',
    });

    const cred = await this.verifyExistingWebAuthnAssertion(actor, challengeRow, dto.response, origin, rpID);
    const now = new Date();

    return this.issueProofToken(
      challengeRow.id,
      'WEBAUTHN_USER_VERIFICATION',
      cred.credentialId,
      now,
    );
  }

  private async verifyExistingWebAuthnAssertion(
    actor: AuthenticatedAttendanceActor, challengeRow: AttendanceVerificationChallenge,
    response: AuthenticationResponseJSON, origin: string, rpID: string,
  ) {
    const cred = await this.credentialRepo.findOne({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        credentialType: 'WEBAUTHN',
        rpId: rpID,
        credentialId: response.id,
        isRevoked: false,
      },
    });

    if (!cred || !this.isUsablePlatformCredential(cred)) {
      throw new ForbiddenException(
        'Registered WebAuthn credential not found for this domain or has been revoked',
      );
    }

    let verification: VerifiedAuthenticationResponse;
    try {
      verification = await verifyAuthenticationResponse({
        response: response,
        expectedChallenge: challengeRow.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: cred.credentialId,
          publicKey: Uint8Array.from(Buffer.from(cred.publicKey, 'base64url')),
          counter: cred.counter,
          transports: (cred.transports || undefined) as
            | AuthenticatorTransport[]
            | undefined,
        },
        requireUserVerification: true,
      });
    } catch (err) {
      throw new ForbiddenException(
        `WebAuthn verification failed: ${(err as Error).message}`,
      );
    }

    if (
      !verification.verified ||
      !verification.authenticationInfo.userVerified
    ) {
      throw new ForbiddenException(
        'WebAuthn user verification did not succeed',
      );
    }

    // Replay check on monotonic signature counter when authenticator supports counters
    const newCounter = verification.authenticationInfo.newCounter;
    if (cred.counter > 0 && newCounter <= cred.counter) {
      throw new ForbiddenException(
        'WebAuthn replay detected (authenticator counter did not advance)',
      );
    }

    const now = new Date();
    await this.credentialRepo.update(cred.id, {
      counter: newCounter,
      lastUsedAt: now,
    });

    return cred;
  }

  async revokeWebAuthnCredential(
    actor: AuthenticatedAttendanceActor,
    credentialRecordId: string,
    reason?: string,
  ) {
    this.assertAdminOrHrActor(actor);
    const cred = await this.credentialRepo.findOne({
      where: {
        id: credentialRecordId,
        organizationId: actor.organizationId,
        credentialType: 'WEBAUTHN',
      },
    });
    if (!cred) {
      throw new NotFoundException('WebAuthn credential not found');
    }
    if (cred.isRevoked) {
      return { revoked: true, id: cred.id };
    }
    cred.isRevoked = true;
    cred.revokedAt = new Date();
    cred.revokedReason = reason || 'Revoked by HR/Admin: ' + actor.userId;
    await this.credentialRepo.save(cred);
    return { revoked: true, id: cred.id };
  }

  /**
   * Controlled passkey recovery when an employee's registered WebAuthn
   * credential becomes unavailable (e.g. device replaced or passkeys cleared).
   * A correct password permits only a pending enrollment request. Approval by
   * HR/Admin or an existing passkey is required before registration options.
   * Existing credentials remain valid unless individually revoked by HR/Admin.
   */
  async recoverWebAuthnCredentials(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
    dto: { currentPassword: string; reason?: string; deviceLabel?: string },
    req?: Request,
  ) {
    const user = await this.userRepo.findOne({
      where: {
        id: actor.userId,
        organizationId: actor.organizationId,
      },
      select: ['id', 'password', 'isActive'],
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('User account is not active');
    }

    const comparePassword = (
      bcrypt as unknown as {
        compare: (data: string, encrypted: string) => Promise<boolean>;
      }
    ).compare;
    const passwordMatches = await comparePassword(
      dto.currentPassword,
      user.password,
    );
    if (!passwordMatches) {
      throw new ForbiddenException('Incorrect account password');
    }

    const { rpID } = this.resolveWebAuthnRpAndOrigin(req);
    await this.assertPasskeyCapacity(actor);
    const existing = await this.enrollmentRepo.findOne({
      where: { organizationId: actor.organizationId, userId: actor.userId, sessionFingerprint, rpId: rpID,
        status: In(['PENDING', 'APPROVED']), expiresAt: MoreThan(new Date()) },
      order: { createdAt: 'DESC' },
    });
    const row = existing ?? await this.enrollmentRepo.save(this.enrollmentRepo.create({
      organizationId: actor.organizationId, userId: actor.userId, sessionFingerprint, rpId: rpID,
      deviceLabel: dto.deviceLabel?.trim() || 'Mobile Browser Passkey', status: 'PENDING',
      expiresAt: new Date(Date.now() + ENROLLMENT_TTL_MS),
    }));
    return { request: this.enrollmentView(row, sessionFingerprint), revokedCount: 0 };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Challenge & Proof Token Lifecycle (Atomic Single-Use Enforcement)
  // ───────────────────────────────────────────────────────────────────────────

  private async consumeChallengeAtomically(params: {
    challengeId: string;
    userId: string;
    organizationId: string;
    sessionFingerprint: string;
    purpose: AttendanceVerificationChallenge['purpose'];
  }): Promise<AttendanceVerificationChallenge> {
    const now = new Date();
    const updateResult = await this.challengeRepo
      .createQueryBuilder()
      .update(AttendanceVerificationChallenge)
      .set({ consumedAt: now })
      .where('id = :id', { id: params.challengeId })
      .andWhere('user_id = :userId', { userId: params.userId })
      .andWhere('organization_id = :orgId', { orgId: params.organizationId })
      .andWhere('session_fingerprint = :fp', { fp: params.sessionFingerprint })
      .andWhere('purpose = :purpose', { purpose: params.purpose })
      .andWhere('consumed_at IS NULL')
      .andWhere('expires_at > :now', { now })
      .returning('*')
      .execute();

    const rawRows = updateResult.raw as RawChallengeRow[] | undefined;
    const rawRow = rawRows?.[0];
    if (!rawRow) {
      const existing = await this.challengeRepo.findOne({
        where: { id: params.challengeId },
      });
      if (!existing) {
        throw new BadRequestException('Verification challenge not found');
      }
      if (
        existing.userId !== params.userId ||
        existing.organizationId !== params.organizationId
      ) {
        throw new ForbiddenException(
          'Challenge does not belong to the authenticated employee',
        );
      }
      if (existing.sessionFingerprint !== params.sessionFingerprint) {
        throw new ForbiddenException(
          'Challenge is not bound to the current session',
        );
      }
      if (existing.consumedAt) {
        throw new BadRequestException(
          'Verification challenge has already been used',
        );
      }
      if (existing.expiresAt <= now) {
        throw new BadRequestException(
          'Verification challenge expired. Please try again.',
        );
      }
      throw new BadRequestException('Invalid verification challenge');
    }

    return {
      id: rawRow.id,
      organizationId: rawRow.organization_id,
      userId: rawRow.user_id,
      sessionFingerprint: rawRow.session_fingerprint,
      purpose: rawRow.purpose,
      action: rawRow.action,
      challenge: rawRow.challenge,
      expiresAt: new Date(rawRow.expires_at),
      enrollmentRequestId: rawRow.enrollment_request_id ?? null,
      consumedAt: rawRow.consumed_at ? new Date(rawRow.consumed_at) : null,
      verifiedAt: rawRow.verified_at ? new Date(rawRow.verified_at) : null,
      verificationMethod: rawRow.verification_method,
      credentialId: rawRow.credential_id,
      proofTokenHash: rawRow.proof_token_hash,
      proofExpiresAt: rawRow.proof_expires_at
        ? new Date(rawRow.proof_expires_at)
        : null,
      proofConsumedAt: rawRow.proof_consumed_at
        ? new Date(rawRow.proof_consumed_at)
        : null,
      createdAt: new Date(rawRow.created_at),
    };
  }

  private async issueProofToken(
    challengeId: string,
    verificationMethod: AttendanceVerificationMethod,
    credentialId: string,
    verifiedAt: Date,
  ) {
    const rawProofToken = crypto.randomBytes(32).toString('base64url');
    const proofTokenHash = crypto
      .createHash('sha256')
      .update(rawProofToken)
      .digest('hex');
    const proofExpiresAt = new Date(verifiedAt.getTime() + PROOF_TTL_MS);

    await this.challengeRepo.update(challengeId, {
      verifiedAt,
      verificationMethod,
      credentialId,
      proofTokenHash,
      proofExpiresAt,
    });

    return {
      verified: true,
      verificationProofToken: rawProofToken,
      verificationMethod,
      verifiedAt: verifiedAt.toISOString(),
      expiresAt: proofExpiresAt.toISOString(),
    };
  }

  /**
   * Atomically consumes a server-issued verificationProofToken inside a DB
   * transaction so it can never be replayed or cross-used between Punch In and
   * Punch Out, users, organizations, or sessions.
   */
  async consumeProofToken(
    manager: EntityManager,
    params: {
      token: string;
      userId: string;
      organizationId: string;
      sessionFingerprint?: string;
      expectedAction: 'check-in' | 'check-out';
    },
  ): Promise<VerificationProofConsumptionResult> {
    const proofTokenHash = crypto
      .createHash('sha256')
      .update(params.token)
      .digest('hex');
    const now = new Date();

    const qb = manager
      .createQueryBuilder()
      .update(AttendanceVerificationChallenge)
      .set({ proofConsumedAt: now })
      .where('proof_token_hash = :hash', { hash: proofTokenHash })
      .andWhere('user_id = :userId', { userId: params.userId })
      .andWhere('organization_id = :orgId', { orgId: params.organizationId })
      .andWhere('purpose IN (:...purposes)', {
        purposes: ['NATIVE_BIOMETRIC_ATTENDANCE', 'WEBAUTHN_ATTENDANCE'],
      })
      .andWhere('action = :action', { action: params.expectedAction })
      .andWhere('proof_consumed_at IS NULL')
      .andWhere('proof_expires_at > :now', { now });

    if (params.sessionFingerprint) {
      qb.andWhere('session_fingerprint = :fp', {
        fp: params.sessionFingerprint,
      });
    }

    const result = await qb.returning('*').execute();
    const rawRows = result.raw as RawChallengeRow[] | undefined;
    const rawRow = rawRows?.[0];

    if (!rawRow) {
      const existing = await manager.findOne(AttendanceVerificationChallenge, {
        where: { proofTokenHash },
      });
      if (!existing) {
        throw new UnauthorizedException(
          'Invalid biometric verification proof. Please verify again.',
        );
      }
      if (
        existing.userId !== params.userId ||
        existing.organizationId !== params.organizationId
      ) {
        throw new ForbiddenException(
          'Verification proof does not belong to this employee',
        );
      }
      if (
        params.sessionFingerprint &&
        existing.sessionFingerprint !== params.sessionFingerprint
      ) {
        throw new ForbiddenException(
          'Verification proof is bound to a different session',
        );
      }
      if (existing.action !== params.expectedAction) {
        throw new BadRequestException(
          `Verification proof for ${existing.action} cannot be used for ${params.expectedAction}`,
        );
      }
      if (existing.proofConsumedAt) {
        throw new BadRequestException(
          'Biometric verification proof has already been used',
        );
      }
      if (existing.proofExpiresAt && existing.proofExpiresAt <= now) {
        throw new BadRequestException(
          'Biometric verification expired. Please authenticate again.',
        );
      }
      throw new UnauthorizedException(
        'Biometric verification proof is invalid',
      );
    }

    return {
      verificationMethod: rawRow.verification_method || 'NATIVE_BIOMETRIC',
      verifiedAt: rawRow.verified_at ? new Date(rawRow.verified_at) : now,
      credentialId: rawRow.credential_id ?? null,
    };
  }

  private isKnownWebAuthnCapableUserAgent(userAgent?: string): boolean {
    if (!userAgent) return false;
    const chromeMatch = userAgent.match(/(?:Chrome|CriOS)\/(\d+)/i);
    if (chromeMatch && Number(chromeMatch[1]) >= 90) return true;
    const edgeMatch = userAgent.match(/EdgA?\/(\d+)/i);
    if (edgeMatch && Number(edgeMatch[1]) >= 90) return true;
    const ffMatch = userAgent.match(/Firefox\/(\d+)/i);
    if (ffMatch && Number(ffMatch[1]) >= 100) return true;
    const safariMatch = userAgent.match(/Version\/(\d+)\..*Safari\//i);
    if (safariMatch && Number(safariMatch[1]) >= 15) return true;
    return false;
  }

  async authorizeFallback(
    actor: AuthenticatedAttendanceActor,
    sessionFingerprint: string,
    dto: {
      action: 'check-in' | 'check-out';
      source: 'PWA' | 'ANDROID';
      reason: string;
      capabilitySnapshot?: Record<string, any>;
    },
    req?: Request,
  ) {
    const settings = await this.settingsRepo.findOne({
      where: { organizationId: actor.organizationId },
    });

    const biometricEnabled = settings?.enableBiometricVerification ?? false;
    const requiredForAction =
      biometricEnabled &&
      (dto.action === 'check-in'
        ? (settings?.requireBiometricOnCheckin ?? false)
        : (settings?.requireBiometricOnCheckout ?? false));

    if (!requiredForAction) {
      return {
        authorized: true,
        verificationMethod: 'NOT_REQUIRED' as const,
        fallbackProofToken: null,
        reason: 'POLICY_DISABLED',
      };
    }

    const activeException = await this.getActiveBiometricException(
      actor.organizationId,
      actor.userId,
    );

    const normalizedReason = dto.reason.trim().toUpperCase();
    let grantedReason: AttendanceVerificationFallbackReason;

    if (activeException) {
      grantedReason = 'HR_AUTHORIZED_EXCEPTION';
    } else {
      if (
        !ALLOWED_CLIENT_FALLBACK_REASONS.has(
          normalizedReason as AttendanceVerificationFallbackReason,
        )
      ) {
        throw new BadRequestException(
          'Unsupported biometric fallback reason provided',
        );
      }

      if (!(settings?.allowSelfieFallbackOnBiometricUnavailable ?? true)) {
        throw new ForbiddenException(
          'Selfie-only fallback is disabled by organization attendance policy. Contact HR for a biometric exception.',
        );
      }

      if (dto.source === 'PWA') {
        const currentRpId = this.resolveOptionalRpId(req);
        const existingCreds = await this.credentialRepo.find({
          where: {
            organizationId: actor.organizationId,
            userId: actor.userId,
            credentialType: 'WEBAUTHN',
            ...(currentRpId ? { rpId: currentRpId } : {}),
            isRevoked: false,
          },
        });
        if (existingCreds.length > 0) {
          throw new ForbiddenException(
            'A registered passkey already exists for this domain. Complete passkey authentication instead of fallback.',
          );
        }

        const snap = dto.capabilitySnapshot || {};
        if (
          snap.isWebAuthnSupported === true &&
          snap.isPlatformAuthenticatorAvailable === true
        ) {
          throw new ForbiddenException(
            'Passkey registration is mandatory on supported browsers and cannot use selfie-only fallback.',
          );
        }

        const uaHeader: unknown = req?.headers?.['user-agent'];
        const userAgent =
          typeof uaHeader === 'string'
            ? uaHeader
            : Array.isArray(uaHeader) && typeof uaHeader[0] === 'string'
              ? uaHeader[0]
              : undefined;

        if (
          !userAgent ||
          (normalizedReason === 'WEBAUTHN_UNSUPPORTED' &&
            this.isKnownWebAuthnCapableUserAgent(userAgent))
        ) {
          this.logger.warn(
            `Blocked fabricated PWA fallback claim (${normalizedReason}) for user ${actor.userId} UA="${userAgent || 'missing'}"`,
          );
          throw new ForbiddenException(
            'Device unavailability could not be reliably established. Complete passkey setup or request an authorized HR exception.',
          );
        }
      } else if (dto.source === 'ANDROID') {
        const activeNativeCred = await this.credentialRepo.findOne({
          where: {
            organizationId: actor.organizationId,
            userId: actor.userId,
            credentialType: 'ANDROID_KEYSTORE',
            attestationStatus: 'HARDWARE_ATTESTED',
            isRevoked: false,
          },
        });
        if (
          activeNativeCred &&
          (normalizedReason === 'BIOMETRIC_HARDWARE_UNAVAILABLE' ||
            normalizedReason === 'HARDWARE_ATTESTATION_UNAVAILABLE')
        ) {
          throw new ForbiddenException(
            'An active hardware-attested biometric key exists for this device. Authenticate with your biometric prompt.',
          );
        }
      }

      grantedReason = normalizedReason as AttendanceVerificationFallbackReason;
    }

    const now = new Date();
    const challengeRow = this.challengeRepo.create({
      organizationId: actor.organizationId,
      userId: actor.userId,
      sessionFingerprint,
      purpose: 'FALLBACK_AUTHORIZATION',
      action: dto.action,
      challenge: crypto.randomBytes(16).toString('base64url'),
      expiresAt: new Date(now.getTime() + PROOF_TTL_MS),
      consumedAt: now,
    });
    const saved = await this.challengeRepo.save(challengeRow);

    const issued = await this.issueProofToken(
      saved.id,
      'SELFIE_ONLY',
      grantedReason,
      now,
    );

    this.logger.log(
      `Authorized biometric fallback (${grantedReason}) for user ${actor.userId} action=${dto.action} source=${dto.source}`,
    );

    return {
      authorized: true,
      verificationMethod: 'SELFIE_ONLY' as const,
      fallbackProofToken: issued.verificationProofToken,
      fallbackReason: grantedReason,
      expiresAt: issued.expiresAt,
    };
  }

  async consumeFallbackProofToken(
    manager: EntityManager,
    params: {
      token: string;
      userId: string;
      organizationId: string;
      sessionFingerprint?: string;
      expectedAction: 'check-in' | 'check-out';
    },
  ): Promise<{ fallbackReason: AttendanceVerificationFallbackReason }> {
    const proofTokenHash = crypto
      .createHash('sha256')
      .update(params.token)
      .digest('hex');
    const now = new Date();

    const qb = manager
      .createQueryBuilder()
      .update(AttendanceVerificationChallenge)
      .set({ proofConsumedAt: now })
      .where('proof_token_hash = :hash', { hash: proofTokenHash })
      .andWhere('user_id = :userId', { userId: params.userId })
      .andWhere('organization_id = :orgId', { orgId: params.organizationId })
      .andWhere('purpose = :purpose', { purpose: 'FALLBACK_AUTHORIZATION' })
      .andWhere('action = :action', { action: params.expectedAction })
      .andWhere('proof_consumed_at IS NULL')
      .andWhere('proof_expires_at > :now', { now });

    if (params.sessionFingerprint) {
      qb.andWhere('session_fingerprint = :fp', {
        fp: params.sessionFingerprint,
      });
    }

    const result = await qb.returning('*').execute();
    const rawRows = result.raw as RawChallengeRow[] | undefined;
    const rawRow = rawRows?.[0];

    if (!rawRow) {
      throw new ForbiddenException(
        'Fallback authorization proof is invalid, expired, already used, or bound to another session/action.',
      );
    }

    return {
      fallbackReason: (rawRow.credential_id ||
        'BIOMETRIC_HARDWARE_UNAVAILABLE') as AttendanceVerificationFallbackReason,
    };
  }

  async listBiometricExceptions(actor: AuthenticatedAttendanceActor) {
    this.assertAdminOrHrActor(actor);
    return this.exceptionRepo.find({
      where: { organizationId: actor.organizationId },
      order: { createdAt: 'DESC' },
    });
  }

  async createBiometricException(
    actor: AuthenticatedAttendanceActor,
    dto: { userId: string; reason: string; expiresAt?: string },
  ) {
    this.assertAdminOrHrActor(actor);
    const expiresAt = dto.expiresAt
      ? new Date(dto.expiresAt)
      : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await this.exceptionRepo
      .createQueryBuilder()
      .update(AttendanceBiometricException)
      .set({ isActive: false })
      .where('organization_id = :orgId', { orgId: actor.organizationId })
      .andWhere('user_id = :userId', { userId: dto.userId })
      .andWhere('is_active = true')
      .execute();

    const created = this.exceptionRepo.create({
      organizationId: actor.organizationId,
      userId: dto.userId,
      approvedByUserId: actor.userId,
      reason: dto.reason.trim(),
      expiresAt,
      isActive: true,
    });
    return this.exceptionRepo.save(created);
  }

  async revokeBiometricException(
    actor: AuthenticatedAttendanceActor,
    exceptionId: string,
  ) {
    this.assertAdminOrHrActor(actor);
    const row = await this.exceptionRepo.findOne({
      where: { id: exceptionId, organizationId: actor.organizationId },
    });
    if (!row) {
      throw new NotFoundException('Biometric exception not found');
    }
    row.isActive = false;
    await this.exceptionRepo.save(row);
    return { revoked: true, id: row.id };
  }
}
