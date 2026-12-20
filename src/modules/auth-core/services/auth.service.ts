import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../entities/user.entity';
import { Organization } from '../entities/organization.entity';
import { Role } from '../entities/role.entity';
import { UserRole } from '../entities/user-role.entity';
import { JwtPayload, ResetPasswordDto } from '../dto/auth.dto';
import { RoleType } from '../enums/role-type.enum';
import { UserActivitiesService } from './user-activities.service';
import { OrganizationTimezoneService } from 'src/shared/organization-timezone.service';
import { TimeslipApproval } from 'src/modules/workflow/timeslip/entities/timeslip-approval.entity';
import { Employee } from 'src/modules/employee/entities/employee.entity';
import { LeaveApprovalAssignment } from 'src/modules/leave/entities/leave-approval-assignment.entity';
import { WfhApprovalAssignment } from 'src/modules/wfh/entities/wfh-approval-assignment.entity';
import { UserPushToken } from '../entities/user-push-token.entity';
import * as bcrypt from 'bcrypt';
import { randomInt, randomUUID } from 'crypto';
import { StorageService } from 'src/modules/attendance/storage.service';
import { getFullName } from 'src/shared/name.util';
import { MailService } from 'src/modules/mail/mail.service';

export interface UserWithRoles extends User {
  roles: { id: string; roleName: string }[];
  permissions: { id: string; permissionName: string }[];
}

