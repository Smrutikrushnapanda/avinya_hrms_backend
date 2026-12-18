import {
  Controller,
  Post,
  Get,
  Put,
  Delete,
  Body,
  Param,
  Query,
  ParseUUIDPipe,
  ParseIntPipe,
  UseInterceptors,
  BadRequestException,
  ForbiddenException,
  UploadedFile,
  UseGuards,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth-core/guards/jwt-auth.guard';
import { AttendanceService } from './attendance.service';
import {
  AttendanceVerificationService,
  AuthenticatedAttendanceActor,
} from './attendance-verification.service';
import {
  CreateAttendanceLogDto,
  BypassAttendanceLogDto,
  CreateBiometricDeviceDto,
  CreateWifiLocationDto,
  UpdateWifiLocationDto,
  UpdateAttendanceSettingsDto,
  CreateHolidayDto,
  UpdateHolidayDto,
  CreateBranchDto,
  UpdateBranchDto,
  ToggleBreakDto,
  CreateShiftDto,
  UpdateShiftDto,
} from './dto';
import {
  AttendanceLog,
  Attendance,
  BiometricDevice,
  WifiLocation,
  AttendanceSettings,
  AttendanceShift,
} from './entities';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import {
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiResponse,
  ApiTags,
  ApiParam,
  ApiQuery,
  ApiOkResponse,
} from '@nestjs/swagger';
import { UploadAttendancePhotoDto } from './dto';
import { StorageService } from './storage.service';
import { GetUser } from '../auth-core/decorators/get-user.decorator';
import { User } from '../auth-core/entities/user.entity';
import { JwtPayload } from '../auth-core/dto/auth.dto';

@ApiTags('Attendance')
@Controller('attendance')
@UseGuards(JwtAuthGuard)
export class AttendanceController {
  constructor(
    private readonly attendanceService: AttendanceService,
    private readonly storageService: StorageService,
    private readonly verificationService: AttendanceVerificationService,
  ) {}

  private isSuperadmin(actor: User): boolean {
    return (actor as any)?.roles?.some(
      (r: { roleName: string }) => r.roleName === 'SUPERADMIN',
    );
  }

  @Get('photo-url')
  @ApiOperation({
    summary: 'Generate signed URL for stored attendance photo key',
  })
  @ApiQuery({ name: 'key', type: 'string', required: true })
  async getPhotoSignedUrl(@Query('key') key: string, @GetUser() actor: User) {
    const orgMatch = key.match(/hrms\/attendance\/([a-f0-9-]+)\//);
    if (orgMatch && orgMatch[1] !== actor.organizationId) {
      if (!this.isSuperadmin(actor)) {
        throw new ForbiddenException('Access denied to this photo');
      }
    }
    const signedUrl = await this.storageService.getSignedUrl(key);
    return { key, signedUrl, expiresIn: 60 * 60 * 24 * 180 };
  }

  @Post('upload')
  @ApiOperation({ summary: 'Upload attendance photo to configured storage' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description:
      'Upload a check-in / check-out photo. File must be JPEG/PNG/WebP under 2MB; stored key is saved to DB.',
    schema: {
      type: 'object',
      properties: {
        companyId: { type: 'string', format: 'uuid' },
        userId: { type: 'string', format: 'uuid' },
        type: { type: 'string', enum: ['checkin', 'checkout'] },
        file: { type: 'string', format: 'binary' },
      },
      required: ['companyId', 'userId', 'type', 'file'],
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Returns storage key and a signed URL (default 6 months).',
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 2 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        const allowed = ['image/jpeg', 'image/png', 'image/webp'];
        if (!allowed.includes(file.mimetype)) {
          return cb(
            new BadRequestException(
              'Only JPEG, PNG, or WebP images are allowed',
            ),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadAttendancePhoto(
    @Body() dto: UploadAttendancePhotoDto,
    @GetUser() actor: User,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('Photo file is required');
    }

    if (!this.isSuperadmin(actor) && dto.companyId !== actor.organizationId) {
      throw new ForbiddenException(
        'You can only upload attendance photos for your own organization',
      );
    }

    if (!this.isSuperadmin(actor) && dto.userId) {
      const employee = await this.attendanceService.findEmployeeByUserAndOrg(
        dto.userId,
        dto.companyId,
      );
      if (!employee) {
        throw new ForbiddenException(
          'User does not belong to the specified organization',
        );
      }
    }

    const key = await this.storageService.uploadAttendancePhoto(
      file,
      dto.companyId,
      dto.userId,
      dto.type,
    );

    const signedUrl = await this.storageService.getSignedUrl(key);

    return { key, signedUrl, expiresIn: 60 * 60 * 24 * 180 };
  }

  // 📋 Get or create attendance settings for organization
  @Get('settings')
  @ApiOperation({ summary: 'Get attendance settings for organization' })
  @ApiQuery({ name: 'organizationId', type: 'string', required: true })
  @ApiResponse({
    status: 200,
    description: 'Attendance settings',
    type: AttendanceSettings,
  })
  async getSettings(
    @Query('organizationId') organizationId: string,
    @GetUser() actor: User,
  ) {
    if (!this.isSuperadmin(actor) && actor.organizationId !== organizationId) {
      throw new ForbiddenException('Access denied');
    }
    return this.attendanceService.getAttendanceSettings(organizationId);
  }

  // ✏️ Update attendance settings for organization
  @Put('settings')
  @ApiOperation({ summary: 'Update attendance settings for organization' })
  @ApiQuery({ name: 'organizationId', type: 'string', required: true })
  @ApiResponse({
    status: 200,
    description: 'Updated attendance settings',
    type: AttendanceSettings,
  })
  async updateSettings(
    @Query('organizationId') organizationId: string,
    @Body() dto: UpdateAttendanceSettingsDto,
    @GetUser() actor: User,
  ) {
    if (!this.isSuperadmin(actor) && actor.organizationId !== organizationId) {
      throw new ForbiddenException('Access denied');
    }
    return this.attendanceService.updateAttendanceSettings(organizationId, dto);
  }

  // 🌐 Branch Management
  @Get('branches')
  @ApiOperation({ summary: 'List branches for organization' })
  @ApiQuery({ name: 'organizationId', type: 'string', required: true })
  async getBranches(
    @Query('organizationId') organizationId: string,
    @GetUser() actor: User,
  ) {
    if (!this.isSuperadmin(actor) && actor.organizationId !== organizationId) {
      throw new ForbiddenException('Access denied');
    }
    return this.attendanceService.listBranches(organizationId);
  }

  @Post('branches')
  @ApiOperation({ summary: 'Create branch with timings' })
  async createBranch(@Body() dto: CreateBranchDto, @GetUser() actor: User) {
    dto.organizationId = actor.organizationId;
    return this.attendanceService.createBranch(dto);
  }

  @Put('branches/:id')
  @ApiOperation({ summary: 'Update branch' })
  async updateBranch(@Param('id') id: string, @Body() dto: UpdateBranchDto) {
    return this.attendanceService.updateBranch(id, dto);
  }

  @Delete('branches/:id')
  @ApiOperation({ summary: 'Delete branch' })
  async deleteBranch(@Param('id') id: string) {
    return this.attendanceService.deleteBranch(id);
  }

  // 🕒 Shift Management
  @Get('shifts')
  @ApiOperation({ summary: 'List shifts for organization' })
  @ApiQuery({ name: 'organizationId', type: 'string', required: true })
  async getShifts(
    @Query('organizationId') organizationId: string,
    @GetUser() actor: User,
  ) {
    if (!this.isSuperadmin(actor) && actor.organizationId !== organizationId) {
      throw new ForbiddenException('Access denied');
    }
    return this.attendanceService.listShifts(organizationId);
  }

  @Post('shifts')
  @ApiOperation({ summary: 'Create shift' })
  @ApiResponse({
    status: 201,
    description: 'Created shift',
    type: AttendanceShift,
  })
  async createShift(@Body() dto: CreateShiftDto, @GetUser() actor: User) {
    dto.organizationId = actor.organizationId;
    return this.attendanceService.createShift(dto);
  }

  @Put('shifts/:id')
  @ApiOperation({ summary: 'Update shift' })
  @ApiResponse({
    status: 200,
    description: 'Updated shift',
    type: AttendanceShift,
  })
  async updateShift(@Param('id') id: string, @Body() dto: UpdateShiftDto) {
    return this.attendanceService.updateShift(id, dto);
  }

  @Delete('shifts/:id')
  @ApiOperation({ summary: 'Delete shift' })
  async deleteShift(@Param('id') id: string) {
    return this.attendanceService.deleteShift(id);
  }

  // ➕ Create a new Wi-Fi location
  @Post('wifi-locations')
  @ApiOperation({ summary: 'Create Wi-Fi Location' })
  @ApiResponse({
    status: 201,
    description: 'Wi-Fi location created successfully',
    type: WifiLocation,
  })
  async createWifiLocation(
    @Body() dto: CreateWifiLocationDto,
    @GetUser() actor: User,
  ): Promise<WifiLocation> {
    dto.organizationId = actor.organizationId;
    return this.attendanceService.createWifiLocation(dto);
  }

  // 📋 List Wi-Fi locations for organization
  @Get('wifi-locations')
  @ApiOperation({ summary: 'List Wi-Fi locations for organization' })
  @ApiQuery({ name: 'organizationId', type: 'string', required: true })
  @ApiResponse({
    status: 200,
    description: 'List of Wi-Fi locations',
    type: [WifiLocation],
  })
  async getWifiLocations(
    @Query('organizationId') organizationId: string,
    @GetUser() actor: User,
  ): Promise<WifiLocation[]> {
    if (!this.isSuperadmin(actor) && actor.organizationId !== organizationId) {
      throw new ForbiddenException('Access denied');
    }
    return this.attendanceService.getWifiLocations(organizationId);
  }

  // ✏️ Update a Wi-Fi location
  @Put('wifi-locations/:id')
  @ApiOperation({ summary: 'Update Wi-Fi location' })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiResponse({
    status: 200,
    description: 'Updated Wi-Fi location',
    type: WifiLocation,
  })
  async updateWifiLocation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWifiLocationDto,
  ): Promise<WifiLocation> {
    return this.attendanceService.updateWifiLocation(id, dto);
  }

  // 🗑️ Delete a Wi-Fi location
  @Delete('wifi-locations/:id')
  @ApiOperation({ summary: 'Delete Wi-Fi location' })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiResponse({ status: 200, description: 'Wi-Fi location deleted' })
  async deleteWifiLocation(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.attendanceService.deleteWifiLocation(id);
  }

  // 📟 Register a biometric device
  @Post('devices')
  @ApiOperation({ summary: 'Register Biometric Device' })
  @ApiResponse({
    status: 201,
    description: 'Biometric device registered',
    type: BiometricDevice,
  })
  async registerDevice(
    @Body() dto: CreateBiometricDeviceDto,
    @GetUser() actor: User,
  ): Promise<BiometricDevice> {
    dto.organizationId = actor.organizationId;
    return this.attendanceService.registerBiometricDevice(dto);
  }

  // 🕒 Log a punch (with optional photo)
  @Post('log')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @UseInterceptors(FileInterceptor('photo'))
  @ApiOperation({ summary: 'Log a punch (check-in/check-out)' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Log attendance with optional photo',
    schema: {
      type: 'object',
      properties: {
        organizationId: { type: 'string', format: 'uuid' },
        userId: { type: 'string', format: 'uuid' },
        source: {
          type: 'string',
          enum: ['mobile', 'web', 'biometric', 'wifi', 'manual'],
        },
        timestamp: { type: 'string', format: 'date-time' },
        latitude: { type: 'number' },
        longitude: { type: 'number' },
        locationAddress: { type: 'string' },
        wifiSsid: { type: 'string' },
        wifiBssid: { type: 'string' },
        biometricDeviceId: { type: 'string', format: 'uuid' },
        deviceInfo: { type: 'string' },
        enableFaceValidation: { type: 'boolean' },
        enableWifiValidation: { type: 'boolean' },
        enableGPSValidation: { type: 'boolean' },
        photo: {
          type: 'string',
          format: 'binary',
        },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Attendance log submitted (success or anomaly)',
    schema: {
      example: {
        status: 'success',
        data: {
          id: 'uuid',
          organization: { id: 'uuid' },
          user: { id: 'uuid' },
          timestamp: '2025-07-12T09:45:00.000Z',
          type: 'check-in',
          source: 'mobile',
          photoUrl: 'https://storage.googleapis.com/...',
          faceMatchScore: 0.92,
          faceVerified: true,
          latitude: 20.3494624,
          longitude: 85.8078853,
          locationAddress: 'DLF Cybercity, Bhubaneswar',
          wifiSsid: 'Airtel_Pstech world',
          wifiBssid: '106.215.147.214',
          deviceInfo: 'Android v12, Samsung M12',
          anomalyFlag: false,
          anomalyReason: null,
          createdAt: '2025-07-12T11:58:46.368Z',
        },
      },
    },
  })
  async logAttendance(
    @Body() dto: CreateAttendanceLogDto,
    @UploadedFile() photo?: Express.Multer.File,
    @GetUser() actor?: AuthenticatedAttendanceActor,
    @Req() req?: Request,
  ): Promise<{
    status: 'success' | 'anomaly';
    data: AttendanceLog;
    reasons?: string[];
  }> {
    if (actor) {
      if (actor.organizationId && dto.organizationId !== actor.organizationId) {
        throw new ForbiddenException('Access denied: organization mismatch');
      }
      if (actor.userId && dto.userId !== actor.userId) {
        throw new ForbiddenException(
          'You can only log attendance for your own account',
        );
      }
    }
    const sessionFingerprint = actor
      ? this.verificationService.extractSessionFingerprint(req, actor)
      : undefined;
    return this.attendanceService.logAttendance(dto, photo, {
      actor,
      sessionFingerprint,
    });
  }

  // 🔓 Admin Bypass: Log attendance with explicit punch type
  @Post('bypass')
  @UseInterceptors(FileInterceptor('photo'))
  @ApiOperation({
    summary: 'Admin bypass: Log attendance with explicit punch type',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Log attendance with explicit punch type (admin bypass)',
    schema: {
      type: 'object',
      properties: {
        organizationId: { type: 'string', format: 'uuid' },
        userId: { type: 'string', format: 'uuid' },
        type: { type: 'string', enum: ['check-in', 'check-out'] },
        source: {
          type: 'string',
          enum: ['mobile', 'web', 'biometric', 'wifi', 'manual'],
          default: 'manual',
        },
        timestamp: { type: 'string', format: 'date-time' },
        latitude: { type: 'number' },
        longitude: { type: 'number' },
        locationAddress: { type: 'string' },
        wifiSsid: { type: 'string' },
        wifiBssid: { type: 'string' },
        biometricDeviceId: { type: 'string', format: 'uuid' },
        deviceInfo: { type: 'string' },
        reason: {
          type: 'string',
          description: 'Reason for bypass entry (audit trail)',
        },
        photo: {
          type: 'string',
          format: 'binary',
        },
      },
      required: ['organizationId', 'userId', 'type', 'timestamp'],
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Attendance log submitted via bypass (success or anomaly)',
  })
  async logAttendanceBypass(
    @Body() dto: BypassAttendanceLogDto,
    @UploadedFile() photo?: Express.Multer.File,
    @GetUser() actor?: User & Partial<AuthenticatedAttendanceActor>,
    @Req() req?: Request,
  ): Promise<{
    status: 'success' | 'anomaly';
    data: AttendanceLog;
    reasons?: string[];
  }> {
    let hasAdminRole = false;
    // Authorization: support both employee self-service and admin/HR org-wide access
    if (actor) {
      const actorOrgId = actor.organizationId;
      const actorRoles =
        (actor as { roles?: Array<{ roleName?: string }> })?.roles?.map(
          (r) => r.roleName || '',
        ) || [];

      hasAdminRole = actorRoles.some((r: string) =>
        ['ADMIN', 'HR', 'ORG_ADMIN', 'SUPER_ADMIN', 'SUPERADMIN'].includes(
          r.toUpperCase(),
        ),
      );

      // Check for EMPLOYEE role first when caller is not Admin/HR
      const isEmployeeOnly =
        !hasAdminRole && actorRoles.some((r: string) => r === 'EMPLOYEE');

      if (isEmployeeOnly) {
        const actorUserId = actor.userId || actor.id;
        if (actorUserId && dto.userId !== actorUserId) {
          throw new ForbiddenException(
            'You can only submit bypass attendance for your own account',
          );
        }
        // Employee can only punch for themselves - validate employee record matches
        const empBelongsToActor =
          await this.attendanceService.findEmployeeByUserAndOrg(
            dto.userId,
            actorOrgId,
          );
        if (!empBelongsToActor) {
          throw new ForbiddenException(
            'Access denied: employee record does not belong to your organization',
          );
        }
      } else {
        if (!hasAdminRole) {
          throw new ForbiddenException(
            'Access denied: insufficient permissions',
          );
        }

        // Admin/HR can punch for any employee in their organization
        if (
          dto.organizationId !== actorOrgId &&
          !actorRoles.some((r) =>
            ['SUPER_ADMIN', 'SUPERADMIN'].includes(r.toUpperCase()),
          )
        ) {
          throw new ForbiddenException('Access denied: organization mismatch');
        }
      }
    }
    const actorUserId = actor?.userId || actor?.id;
    const sessionFingerprint = actor
      ? this.verificationService.extractSessionFingerprint(req, {
          userId: actorUserId || '',
          organizationId: actor.organizationId,
        })
      : undefined;
    return this.attendanceService.logAttendanceBypass(dto, photo, actorUserId, {
      sessionFingerprint,
      enforceBiometricVerification: actor ? !hasAdminRole : false,
    });
  }

  @Get('today-logs')
  @ApiOperation({ summary: "Get today's logs by user and organization" })
  @ApiQuery({
    name: 'organizationId',
    type: 'string',
    required: true,
    example: '24facd21-265a-4edd-8fd1-bc69a036f755',
  })
  @ApiQuery({
    name: 'userId',
    type: 'string',
    required: true,
    example: '08936291-d8f4-4429-ac51-2879ea34df43',
  })
  @ApiOkResponse({
    description: "Today's attendance logs with punch-in and last punch info",
    schema: {
      type: 'object',
      properties: {
        logs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              timestamp: { type: 'string', format: 'date-time' },
              type: {
                type: 'string',
                enum: ['check-in', 'check-out', 'break-start', 'break-end'],
              },
              source: {
                type: 'string',
                enum: ['mobile', 'web', 'biometric', 'wifi', 'manual'],
              },
              photoUrl: { type: 'string', format: 'uri' },
              faceMatchScore: { type: 'number' },
              faceVerified: { type: 'boolean' },
              latitude: { type: 'string' },
              longitude: { type: 'string' },
              locationAddress: { type: 'string' },
              wifiSsid: { type: 'string' },
              wifiBssid: { type: 'string' },
              deviceInfo: { type: 'string' },
              anomalyFlag: { type: 'boolean' },
              anomalyReason: { type: 'string', nullable: true },
              createdAt: { type: 'string', format: 'date-time' },
            },
          },
        },
        punchInTime: { type: 'string', format: 'date-time' },
        lastPunch: { type: 'string', format: 'date-time' },
        isOnBreak: { type: 'boolean' },
        activeBreakSince: {
          type: 'string',
          format: 'date-time',
          nullable: true,
        },
        attendanceStatus: {
          type: 'string',
          nullable: true,
          description: 'Daily attendance status (present, late, absent, etc.)',
        },
        workStartTime: {
          type: 'string',
          nullable: true,
          description: 'Shift work start time (HH:mm)',
        },
        graceMinutes: {
          type: 'number',
          nullable: true,
          description: 'Late arrival grace period in minutes',
        },
        lateThresholdMinutes: {
          type: 'number',
          nullable: true,
          description: 'Late threshold in minutes',
        },
        timezone: {
          type: 'string',
          description: 'Timezone used for attendance calculations',
        },
      },
      example: {
        logs: [
          {
            id: '5f44e190-da5f-48cb-89cf-8acb60d7c9c7',
            timestamp: '2025-07-13T09:45:00.000Z',
            type: 'check-in',
            source: 'mobile',
            photoUrl:
              'https://storage.googleapis.com/hrms-global/images/attendance/08936291-d8f4-4429-ac51-2879ea34df43/1752383850351-a2e454fa-7222-404f-bb20-f5cd90be3cd1.jpg',
            faceMatchScore: 0.92,
            faceVerified: true,
            latitude: '20.3494624',
            longitude: '85.8078853',
            locationAddress: 'DLF Cybercity, Bhubaneswar',
            wifiSsid: 'Airtel_Pstech world',
            wifiBssid: '106.215.147.214',
            deviceInfo: 'Android v12, Samsung M12',
            anomalyFlag: false,
            anomalyReason: null,
            createdAt: '2025-07-13T05:17:34.735Z',
          },
          {
            id: '85fc08c0-8154-46c8-bce4-0b8041f15b61',
            timestamp: '2025-07-13T09:45:00.000Z',
            type: 'check-out',
            source: 'mobile',
            photoUrl:
              'https://storage.googleapis.com/hrms-global/images/attendance/08936291-d8f4-4429-ac51-2879ea34df43/1752383913484-3c7d5e4b-f671-4157-9695-3b863c65cc51.jpg',
            faceMatchScore: 0.92,
            faceVerified: true,
            latitude: '20.3494624',
            longitude: '85.8078853',
            locationAddress: 'DLF Cybercity, Bhubaneswar',
            wifiSsid: 'Airtel_Pstech world',
            wifiBssid: '106.215.147.214',
            deviceInfo: 'Android v12, Samsung M12',
            anomalyFlag: false,
            anomalyReason: null,
            createdAt: '2025-07-13T05:18:42.528Z',
          },
          {
            id: '6946e858-9333-4970-a505-3af660e7e611',
            timestamp: '2025-07-13T10:15:00.000Z',
            type: 'check-out',
            source: 'mobile',
            photoUrl:
              'https://storage.googleapis.com/hrms-global/images/attendance/08936291-d8f4-4429-ac51-2879ea34df43/1752383986552-e9f027c0-946d-4885-abf2-7370d8ea4f2c.jpg',
            faceMatchScore: 0.92,
            faceVerified: true,
            latitude: '20.3494624',
            longitude: '85.8078853',
            locationAddress: 'DLF Cybercity, Bhubaneswar',
            wifiSsid: 'Airtel_Pstech world',
            wifiBssid: '106.215.147.214',
            deviceInfo: 'Android v12, Samsung M12',
            anomalyFlag: false,
            anomalyReason: null,
            createdAt: '2025-07-13T05:19:50.622Z',
          },
        ],
        punchInTime: '2025-07-13T09:45:00.000Z',
        lastPunch: '2025-07-13T10:15:00.000Z',
        isOnBreak: false,
        activeBreakSince: null,
        attendanceStatus: 'present',
        workStartTime: '09:00:00',
        graceMinutes: 15,
        lateThresholdMinutes: 30,
        timezone: 'Asia/Kolkata',
      },
    },
  })
  async getTodayLogsByUserOrg(
    @Query('organizationId') organizationId: string,
    @Query('userId') userId: string,
    @GetUser() actor?: User,
  ) {
    // Tenant isolation: never trust a client-supplied organizationId.
    // Derive the target org from the authenticated JWT context, and reject
    // any caller (other than SUPERADMIN) whose org differs from the requested
    // org.
    if (
      actor &&
      !this.isSuperadmin(actor) &&
      actor.organizationId !== organizationId
    ) {
      throw new ForbiddenException('Access denied');
    }
    return this.attendanceService.getTodayLogsByUserOrg(organizationId, userId);
  }

  @Post('break/toggle')
  @ApiOperation({ summary: 'Toggle break state for a checked-in employee' })
  async toggleBreak(@Body() dto: ToggleBreakDto, @GetUser() actor: JwtPayload) {
    if (!actor || actor.organizationId !== dto.organizationId || actor.userId !== dto.userId) {
      throw new ForbiddenException('You can only toggle your own break');
    }
    return this.attendanceService.toggleBreakStatus(dto);
  }

  @Get('break/status')
  @ApiOperation({ summary: 'Get current break status for a user' })
  @ApiQuery({ name: 'organizationId', type: 'string', required: true })
  @ApiQuery({ name: 'userId', type: 'string', required: true })
  async getBreakStatus(
    @Query('organizationId') organizationId: string,
    @Query('userId') userId: string,
    @GetUser() actor?: User,
  ) {
    if (
      actor &&
      !this.isSuperadmin(actor) &&
      actor.organizationId !== organizationId
    ) {
      throw new ForbiddenException('Access denied');
    }
    return this.attendanceService.getCurrentBreakStatus(organizationId, userId);
  }

  @Get('break/live')
  @ApiOperation({
    summary:
      'Get all employees currently on break for live admin dashboard widgets/charts',
  })
  @ApiQuery({ name: 'organizationId', type: 'string', required: true })
  async getLiveBreakOverview(
    @Query('organizationId') organizationId: string,
    @GetUser() actor: JwtPayload,
  ) {
    const roles = actor?.roles?.map((role) => role.roleName) ?? [];
    const isSuperadmin = roles.some((role) => role === 'SUPERADMIN' || role === 'SUPER_ADMIN');
    if (!isSuperadmin &&
        (!actor || actor.organizationId !== organizationId ||
          !roles.some((role) => role === 'ADMIN' || role === 'HR'))) {
      throw new ForbiddenException('Access denied to live break overview');
    }
    return this.attendanceService.getLiveBreakOverview(organizationId);
  }

  // 📅 Get daily attendance summary
  @Get('summary/:userId')
  @ApiOperation({ summary: 'Get User Attendance Summary by Date' })
  @ApiParam({ name: 'userId', type: 'string', description: 'User UUID' })
  @ApiQuery({
    name: 'date',
    required: true,
    type: 'string',
    example: '2025-07-12',
  })
  @ApiResponse({
    status: 200,
    description: 'Daily attendance summary (or null if not found)',
    type: Attendance,
  })
  async getUserAttendance(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query('date') date: string,
  ): Promise<Attendance | null> {
    return this.attendanceService.getDailyAttendance(userId, date);
  }

  @Get('monthly')
  @ApiOperation({ summary: 'Get attendance logs for a user by month' })
  @ApiQuery({
    name: 'userId',
    type: 'string',
    required: true,
    example: '08936291-d8f4-4429-ac51-2879ea34df43',
  })
  @ApiQuery({ name: 'month', type: 'number', required: true, example: 7 }) // July
  @ApiQuery({ name: 'year', type: 'number', required: true, example: 2025 })
  @ApiOkResponse({
    description: 'Attendance list for the given month',
    schema: {
      type: 'array',
      items: { $ref: '#/components/schemas/Attendance' },
    },
  })
  async getMonthlyAttendance(
    @Query('userId') userId: string,
    @Query('month') month: number,
    @Query('year') year: number,
    @Query('organizationId') organizationId: string,
  ) {
    return this.attendanceService.getMonthlyAttendanceByUser(
      userId,
      month,
      year,
      organizationId,
    );
  }

  @Get('daily-stats')
  async getDailyStats(
    @Query('organizationId') organizationId: string,
    @Query('date') dateStr: string, // format: 'YYYY-MM-DD'
  ) {
    if (!organizationId || !dateStr) {
      throw new BadRequestException('Missing organizationId or date');
    }

    return this.attendanceService.getDailyAttendanceStatsWithComparison(
      organizationId,
      dateStr,
    );
  }

  @Get('holidays/financial-year')
  @ApiOperation({ summary: 'Get holidays in a financial year' })
  @ApiQuery({ name: 'organizationId', required: true, type: String })
  @ApiQuery({
    name: 'fromYear',
    required: true,
    type: String,
    description: 'Start year of financial year (e.g., 2025)',
  })
  async getHolidaysForFinancialYear(
    @Query('organizationId') organizationId: string,
    @Query('fromYear') fromYear: string,
    @GetUser() actor: User,
  ) {
    const year = parseInt(fromYear, 10);
    if (!organizationId || isNaN(year)) {
      throw new BadRequestException('Invalid organizationId or fromYear');
    }
    if (!this.isSuperadmin(actor) && actor.organizationId !== organizationId) {
      throw new ForbiddenException('Access denied');
    }

    return this.attendanceService.getHolidaysForFinancialYear(
      organizationId,
      year,
    );
  }

  // ➕ Create holiday
  @Post('holidays')
  @ApiOperation({ summary: 'Create holiday' })
  async createHoliday(@Body() dto: CreateHolidayDto, @GetUser() actor: User) {
    dto.organizationId = actor.organizationId;
    return this.attendanceService.createHoliday(dto);
  }

  // ✏️ Update holiday
  @Put('holidays/:id')
  @ApiOperation({ summary: 'Update holiday' })
  async updateHoliday(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateHolidayDto,
  ) {
    return this.attendanceService.updateHoliday(id, dto);
  }

  // 🗑️ Delete holiday
  @Delete('holidays/:id')
  @ApiOperation({ summary: 'Delete holiday' })
  async deleteHoliday(@Param('id', ParseIntPipe) id: number) {
    await this.attendanceService.deleteHoliday(id);
    return { message: 'Holiday deleted successfully' };
  }

  @Get('by-date')
  @ApiQuery({ name: 'organizationId', required: true })
  @ApiQuery({ name: 'date', required: true, description: 'Format: YYYY-MM-DD' })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    description: 'Page number',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Records per page',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description: 'Search by name or email',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['PRESENT', 'ABSENT', 'HALF_DAY'],
    description: 'Filter by status',
  })
  async getAttendanceByDate(
    @Query('organizationId') organizationId: string,
    @Query('date') date: string,
    @Query('page') page = 1,
    @Query('limit') limit = 20,
    @Query('search') search?: string,
    @Query('status') status?: Attendance['status'],
    @GetUser() actor?: User,
    @Query('departmentId', new ParseUUIDPipe({ optional: true }))
    departmentId?: string,
    @Query('designationId', new ParseUUIDPipe({ optional: true }))
    designationId?: string,
  ) {
    if (
      actor &&
      !this.isSuperadmin(actor) &&
      actor.organizationId !== organizationId
    ) {
      throw new ForbiddenException('Access denied');
    }
    return this.attendanceService.getAttendanceByDateWithFilters(
      organizationId,
      date,
      page,
      limit,
      search,
      status,
      departmentId,
      designationId,
    );
  }

  @Post('process-daily-summary')
  @ApiQuery({
    name: 'date',
    required: false,
    type: 'string',
    example: '2025-07-13',
  })
  @ApiOperation({ summary: 'Generate attendance summary for a specific date' })
  async processSummary(@Query('date') date?: string) {
    // Per-organization processing: with no explicit date, each organization's
    // summary is generated for ITS OWN local "today" (org timezone). An
    // explicit admin date is interpreted as a calendar date in each org's
    // timezone. Never a single hardcoded global timezone.
    await this.attendanceService.generateDailySummariesForAllOrganizations(
      date,
    );
    return { message: 'Summary generated' };
  }

  // ⚠️ View today's anomaly logs
  @Get('anomalies/today')
  @ApiOperation({ summary: "Today's Anomalous Attendance Logs" })
  @ApiResponse({
    status: 200,
    description: 'All logs with anomalies recorded today',
    type: [AttendanceLog],
  })
  async getTodayAnomalies(@GetUser() actor?: User): Promise<AttendanceLog[]> {
    // Organization derived from the authenticated JWT context — never a
    // client-supplied organizationId. SUPERADMIN without an org context
    // receives the legacy platform-wide behavior.
    const organizationId = actor?.organizationId;
    return this.attendanceService.getTodayAnomalies(organizationId);
  }

  @Get('report')
  @ApiOperation({ summary: 'Get attendance report with user filters' })
  @ApiQuery({
    name: 'organizationId',
    type: 'string',
    required: true,
    example: '24facd21-265a-4edd-8fd1-bc69a036f755',
  })
  @ApiQuery({
    name: 'year',
    type: 'number',
    required: true,
    example: 2025,
  })
  @ApiQuery({
    name: 'month',
    type: 'number',
    required: true,
    example: 8,
  })
  @ApiQuery({
    name: 'userIds',
    type: 'string',
    required: false,
    description: 'Comma-separated user IDs or "ALL" for all users',
    example: 'ALL or user1,user2,user3',
  })
  @ApiOkResponse({
    description: 'Attendance report data with user filtering',
    schema: {
      type: 'object',
      properties: {
        reportData: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              userId: { type: 'string' },
              userName: { type: 'string' },
              email: { type: 'string' },
              employeeCode: { type: 'string' },
              totalWorkingDays: { type: 'number' },
              presentDays: { type: 'number' },
              absentDays: { type: 'number' },
              halfDays: { type: 'number' },
              onLeaveDays: { type: 'number' },
              attendancePercentage: { type: 'number' },
              totalWorkingHours: { type: 'number' },
              averageWorkingHours: { type: 'number' },
              dailyRecords: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    date: { type: 'string' },
                    status: { type: 'string' },
                    inTime: { type: 'string' },
                    outTime: { type: 'string' },
                    workingHours: { type: 'number' },
                    isHoliday: { type: 'boolean' },
                    isSunday: { type: 'boolean' },
                  },
                },
              },
            },
          },
        },
        summary: {
          type: 'object',
          properties: {
            totalEmployees: { type: 'number' },
            period: { type: 'string' },
            workingDays: { type: 'number' },
            holidays: { type: 'number' },
          },
        },
      },
    },
  })
  async getAttendanceReport(
    @Query('organizationId') organizationId: string,
    @Query('year') year: number,
    @Query('month') month: number,
    @Query('userIds') userIds: string = 'ALL',
    @GetUser() actor?: User,
  ) {
    if (
      actor &&
      !this.isSuperadmin(actor) &&
      actor.organizationId !== organizationId
    ) {
      throw new ForbiddenException('Access denied');
    }
    return this.attendanceService.getAttendanceReport(
      organizationId,
      year,
      month,
      userIds,
    );
  }
}
