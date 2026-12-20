import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { MailService } from 'src/modules/mail/mail.service';
import { Organization } from '../entities/organization.entity';
import { UserRole } from '../entities/user-role.entity';
import { User } from '../entities/user.entity';
import { AuthService } from './auth.service';

describe('AuthService OTP flows', () => {
  const email = 'admin@example.test';
  const users = {
    createQueryBuilder: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
  };
  const organizations = { createQueryBuilder: jest.fn() };
  const userRoles = { existsBy: jest.fn() };
  const mail = {
    sendPasswordResetOtp: jest.fn(),
    sendSuperadminLoginOtp: jest.fn(),
  };

  let auth: AuthService;
  let user: User;
  let originalSuperadminEmail: string | undefined;

  beforeEach(async () => {
    jest.resetAllMocks();
    originalSuperadminEmail = process.env.SUPERADMIN_EMAIL;
    process.env.SUPERADMIN_EMAIL = email;
    user = Object.assign(new User(), {
      id: 'user-1',
      email,
      userName: 'admin',
    });
    users.createQueryBuilder.mockReturnValue({
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(user),
      getRawAndEntities: jest
        .fn()
        .mockResolvedValue({ raw: [], entities: [user] }),
    });

    const module = await Test.createTestingModule({ providers: [AuthService] })
      .useMocker((token) => {
        if (token === getRepositoryToken(User)) return users;
        if (token === getRepositoryToken(Organization)) return organizations;
        if (token === getRepositoryToken(UserRole)) return userRoles;
        if (token === MailService) return mail;
        return {};
      })
      .compile();
    auth = module.get(AuthService);
  });

  afterEach(() => {
    if (originalSuperadminEmail === undefined) {
      delete process.env.SUPERADMIN_EMAIL;
    } else {
      process.env.SUPERADMIN_EMAIL = originalSuperadminEmail;
    }
    jest.restoreAllMocks();
  });

  it('keeps Super Admin out of password reset without confirming account existence', async () => {
    userRoles.existsBy.mockResolvedValue(true);

    const response = await auth.sendPasswordResetOtp(email);
    await expect(
      auth.resetCredentials({
        identifier: email,
        otp: '123456',
        newPassword: 'new-password',
      }),
    ).rejects.toThrow('No account found for this email or user ID');
    expect(userRoles.existsBy).toHaveBeenCalledWith({
      user: { id: user.id },
      role: { roleName: 'SUPERADMIN' },
      isActive: true,
    });
    expect(organizations.createQueryBuilder).not.toHaveBeenCalled();
    expect(mail.sendPasswordResetOtp).not.toHaveBeenCalled();
    expect(users.save).not.toHaveBeenCalled();

    users.createQueryBuilder().getOne.mockResolvedValueOnce(null);
    organizations.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    });
    await expect(
      auth.sendPasswordResetOtp('missing@example.test'),
    ).resolves.toEqual(response);
  });

  it('still sends a password reset OTP for an eligible account', async () => {
    userRoles.existsBy.mockResolvedValue(false);

    await auth.sendPasswordResetOtp(email);

    expect(mail.sendPasswordResetOtp).toHaveBeenCalledWith(
      expect.objectContaining({ email, otp: expect.stringMatching(/^\d{6}$/) }),
    );
  });

  it('clears a failed Super Admin login OTP and allows a retry', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    mail.sendSuperadminLoginOtp.mockRejectedValueOnce(
      new Error('SMTP unavailable'),
    );
    users.update.mockImplementation(async (criteria, fields) => {
      if (criteria.superadminOtpHash === user.superadminOtpHash) {
        Object.assign(user, fields);
      }
    });

    await expect(auth.requestSuperadminOtp(email)).rejects.toThrow(
      'Unable to send the Super Admin sign-in code. Please try again.',
    );
    expect(users.update).toHaveBeenCalledWith(
      { id: user.id, superadminOtpHash: expect.any(String) },
      {
        superadminOtpHash: null,
        superadminOtpExpiresAt: null,
        superadminOtpAttempts: 0,
      },
    );

    await expect(auth.requestSuperadminOtp(email)).resolves.toEqual({
      message: 'OTP sent to the super admin email',
    });
    expect(mail.sendSuperadminLoginOtp).toHaveBeenCalledTimes(2);
    await expect(auth.requestSuperadminOtp(email)).rejects.toThrow(
      'An OTP was already sent recently.',
    );
  });
});