interface PasswordResetTarget {
  user: User;
  otpEmail: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private jwtService: JwtService,
    private userActivitiesService: UserActivitiesService,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(Organization)
    private organizationRepository: Repository<Organization>,
    @InjectRepository(Role)
    private roleRepository: Repository<Role>,
    @InjectRepository(UserRole)
    private userRoleRepository: Repository<UserRole>,
    @InjectRepository(TimeslipApproval)
    private timeslipApprovalRepository: Repository<TimeslipApproval>,
    @InjectRepository(Employee)
    private employeeRepository: Repository<Employee>,
    @InjectRepository(LeaveApprovalAssignment)
    private leaveApprovalAssignmentRepository: Repository<LeaveApprovalAssignment>,
    @InjectRepository(WfhApprovalAssignment)
    private wfhApprovalAssignmentRepository: Repository<WfhApprovalAssignment>,
    @InjectRepository(UserPushToken)
    private userPushTokenRepository: Repository<UserPushToken>,
    private storageService: StorageService,
    private mailService: MailService,
    private timezoneService: OrganizationTimezoneService,
  ) {}

  // Generate JWT after successful login
  async login(user: UserWithRoles) {
    const payload: JwtPayload = {
      userId: user.id,
      userName: user.userName,
      firstName: user.firstName,
      middleName: user.middleName,
      lastName: user.lastName,
      gender: user.gender,
      dob: user.dob,
      email: user.email,
      mobileNumber: user.mobileNumber ?? null,
      organizationId:
        user.organization?.id || '00000000-0000-0000-0000-000000000000',
      roles: user.roles,
      permissions: user.permissions,
      mustChangePassword: user.mustChangePassword,
    };

    return {
      access_token: this.jwtService.sign(payload, { jwtid: randomUUID() }),
    };
  }

  // Check if user is an approver
  async checkIsApprover(
    userId: string,
    organizationId?: string | null,
  ): Promise<boolean> {
    try {
      const employee = await this.employeeRepository.findOne({
        where: organizationId ? { userId, organizationId } : { userId },
      });

      if (!employee) {
        return false;
      }

      const [
        timeslipApproval,
        hasDirectReports,
        leaveApprovalAssignment,
        wfhApprovalAssignment,
      ] = await Promise.all([
        // NOTE: exclude approvals for the employee's OWN timeslips — the
        // timeslip creation flow can self-assign as a last-resort fallback,
        // which must not make the submitter look like an approver.
        this.timeslipApprovalRepository
          .createQueryBuilder('ta')
          .innerJoin('ta.timeslip', 'ts')
          .where('ta.approver_id = :employeeId', { employeeId: employee.id })
          .andWhere('ts.employee_id != :employeeId', {
            employeeId: employee.id,
          })
          .getOne(),
        this.employeeRepository.findOne({
          where: { reportingTo: employee.id },
          select: ['id'],
        }),
        this.leaveApprovalAssignmentRepository.findOne({
          where: { approver: { id: userId }, isActive: true },
        }),
        this.wfhApprovalAssignmentRepository.findOne({
          where: { approver: { id: userId }, isActive: true },
        }),
      ]);

      return Boolean(
        timeslipApproval ||
          hasDirectReports ||
          leaveApprovalAssignment ||
          wfhApprovalAssignment,
      );
    } catch {
      return false;
    }
  }

  // Get enhanced profile with isApprover flag
  async getEnhancedProfile(user: any): Promise<any> {
    const [isApprover, employee] = await Promise.all([
      this.checkIsApprover(user.userId, user.organizationId ?? null),
      this.employeeRepository.findOne({
        where: user.organizationId
          ? { userId: user.userId, organizationId: user.organizationId }
          : { userId: user.userId },
      }),
    ]);

    let avatar: string | null = null;
    if (employee) {
      const key = employee.passportPhotoUrl || employee.photoUrl || null;
      if (key) {
        if (/^(https?:)?\/\//i.test(key) || key.startsWith('data:')) {
          avatar = key;
        } else {
          try {
            avatar = await this.storageService.getSignedUrl(key);
          } catch {
            avatar = key; // fallback to raw key
          }
        }
      }
    }

    return {
      ...user,
      avatar,
      isApprover,
      // Canonical organization timezone (IANA) resolved server-side from the
      // authenticated user's organization — never from client input.
      organizationTimezone: await this.timezoneService.getOrganizationTimezone(
        user.organizationId,
      ),
      employee: employee
        ? {
            ...employee,
            photoUrl: avatar || employee.photoUrl || null,
            passportPhotoUrl: avatar || employee.passportPhotoUrl || null,
          }
        : employee,
    };
  }

  // Validate user credentials
  async validateUser(
    userName: string,
    password: string,
    clientInfo: any,
  ): Promise<User | null> {
    const { raw, entities } = await this.userRepository
      .createQueryBuilder('user')
      .leftJoin('user.organization', 'organization')
      .leftJoin('user.userRoles', 'userRole', 'userRole.isActive = :isActive', {
        isActive: true,
      })
      .leftJoin('userRole.role', 'role')
      .leftJoin(
        'role.rolePermissions',
        'rolePermission',
        'rolePermission.isActive = :isActive',
        { isActive: true },
      )
      .leftJoin('rolePermission.permission', 'permission')
      .addSelect(['organization.id', 'organization.isActive'])
      .addSelect(['role.id', 'role.roleName'])
      .addSelect(['permission.id', 'permission.permissionName'])
      .where('user.userName = :userName', { userName })
      .getRawAndEntities();

    if (!entities || entities.length === 0) {
      return null;
    }

    const user = entities[0];

    // Extract unique roles
    const roles = raw
      .filter((r) => r.role_role_id)
      .map((r) => ({ id: r.role_role_id, roleName: r.role_role_name }))
      .filter((r, i, self) => self.findIndex((x) => x.id === r.id) === i);

    user['roles'] = roles;

    // Extract unique permissions granted via any of the user's active roles
    const permissions = raw
      .filter((r) => r.permission_permission_id)
      .map((r) => ({
        id: r.permission_permission_id,
        permissionName: r.permission_permission_name,
      }))
      .filter((p, i, self) => self.findIndex((x) => x.id === p.id) === i);

    user['permissions'] = permissions;

    const latestEmployee = await this.employeeRepository.findOne({
      where: { userId: user.id },
      order: { createdAt: 'DESC' },
    });

    if (latestEmployee?.organizationId) {
      const previousOrganizationId =
        user.organizationId ?? user.organization?.id;
      user.organizationId = latestEmployee.organizationId;
      user.organization = { id: latestEmployee.organizationId } as any;

      if (previousOrganizationId !== latestEmployee.organizationId) {
        await this.userRepository
          .createQueryBuilder()
          .update(User)
          .set({ organizationId: latestEmployee.organizationId })
          .where('id = :id', { id: user.id })
          .execute();
      }
    }

    if (user && (await bcrypt.compare(password, user.password))) {
      const isSuperadmin = (user['roles'] as { roleName: string }[])?.some(
        (r) => r.roleName === 'SUPERADMIN',
      );
      if (isSuperadmin) {
        throw new ForbiddenException(
          'Super admin accounts must sign in with email OTP, not a password.',
        );
      }

      if (user.organization && user.organization['isActive'] === false) {
        throw new UnauthorizedException(
          'Your organization has been suspended. Contact support for assistance.',
        );
      }

      await this.userRepository
        .createQueryBuilder()
        .update(User)
        .set({
          lastLoginAt: () => 'NOW()',
        })
        .where('id = :id', { id: user.id })
        .execute();

      await this.userActivitiesService.create({
        userId: user.id,
        activityType: 'LOGIN',
        activityDescription: 'User logged in successfully.',
        metadata: clientInfo,
        module: 'Auth',
        actionTaken: 'Login',
        performedBy: user.id,
        isSuccess: true,
      });

      return user;
    }

    return null;
  }

  async logout(
    userId: string,
    clientInfo?: any,
    fcmToken?: string,
  ): Promise<void> {
    try {
      // This device's push token is only good for as long as this device is
      // logged in — a stale token left behind after logout would otherwise
      // keep receiving pushes for whoever's still signed in on it, and count
      // toward "multiple devices" for a user who's actually logged out of
      // this one.
      if (fcmToken) {
        await this.userPushTokenRepository.delete({ token: fcmToken });
      }

      const userExists = await this.userRepository.findOne({
        where: { id: userId },
      });
      if (userExists) {
        await this.userActivitiesService.create({
          userId,
          activityType: 'LOGOUT',
          activityDescription: 'User logged out successfully.',
          metadata: clientInfo,
          module: 'Auth',
          actionTaken: 'Logout',
          performedBy: userId,
          isSuccess: true,
        });
      }
    } catch (err) {
      // Silently catch seeder/stale session FK issues so logout does not fail
    }
  }

  private getSuperadminEmails(): string[] {
    const primary = process.env.SUPERADMIN_EMAIL?.trim().toLowerCase();
    const fallback =
      process.env.SUPERADMIN_FALLBACK_EMAIL?.trim().toLowerCase();
    const emails: string[] = [];
    if (primary) emails.push(primary);
    if (fallback) emails.push(fallback);
    if (!emails.length) {
      throw new ForbiddenException('Super admin login is not configured.');
    }
    return emails;
  }

  private getSuperadminEmail(): string {
    const emails = this.getSuperadminEmails();
    return emails[0];
  }

  private isAuthorizedSuperadminEmail(email: string): boolean {
    return this.getSuperadminEmails().includes(email);
  }

  private async loadSuperadminByEmail(
    email: string,
  ): Promise<UserWithRoles | null> {
    const { raw, entities } = await this.userRepository
      .createQueryBuilder('user')
      .leftJoin('user.userRoles', 'userRole', 'userRole.isActive = :isActive', {
        isActive: true,
      })
      .leftJoin('userRole.role', 'role')
      .leftJoin(
        'role.rolePermissions',
        'rolePermission',
        'rolePermission.isActive = :isActive',
        { isActive: true },
      )
      .leftJoin('rolePermission.permission', 'permission')
      .addSelect(['role.id', 'role.roleName'])
      .addSelect(['permission.id', 'permission.permissionName'])
      .where('LOWER(user.email) = :email', { email })
      .andWhere('role.roleName = :roleName', { roleName: 'SUPERADMIN' })
      .getRawAndEntities();

    if (!entities.length) return null;

    const user = entities[0] as UserWithRoles;
    user.roles = raw
      .filter((r) => r.role_role_id)
      .map((r) => ({ id: r.role_role_id, roleName: r.role_role_name }))
      .filter((r, i, self) => self.findIndex((x) => x.id === r.id) === i);
    user.permissions = raw
      .filter((r) => r.permission_permission_id)
      .map((r) => ({
        id: r.permission_permission_id,
        permissionName: r.permission_permission_name,
      }))
      .filter((p, i, self) => self.findIndex((x) => x.id === p.id) === i);

    return user;
  }

  async requestSuperadminOtp(rawEmail: string) {
    const email = rawEmail.trim().toLowerCase();

    if (!this.isAuthorizedSuperadminEmail(email)) {
      throw new ForbiddenException(
        'This email is not authorized for super admin access.',
      );
    }

    const user = await this.loadSuperadminByEmail(email);
    if (!user) {
      throw new NotFoundException(
        'No super admin account is configured for this email yet. Restart the backend to seed it.',
      );
    }

    if (user.superadminOtpExpiresAt) {
      const otpIssuedAt =
        user.superadminOtpExpiresAt.getTime() - 10 * 60 * 1000;
      if (Date.now() - otpIssuedAt < 60 * 1000) {
        throw new BadRequestException(
          'An OTP was already sent recently. Please wait a moment before requesting another.',
        );
      }
    }

    const otp = String(randomInt(100000, 1000000));
    const otpHash = await bcrypt.hash(otp, 12);
    user.superadminOtpHash = otpHash;
    user.superadminOtpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
    user.superadminOtpAttempts = 0;
    await this.userRepository.save(user);

    try {
      await this.mailService.sendSuperadminLoginOtp({
        email: user.email,
        otp,
        expiresInMinutes: 10,
      });
    } catch (error) {
      this.logger.error(
        `Super admin login OTP delivery failed: ${error instanceof Error ? error.message : 'Unknown mail error'}`,
      );
      await this.userRepository.update(
        { id: user.id, superadminOtpHash: otpHash },
        {
          superadminOtpHash: null,
          superadminOtpExpiresAt: null,
          superadminOtpAttempts: 0,
        },
      );
      throw new ServiceUnavailableException(
        'Unable to send the Super Admin sign-in code. Please try again.',
      );
    }

    return { message: 'OTP sent to the super admin email' };
  }

  async verifySuperadminOtp(rawEmail: string, otp: string, clientInfo?: any) {
    const email = rawEmail.trim().toLowerCase();

    if (!this.isAuthorizedSuperadminEmail(email)) {
      throw new ForbiddenException(
        'This email is not authorized for super admin access.',
      );
    }

    const user = await this.loadSuperadminByEmail(email);
    if (!user) {
      throw new NotFoundException('No super admin account found.');
    }

    if (!user.superadminOtpHash || !user.superadminOtpExpiresAt) {
      throw new BadRequestException('Request a new OTP before verifying.');
    }

    if (user.superadminOtpExpiresAt.getTime() < Date.now()) {
      throw new BadRequestException('OTP expired. Request a new OTP.');
    }

    if (user.superadminOtpAttempts >= 5) {
      throw new BadRequestException(
        'Too many incorrect attempts. Request a new OTP.',
      );
    }

    const isValidOtp = await bcrypt.compare(otp.trim(), user.superadminOtpHash);
    if (!isValidOtp) {
      user.superadminOtpAttempts += 1;
      await this.userRepository.save(user);
      throw new BadRequestException('Invalid OTP');
    }

    user.superadminOtpHash = null;
    user.superadminOtpExpiresAt = null;
    user.superadminOtpAttempts = 0;
    await this.userRepository.save(user);

    await this.userRepository
      .createQueryBuilder()
      .update(User)
      .set({ lastLoginAt: () => 'NOW()' })
      .where('id = :id', { id: user.id })
      .execute();

    await this.userActivitiesService.create({
      userId: user.id,
      activityType: 'LOGIN',
      activityDescription: 'Super admin logged in via email OTP.',
      metadata: clientInfo,
      module: 'Auth',
      actionTaken: 'Login',
      performedBy: user.id,
      isSuccess: true,
    });

    const { access_token } = await this.login(user);
    return { access_token, user };
  }

  async sendPasswordResetOtp(identifier: string) {
    const normalizedIdentifier = identifier.trim().toLowerCase();
    const target = await this.findPasswordResetTarget(normalizedIdentifier);
    const response = {
      message:
        'If this account supports password reset, an OTP has been sent to its registered email.',
    };

    if (target) {
      const { user, otpEmail } = target;

      // 60-second resend cooldown
      if (user.passwordResetOtpExpiresAt) {
        const otpIssuedAt =
          user.passwordResetOtpExpiresAt.getTime() - 10 * 60 * 1000;
        if (Date.now() - otpIssuedAt < 60 * 1000) {
          // Still return generic message — don't reveal account existence
          return response;
        }
      }

      const otp = String(randomInt(100000, 1000000));
      user.passwordResetOtpHash = await bcrypt.hash(otp, 12);
      user.passwordResetOtpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
      user.passwordResetOtpAttempts = 0;
      await this.userRepository.save(user);

      try {
        await this.mailService.sendPasswordResetOtp({
          organizationId: user.organizationId,
          email: otpEmail,
          name:
            getFullName(user.firstName, user.middleName, user.lastName) ||
            user.userName,
          otp,
          expiresInMinutes: 10,
        });
      } catch (emailError) {
        // Log the detailed error server-side only — never expose provider
        // details, host, credentials, or stack traces to clients.
        this.logger.error(
          `[sendPasswordResetOtp] Email delivery failed for ${otpEmail}: ${emailError?.message ?? emailError}`,
          emailError?.stack,
        );
        // The OTP is already persisted, so a retry after the delivery problem
        // is fixed will work. Surface a controlled, safe failure to the caller
        // instead of returning a misleading "OTP sent" success.
        throw new ServiceUnavailableException(
          'Unable to send OTP right now. Please try again later.',
        );
      }
    }

    // Always return the same message so the endpoint cannot be used to
    // enumerate accounts.
    return response;
  }

  async resetCredentials(dto: ResetPasswordDto) {
    const normalizedIdentifier = dto.identifier.trim().toLowerCase();
    const target = await this.findPasswordResetTarget(normalizedIdentifier);

    if (!target) {
      throw new NotFoundException('No account found for this email or user ID');
    }

    const { user } = target;
    if (!user.passwordResetOtpHash || !user.passwordResetOtpExpiresAt) {
      throw new BadRequestException(
        'Request a new OTP before resetting credentials',
      );
    }

    if (user.passwordResetOtpExpiresAt.getTime() < Date.now()) {
      throw new BadRequestException('OTP expired. Request a new OTP');
    }

    if ((user.passwordResetOtpAttempts ?? 0) >= 5) {
      throw new BadRequestException(
        'Too many incorrect attempts. Request a new OTP.',
      );
    }

    const isValidOtp = await bcrypt.compare(
      dto.otp.trim(),
      user.passwordResetOtpHash,
    );
    if (!isValidOtp) {
      user.passwordResetOtpAttempts = (user.passwordResetOtpAttempts ?? 0) + 1;
      await this.userRepository.save(user);
      throw new BadRequestException('Invalid OTP');
    }

    // Only update userName if a new one was explicitly provided and it differs
    if (dto.newUserName) {
      const newUserName = dto.newUserName.trim();
      const existingUserName = await this.userRepository.findOne({
        where: { userName: newUserName },
        select: ['id'],
      });
      if (existingUserName && existingUserName.id !== user.id) {
        throw new ConflictException('User ID already exists');
      }
      user.userName = newUserName;
    }

    user.password = await bcrypt.hash(dto.newPassword, 12);
    user.mustChangePassword = false;
    user.passwordResetOtpHash = null;
    user.passwordResetOtpExpiresAt = null;
    user.passwordResetOtpAttempts = 0;
    await this.userRepository.save(user);

    return { message: 'Password updated successfully' };
  }

  private async findPasswordResetTarget(
    identifier: string,
  ): Promise<PasswordResetTarget | null> {
    const activeUser = await this.userRepository
      .createQueryBuilder('user')
      .leftJoinAndSelect('user.organization', 'organization')
      .where(
        `(
          LOWER(user.email) = :identifier
          OR LOWER(user.userName) = :identifier
        )`,
        { identifier },
      )
      .andWhere('user.isActive = :userActive', { userActive: true })
      .getOne();

    if (activeUser) {
      return this.getEligiblePasswordResetTarget(
        activeUser,
        this.getResetOtpEmail(activeUser, identifier),
      );
    }

    const organization = await this.organizationRepository
      .createQueryBuilder('organization')
      .where(
        `(
          LOWER(organization.email) = :identifier
          OR LOWER(organization.hrMail) = :identifier
        )`,
        { identifier },
      )
      .getOne();

    if (organization) {
      const adminUser = await this.findOrCreateOrganizationAdmin(
        organization,
        identifier,
      );

      return this.getEligiblePasswordResetTarget(
        adminUser,
        this.getOrganizationResetEmail(organization, identifier),
      );
    }

    return null;
  }

  private async getEligiblePasswordResetTarget(
    user: User,
    otpEmail: string,
  ): Promise<PasswordResetTarget | null> {
    const isSuperadmin = await this.userRoleRepository.existsBy({
      user: { id: user.id },
      role: { roleName: 'SUPERADMIN' },
      isActive: true,
    });

    return isSuperadmin ? null : { user, otpEmail };
  }

  private getResetOtpEmail(user: User, identifier: string): string {
    const userEmail = user.email?.trim();
    if (userEmail) return userEmail;

    // Fallbacks for accounts without a registered email: prefer the
    // identifier itself when it is an email address, otherwise the
    // organization's contact email.
    if (identifier.includes('@')) return identifier;
    return (
      user.organization?.email?.trim() ||
      user.organization?.hrMail?.trim() ||
      ''
    );
  }

  private getOrganizationResetEmail(
    organization: Organization,
    identifier: string,
  ): string {
    const orgEmail = organization.email?.trim();
    const orgHrMail = organization.hrMail?.trim();

    if (orgEmail?.toLowerCase() === identifier) {
      return orgEmail;
    }

    if (orgHrMail?.toLowerCase() === identifier) {
      return orgHrMail;
    }

    return orgEmail || orgHrMail || '';
  }

  private async findOrCreateOrganizationAdmin(
    organization: Organization,
    identifier: string,
  ): Promise<User> {
    const activeAdmin = await this.userRepository
      .createQueryBuilder('user')
      .leftJoin('employees', 'employee', 'employee.user_id = user.user_id')
      .leftJoin('user.userRoles', 'userRole', 'userRole.isActive = :isActive', {
        isActive: true,
      })
      .leftJoin('userRole.role', 'role')
      .where('user.organizationId = :organizationId', {
        organizationId: organization.id,
      })
      .andWhere('user.isActive = :userActive', { userActive: true })
      .andWhere('role.roleName = :roleName', { roleName: 'ADMIN' })
      .andWhere('employee.id IS NULL')
      .orderBy('user.createdAt', 'ASC')
      .getOne();

    if (activeAdmin) {
      return activeAdmin;
    }

    const adminRole = await this.getOrCreateAdminRole(organization.id);
    const otpEmail = this.getOrganizationResetEmail(organization, identifier);
    const existingUserWithOtpEmail = otpEmail
      ? await this.userRepository.findOne({
          where: { email: otpEmail },
          select: ['id'],
        })
      : null;

    const adminEmail = existingUserWithOtpEmail
      ? await this.getAvailableInternalAdminEmail(organization.id)
      : otpEmail ||
        (await this.getAvailableInternalAdminEmail(organization.id));

    const adminUser = await this.userRepository.save(
      this.userRepository.create({
        userName: await this.getAvailableAdminUserName(organization.id),
        email: adminEmail,
        password: await bcrypt.hash(String(randomInt(100000, 1000000)), 12),
        firstName: 'Admin',
        lastName: '',
        organization,
        organizationId: organization.id,
        isActive: true,
        mustChangePassword: true,
      }),
    );

    await this.userRoleRepository.save(
      this.userRoleRepository.create({
        user: adminUser,
        role: adminRole,
        isActive: true,
      }),
    );

    return adminUser;
  }

  private async getOrCreateAdminRole(organizationId: string): Promise<Role> {
    let adminRole = await this.roleRepository
      .createQueryBuilder('role')
      .where('role.roleName = :roleName', { roleName: 'ADMIN' })
      .andWhere(
        '(role.organizationId = :organizationId OR role.organizationId IS NULL)',
        {
          organizationId,
        },
      )
      .orderBy(
        'CASE WHEN role.organizationId = :organizationId THEN 0 ELSE 1 END',
        'ASC',
      )
      .setParameter('organizationId', organizationId)
      .getOne();

    if (!adminRole) {
      adminRole = await this.roleRepository.save(
        this.roleRepository.create({
          roleName: 'ADMIN',
          type: RoleType.DEFAULT,
          description: 'System administrator',
          organizationId,
        }),
      );
    }

    return adminRole;
  }

  private async getAvailableAdminUserName(
    organizationId: string,
  ): Promise<string> {
    const base = `admin_${organizationId.slice(0, 8)}`;
    let candidate = base;
    let suffix = 2;

    while (
      await this.userRepository.findOne({
        where: { userName: candidate },
        select: ['id'],
      })
    ) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }

    return candidate;
  }

  private async getAvailableInternalAdminEmail(
    organizationId: string,
  ): Promise<string> {
    const base = `admin+${organizationId}@avinya.local`;
    let candidate = base;
    let suffix = 2;

    while (
      await this.userRepository.findOne({
        where: { email: candidate },
        select: ['id'],
      })
    ) {
      candidate = `admin+${organizationId}-${suffix}@avinya.local`;
      suffix += 1;
    }

    return candidate;
  }
}
