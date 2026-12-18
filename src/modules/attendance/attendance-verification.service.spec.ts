import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { AttendanceVerificationService } from './attendance-verification.service';
import { verifyAndroidKeyAttestation } from './android-key-attestation.util';

describe('AttendanceVerificationService', () => {
  let service: AttendanceVerificationService;
  let credentialRepo: any;
  let challengeRepo: any;
  let settingsRepo: any;
  let userRepo: any;
  let exceptionRepo: any;
  let enrollmentRepo: any;

  const actor = {
    userId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
    email: 'employee@avinya.test',
    firstName: 'Test',
    lastName: 'Employee',
  };

  function createMockQueryBuilder(rawRow: any = null, affected = 1) {
    const qb: any = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({
        affected,
        raw: rawRow ? [rawRow] : [],
      }),
    };
    return qb;
  }

  beforeEach(() => {
    credentialRepo = {
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v) => ({ id: 'cred-uuid-1', ...v })),
      save: jest.fn(async (v) => ({ id: 'cred-uuid-1', createdAt: new Date(), ...v })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => createMockQueryBuilder(null, 0)),
    };
    challengeRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v) => ({ id: 'chal-uuid-1', ...v })),
      save: jest.fn(async (v) => ({ id: 'chal-uuid-1', ...v })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => createMockQueryBuilder(null, 0)),
    };
    settingsRepo = {
      findOne: jest.fn().mockResolvedValue(null),
    };
    userRepo = {
      findOne: jest.fn().mockResolvedValue(null),
    };
    exceptionRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v) => ({ id: 'exc-uuid-1', ...v })),
      save: jest.fn(async (v) => ({ id: 'exc-uuid-1', ...v })),
      createQueryBuilder: jest.fn(() => createMockQueryBuilder(null, 0)),
    };

    enrollmentRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => ({ id: 'enrollment-1', createdAt: new Date(), ...value })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    service = new AttendanceVerificationService(
      credentialRepo,
      challengeRepo,
      settingsRepo,
      userRepo,
      exceptionRepo,
      enrollmentRepo,
    );
  });

  it('rejects non-P-256, malformed, and unattested software-generated public keys during native registration', async () => {
    const { publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const rsaSpki = publicKey
      .export({ format: 'der', type: 'spki' })
      .toString('base64');

    await expect(
      service.registerNativeBiometricKey(actor, 'fp-1', {
        credentialId: 'android-ks-1',
        publicKeySpkiBase64: rsaSpki,
        challengeId: 'chal-att-1',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.registerNativeBiometricKey(actor, 'fp-1', {
        credentialId: 'android-ks-1',
        publicKeySpkiBase64: 'not-valid-base64',
        challengeId: 'chal-att-1',
      }),
    ).rejects.toThrow(BadRequestException);

    // Arbitrary software-generated P-256 key without hardware attestation chain is rejected
    const { publicKey: ecPub } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const ecSpki = ecPub
      .export({ format: 'der', type: 'spki' })
      .toString('base64');

    challengeRepo.createQueryBuilder.mockReturnValue(
      createMockQueryBuilder({
        id: 'chal-att-1',
        organization_id: actor.organizationId,
        user_id: actor.userId,
        session_fingerprint: 'fp-1',
        purpose: 'NATIVE_KEY_ATTESTATION',
        action: 'register',
        challenge: 'att-challenge-xyz',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        consumed_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      }),
    );

    await expect(
      service.registerNativeBiometricKey(actor, 'fp-1', {
        credentialId: 'android-ks-software',
        publicKeySpkiBase64: ecSpki,
        challengeId: 'chal-att-1',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects missing or unverified attestation chains in verifyAndroidKeyAttestation', async () => {
    const { publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const spki = publicKey
      .export({ format: 'der', type: 'spki' })
      .toString('base64');

    const missingChain = await verifyAndroidKeyAttestation({
      expectedChallenge: 'chal-1',
      publicKeySpkiBase64: spki,
      attestationCertificateChainBase64: [],
    });
    expect(missingChain.verified).toBe(false);
    expect(missingChain.attestationStatus).toBe('UNVERIFIED');
  });

  it('verifies real signature for hardware-attested native credential and blocks unverified credentials', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const spkiBase64 = publicKey
      .export({ format: 'der', type: 'spki' })
      .toString('base64');

    const sessionFp = 'session-fp-1';
    // Unverified credential cannot even request a challenge or verify
    credentialRepo.findOne.mockResolvedValue({
      id: 'cred-uuid-unverified',
      organizationId: actor.organizationId,
      userId: actor.userId,
      credentialType: 'ANDROID_KEYSTORE',
      credentialId: 'android-ks-unverified',
      publicKey: spkiBase64,
      attestationStatus: 'UNVERIFIED',
      isRevoked: false,
    });
    await expect(
      service.createNativeBiometricChallenge(actor, sessionFp, {
        action: 'check-in',
        credentialId: 'android-ks-unverified',
      }),
    ).rejects.toThrow(ForbiddenException);

    // Hardware-attested credential succeeds end-to-end
    credentialRepo.findOne.mockResolvedValue({
      id: 'cred-uuid-1',
      organizationId: actor.organizationId,
      userId: actor.userId,
      credentialType: 'ANDROID_KEYSTORE',
      credentialId: 'android-ks-p256',
      publicKey: spkiBase64,
      attestationStatus: 'HARDWARE_ATTESTED',
      securityLevel: 'TEE',
      isRevoked: false,
    });

    const challengeRes = await service.createNativeBiometricChallenge(
      actor,
      sessionFp,
      { action: 'check-in', credentialId: 'android-ks-p256' },
    );
    expect(challengeRes.challenge).toBeTruthy();

    // Sign challenge using privateKey (mirrors Android Keystore SHA256withECDSA)
    const signatureBase64 = crypto
      .sign('sha256', Buffer.from(challengeRes.challenge, 'utf8'), privateKey)
      .toString('base64');

    challengeRepo.createQueryBuilder.mockReturnValue(
      createMockQueryBuilder({
        id: challengeRes.challengeId,
        organization_id: actor.organizationId,
        user_id: actor.userId,
        session_fingerprint: sessionFp,
        purpose: 'NATIVE_BIOMETRIC_ATTENDANCE',
        action: 'check-in',
        challenge: challengeRes.challenge,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        consumed_at: new Date().toISOString(),
        credential_id: 'android-ks-p256',
        created_at: new Date().toISOString(),
      }),
    );

    const verifyRes = await service.verifyNativeBiometricChallenge(
      actor,
      sessionFp,
      {
        challengeId: challengeRes.challengeId,
        credentialId: 'android-ks-p256',
        signatureBase64,
      },
    );

    expect(verifyRes.verified).toBe(true);
    expect(verifyRes.verificationMethod).toBe('NATIVE_BIOMETRIC');
    expect(verifyRes.verificationProofToken).toBeTruthy();
  });

  it('rejects tampered ECDSA signature on native verification', async () => {
    const { publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const { privateKey: wrongPrivateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const spkiBase64 = publicKey
      .export({ format: 'der', type: 'spki' })
      .toString('base64');

    const challenge = 'random-challenge-abc';
    const wrongSig = crypto
      .sign('sha256', Buffer.from(challenge, 'utf8'), wrongPrivateKey)
      .toString('base64');

    credentialRepo.findOne.mockResolvedValue({
      id: 'cred-uuid-1',
      organizationId: actor.organizationId,
      userId: actor.userId,
      credentialType: 'ANDROID_KEYSTORE',
      credentialId: 'android-ks-p256',
      publicKey: spkiBase64,
      attestationStatus: 'HARDWARE_ATTESTED',
      isRevoked: false,
    });

    challengeRepo.createQueryBuilder.mockReturnValue(
      createMockQueryBuilder({
        id: 'chal-1',
        organization_id: actor.organizationId,
        user_id: actor.userId,
        session_fingerprint: 'fp-1',
        purpose: 'NATIVE_BIOMETRIC_ATTENDANCE',
        action: 'check-in',
        challenge,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        consumed_at: new Date().toISOString(),
        credential_id: 'android-ks-p256',
        created_at: new Date().toISOString(),
      }),
    );

    await expect(
      service.verifyNativeBiometricChallenge(actor, 'fp-1', {
        challengeId: 'chal-1',
        credentialId: 'android-ks-p256',
        signatureBase64: wrongSig,
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('blocks expired, replayed, and cross-session challenges', async () => {
    // Expired
    challengeRepo.createQueryBuilder.mockReturnValue(
      createMockQueryBuilder(null, 0),
    );
    challengeRepo.findOne.mockResolvedValue({
      id: 'chal-exp',
      userId: actor.userId,
      organizationId: actor.organizationId,
      sessionFingerprint: 'fp-1',
      consumedAt: null,
      expiresAt: new Date(Date.now() - 10_000),
    });

    await expect(
      service.verifyNativeBiometricChallenge(actor, 'fp-1', {
        challengeId: 'chal-exp',
        credentialId: 'c1',
        signatureBase64: 'AA==',
      }),
    ).rejects.toThrow(BadRequestException);

    // Already consumed (replay)
    challengeRepo.findOne.mockResolvedValue({
      id: 'chal-used',
      userId: actor.userId,
      organizationId: actor.organizationId,
      sessionFingerprint: 'fp-1',
      consumedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(
      service.verifyNativeBiometricChallenge(actor, 'fp-1', {
        challengeId: 'chal-used',
        credentialId: 'c1',
        signatureBase64: 'AA==',
      }),
    ).rejects.toThrow(BadRequestException);

    // Session mismatch
    challengeRepo.findOne.mockResolvedValue({
      id: 'chal-sess',
      userId: actor.userId,
      organizationId: actor.organizationId,
      sessionFingerprint: 'fp-other-session',
      consumedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(
      service.verifyNativeBiometricChallenge(actor, 'fp-1', {
        challengeId: 'chal-sess',
        credentialId: 'c1',
        signatureBase64: 'AA==',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('prevents Punch In proof from being reused for Punch Out or replayed', async () => {
    const rawToken = 'proof-token-secret';
    const hash = crypto.createHash('sha256').update(rawToken).digest('hex');

    const mockManager: any = {
      createQueryBuilder: jest.fn(() => createMockQueryBuilder(null, 0)),
      findOne: jest.fn().mockResolvedValue({
        proofTokenHash: hash,
        userId: actor.userId,
        organizationId: actor.organizationId,
        sessionFingerprint: 'fp-1',
        action: 'check-in',
        proofConsumedAt: null,
        proofExpiresAt: new Date(Date.now() + 60_000),
      }),
    };

    await expect(
      service.consumeProofToken(mockManager, {
        token: rawToken,
        userId: actor.userId,
        organizationId: actor.organizationId,
        sessionFingerprint: 'fp-1',
        expectedAction: 'check-out',
      }),
    ).rejects.toThrow(BadRequestException);

    // Already consumed
    mockManager.findOne.mockResolvedValue({
      proofTokenHash: hash,
      userId: actor.userId,
      organizationId: actor.organizationId,
      sessionFingerprint: 'fp-1',
      action: 'check-in',
      proofConsumedAt: new Date(),
      proofExpiresAt: new Date(Date.now() + 60_000),
    });

    await expect(
      service.consumeProofToken(mockManager, {
        token: rawToken,
        userId: actor.userId,
        organizationId: actor.organizationId,
        sessionFingerprint: 'fp-1',
        expectedAction: 'check-in',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('requires a real bearer or cookie session for controlled enrollment', () => {
    expect(() => service.extractSessionFingerprint({ headers: {} } as any)).toThrow(UnauthorizedException);
    const android = service.extractSessionFingerprint({ headers: { authorization: 'Bearer android-session' } } as any);
    const iphone = service.extractSessionFingerprint({ headers: { authorization: 'Bearer iphone-session' } } as any);
    expect(android).not.toEqual(iphone);
    expect(service.extractSessionFingerprint({ headers: {}, cookies: { token: 'android-session' } } as any)).toEqual(android);
  });

  it('enforces HTTPS and allowed origin validation for WebAuthn', () => {
    expect(
      service.resolveWebAuthnRpAndOrigin({
        headers: { origin: 'https://avinyahrms.duckdns.org' },
      } as any),
    ).toEqual({
      origin: 'https://avinyahrms.duckdns.org',
      rpID: 'avinyahrms.duckdns.org',
      rpName: 'Avinya HRMS',
    });

    expect(() =>
      service.resolveWebAuthnRpAndOrigin({
        headers: { origin: 'http://avinyahrms.duckdns.org' },
      } as any),
    ).toThrow(ForbiddenException);

    expect(() =>
      service.resolveWebAuthnRpAndOrigin({
        headers: { origin: 'https://attacker.example.com' },
      } as any),
    ).toThrow(ForbiddenException);

    // Never allow vercel.app to be used as RP ID even if WEBAUTHN_RP_ID=vercel.app is configured
    const prevRpId = process.env.WEBAUTHN_RP_ID;
    process.env.WEBAUTHN_RP_ID = 'vercel.app';
    try {
      expect(
        service.resolveWebAuthnRpAndOrigin({
          headers: { origin: 'https://avinya-hrms.vercel.app' },
        } as any),
      ).toEqual({
        origin: 'https://avinya-hrms.vercel.app',
        rpID: 'avinya-hrms.vercel.app',
        rpName: 'Avinya HRMS',
      });
    } finally {
      if (prevRpId === undefined) delete process.env.WEBAUTHN_RP_ID;
      else process.env.WEBAUTHN_RP_ID = prevRpId;
    }
  });

  it('generates platform-only registration options with required residentKey and client-device hints for authentication', async () => {
    enrollmentRepo.findOne.mockResolvedValue({
      id: 'enrollment-1', status: 'APPROVED', rpId: 'avinya-hrms.vercel.app', sessionFingerprint: 'fp-1',
      expiresAt: new Date(Date.now() + 60000),
    });
    const regOpts = await service.generateWebAuthnRegistrationOptions(
      actor,
      'fp-1',
      { headers: { origin: 'https://avinya-hrms.vercel.app' } } as any,
      'enrollment-1',
    );

    expect(regOpts.options.rp.id).toBe('avinya-hrms.vercel.app');
    expect(regOpts.options.authenticatorSelection).toEqual(
      expect.objectContaining({
        authenticatorAttachment: 'platform',
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'required',
      }),
    );
    expect(regOpts.options.hints).toContain('client-device');

    // Strips hybrid transport and includes client-device hint on authentication options
    credentialRepo.find.mockResolvedValue([
      {
        id: 'cred-1',
        organizationId: actor.organizationId,
        userId: actor.userId,
        credentialType: 'WEBAUTHN',
        credentialId: 'c3RyaXAtdHJhbnNwb3J0',
        rpId: 'avinya-hrms.vercel.app',
        transports: ['internal', 'hybrid'],
        isRevoked: false,
      },
      {
        id: 'cred-cross-device-only',
        organizationId: actor.organizationId,
        userId: actor.userId,
        credentialType: 'WEBAUTHN',
        credentialId: 'Y3Jvc3MtZGV2aWNlLW9ubHk',
        rpId: 'avinya-hrms.vercel.app',
        transports: ['hybrid'],
        isRevoked: false,
      },
    ]);

    const authOpts = await service.generateWebAuthnAuthenticationOptions(
      actor,
      'fp-1',
      { action: 'check-in' },
      { headers: { origin: 'https://avinya-hrms.vercel.app' } } as any,
    );

    expect(authOpts.hasRegisteredCredential).toBe(true);
    expect(authOpts.options?.rpId).toBe('avinya-hrms.vercel.app');
    expect(authOpts.options?.hints).toEqual(['client-device']);
    expect(authOpts.options?.allowCredentials).toEqual([
      {
        id: 'c3RyaXAtdHJhbnNwb3J0',
        type: 'public-key',
        transports: ['internal'],
      },
    ]);
  });

  it('requires valid password for recovery and preserves existing WebAuthn credentials', async () => {
    const passwordHash = await bcrypt.hash('CorrectPass123!', 10);
    userRepo.findOne.mockResolvedValue({
      id: actor.userId,
      password: passwordHash,
      isActive: true,
    });

    await expect(
      service.recoverWebAuthnCredentials(
        actor,
        'fp-1',
        { currentPassword: 'WrongPassword!' },
        { headers: { origin: 'https://avinyahrms.duckdns.org' } } as any,
      ),
    ).rejects.toThrow(ForbiddenException);

    credentialRepo.createQueryBuilder.mockClear();

    const res = await service.recoverWebAuthnCredentials(
      actor,
      'fp-1',
      { currentPassword: 'CorrectPass123!' },
      { headers: { origin: 'https://avinyahrms.duckdns.org' } } as any,
    );

    expect(res.request.status).toBe('PENDING');
    expect(res.revokedCount).toBe(0);
    expect(credentialRepo.createQueryBuilder).not.toHaveBeenCalled();
    expect(challengeRepo.save).not.toHaveBeenCalled();
    expect(res.request.id).toBeTruthy();
  });

  it('blocks direct or unapproved registration and enforces the two-passkey limit', async () => {
    const req = { headers: { origin: 'https://avinya-hrms.vercel.app' } } as any;
    await expect(service.generateWebAuthnRegistrationOptions(actor, 'fp-1', req)).rejects.toThrow(ForbiddenException);
    enrollmentRepo.findOne.mockResolvedValue({ id: 'req-1', status: 'PENDING', sessionFingerprint: 'fp-1', rpId: 'avinya-hrms.vercel.app', expiresAt: new Date(Date.now() + 60000) });
    await expect(service.generateWebAuthnRegistrationOptions(actor, 'fp-1', req, 'req-1')).rejects.toThrow(ForbiddenException);
    enrollmentRepo.findOne.mockResolvedValue({ id: 'req-1', status: 'APPROVED', sessionFingerprint: 'other-session', rpId: 'avinya-hrms.vercel.app', expiresAt: new Date(Date.now() + 60000) });
    await expect(service.generateWebAuthnRegistrationOptions(actor, 'fp-1', req, 'req-1')).rejects.toThrow(ForbiddenException);
    enrollmentRepo.findOne.mockResolvedValue({ id: 'req-1', status: 'APPROVED', sessionFingerprint: 'fp-1', rpId: 'avinya-hrms.vercel.app', expiresAt: new Date(Date.now() + 60000) });
    credentialRepo.count.mockResolvedValue(2);
    await expect(service.generateWebAuthnRegistrationOptions(actor, 'fp-1', req, 'req-1')).rejects.toThrow(ForbiddenException);
    expect(challengeRepo.save).not.toHaveBeenCalled();
  });

  it('denies employee credential revocation and admin approval without an admin role', async () => {
    await expect(service.revokeWebAuthnCredential(actor, 'cred-uuid-1')).rejects.toThrow(ForbiddenException);
    await expect(service.reviewPasskeyEnrollmentRequest(actor, 'req-1', true)).rejects.toThrow(ForbiddenException);
    expect(credentialRepo.save).not.toHaveBeenCalled();
    expect(enrollmentRepo.update).not.toHaveBeenCalled();
  });

  it('permits only authorized tenant admins to approve a pending request, not their own', async () => {
    const admin = { ...actor, userId: '33333333-3333-4333-8333-333333333333', roles: [{ roleName: 'ADMIN' }] } as any;
    const pending = { id: 'req-1', userId: actor.userId, organizationId: actor.organizationId, status: 'PENDING', expiresAt: new Date(Date.now() + 60000) };
    enrollmentRepo.findOne.mockResolvedValue(pending);
    userRepo.findOne.mockResolvedValue({ id: actor.userId, isActive: true });
    expect(await service.reviewPasskeyEnrollmentRequest(admin, 'req-1', true)).toEqual({ approved: true, id: 'req-1' });
    expect(enrollmentRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: actor.organizationId, status: 'PENDING' }) }));
    expect(enrollmentRepo.update).toHaveBeenCalledWith(expect.objectContaining({ organizationId: actor.organizationId, status: 'PENDING' }), expect.objectContaining({ status: 'APPROVED', approvedBy: admin.userId }));
    await expect(service.reviewPasskeyEnrollmentRequest({ ...actor, roles: [{ roleName: 'ADMIN' }] } as any, 'req-1', true)).rejects.toThrow(ForbiddenException);
    enrollmentRepo.update.mockResolvedValue({ affected: 0 });
    await expect(service.reviewPasskeyEnrollmentRequest(admin, 'req-1', true)).rejects.toThrow(BadRequestException);
  });

  it('issues a dedicated approval challenge only when a usable existing credential is available', async () => {
    const req = { headers: { origin: 'https://avinya-hrms.vercel.app' } } as any;
    enrollmentRepo.findOne.mockResolvedValue({ id: 'req-1', status: 'PENDING', rpId: 'avinya-hrms.vercel.app', expiresAt: new Date(Date.now() + 60000) });
    await expect(service.generatePasskeyApprovalOptions(actor, 'old-phone', 'req-1', req)).rejects.toThrow(ForbiddenException);
    credentialRepo.find.mockResolvedValue([{ credentialId: 'YWJj', credentialType: 'WEBAUTHN', isRevoked: false, transports: ['internal'] }]);
    const result = await service.generatePasskeyApprovalOptions(actor, 'old-phone', 'req-1', req);
    expect(result.options.userVerification).toBe('required');
    expect(result.options.allowCredentials).toEqual([expect.objectContaining({ id: 'YWJj' })]);
    expect(challengeRepo.save).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'WEBAUTHN_ENROLLMENT_APPROVAL', action: 'register', enrollmentRequestId: 'req-1', sessionFingerprint: 'old-phone' }));
  });

  it('does not accept an approval challenge for a different enrollment request', async () => {
    const req = { headers: { origin: 'https://avinya-hrms.vercel.app' } } as any;
    const challenge = createMockQueryBuilder({
      id: 'approval-1', organization_id: actor.organizationId, user_id: actor.userId, session_fingerprint: 'old-phone',
      purpose: 'WEBAUTHN_ENROLLMENT_APPROVAL', action: 'register', challenge: 'challenge', enrollment_request_id: 'req-1',
      expires_at: new Date(Date.now() + 60000).toISOString(), consumed_at: new Date().toISOString(), created_at: new Date().toISOString(),
    });
    challengeRepo.createQueryBuilder.mockReturnValue(challenge);
    await expect(service.verifyPasskeyEnrollmentApproval(actor, 'old-phone', 'req-2', { challengeId: 'approval-1', response: { id: 'YWJj' } as any }, req)).rejects.toThrow(ForbiddenException);
    expect(enrollmentRepo.update).not.toHaveBeenCalled();
  });

  it('revokes a single tenant-scoped credential without changing other credentials', async () => {
    const admin = { ...actor, roles: [{ roleName: 'HR' }] } as any;
    credentialRepo.findOne.mockResolvedValue({ id: 'cred-1', userId: actor.userId, organizationId: actor.organizationId, isRevoked: false, credentialType: 'WEBAUTHN' });
    expect(await service.revokeWebAuthnCredential(admin, 'cred-1')).toEqual({ revoked: true, id: 'cred-1' });
    expect(credentialRepo.findOne).toHaveBeenCalledWith({ where: { id: 'cred-1', organizationId: actor.organizationId, credentialType: 'WEBAUTHN' } });
    expect(credentialRepo.save).toHaveBeenCalledTimes(1);
    expect(credentialRepo.save).toHaveBeenCalledWith(expect.objectContaining({ id: 'cred-1', isRevoked: true }));
  });

  it('scopes WebAuthn credentials by RP domain and surfaces synced passkey state', async () => {
    credentialRepo.find.mockResolvedValue([
      {
        id: 'cred-other-domain',
        credentialType: 'WEBAUTHN',
        credentialId: 'webauthn-1',
        deviceLabel: 'Chrome on Android',
        deviceType: 'multiDevice',
        backedUp: true,
        rpId: 'other-domain.example.com',
        createdAt: new Date(),
        lastUsedAt: null,
      },
    ]);

    const status = await service.getVerificationStatus(actor, {
      headers: { origin: 'https://avinyahrms.duckdns.org' },
    } as any);

    expect(status.webauthn.currentRpId).toBe('avinyahrms.duckdns.org');
    expect(status.webauthn.hasActiveCredential).toBe(false);
    expect(status.webauthn.credentials[0].isSyncedPasskey).toBe(true);
    expect(status.webauthn.credentials[0].isUsableOnCurrentRpId).toBe(false);
  });

  it('blocks fabricated PWA fallback claims and issues fallback proof token only when genuinely permitted or HR-exempt', async () => {
    settingsRepo.findOne.mockResolvedValue({
      enableBiometricVerification: true,
      requireBiometricOnCheckin: true,
      allowSelfieFallbackOnBiometricUnavailable: true,
    });

    // Chrome Android User-Agent cannot claim WEBAUTHN_UNSUPPORTED
    await expect(
      service.authorizeFallback(
        actor,
        'fp-1',
        {
          action: 'check-in',
          source: 'PWA',
          reason: 'WEBAUTHN_UNSUPPORTED',
          capabilitySnapshot: {
            isWebAuthnSupported: false,
            isPlatformAuthenticatorAvailable: false,
          },
        },
        {
          headers: {
            origin: 'https://avinyahrms.duckdns.org',
            'user-agent':
              'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
          },
        } as any,
      ),
    ).rejects.toThrow(ForbiddenException);

    // Genuinely old/unsupported User-Agent gets a single-use server-issued fallbackProofToken
    const genuineRes = await service.authorizeFallback(
      actor,
      'fp-1',
      {
        action: 'check-in',
        source: 'PWA',
        reason: 'WEBAUTHN_UNSUPPORTED',
        capabilitySnapshot: {
          isWebAuthnSupported: false,
          isPlatformAuthenticatorAvailable: false,
        },
      },
      {
        headers: {
          origin: 'https://avinyahrms.duckdns.org',
          'user-agent': 'LegacyEmbeddedWebView/1.0',
        },
      } as any,
    );
    expect(genuineRes.authorized).toBe(true);
    expect(genuineRes.fallbackProofToken).toBeTruthy();

    // Active HR exception overrides capable browser restriction cleanly
    exceptionRepo.findOne.mockResolvedValue({
      id: 'exc-1',
      organizationId: actor.organizationId,
      userId: actor.userId,
      reason: 'Approved hardware replacement',
      expiresAt: new Date(Date.now() + 86_400_000),
      isActive: true,
    });
    const hrRes = await service.authorizeFallback(
      actor,
      'fp-1',
      {
        action: 'check-in',
        source: 'PWA',
        reason: 'HR_AUTHORIZED_EXCEPTION',
      },
      {
        headers: {
          origin: 'https://avinyahrms.duckdns.org',
          'user-agent': 'Chrome/126.0.0.0',
        },
      } as any,
    );
    expect(hrRes.authorized).toBe(true);
    expect(hrRes.fallbackReason).toBe('HR_AUTHORIZED_EXCEPTION');
  });
});
