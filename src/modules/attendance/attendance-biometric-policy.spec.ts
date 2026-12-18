import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AttendanceService } from './attendance.service';

describe('AttendanceService biometric policy enforcement', () => {
  const orgId = '22222222-2222-4222-8222-222222222222';
  const userId = '11111111-1111-4111-8111-111111111111';

  function buildService(overrides?: {
    settings?: Record<string, any>;
    existingLogs?: any[];
    consumeProofImpl?: jest.Mock;
  }) {
    const settings = {
      organizationId: orgId,
      workStartTime: '09:00:00',
      workEndTime: '18:00:00',
      graceMinutes: 15,
      lateThresholdMinutes: 30,
      allowedRadiusMeters: 100,
      enableGpsValidation: false,
      enableWifiValidation: false,
      enableFaceValidation: false,
      enableCheckinValidation: true,
      enableCheckoutValidation: true,
      enableBiometricVerification: false,
      requireBiometricOnCheckin: false,
      requireBiometricOnCheckout: false,
      allowSelfieFallbackOnBiometricUnavailable: true,
      timezone: 'Asia/Kolkata',
      ...(overrides?.settings || {}),
    };

    const savedLogStore: any[] = [];

    const mockManager: any = {
      find: jest.fn().mockResolvedValue(overrides?.existingLogs || []),
      findOne: jest.fn().mockResolvedValue({
        id: 'att-row-1',
        user: { id: userId },
        attendanceDate: '2026-12-17',
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => ({
        insert: jest.fn().mockReturnThis(),
        into: jest.fn().mockReturnThis(),
        values: jest.fn().mockReturnThis(),
        orUpdate: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({}),
      })),
    };

    const dataSource: any = {
      transaction: jest.fn(async (cb: any) => cb(mockManager)),
    };

    const attendanceLogRepo: any = {
      find: jest.fn().mockResolvedValue(overrides?.existingLogs || []),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((data) => ({ id: 'log-1', ...data })),
      save: jest.fn(async (data) => {
        savedLogStore.push(data);
        return data;
      }),
    };

    const attendanceSettingsRepo: any = {
      findOne: jest.fn().mockResolvedValue(settings),
      create: jest.fn((d) => d),
      save: jest.fn(async (d) => d),
    };

    const employeeRepo: any = {
      findOne: jest.fn().mockResolvedValue({ id: 'emp-1', userId, organizationId: orgId }),
    };

    const emptyRepo: any = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };

    const storageService: any = {
      uploadAttendancePhoto: jest.fn().mockResolvedValue('hrms/attendance/photo.jpg'),
      getSignedUrl: jest.fn().mockResolvedValue('https://cdn.test/photo.jpg'),
    };

    const verificationService: any = {
      consumeProofToken:
        overrides?.consumeProofImpl ||
        jest.fn().mockResolvedValue({
          verificationMethod: 'NATIVE_BIOMETRIC',
          verifiedAt: new Date('2026-12-17T04:00:00.000Z'),
          credentialId: 'android-ks-1',
        }),
      consumeFallbackProofToken: jest.fn().mockResolvedValue({
        fallbackReason: 'BIOMETRIC_HARDWARE_UNAVAILABLE',
      }),
      getActiveBiometricException: jest.fn().mockResolvedValue(null),
    };

    const attendanceCalculation: any = {
      resolveEffectivePunches: jest.fn(() => ({
        effectiveIn: new Date('2026-12-17T04:00:00.000Z'),
        effectiveOut: null,
        hasClockOut: false,
      })),
      calculateWorkingMinutes: jest.fn(() => 0),
      determineAttendanceStatus: jest.fn(() => ({
        status: 'present',
        completionStatus: null,
        punctualityStatus: 'on-time',
      })),
    };

    const messageGateway = { emitAttendanceChanged: jest.fn() };
    const service = new AttendanceService(
      dataSource,
      attendanceLogRepo,
      emptyRepo,
      emptyRepo,
      emptyRepo,
      attendanceSettingsRepo,
      emptyRepo,
      emptyRepo,
      employeeRepo,
      {} as any,
      storageService,
      emptyRepo,
      emptyRepo,
      emptyRepo,
      emptyRepo,
      emptyRepo,
      emptyRepo,
      emptyRepo,
      {} as any,
      attendanceCalculation,
      { getOrganizationTimezone: jest.fn().mockResolvedValue('Asia/Kolkata') } as any,
      verificationService,
      messageGateway as any,
    );

    return { service, savedLogStore, verificationService, messageGateway };
  }

  const baseDto: any = {
    organizationId: orgId,
    userId,
    source: 'mobile',
    timestamp: '2026-12-17T04:00:00.000Z',
  };

  it('allows punch with NOT_REQUIRED when biometric verification is disabled by admin', async () => {
    const { service, savedLogStore, messageGateway } = buildService({
      settings: { enableBiometricVerification: false },
    });

    const res = await service.logAttendance(baseDto);
    expect(res.status).toBe('success');
    expect(savedLogStore[0].verificationMethod).toBe('NOT_REQUIRED');
    expect(savedLogStore[0].verificationStatus).toBe('NOT_REQUIRED');
    expect(savedLogStore[0].verificationFallbackReason).toBe('POLICY_DISABLED');
    expect(messageGateway.emitAttendanceChanged).toHaveBeenCalledTimes(1);
    expect(messageGateway.emitAttendanceChanged).toHaveBeenCalledWith(orgId, userId, false);
  });

  it('notifies live break viewers after a successful break write', async () => {
    const { service, savedLogStore, messageGateway } = buildService({
      existingLogs: [{ type: 'check-in', timestamp: new Date(baseDto.timestamp) }],
    });
    const result = await service.toggleBreakStatus(baseDto);
    expect(result.action).toBe('break-start');
    expect(savedLogStore[0].type).toBe('break-start');
    expect(messageGateway.emitAttendanceChanged).toHaveBeenCalledTimes(1);
    expect(messageGateway.emitAttendanceChanged).toHaveBeenCalledWith(orgId, userId);
  });

  it('rejects punch when biometric verification is required and neither proof nor valid fallback is provided', async () => {
    const { service } = buildService({
      settings: {
        enableBiometricVerification: true,
        requireBiometricOnCheckin: true,
      },
    });

    await expect(service.logAttendance(baseDto)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('rejects disallowed fallback reasons like AUTH_FAILED, AUTH_CANCELLED, or WEBAUTHN_CREDENTIAL_NOT_REGISTERED even when fallback is enabled', async () => {
    const { service } = buildService({
      settings: {
        enableBiometricVerification: true,
        requireBiometricOnCheckin: true,
        allowSelfieFallbackOnBiometricUnavailable: true,
      },
    });

    await expect(
      service.logAttendance(
        { ...baseDto, verificationFallbackReason: 'AUTH_FAILED' },
        { originalname: 'selfie.jpg' } as any,
      ),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.logAttendance(
        { ...baseDto, verificationFallbackReason: 'WEBAUTHN_CREDENTIAL_NOT_REGISTERED' },
        { originalname: 'selfie.jpg' } as any,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects direct raw verificationFallbackReason claims without a server-issued fallbackProofToken or HR exception', async () => {
    const { service } = buildService({
      settings: {
        enableBiometricVerification: true,
        requireBiometricOnCheckin: true,
        allowSelfieFallbackOnBiometricUnavailable: true,
      },
    });

    await expect(
      service.logAttendance(
        { ...baseDto, verificationFallbackReason: 'WEBAUTHN_UNSUPPORTED' },
        { originalname: 'selfie.jpg' } as any,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('consumes server-issued fallbackProofToken and records FALLBACK_SELFIE with audited reason', async () => {
    const { service, savedLogStore, verificationService } = buildService({
      settings: {
        enableBiometricVerification: true,
        requireBiometricOnCheckin: true,
        allowSelfieFallbackOnBiometricUnavailable: true,
      },
    });

    const res = await service.logAttendance(
      { ...baseDto, fallbackProofToken: 'server-fallback-token' },
      { originalname: 'selfie.jpg' } as any,
      { sessionFingerprint: 'fp-1' },
    );
    expect(res.status).toBe('success');
    expect(verificationService.consumeFallbackProofToken).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        token: 'server-fallback-token',
        expectedAction: 'check-in',
        sessionFingerprint: 'fp-1',
      }),
    );
    expect(savedLogStore[0].verificationMethod).toBe('SELFIE_ONLY');
    expect(savedLogStore[0].verificationStatus).toBe('FALLBACK_SELFIE');
    expect(savedLogStore[0].verificationFallbackReason).toBe(
      'BIOMETRIC_HARDWARE_UNAVAILABLE',
    );
  });

  it('requires selfie photo when using a server-issued fallbackProofToken and honors active HR exceptions', async () => {
    const { service: noPhotoService } = buildService({
      settings: {
        enableBiometricVerification: true,
        requireBiometricOnCheckin: true,
        allowSelfieFallbackOnBiometricUnavailable: true,
      },
    });

    await expect(
      noPhotoService.logAttendance({
        ...baseDto,
        fallbackProofToken: 'server-fallback-token',
      }),
    ).rejects.toThrow(BadRequestException);

    const { service: hrExemptService, savedLogStore, verificationService } =
      buildService({
        settings: {
          enableBiometricVerification: true,
          requireBiometricOnCheckin: true,
          allowSelfieFallbackOnBiometricUnavailable: false,
        },
      });
    verificationService.getActiveBiometricException.mockResolvedValue({
      id: 'exc-uuid-1',
      reason: 'Approved HR exception',
    });

    const exemptRes = await hrExemptService.logAttendance(
      baseDto,
      { originalname: 'selfie.jpg' } as any,
    );
    expect(exemptRes.status).toBe('success');
    expect(savedLogStore[0].verificationStatus).toBe('FALLBACK_SELFIE');
    expect(savedLogStore[0].verificationFallbackReason).toBe(
      'HR_AUTHORIZED_EXCEPTION',
    );
    expect(savedLogStore[0].credentialReference).toBe('exc-uuid-1');
  });

  it('consumes verification proof token and records VERIFIED status when biometric proof is valid', async () => {
    const { service, savedLogStore, verificationService } = buildService({
      settings: {
        enableBiometricVerification: true,
        requireBiometricOnCheckin: true,
      },
    });

    const res = await service.logAttendance(
      { ...baseDto, verificationProofToken: 'valid-proof-token' },
      { originalname: 'selfie.jpg' } as any,
      { sessionFingerprint: 'fp-1' },
    );

    expect(res.status).toBe('success');
    expect(verificationService.consumeProofToken).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        token: 'valid-proof-token',
        expectedAction: 'check-in',
        sessionFingerprint: 'fp-1',
      }),
    );
    expect(savedLogStore[0].verificationMethod).toBe('NATIVE_BIOMETRIC');
    expect(savedLogStore[0].verificationStatus).toBe('VERIFIED');
    expect(savedLogStore[0].credentialReference).toBe('android-ks-1');
  });

  it('honors existing policy exception when check-in validation is disabled', async () => {
    const { service, savedLogStore } = buildService({
      settings: {
        enableBiometricVerification: true,
        requireBiometricOnCheckin: true,
        enableCheckinValidation: false,
      },
    });

    const res = await service.logAttendance(baseDto);
    expect(res.status).toBe('success');
    expect(savedLogStore[0].verificationMethod).toBe('NOT_REQUIRED');
    expect(savedLogStore[0].verificationStatus).toBe('NOT_REQUIRED');
    expect(savedLogStore[0].verificationFallbackReason).toBe('POLICY_EXCEPTION');
  });

  it('enforces verification on employee self-service bypass while keeping admin bypass working', async () => {
    const { service, savedLogStore, verificationService } = buildService({
      settings: {
        enableBiometricVerification: true,
        requireBiometricOnCheckin: true,
      },
    });

    await expect(
      service.logAttendanceBypass(
        { ...baseDto, type: 'check-in' },
        { originalname: 'selfie.jpg' } as any,
        userId,
        { sessionFingerprint: 'fp-1', enforceBiometricVerification: true },
      ),
    ).rejects.toThrow(ForbiddenException);

    const verifiedRes = await service.logAttendanceBypass(
      {
        ...baseDto,
        type: 'check-in',
        verificationProofToken: 'bypass-webauthn-proof',
      },
      { originalname: 'selfie.jpg' } as any,
      userId,
      { sessionFingerprint: 'fp-1', enforceBiometricVerification: true },
    );
    expect(verifiedRes.status).toBe('success');
    expect(verificationService.consumeProofToken).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        token: 'bypass-webauthn-proof',
        expectedAction: 'check-in',
        sessionFingerprint: 'fp-1',
      }),
    );
    expect(savedLogStore[0].verificationMethod).toBe('NATIVE_BIOMETRIC');
    expect(savedLogStore[0].verificationStatus).toBe('VERIFIED');

    const adminRes = await service.logAttendanceBypass(
      { ...baseDto, type: 'check-out' },
      { originalname: 'selfie.jpg' } as any,
      'admin-user-1',
      { enforceBiometricVerification: false },
    );
    expect(adminRes.status).toBe('success');
    expect(savedLogStore[1].verificationMethod).toBe('NOT_REQUIRED');
    expect(savedLogStore[1].verificationFallbackReason).toBe('ADMIN_BYPASS');
  });
});
