import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import {
  Between,
  DeepPartial,
  In,
  LessThanOrEqual,
  MoreThanOrEqual,
  Repository,
  DataSource,
  EntityManager,
} from 'typeorm';
import { Employee } from '../employee/entities/employee.entity';
import {
  Attendance,
  AttendanceLog,
  BiometricDevice,
  WifiLocation,
  AttendanceSettings,
  Branch,
  AttendanceShift,
} from './entities';
import type {
  AttendanceVerificationMethod,
  AttendanceVerificationStatus,
} from './entities';
import {
  AttendanceVerificationService,
  AuthenticatedAttendanceActor,
} from './attendance-verification.service';
import {
  CreateAttendanceLogDto,
  BypassAttendanceLogDto,
  ToggleBreakDto,
  CreateBiometricDeviceDto,
  CreateWifiLocationDto,
  UpdateWifiLocationDto,
  CreateAttendanceSettingsDto,
  UpdateAttendanceSettingsDto,
  CreateHolidayDto,
  UpdateHolidayDto,
  CreateBranchDto,
  UpdateBranchDto,
  CreateShiftDto,
  UpdateShiftDto,
} from './dto';
import { Common } from '../common/common.service';
import { StorageService } from './storage.service';
import { AttendancePhotoType } from './dto';
import { v4 as uuidv4 } from 'uuid';
import { startOfDay, endOfDay, format as formatLocal } from 'date-fns';
import { toZonedTime, format as formatTZ } from 'date-fns-tz';
import { Holiday, LeaveRequest } from '../leave/entities';
import { DateTime } from 'luxon';
import {
  OfficeTripRequest,
  OfficeTripStatus,
} from '../office-trip/entities/office-trip-request.entity';
import { WfhRequest, EmployeeWorkArrangement } from '../wfh/entities';
import { WfhActivityLog } from '../wfh-monitoring/entities/wfh-activity-log.entity';
import { Timeslip } from '../workflow/timeslip/entities/timeslip.entity';
import { LeaveService } from '../leave/leave.service';
import { AttendanceCalculationService } from './attendance-calculation.service';
import { resolveAttendanceDisplayStatus } from './attendance-display-status';
import { Cron } from '@nestjs/schedule';
import { Organization } from '../auth-core/entities/organization.entity';
import { OrganizationTimezoneService } from '../../shared/organization-timezone.service';
import { MessageGateway } from '../message/message.gateway';

type WorkingDayRuleSource = {
  workingDays?: number[] | null;
  weekdayOffRules?: Record<string, number[]> | null;
};

type ShiftRuleSource = WorkingDayRuleSource & {
  workStartTime: string;
  workEndTime: string;
  halfDayCutoffTime?: string | null;
  graceMinutes?: number | null;
  lateThresholdMinutes?: number | null;
  timezone?: string;
};

@Injectable()
export class AttendanceService {
  private readonly logger = new Logger(AttendanceService.name);

  constructor(
    @InjectDataSource()
    private dataSource: DataSource,
    @InjectRepository(AttendanceLog)
    private attendanceLogRepo: Repository<AttendanceLog>,

    @InjectRepository(Attendance)
    private attendanceRepo: Repository<Attendance>,

    @InjectRepository(BiometricDevice)
    private biometricDeviceRepo: Repository<BiometricDevice>,

    @InjectRepository(WifiLocation)
    private wifiRepo: Repository<WifiLocation>,

    @InjectRepository(AttendanceSettings)
    private attendanceSettingsRepo: Repository<AttendanceSettings>,

    @InjectRepository(LeaveRequest)
    private leaveRequestRepo: Repository<LeaveRequest>,

    @InjectRepository(Holiday)
    private holidayRepo: Repository<Holiday>,

    @InjectRepository(Employee)
    private employeeRepo: Repository<Employee>,

    private readonly common: Common,
    private readonly storageService: StorageService,
    @InjectRepository(Branch)
    private branchRepo: Repository<Branch>,
    @InjectRepository(AttendanceShift)
    private shiftRepo: Repository<AttendanceShift>,
    @InjectRepository(OfficeTripRequest)
    private officeTripRepo: Repository<OfficeTripRequest>,
    @InjectRepository(WfhRequest)
    private wfhRequestRepo: Repository<WfhRequest>,
    @InjectRepository(Timeslip)
    private timeslipRepo: Repository<Timeslip>,
    @InjectRepository(EmployeeWorkArrangement)
    private workArrangementRepo: Repository<EmployeeWorkArrangement>,
    @InjectRepository(WfhActivityLog)
    private wfhActivityLogRepo: Repository<WfhActivityLog>,
    private readonly leaveService: LeaveService,
    private readonly attendanceCalculation: AttendanceCalculationService,
    private readonly timezoneService: OrganizationTimezoneService,
    private readonly verificationService: AttendanceVerificationService,
    @Optional() private readonly messageGateway?: MessageGateway,
  ) {}

  async findEmployeeByUserAndOrg(userId: string, organizationId: string) {
    return this.employeeRepo.findOne({
      where: { userId, organizationId },
      select: ['id', 'userId', 'organizationId'],
    });
  }

  /**
   * Daily cron job: recalculate yesterday's attendance summary.
   *
   * MULTI-TENANT TIMEZONE-AWARE (STEP 4):
   * The old cron computed a single global "yesterday" in Asia/Kolkata and
   * applied it to every organization. That is wrong when organizations span
   * timezones. This cron now enumerates every organization, resolves that
   * organization's OWN timezone, computes ITS local "yesterday", and generates
   * the summary scoped to that organization + date — so dates are never mixed
   * between organizations.
   *
   * Safety properties (unchanged):
   * - Idempotent: safe to rerun for the same date
   * - Preserves approved corrections: the summary logic reads approved
   *   timeslips and applies their corrections
   * - Preserves admin overrides: if admin explicitly set a status, the
   *   daily summary uses the same status branches (leave/holiday/WFH)
   *   that the admin would have used
   */
  @Cron('0 30 19 * * *', { timeZone: 'UTC' })
  async handleDailyAttendanceSummary() {
    const orgRepo = this.dataSource.getRepository(Organization);
    const organizations = await orgRepo.find({ select: ['id'] });

    this.logger.log(
      `Running daily attendance summary across ${organizations.length} organizations (per-org local timezone)`,
    );

    for (const org of organizations) {
      try {
        // Organization-local "yesterday", never mixed across orgs.
        const yesterday = await this.timezoneService.getYesterday(org.id);
        await this.generateDailyAttendanceSummary(yesterday, org.id);
        this.logger.log(
          `Daily attendance summary completed for org ${org.id} (date ${yesterday})`,
        );
      } catch (error) {
        this.logger.error(
          `Daily attendance summary failed for org ${org.id}: ${error.message}`,
          error.stack,
        );
      }
    }
  }

  private normalizeBranchName(name: string): string {
    return name.trim().replace(/\s+/g, ' ');
  }

  private canonicalBranchName(name: string): string {
    return this.normalizeBranchName(name).toLowerCase();
  }

  private normalizeShiftName(name: string): string {
    return name.trim().replace(/\s+/g, ' ');
  }

  private canonicalShiftName(name: string): string {
    return this.normalizeShiftName(name).toLowerCase();
  }

  async createWifiLocation(dto: CreateWifiLocationDto): Promise<WifiLocation> {
    const { organizationId, ...rest } = dto;

    const wifi = this.wifiRepo.create({
      ...rest,
      organization: { id: organizationId },
    });

    return this.wifiRepo.save(wifi);
  }

  async getWifiLocations(organizationId: string): Promise<WifiLocation[]> {
    return this.wifiRepo.find({
      where: { organization: { id: organizationId } },
      order: { createdAt: 'DESC' },
    });
  }

  async updateWifiLocation(
    id: string,
    dto: UpdateWifiLocationDto,
  ): Promise<WifiLocation> {
    const wifi = await this.wifiRepo.findOne({ where: { id } });
    if (!wifi) {
      throw new NotFoundException(`WiFi location with ID ${id} not found`);
    }
    Object.assign(wifi, dto);
    return this.wifiRepo.save(wifi);
  }

  async deleteWifiLocation(id: string): Promise<void> {
    const result = await this.wifiRepo.delete(id);
    if (result.affected === 0) {
      throw new NotFoundException(`WiFi location with ID ${id} not found`);
    }
  }

  async registerBiometricDevice(
    dto: CreateBiometricDeviceDto,
  ): Promise<BiometricDevice> {
    const device = this.biometricDeviceRepo.create(dto);
    return this.biometricDeviceRepo.save(device);
  }

  /**
   * An approved (or still-pending) Office Trip / Client Visit request
   * covering this punch means the employee is intentionally away from
   * their usual office/Wi-Fi — GPS/Wi-Fi/geofence checks should be skipped
   * for the duration of the request instead of raising a false anomaly.
   * Only APPROVED requests bypass validation — a PENDING request does not
   * allow punching from outside the office.
   */
  private async findActiveOfficeTrip(
    organizationId: string,
    userId: string,
    attendanceDate: string,
    punchTime: Date,
    timezone: string,
  ): Promise<OfficeTripRequest | null> {
    const candidates = await this.officeTripRepo.find({
      where: {
        organizationId,
        userId,
        status: OfficeTripStatus.APPROVED,
        fromDate: LessThanOrEqual(attendanceDate),
        toDate: MoreThanOrEqual(attendanceDate),
      },
      order: { createdAt: 'DESC' },
    });
    if (candidates.length === 0) return null;

    const covering = candidates.filter((trip) =>
      this.tripCoversPunchTime(trip, attendanceDate, punchTime, timezone),
    );
    if (covering.length === 0) return null;

    return covering[0];
  }

  private tripCoversPunchTime(
    trip: OfficeTripRequest,
    attendanceDate: string,
    punchTime: Date,
    timezone: string,
  ): boolean {
    const punchLocal = DateTime.fromJSDate(punchTime).setZone(timezone);

    if (trip.startTime && attendanceDate === trip.fromDate) {
      const [h, m, s] = trip.startTime.split(':').map(Number);
      const boundary = DateTime.fromFormat(trip.fromDate, 'yyyy-MM-dd', {
        zone: timezone,
      }).set({ hour: h, minute: m || 0, second: s || 0 });
      if (punchLocal < boundary) return false;
    }

    if (trip.endTime && attendanceDate === trip.toDate) {
      const [h, m, s] = trip.endTime.split(':').map(Number);
      const boundary = DateTime.fromFormat(trip.toDate, 'yyyy-MM-dd', {
        zone: timezone,
      }).set({ hour: h, minute: m || 0, second: s || 0 });
      if (punchLocal > boundary) return false;
    }

    return true;
  }

  /**
   * Finds an approved WFH request covering this punch, which should
   * cause GPS/Wi-Fi/geofence validation to be skipped — mirroring the
   * approved-office-trip exemption logic.
   *
   * Only APPROVED status requests bypass validation — PENDING/REJECTED/CANCELLED
   * do NOT grant location exemption.
   *
   * Employee/organization isolation enforced: only the authenticated employee's
   * own requests in the same organization are considered.
   *
   * WFH requests use date-range (date + endDate); no time-of-day granularity.
   * The request covers the attendance date if: date <= attendanceDate <= endDate.
   * Organization is derived from the user's organization membership.
   */
  private async findActiveWfhRequest(
    organizationId: string,
    userId: string,
    attendanceDate: string,
    /* timezone: string, */ // WFH is date-only; no timezone needed for coverage check
  ): Promise<WfhRequest | null> {
    // Query WFH requests for this user with APPROVED status and date range match.
    // Organization scoping is enforced after fetching by verifying the user's
    // organization matches the requested organizationId.
    const candidates = await this.wfhRequestRepo.find({
      where: {
        user: { id: userId },
        status: 'APPROVED',
        date: LessThanOrEqual(attendanceDate),
        endDate: MoreThanOrEqual(attendanceDate),
      },
      order: { createdAt: 'DESC' },
    });
    if (candidates.length === 0) return null;

    // Verify the user belongs to the requested organization via the employee table.
    const employee = await this.employeeRepo.findOne({
      where: { userId },
      relations: ['organization'],
    });
    if (!employee || employee.organizationId !== organizationId) {
      // User either has no employee record or belongs to a different organization.
      return null;
    }

    // All remaining candidates cover the date and belong to the correct organization.
    return candidates[0];
  }

  /**
   * WFH date coverage check.
   * WFH requests are date-only (no startTime/endTime like office trips).
   * Returns true if the attendanceDate falls within [date, endDate].
   */
  private wfhCoversDate(wfh: WfhRequest, attendanceDate: string): boolean {
    // attendanceDate is 'YYYY-MM-DD' format from the attendance record
    // wfh.date and wfh.endDate are also 'YYYY-MM-DD' from the entity
    return (
      wfh.date <= attendanceDate &&
      attendanceDate <= (wfh.endDate || attendanceDate)
    );
  }

  async logAttendance(
    dto: CreateAttendanceLogDto,
    photoFile?: Express.Multer.File,
    authContext?: {
      actor?: AuthenticatedAttendanceActor;
      sessionFingerprint?: string;
    },
  ): Promise<{
    status: 'success' | 'anomaly';
    data: AttendanceLog;
    reasons?: string[];
  }> {
    const {
      userId,
      organizationId,
      timestamp,
      latitude,
      longitude,
      wifiBssid,
    } = dto;

    // 0️⃣ Cross-org validation: verify the user belongs to this organization
    const userRecord = await this.attendanceLogRepo.findOne({
      where: { user: { id: userId }, organization: { id: organizationId } },
      select: ['id'],
    });
    // Check through employee table as a more reliable cross-reference
    const empBelongsToOrg = await this.employeeRepo.findOne({
      where: { userId, organizationId },
      select: ['id'],
    });
    if (!empBelongsToOrg) {
      throw new ForbiddenException('User does not belong to this organization');
    }

    // Validation toggles are always derived from the org's stored
    // AttendanceSettings, never trusted from the client — otherwise a
    // direct API call (or a client that can't actually perform a check,
    // e.g. a browser with no WiFi SSID/BSSID API) could pass every flag
    // as false/true and bypass what the admin configured.
    const settings = await this.getOrCreateAttendanceSettings(organizationId);
    let enableFaceValidation = settings.enableFaceValidation;
    let enableWifiValidation = settings.enableWifiValidation;
    let enableGPSValidation = settings.enableGpsValidation;

    const punchTime = new Date(timestamp);
    const shiftConfig = await this.resolveShiftConfig(organizationId, userId);
    const shiftTz =
      (shiftConfig as any).timezone || settings.timezone || 'Asia/Kolkata';
    const { windowStart, windowEnd, attendanceDate } = this.computeShiftWindow(
      punchTime,
      shiftConfig.workStartTime,
      shiftConfig.workEndTime,
      shiftTz,
    );
    const isOvernight = this.isOvernightShift(
      shiftConfig.workStartTime,
      shiftConfig.workEndTime,
    );
    const dayBounds = this.getDayBoundsInZone(punchTime, shiftTz);
    const logsWindowStart = isOvernight ? windowStart : dayBounds.start;
    const logsWindowEnd = isOvernight ? windowEnd : dayBounds.end;
    const branchId = shiftConfig.branchId || null;

    // An active Office Trip / Client Visit request (pending or approved)
    // bypasses Wi-Fi/GPS/geofence anomaly checks below for this punch.
    const activeTrip = await this.findActiveOfficeTrip(
      organizationId,
      userId,
      attendanceDate,
      punchTime,
      shiftTz,
    );

    // An approved WFH request covering this date similarly bypasses
    // GPS/Wi-Fi/geofence checks so the employee can punch from home.
    // WFH is date-only; no timezone needed for the coverage check.
    const activeWfh = await this.findActiveWfhRequest(
      organizationId,
      userId,
      attendanceDate,
    );

    // 1️⃣ Determine punch type and validate biometric/WebAuthn verification
    // atomically inside the locked transaction to prevent race conditions and
    // cross-action proof replay (Punch In proof cannot be used for Punch Out).
    let type: 'check-in' | 'check-out' | 'break-start' | 'break-end' =
      'check-in';
    let verificationMethod: AttendanceVerificationMethod = 'NOT_REQUIRED';
    let verificationStatus: AttendanceVerificationStatus = 'NOT_REQUIRED';
    let verifiedAt: Date | null = null;
    let credentialReference: string | null = null;
    let verificationFallbackReason: string | null = null;

    await this.dataSource.transaction(async (manager) => {
      const existingLogs = await manager.find(AttendanceLog, {
        where: {
          user: { id: userId },
          organization: { id: organizationId },
          timestamp: Between(logsWindowStart, logsWindowEnd),
        },
        relations: ['user'],
        order: { timestamp: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });

      if (existingLogs.length > 0) {
        let lastNonBreak: string | undefined;
        for (let i = existingLogs.length - 1; i >= 0; i--) {
          const log = existingLogs[i];
          if (
            (log.type === 'check-in' || log.type === 'check-out') &&
            !log.anomalyFlag
          ) {
            lastNonBreak = log.type;
            break;
          }
        }
        if (lastNonBreak) {
          type = lastNonBreak === 'check-in' ? 'check-out' : 'check-in';
        }
      }

      const resolvedPunchType = type as 'check-in' | 'check-out';
      const resolved = await this.resolvePunchVerification(manager, {
        dto,
        settings,
        photoFile,
        userId,
        organizationId,
        punchType: resolvedPunchType,
        sessionFingerprint: authContext?.sessionFingerprint,
      });
      verificationMethod = resolved.verificationMethod;
      verificationStatus = resolved.verificationStatus;
      verifiedAt = resolved.verifiedAt;
      credentialReference = resolved.credentialReference;
      verificationFallbackReason = resolved.verificationFallbackReason;
    });

    // 2️⃣ Respect check-in / check-out specific validation toggles.
    // When disabled, skip ALL validation for that punch type regardless
    // of the individual wifi/gps/face settings.
    const punchType: string = type;
    if (
      (punchType === 'check-in' && !settings.enableCheckinValidation) ||
      (punchType === 'check-out' && !settings.enableCheckoutValidation)
    ) {
      enableFaceValidation = false;
      enableWifiValidation = false;
      enableGPSValidation = false;
    }

    // 3️⃣ Anomaly Detection
    let anomalyFlag = false;
    const anomalyReasons: string[] = [];

    // 3a. Wi-Fi + GPS
    const locationExempt = !!activeTrip || !!activeWfh;

    // 3a. Wi-Fi + GPS
    if (enableWifiValidation && !locationExempt) {
      if (!wifiBssid) {
        // Required but not supplied (e.g. a web client, which has no way
        // to read the connected network's BSSID) — fail closed rather
        // than silently skipping the check.
        anomalyFlag = true;
        anomalyReasons.push(
          'WiFi validation required but no WiFi network detected',
        );
      } else {
        const knownWifis = await this.wifiRepo.find({
          where: {
            organization: { id: organizationId },
            isActive: true,
          },
          select: ['bssid', 'latitude', 'longitude', 'allowedRadiusMeters'],
        });

        const matchedWifi = knownWifis.find((wifi) => wifi.bssid === wifiBssid);

        if (!matchedWifi) {
          anomalyFlag = true;
          anomalyReasons.push('Unrecognized Wi-Fi');
        } else if (
          enableGPSValidation &&
          latitude != null &&
          longitude != null &&
          matchedWifi.latitude != null &&
          matchedWifi.longitude != null
        ) {
          const distance = this.calculateDistance(
            latitude,
            longitude,
            matchedWifi.latitude,
            matchedWifi.longitude,
          );
          if (
            distance >
            this.resolveGeofenceRadius(matchedWifi.allowedRadiusMeters, 50)
          ) {
            anomalyFlag = true;
            anomalyReasons.push('GPS location mismatch for Wi-Fi');
          }
        }
      }
    }

    // 3c. GPS-only validation against office/branch geofence (primary + alternates)
    if (enableGPSValidation && !locationExempt) {
      if (latitude == null || longitude == null) {
        anomalyFlag = true;
        anomalyReasons.push('GPS location required but not provided');
      } else {
        const gpsOk = this.isWithinAllowedLocations(
          latitude,
          longitude,
          shiftConfig.officeLatitude,
          shiftConfig.officeLongitude,
          shiftConfig.allowedRadiusMeters,
          shiftConfig.altLocations ?? [],
        );
        if (!gpsOk) {
          anomalyFlag = true;
          anomalyReasons.push('GPS outside allowed office radius');
        }
      }
    }

    // 3b. Upload photo to Supabase Storage (private) and optional face match
    let photoKey: string | undefined;
    let signedPhotoUrl: string | undefined;
    let match: { score: number; verified: boolean } | undefined;

    if (photoFile) {
      photoKey = await this.storageService.uploadAttendancePhoto(
        photoFile,
        organizationId,
        userId,
        type === 'check-in'
          ? AttendancePhotoType.CHECKIN
          : AttendancePhotoType.CHECKOUT,
      );
      signedPhotoUrl = await this.storageService.getSignedUrl(photoKey);
    }

    if (enableFaceValidation) {
      if (!signedPhotoUrl) {
        anomalyFlag = true;
        anomalyReasons.push('Face verification required but no photo provided');
      } else {
        match = await this.performFaceMatch(userId, signedPhotoUrl);
        if (!match.verified) {
          anomalyFlag = true;
          anomalyReasons.push(`Face mismatch (score: ${match.score})`);
        }
      }
    }

    // 4️⃣ Save attendance log (even if anomaly)
    const log: DeepPartial<AttendanceLog> = {
      user: { id: userId },
      organization: { id: organizationId },
      timestamp: new Date(timestamp),
      type,
      source: dto.source,
      photoUrl: photoKey, // store only storage key
      latitude,
      longitude,
      locationAddress: dto.locationAddress,
      wifiSsid: dto.wifiSsid,
      wifiBssid: dto.wifiBssid,
      biometricDevice: dto.biometricDeviceId
        ? { id: dto.biometricDeviceId }
        : undefined,
      deviceInfo: dto.deviceInfo,
      verificationMethod,
      verificationStatus,
      verifiedAt,
      credentialReference,
      verificationFallbackReason,
      faceMatchScore: match?.score,
      faceVerified: match?.verified,
      anomalyFlag,
      anomalyReason: anomalyFlag ? anomalyReasons.join(', ') : null,
      branch: branchId ? { id: branchId } : undefined,
      officeTrip: activeTrip ? { id: activeTrip.id } : undefined,
      officeTripId: activeTrip?.id ?? null,
      tripType: activeTrip?.tripType ?? null,
    };

    const created = this.attendanceLogRepo.create(log);
    const saved = await this.attendanceLogRepo.save(created);
    const photoUrl = saved.photoUrl
      ? await this.storageService.getSignedUrl(saved.photoUrl)
      : undefined;

    // 5️⃣ Update attendance summary for the day (ensure dashboard shows data)
    // Only ever built from non-anomalous logs — a rejected/anomalous punch
    // attempt (bad WiFi/GPS/face match) must never count as attendance, so
    // it's excluded here even though the raw log itself was still saved
    // above for audit purposes.
    //
    // CONCURRENCY GUARANTEE:
    // The entire ensure-row → lock → read-locked-state → calculate → write
    // sequence executes inside a single PostgreSQL transaction with
    // SELECT FOR UPDATE on the attendance row. This serializes concurrent
    // attendance writers (punch + timeslip) so that:
    //
    // - An approved timeslip correction is never overwritten by a stale raw
    //   punch that read the timeslip before approval.
    // - A real raw out_time is never erased by an IN-only timeslip that
    //   read a stale null out_time.
    // - working_minutes and status are always derived from the final merged
    //   source fields, not from a stale snapshot.
    await this.dataSource.transaction(async (manager) => {
      // 5a. Ensure the attendance row exists. The atomic ON CONFLICT prevents
      //     the insert-if-not-exists race. We only overwrite processed_at on
      //     conflict — all other fields are untouched.
      await manager
        .createQueryBuilder()
        .insert()
        .into(Attendance)
        .values({
          user: { id: userId } as any,
          organization: { id: organizationId } as any,
          attendanceDate,
          status: 'pending' as any,
          processedAt: new Date(),
        })
        .orUpdate({
          conflict_target: ['user_id', 'attendance_date'],
          overwrite: ['processed_at'],
        })
        .execute();

      // 5b. Lock the row. SELECT FOR UPDATE blocks concurrent attendance
      //     writers until this transaction commits. This is the serialization
      //     point that prevents lost updates.
      const existingAttendance = await manager.findOne(Attendance, {
        where: { user: { id: userId }, attendanceDate },
        lock: { mode: 'pessimistic_write' },
      });

      if (!existingAttendance) return;

      // 5c. Read day logs (inside transaction for consistency).
      const dayLogs = await manager.find(AttendanceLog, {
        where: {
          user: { id: userId },
          organization: { id: organizationId },
          timestamp: Between(logsWindowStart, logsWindowEnd),
          anomalyFlag: false,
        },
        order: { timestamp: 'ASC' },
      });

      if (dayLogs.length > 0) {
        const sortedLogs = [...dayLogs].sort(
          (a, b) =>
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
        );

        // Filter to punch-only logs for attendance calculation.
        const punchLogs = sortedLogs.filter(
          (l) => l.type === 'check-in' || l.type === 'check-out',
        );

        const inLog = sortedLogs[0];

        // Check for an approved timeslip inside the locked transaction.
        let timeslipCorrectedIn: Date | null = null;
        let timeslipCorrectedOut: Date | null = null;
        let timeslipMissingType: 'IN' | 'OUT' | 'BOTH' | null = null;
        try {
          const approvedTimeslip = await manager.findOne(Timeslip, {
            where: {
              employee: { userId },
              date: attendanceDate,
              status: 'APPROVED' as any,
            },
          });
          if (approvedTimeslip) {
            timeslipMissingType = approvedTimeslip.missing_type;
            if (approvedTimeslip.corrected_in) {
              timeslipCorrectedIn = new Date(approvedTimeslip.corrected_in);
            }
            if (approvedTimeslip.corrected_out) {
              timeslipCorrectedOut = new Date(approvedTimeslip.corrected_out);
            }
          }
        } catch {
          // Timeslip table may not exist in all deployments — safe to ignore
        }

        // Use the authoritative resolution for effective punches
        const { effectiveIn, effectiveOut, hasClockOut } =
          this.attendanceCalculation.resolveEffectivePunches(
            sortedLogs,
            timeslipCorrectedIn,
            timeslipCorrectedOut,
            timeslipMissingType,
          );

        // For photo/GPS/verification data, use the actual punch logs (not timeslip-corrected)
        const punchInLog = punchLogs[0] ?? inLog;
        const punchOutLog =
          punchLogs.length > 1 ? punchLogs[punchLogs.length - 1] : null;

        const workingMinutes =
          this.attendanceCalculation.calculateWorkingMinutes(
            effectiveIn,
            effectiveOut,
          );

        const tripLog = [...sortedLogs].reverse().find((l) => l.officeTripId);

        const calcResult = this.attendanceCalculation.determineAttendanceStatus(
          workingMinutes,
          hasClockOut,
          shiftConfig,
          effectiveIn,
        );

        // Write all fields in a single UPDATE inside the same transaction.
        await manager.update(Attendance, existingAttendance.id, {
          inTime: effectiveIn,
          outTime: effectiveOut,
          workingMinutes: Math.max(0, workingMinutes),
          status: calcResult.status,
          completionStatus: calcResult.completionStatus,
          punctualityStatus: calcResult.punctualityStatus,
          inPhotoUrl: inLog.photoUrl ?? undefined,
          inLatitude: inLog.latitude,
          inLongitude: inLog.longitude,
          inLocationAddress: inLog.locationAddress,
          inWifiSsid: inLog.wifiSsid,
          inWifiBssid: inLog.wifiBssid,
          inDeviceInfo: inLog.deviceInfo,
          inVerificationMethod: punchInLog?.verificationMethod ?? null,
          inVerificationStatus: punchInLog?.verificationStatus ?? null,
          inVerifiedAt: punchInLog?.verifiedAt ?? null,
          inCredentialReference: punchInLog?.credentialReference ?? null,
          inFallbackReason: punchInLog?.verificationFallbackReason ?? null,
          outPhotoUrl:
            hasClockOut && punchOutLog?.photoUrl
              ? punchOutLog.photoUrl
              : undefined,
          outLatitude: hasClockOut ? punchOutLog?.latitude : undefined,
          outLongitude: hasClockOut ? punchOutLog?.longitude : undefined,
          outLocationAddress: hasClockOut
            ? punchOutLog?.locationAddress
            : undefined,
          outWifiSsid: hasClockOut ? punchOutLog?.wifiSsid : undefined,
          outWifiBssid: hasClockOut ? punchOutLog?.wifiBssid : undefined,
          outDeviceInfo: hasClockOut ? punchOutLog?.deviceInfo : undefined,
          outVerificationMethod: hasClockOut
            ? (punchOutLog?.verificationMethod ?? null)
            : null,
          outVerificationStatus: hasClockOut
            ? (punchOutLog?.verificationStatus ?? null)
            : null,
          outVerifiedAt: hasClockOut
            ? (punchOutLog?.verifiedAt ?? null)
            : null,
          outCredentialReference: hasClockOut
            ? (punchOutLog?.credentialReference ?? null)
            : null,
          outFallbackReason: hasClockOut
            ? (punchOutLog?.verificationFallbackReason ?? null)
            : null,
          anomalyFlag: false,
          anomalyReason: undefined,
          branch: branchId ? { id: branchId } : undefined,
          officeTrip: tripLog?.officeTripId
            ? { id: tripLog.officeTripId }
            : undefined,
          officeTripId: tripLog?.officeTripId ?? null,
          tripType: tripLog?.tripType ?? null,
          processedAt: new Date(),
        });
      } else {
        // All logs for this day are anomalous (or no valid logs).
        // Check if there ARE any attendance_logs (anomalous or not) for this day.
        const anyLogsExist = await manager.findOne(AttendanceLog, {
          where: {
            user: { id: userId },
            organization: { id: organizationId },
            timestamp: Between(logsWindowStart, logsWindowEnd),
          },
        });

        if (anyLogsExist) {
          // There ARE logs but all are anomalous — mark attendance as anomalous
          await manager.update(Attendance, existingAttendance.id, {
            status: 'absent' as any,
            anomalyFlag: true,
            anomalyReason: 'All attendance logs flagged as anomalous',
            processedAt: new Date(),
          });
        }
        // If no logs at all, leave as 'pending' (truly no data)
      }
    });

    // The committed log (including check-out while on break) invalidates
    // the live snapshot. Rejected/anomalous logs cannot change live state.
    if (!anomalyFlag) this.messageGateway?.emitAttendanceChanged?.(organizationId, userId, saved.type !== 'check-in');
    // 6️⃣ Respond to frontend
    const responseData = {
      ...saved,
      photoUrl: photoUrl ?? null,
    };

    return anomalyFlag
      ? {
          status: 'anomaly',
          data: responseData,
          reasons: anomalyReasons,
        }
      : {
          status: 'success',
          data: responseData,
        };
  }

  /**
   * Bypass attendance logging - allows admin to explicitly record a punch
   * with a specific type (check-in or check-out) for any employee in their organization.
   * This bypasses the automatic punch type determination and validation rules.
   */
  private async resolvePunchVerification(
    manager: EntityManager,
    params: {
      dto: { verificationProofToken?: string; fallbackProofToken?: string };
      settings: AttendanceSettings;
      photoFile?: Express.Multer.File;
      userId: string;
      organizationId: string;
      punchType: 'check-in' | 'check-out';
      sessionFingerprint?: string;
    },
  ): Promise<{
    verificationMethod: AttendanceVerificationMethod;
    verificationStatus: AttendanceVerificationStatus;
    verifiedAt: Date | null;
    credentialReference: string | null;
    verificationFallbackReason: string | null;
  }> {
    const {
      dto,
      settings,
      photoFile,
      userId,
      organizationId,
      punchType,
      sessionFingerprint,
    } = params;
    const isCheckin = punchType === 'check-in';
    const punchTypeValidationEnabled = isCheckin
      ? settings.enableCheckinValidation
      : settings.enableCheckoutValidation;
    const biometricPolicyEnabledForAction =
      Boolean(settings.enableBiometricVerification) &&
      Boolean(
        isCheckin
          ? settings.requireBiometricOnCheckin
          : settings.requireBiometricOnCheckout,
      );

    if (dto.verificationProofToken) {
      const consumed = await this.verificationService.consumeProofToken(
        manager,
        {
          token: dto.verificationProofToken,
          userId,
          organizationId,
          sessionFingerprint,
          expectedAction: punchType,
        },
      );
      return {
        verificationMethod: consumed.verificationMethod,
        verificationStatus: 'VERIFIED',
        verifiedAt: consumed.verifiedAt,
        credentialReference: consumed.credentialId,
        verificationFallbackReason: null,
      };
    }

    if (!biometricPolicyEnabledForAction) {
      return {
        verificationMethod: settings.enableFaceValidation
          ? 'SELFIE_ONLY'
          : 'NOT_REQUIRED',
        verificationStatus: 'NOT_REQUIRED',
        verifiedAt: null,
        credentialReference: null,
        verificationFallbackReason: 'POLICY_DISABLED',
      };
    }

    if (!punchTypeValidationEnabled) {
      return {
        verificationMethod: 'NOT_REQUIRED',
        verificationStatus: 'NOT_REQUIRED',
        verifiedAt: null,
        credentialReference: null,
        verificationFallbackReason: 'POLICY_EXCEPTION',
      };
    }

    if (dto.fallbackProofToken) {
      const consumedFallback =
        await this.verificationService.consumeFallbackProofToken(manager, {
          token: dto.fallbackProofToken,
          userId,
          organizationId,
          sessionFingerprint,
          expectedAction: punchType,
        });
      if (!photoFile) {
        throw new BadRequestException(
          'A selfie photo is required when falling back from biometric verification.',
        );
      }
      return {
        verificationMethod: 'SELFIE_ONLY',
        verificationStatus: 'FALLBACK_SELFIE',
        verifiedAt: null,
        credentialReference: null,
        verificationFallbackReason: consumedFallback.fallbackReason,
      };
    }

    const activeException =
      await this.verificationService.getActiveBiometricException(
        organizationId,
        userId,
      );
    if (activeException) {
      if (settings.enableFaceValidation && !photoFile) {
        throw new BadRequestException(
          'A selfie photo is required to complete HR-exempt attendance.',
        );
      }
      return {
        verificationMethod: photoFile ? 'SELFIE_ONLY' : 'NOT_REQUIRED',
        verificationStatus: 'FALLBACK_SELFIE',
        verifiedAt: null,
        credentialReference: activeException.id,
        verificationFallbackReason: 'HR_AUTHORIZED_EXCEPTION',
      };
    }

    throw new ForbiddenException(
      'Biometric or server-authorized fallback proof is required before punching.',
    );
  }

  async logAttendanceBypass(
    dto: BypassAttendanceLogDto,
    photoFile?: Express.Multer.File,
    actorId?: string,
    authContext?: {
      sessionFingerprint?: string;
      enforceBiometricVerification?: boolean;
    },
  ): Promise<{
    status: 'success' | 'anomaly';
    data: AttendanceLog;
    reasons?: string[];
  }> {
    const {
      userId,
      organizationId,
      timestamp,
      latitude,
      longitude,
      wifiBssid,
      type: explicitType,
      reason,
      source,
    } = dto;

    // 0️⃣ Cross-org validation: verify the target user belongs to this organization
    const empBelongsToOrg = await this.employeeRepo.findOne({
      where: { userId, organizationId },
      select: ['id'],
    });
    if (!empBelongsToOrg) {
      throw new ForbiddenException('Target user does not belong to this organization');
    }

    // Validation toggles are always derived from the org's stored
    // AttendanceSettings, never trusted from the client
    const settings = await this.getOrCreateAttendanceSettings(organizationId);
    let enableFaceValidation = settings.enableFaceValidation;
    let enableWifiValidation = settings.enableWifiValidation;
    let enableGPSValidation = settings.enableGpsValidation;

    const punchTime = new Date(timestamp);
    const shiftConfig = await this.resolveShiftConfig(organizationId, userId);
    const shiftTz =
      (shiftConfig as any).timezone || settings.timezone || 'Asia/Kolkata';
    const { windowStart, windowEnd, attendanceDate } = this.computeShiftWindow(
      punchTime,
      shiftConfig.workStartTime,
      shiftConfig.workEndTime,
      shiftTz,
    );
    const isOvernight = this.isOvernightShift(
      shiftConfig.workStartTime,
      shiftConfig.workEndTime,
    );
    const dayBounds = this.getDayBoundsInZone(punchTime, shiftTz);
    const logsWindowStart = isOvernight ? windowStart : dayBounds.start;
    const logsWindowEnd = isOvernight ? windowEnd : dayBounds.end;
    const branchId = shiftConfig.branchId || null;

    // An active Office Trip / Client Visit request bypasses Wi-Fi/GPS/geofence anomaly checks
    const activeTrip = await this.findActiveOfficeTrip(
      organizationId,
      userId,
      attendanceDate,
      punchTime,
      shiftTz,
    );

    // An approved WFH request covering this date similarly bypasses GPS/Wi-Fi/geofence checks
    const activeWfh = await this.findActiveWfhRequest(
      organizationId,
      userId,
      attendanceDate,
    );

    // 1️⃣ Use explicit punch type from bypass request (no auto-determination)
    const type: 'check-in' | 'check-out' | 'break-start' | 'break-end' = explicitType;

    // 2️⃣ Respect check-in / check-out specific validation toggles
    const punchType: string = type;
    if (
      (punchType === 'check-in' && !settings.enableCheckinValidation) ||
      (punchType === 'check-out' && !settings.enableCheckoutValidation)
    ) {
      enableFaceValidation = false;
      enableWifiValidation = false;
      enableGPSValidation = false;
    }

    // 3️⃣ Anomaly Detection (same as regular log)
    let anomalyFlag = false;
    const anomalyReasons: string[] = [];

    const locationExempt = !!activeTrip || !!activeWfh;

    if (enableWifiValidation && !locationExempt) {
      if (!wifiBssid) {
        anomalyFlag = true;
        anomalyReasons.push('WiFi validation required but no WiFi network detected');
      } else {
        const knownWifis = await this.wifiRepo.find({
          where: {
            organization: { id: organizationId },
            isActive: true,
          },
          select: ['bssid', 'latitude', 'longitude', 'allowedRadiusMeters'],
        });

        const matchedWifi = knownWifis.find((wifi) => wifi.bssid === wifiBssid);

        if (!matchedWifi) {
          anomalyFlag = true;
          anomalyReasons.push('Unrecognized Wi-Fi');
        } else if (
          enableGPSValidation &&
          latitude != null &&
          longitude != null &&
          matchedWifi.latitude != null &&
          matchedWifi.longitude != null
        ) {
          const distance = this.calculateDistance(
            latitude,
            longitude,
            matchedWifi.latitude,
            matchedWifi.longitude,
          );
          if (
            distance >
            this.resolveGeofenceRadius(matchedWifi.allowedRadiusMeters, 50)
          ) {
            anomalyFlag = true;
            anomalyReasons.push('GPS location mismatch for Wi-Fi');
          }
        }
      }
    }

    if (enableGPSValidation && !locationExempt) {
      if (latitude == null || longitude == null) {
        anomalyFlag = true;
        anomalyReasons.push('GPS location required but not provided');
      } else {
        const gpsOk = this.isWithinAllowedLocations(
          latitude,
          longitude,
          shiftConfig.officeLatitude,
          shiftConfig.officeLongitude,
          shiftConfig.allowedRadiusMeters,
          shiftConfig.altLocations ?? [],
        );
        if (!gpsOk) {
          anomalyFlag = true;
          anomalyReasons.push('GPS outside allowed office radius');
        }
      }
    }

    // 3b. Upload photo to Cloudinary Storage
    let photoKey: string | undefined;
    let signedPhotoUrl: string | undefined;
    let match: { score: number; verified: boolean } | undefined;

    if (photoFile) {
      photoKey = await this.storageService.uploadAttendancePhoto(
        photoFile,
        organizationId,
        userId,
        type === 'check-in'
          ? AttendancePhotoType.CHECKIN
          : AttendancePhotoType.CHECKOUT,
      );
      signedPhotoUrl = await this.storageService.getSignedUrl(photoKey);
    }

    if (enableFaceValidation) {
      if (!signedPhotoUrl) {
        anomalyFlag = true;
        anomalyReasons.push('Face verification required but no photo provided');
      } else {
        match = await this.performFaceMatch(userId, signedPhotoUrl);
        if (!match.verified) {
          anomalyFlag = true;
          anomalyReasons.push(`Face mismatch (score: ${match.score})`);
        }
      }
    }

    let verificationMethod: AttendanceVerificationMethod = 'NOT_REQUIRED';
    let verificationStatus: AttendanceVerificationStatus = 'NOT_REQUIRED';
    let verifiedAt: Date | null = null;
    let credentialReference: string | null = null;
    let verificationFallbackReason: string | null = 'ADMIN_BYPASS';

    if (
      authContext?.enforceBiometricVerification ||
      dto.verificationProofToken ||
      dto.fallbackProofToken
    ) {
      await this.dataSource.transaction(async (manager) => {
        const resolved = await this.resolvePunchVerification(manager, {
          dto,
          settings,
          photoFile,
          userId,
          organizationId,
          punchType: explicitType,
          sessionFingerprint: authContext?.sessionFingerprint,
        });
        verificationMethod = resolved.verificationMethod;
        verificationStatus = resolved.verificationStatus;
        verifiedAt = resolved.verifiedAt;
        credentialReference = resolved.credentialReference;
        verificationFallbackReason = resolved.verificationFallbackReason;
      });
    }

    // 4️⃣ Save attendance log
    const log: DeepPartial<AttendanceLog> = {
      user: { id: userId },
      organization: { id: organizationId },
      timestamp: new Date(timestamp),
      type,
      source: source || 'manual',
      photoUrl: photoKey,
      latitude,
      longitude,
      locationAddress: dto.locationAddress,
      wifiSsid: dto.wifiSsid,
      wifiBssid: dto.wifiBssid,
      biometricDevice: dto.biometricDeviceId
        ? { id: dto.biometricDeviceId }
        : undefined,
      deviceInfo: dto.deviceInfo || `Bypass by ${actorId || 'admin'}${reason ? ` - ${reason}` : ''}`,
      verificationMethod,
      verificationStatus,
      verifiedAt,
      credentialReference,
      verificationFallbackReason,
      faceMatchScore: match?.score,
      faceVerified: match?.verified,
      anomalyFlag,
      anomalyReason: anomalyFlag ? anomalyReasons.join(', ') : null,
      branch: branchId ? { id: branchId } : undefined,
      officeTrip: activeTrip ? { id: activeTrip.id } : undefined,
      officeTripId: activeTrip?.id ?? null,
      tripType: activeTrip?.tripType ?? null,
    };

    const created = this.attendanceLogRepo.create(log);
    const saved = await this.attendanceLogRepo.save(created);
    const photoUrl = saved.photoUrl
      ? await this.storageService.getSignedUrl(saved.photoUrl)
      : undefined;

    // 5️⃣ Update attendance summary for the day
    await this.dataSource.transaction(async (manager) => {
      await manager
        .createQueryBuilder()
        .insert()
        .into(Attendance)
        .values({
          user: { id: userId } as any,
          organization: { id: organizationId } as any,
          attendanceDate,
          status: 'pending' as any,
          processedAt: new Date(),
        })
        .orUpdate({
          conflict_target: ['user_id', 'attendance_date'],
          overwrite: ['processed_at'],
        })
        .execute();

      const existingAttendance = await manager.findOne(Attendance, {
        where: { user: { id: userId }, attendanceDate },
        lock: { mode: 'pessimistic_write' },
      });

      if (!existingAttendance) return;

      const dayLogs = await manager.find(AttendanceLog, {
        where: {
          user: { id: userId },
          organization: { id: organizationId },
          timestamp: Between(logsWindowStart, logsWindowEnd),
          anomalyFlag: false,
        },
        order: { timestamp: 'ASC' },
      });

      if (dayLogs.length > 0) {
        const sortedLogs = [...dayLogs].sort(
          (a, b) =>
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
        );

        const punchLogs = sortedLogs.filter(
          (l) => l.type === 'check-in' || l.type === 'check-out',
        );

        const inLog = sortedLogs[0];

        let timeslipCorrectedIn: Date | null = null;
        let timeslipCorrectedOut: Date | null = null;
        let timeslipMissingType: 'IN' | 'OUT' | 'BOTH' | null = null;
        try {
          const approvedTimeslip = await manager.findOne(Timeslip, {
            where: {
              employee: { userId },
              date: attendanceDate,
              status: 'APPROVED' as any,
            },
          });
          if (approvedTimeslip) {
            timeslipMissingType = approvedTimeslip.missing_type;
            if (approvedTimeslip.corrected_in) {
              timeslipCorrectedIn = new Date(approvedTimeslip.corrected_in);
            }
            if (approvedTimeslip.corrected_out) {
              timeslipCorrectedOut = new Date(approvedTimeslip.corrected_out);
            }
          }
        } catch {
          // Timeslip table may not exist in all deployments
        }

        const { effectiveIn, effectiveOut, hasClockOut } =
          this.attendanceCalculation.resolveEffectivePunches(
            sortedLogs,
            timeslipCorrectedIn,
            timeslipCorrectedOut,
            timeslipMissingType,
          );

        const punchInLog = punchLogs[0] ?? inLog;
        const punchOutLog =
          punchLogs.length > 1 ? punchLogs[punchLogs.length - 1] : null;

        const workingMinutes =
          this.attendanceCalculation.calculateWorkingMinutes(
            effectiveIn,
            effectiveOut,
          );

        const tripLog = [...sortedLogs].reverse().find((l) => l.officeTripId);

        const calcResult = this.attendanceCalculation.determineAttendanceStatus(
          workingMinutes,
          hasClockOut,
          shiftConfig,
          effectiveIn,
        );

        await manager.update(Attendance, existingAttendance.id, {
          inTime: effectiveIn,
          outTime: effectiveOut,
          workingMinutes: Math.max(0, workingMinutes),
          status: calcResult.status,
          completionStatus: calcResult.completionStatus,
          punctualityStatus: calcResult.punctualityStatus,
          inPhotoUrl: inLog.photoUrl ?? undefined,
          inLatitude: inLog.latitude,
          inLongitude: inLog.longitude,
          inLocationAddress: inLog.locationAddress,
          inWifiSsid: inLog.wifiSsid,
          inWifiBssid: inLog.wifiBssid,
          inDeviceInfo: inLog.deviceInfo,
          inVerificationMethod: punchInLog?.verificationMethod ?? null,
          inVerificationStatus: punchInLog?.verificationStatus ?? null,
          inVerifiedAt: punchInLog?.verifiedAt ?? null,
          inCredentialReference: punchInLog?.credentialReference ?? null,
          inFallbackReason: punchInLog?.verificationFallbackReason ?? null,
          outPhotoUrl:
            hasClockOut && punchOutLog?.photoUrl
              ? punchOutLog.photoUrl
              : undefined,
          outLatitude: hasClockOut ? punchOutLog?.latitude : undefined,
          outLongitude: hasClockOut ? punchOutLog?.longitude : undefined,
          outLocationAddress: hasClockOut
            ? punchOutLog?.locationAddress
            : undefined,
          outWifiSsid: hasClockOut ? punchOutLog?.wifiSsid : undefined,
          outWifiBssid: hasClockOut ? punchOutLog?.wifiBssid : undefined,
          outDeviceInfo: hasClockOut ? punchOutLog?.deviceInfo : undefined,
          outVerificationMethod: hasClockOut
            ? (punchOutLog?.verificationMethod ?? null)
            : null,
          outVerificationStatus: hasClockOut
            ? (punchOutLog?.verificationStatus ?? null)
            : null,
          outVerifiedAt: hasClockOut
            ? (punchOutLog?.verifiedAt ?? null)
            : null,
          outCredentialReference: hasClockOut
            ? (punchOutLog?.credentialReference ?? null)
            : null,
          outFallbackReason: hasClockOut
            ? (punchOutLog?.verificationFallbackReason ?? null)
            : null,
          anomalyFlag: false,
          anomalyReason: undefined,
          branch: branchId ? { id: branchId } : undefined,
          officeTrip: tripLog?.officeTripId
            ? { id: tripLog.officeTripId }
            : undefined,
          officeTripId: tripLog?.officeTripId ?? null,
          tripType: tripLog?.tripType ?? null,
          processedAt: new Date(),
        });
      } else {
        const anyLogsExist = await manager.findOne(AttendanceLog, {
          where: {
            user: { id: userId },
            organization: { id: organizationId },
            timestamp: Between(logsWindowStart, logsWindowEnd),
          },
        });

        if (anyLogsExist) {
          await manager.update(Attendance, existingAttendance.id, {
            status: 'absent' as any,
            anomalyFlag: true,
            anomalyReason: 'All attendance logs flagged as anomalous',
            processedAt: new Date(),
          });
        }
      }
    });

    if (!anomalyFlag) this.messageGateway?.emitAttendanceChanged?.(organizationId, userId, saved.type !== 'check-in');
    // 6️⃣ Respond to frontend
    const responseData = {
      ...saved,
      photoUrl: photoUrl ?? null,
    };

    return anomalyFlag
      ? {
          status: 'anomaly',
          data: responseData,
          reasons: anomalyReasons,
        }
      : {
          status: 'success',
          data: responseData,
        };
  }

  async getAttendanceByDateWithFilters(
    organizationId: string,
    date: string,
    page = 1,
    limit = 20,
    search?: string,
    status?: Attendance['status'] | 'all' | string,
    departmentId?: string,
    designationId?: string,
  ) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 20));
    const reportTz =
      await this.timezoneService.getOrganizationTimezone(organizationId);
    const normalizedDate = this.normalizeAttendanceDate(date, reportTz);
    const normalizedStatus = this.normalizeAttendanceStatus(status);

    const query = this.attendanceRepo
      .createQueryBuilder('att')
      .distinct(true)
      .leftJoinAndSelect('att.user', 'user')
      .leftJoin(
        'employees',
        'emp',
        'emp.user_id = user.user_id AND emp.organization_id = :organizationId',
        { organizationId },
      ) // join employees table
      .where('att.organization_id = :organizationId', { organizationId })
      .andWhere('att.attendanceDate = :date', { date: normalizedDate });

    if (departmentId)
      query.andWhere('emp.department_id = :departmentId', { departmentId });
    if (designationId)
      query.andWhere('emp.designation_id = :designationId', { designationId });

    if (normalizedStatus && normalizedStatus !== 'all') {
      query.andWhere('att.status = :status', { status: normalizedStatus });
    }

    if (search) {
      query.andWhere(
        `(user.firstName ILIKE :search OR user.middleName ILIKE :search OR user.lastName ILIKE :search OR user.email ILIKE :search OR emp.employee_code ILIKE :search)`,
        { search: `%${search}%` },
      );
    }

    const total = await query.getCount();

    query
      .addSelect([
        'emp.employee_code AS "employeeCode"',
        'emp.photo_url AS "photoUrl"',
        'emp.passport_photo_url AS "passportPhotoUrl"',
        'emp.first_name AS "empFirstName"',
        'emp.middle_name AS "empMiddleName"',
        'emp.last_name AS "empLastName"',
      ])
      .orderBy('att.inTime', 'ASC')
      .skip((safePage - 1) * safeLimit)
      .take(safeLimit);

    const rawResults = await query.getRawAndEntities();
    const records = rawResults.entities;
    const raw = rawResults.raw;

    // Build a map of raw data by attendance ID to avoid index-based alignment
    const rawMap = new Map<string, Record<string, unknown>>();
    for (const row of raw) {
      const id = String(row.att_id ?? '');
      if (id) rawMap.set(id, row);
    }

    const formatTime = (date?: Date): string | undefined => {
      if (!date) return undefined;

      // Convert the UTC instant to the organization's business timezone.
      const local = DateTime.fromJSDate(date, { zone: 'utc' }).setZone(
        reportTz,
      );

      const hours = local.hour.toString().padStart(2, '0');
      const minutes = local.minute.toString().padStart(2, '0');
      const suffix = local.hour >= 12 ? 'PM' : 'AM';
      const formattedHour = (local.hour % 12 || 12).toString().padStart(2, '0');

      return `${formattedHour}:${minutes} ${suffix}`;
    };

    const results = await Promise.all(
      records.map(async (att) => {
        const rawRow = rawMap.get(att.id) ?? {};
        const profileImageKey =
          (rawRow.passportPhotoUrl as string | null) ??
          (rawRow.photoUrl as string | null);
        const profileImageSigned =
          profileImageKey && !profileImageKey.startsWith('http')
            ? await this.storageService
                .getSignedUrl(profileImageKey)
                .catch(() => null)
            : profileImageKey;

        const inSigned =
          att.inPhotoUrl && !att.inPhotoUrl.startsWith('http')
            ? await this.storageService
                .getSignedUrl(att.inPhotoUrl)
                .catch(() => null)
            : att.inPhotoUrl;

        const outSigned =
          att.outPhotoUrl && !att.outPhotoUrl.startsWith('http')
            ? await this.storageService
                .getSignedUrl(att.outPhotoUrl)
                .catch(() => null)
            : att.outPhotoUrl;

        // `employees` (HR profile) is the accurate name source; `users`
        // (raw login identity) is often left at its account-creation
        // default (e.g. "Admin" for accounts created via an admin invite).
        const empFirstName = rawRow.empFirstName as string | null;
        const userName = empFirstName
          ? [empFirstName, rawRow.empMiddleName, rawRow.empLastName]
              .filter(Boolean)
              .join(' ')
          : [att.user?.firstName, att.user?.middleName, att.user?.lastName]
              .filter(Boolean)
              .join(' ');

        const workedMinutes = att.workingMinutes ?? 0;
        const displayStatus = resolveAttendanceDisplayStatus(att);

        return {
          userId: att.user?.id ?? null,
          userName,
          email: att.user?.email ?? null,

          employeeCode: String(rawRow.employeeCode ?? ''),
          profileImage: profileImageKey,
          profileImageSigned,

          status: displayStatus,
          rawStatus: att.status,
          completionStatus: att.completionStatus ?? null,
          punctualityStatus: att.punctualityStatus ?? null,
          workingMinutes: workedMinutes,

          inTime: formatTime(att.inTime),
          inPhotoUrl: att.inPhotoUrl,
          inPhotoUrlSigned: inSigned,
          inLatitude: att.inLatitude,
          inLongitude: att.inLongitude,
          inLocationAddress: att.inLocationAddress,
          inWifiSsid: att.inWifiSsid,
          inWifiBssid: att.inWifiBssid,
          inDeviceInfo: att.inDeviceInfo,

          outTime: formatTime(att.outTime),
          outPhotoUrl: att.outPhotoUrl,
          outPhotoUrlSigned: outSigned,
          outLatitude: att.outLatitude,
          outLongitude: att.outLongitude,
          outLocationAddress: att.outLocationAddress,
          outWifiSsid: att.outWifiSsid,
          outWifiBssid: att.outWifiBssid,
          outDeviceInfo: att.outDeviceInfo,

          inVerificationMethod: att.inVerificationMethod ?? null,
          inVerificationStatus: att.inVerificationStatus ?? null,
          inVerifiedAt: att.inVerifiedAt ?? null,
          inFallbackReason: att.inFallbackReason ?? null,
          outVerificationMethod: att.outVerificationMethod ?? null,
          outVerificationStatus: att.outVerificationStatus ?? null,
          outVerifiedAt: att.outVerifiedAt ?? null,
          outFallbackReason: att.outFallbackReason ?? null,

          anomalyFlag: att.anomalyFlag,
          anomalyReason: att.anomalyReason,

          officeTripId: att.officeTripId ?? null,
          tripType: att.tripType ?? null,
        };
      }),
    );

    return {
      results,
      pagination: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: total === 0 ? 0 : Math.ceil(total / safeLimit),
      },
    };
  }

  private normalizeAttendanceDate(
    dateInput: string,
    timezone = 'Asia/Kolkata',
  ): string {
    const trimmed = (dateInput || '').trim();
    if (!trimmed) return trimmed;

    const parsedIso = DateTime.fromISO(trimmed, { zone: timezone });
    if (parsedIso.isValid) {
      return parsedIso.toFormat('yyyy-MM-dd');
    }

    const parsedJsDate = new Date(trimmed);
    if (!Number.isNaN(parsedJsDate.getTime())) {
      return DateTime.fromJSDate(parsedJsDate)
        .setZone(timezone)
        .toFormat('yyyy-MM-dd');
    }

    return trimmed;
  }

  private normalizeAttendanceStatus(
    status?: Attendance['status'] | 'all' | string,
  ): Attendance['status'] | 'all' | undefined {
    if (!status) return undefined;

    const normalized = status.toString().trim().toLowerCase();
    if (!normalized) return undefined;

    if (normalized === 'all') return 'all';

    const canonical = normalized.replace(/[_\s]+/g, '-');
    const statusMap: Record<string, Attendance['status']> = {
      present: 'present',
      absent: 'absent',
      late: 'late',
      holiday: 'holiday',
      weekend: 'weekend',
      'half-day': 'half-day',
      halfday: 'half-day',
      'on-leave': 'on-leave',
      onleave: 'on-leave',
      'work-from-home': 'work-from-home',
      workfromhome: 'work-from-home',
      wfh: 'work-from-home',
    };

    return statusMap[canonical];
  }

  async getDailyAttendanceStatsWithComparison(
    organizationId: string,
    dateStr: string,
  ) {
    const settings = await this.getOrCreateAttendanceSettings(organizationId);
    const tz = settings.timezone || 'Asia/Kolkata';
    const [wh, wm] = (settings.workStartTime || '09:00').split(':').map(Number);
    const totalLateMinutes =
      (settings.graceMinutes || 15) + (settings.lateThresholdMinutes || 30);
    // Late cutoff (shift start + grace + late threshold) computed in the
    // company's OWN timezone — not the server's — so it stays correct no
    // matter where the backend runs.
    const cutoffMinutes = wh * 60 + (wm || 0) + totalLateMinutes;
    const cutoffFor = (date: string) =>
      DateTime.fromISO(`${date}T00:00:00`, { zone: tz })
        .startOf('day')
        .plus({ minutes: cutoffMinutes })
        .toUTC()
        .toJSDate();

    // Office-present statuses drive Total Present; WFH workers are tracked
    // separately as "Present (WFH)" so they are visible without inflating
    // the office-attendance number.
    const officePresentStatuses = new Set(['present', 'late', 'half-day']);
    // Presence set used for ABSENCE resolution: WFH counts as a working day,
    // so WFH users are never flagged absent — they just aren't in the office
    // headcount.
    const presentStatuses = new Set([
      'present',
      'late',
      'half-day',
      'work-from-home',
    ]);
    // These statuses are never expected to punch office in/out — approved
    // leave, holiday, weekend, WFH — so they must not be counted in the
    // "No clock-in / No clock-out" buckets.
    const noPunchStatuses = new Set([
      'on-leave',
      'holiday',
      'weekend',
      'work-from-home',
    ]);

    const getStats = async (date: string) => {
      const attendance = await this.attendanceRepo.find({
        where: {
          organization: { id: organizationId },
          attendanceDate: date,
        },
        relations: ['user'],
      });

      const total_present = attendance.filter((a) =>
        officePresentStatuses.has(a.status),
      ).length;
      const wfhPresent = attendance.filter(
        (a) => a.status === 'work-from-home',
      ).length;

      const clockLimit = cutoffFor(date);
      const earlyClockIn = attendance.filter(
        (a) => !!a.inTime && new Date(a.inTime) <= clockLimit,
      ).length;
      const lateClockIn = attendance.filter(
        (a) => !!a.inTime && new Date(a.inTime) > clockLimit,
      ).length;

      const incompleteHours = attendance.filter(
        (a) =>
          a.status === 'absent' &&
          Boolean(a.inTime) &&
          Boolean(a.outTime) &&
          Number(a.workingMinutes ?? 0) > 0,
      ).length;

      return {
        attendance,
        presentSummary: {
          total_present,
          wfhPresent,
          earlyClockIn,
          lateClockIn,
        },
        incompleteHours,
        noClockIn: attendance.filter(
          (a) => !a.inTime && !noPunchStatuses.has(a.status),
        ).length,
        noClockOut: attendance.filter(
          (a) =>
            Boolean(a.inTime) && !a.outTime && !noPunchStatuses.has(a.status),
        ).length,
        invalid: attendance.filter((a) => a.anomalyFlag).length,
      };
    };

    const todayStats = await getStats(dateStr);

    const yesterday = new Date(dateStr);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = yesterday.toISOString().split('T')[0];
    const yesterdayStats = await getStats(yesterdayStr);

    // "Absent" is computed against the employee roster: everyone expected to
    // work that day who has no earned presence (no punch, no WFH, no leave)
    // — even if they never got an attendance row at all. Same definition for
    // yesterday so the diff stays consistent.
    const [absent, absentYesterday] = await Promise.all([
      this.countAbsentEmployees(
        organizationId,
        dateStr,
        tz,
        todayStats.attendance,
        presentStatuses,
        settings,
      ),
      this.countAbsentEmployees(
        organizationId,
        yesterdayStr,
        tz,
        yesterdayStats.attendance,
        presentStatuses,
        settings,
      ),
    ]);

    const diff = (today: number, yest: number) => today - yest;

    return {
      date: dateStr,
      presentSummary: {
        total_present: todayStats.presentSummary.total_present,
        total_presentDiff: diff(
          todayStats.presentSummary.total_present,
          yesterdayStats.presentSummary.total_present,
        ),

        wfhPresent: todayStats.presentSummary.wfhPresent,
        wfhPresentDiff: diff(
          todayStats.presentSummary.wfhPresent,
          yesterdayStats.presentSummary.wfhPresent,
        ),

        earlyClockIn: todayStats.presentSummary.earlyClockIn,
        earlyClockInDiff: diff(
          todayStats.presentSummary.earlyClockIn,
          yesterdayStats.presentSummary.earlyClockIn,
        ),

        lateClockIn: todayStats.presentSummary.lateClockIn,
        lateClockInDiff: diff(
          todayStats.presentSummary.lateClockIn,
          yesterdayStats.presentSummary.lateClockIn,
        ),
      },
      notPresentSummary: {
        incompleteHours: todayStats.incompleteHours,
        incompleteHoursDiff: diff(
          todayStats.incompleteHours,
          yesterdayStats.incompleteHours,
        ),

        absent,
        absentDiff: diff(absent, absentYesterday),

        noClockIn: todayStats.noClockIn,
        noClockInDiff: diff(todayStats.noClockIn, yesterdayStats.noClockIn),

        noClockOut: todayStats.noClockOut,
        noClockOutDiff: diff(todayStats.noClockOut, yesterdayStats.noClockOut),

        invalid: todayStats.invalid,
        invalidDiff: diff(todayStats.invalid, yesterdayStats.invalid),
      },
    };
  }

  /**
   * Counts true absentees for a date, computed against the ACTIVE employee
   * roster instead of only the attendance rows that happen to exist. An
   * employee counts as absent only when they were expected to work that day
   * (own shift/branch/org calendar, non-holiday) and have no earned presence:
   * no office punch, no WFH, no approved leave, no incomplete-hours row.
   */
  private async countAbsentEmployees(
    organizationId: string,
    date: string,
    tz: string,
    attendance: Attendance[],
    presentStatuses: Set<string>,
    fallbackSettings: AttendanceSettings,
  ): Promise<number> {
    const employees = await this.employeeRepo.find({
      where: { organizationId, status: 'active' },
      relations: ['branch', 'shift'],
    });
    if (employees.length === 0) return 0;

    // Users who already "resolved" their day and must NOT be counted absent.
    const resolvedUserIds = new Set<string>();
    for (const a of attendance) {
      const uid = a.user?.id;
      if (!uid) continue;
      if (presentStatuses.has(a.status) || a.status === 'on-leave') {
        resolvedUserIds.add(uid);
      } else if (
        a.status === 'absent' &&
        Boolean(a.inTime) &&
        Boolean(a.outTime) &&
        Number(a.workingMinutes ?? 0) > 0
      ) {
        resolvedUserIds.add(uid);
      }
    }

    // Approved leaves covering this date.
    const leaves = await this.leaveRequestRepo.find({
      where: {
        status: 'APPROVED',
        startDate: LessThanOrEqual(date),
        endDate: MoreThanOrEqual(date),
      },
      relations: ['user'],
    });
    for (const leave of leaves) {
      if (leave.user?.id) resolvedUserIds.add(leave.user.id);
    }

    // Org-wide holidays on this date.
    const holidays = await this.holidayRepo.find({
      where: { organizationId },
    });
    const isHoliday = holidays.some(
      (h) => formatLocal(new Date(h.date), 'yyyy-MM-dd') === date,
    );
    if (isHoliday) return 0;

    const dayInZone = DateTime.fromISO(`${date}T00:00:00`, {
      zone: tz,
    }).toJSDate();

    let absent = 0;
    for (const emp of employees) {
      const userId = emp.userId;
      if (!userId || resolvedUserIds.has(userId)) continue;

      const source =
        emp.shift?.isActive && emp.shiftId
          ? emp.shift
          : emp.branch?.isActive && emp.branchId
            ? emp.branch
            : null;
      const workingSource: WorkingDayRuleSource = source
        ? {
            workingDays: source.workingDays,
            weekdayOffRules: source.weekdayOffRules,
          }
        : {
            workingDays: fallbackSettings.workingDays,
            weekdayOffRules: fallbackSettings.weekdayOffRules,
          };

      if (!this.isWorkingDayForDate(dayInZone, workingSource, tz)) continue;
      absent++;
    }
    return absent;
  }

  async getTodayLogsByUserOrg(
    organizationId: string,
    userId: string,
  ): Promise<{
    logs: AttendanceLog[];
    punchInTime: Date | null;
    lastPunch: Date | null;
    isOnBreak: boolean;
    activeBreakSince: Date | null;
    attendanceStatus: Attendance['status'] | null;
    workStartTime: string | null;
    graceMinutes: number | null;
    lateThresholdMinutes: number | null;
    timezone: string;
  }> {
    const now = new Date();
    const shiftConfig = await this.resolveShiftConfig(organizationId, userId);
    const shiftTz = (shiftConfig as any).timezone || 'Asia/Kolkata';
    const { windowStart, windowEnd, attendanceDate } = this.computeShiftWindow(
      now,
      shiftConfig.workStartTime,
      shiftConfig.workEndTime,
      shiftTz,
    );
    const isOvernight = this.isOvernightShift(
      shiftConfig.workStartTime,
      shiftConfig.workEndTime,
    );
    const dayBounds = this.getDayBoundsInZone(now, shiftTz);
    const from = isOvernight ? windowStart : dayBounds.start;
    const to = isOvernight ? windowEnd : dayBounds.end;
    const dateStr = isOvernight ? attendanceDate : dayBounds.dateStr;

    // Anomalous attempts (bad WiFi/GPS/face match) are rejected punches, not
    // real attendance — excluded here so they never show up as the
    // employee's punch-in/last-punch time or in their own log history.
    const logs = await this.attendanceLogRepo.find({
      where: {
        user: { id: userId },
        organization: { id: organizationId },
        timestamp: Between(from, to),
        anomalyFlag: false,
      },
      order: { timestamp: 'ASC' },
    });

    // Check if the Attendance summary has timeslip-corrected times
    const attendanceSummary = await this.attendanceRepo.findOne({
      where: { user: { id: userId }, attendanceDate: dateStr },
    });

    // Prefer corrected inTime/outTime from the Attendance record (set by timeslip approval)
    const punchInTime =
      attendanceSummary?.inTime ?? (logs.length > 0 ? logs[0].timestamp : null);
    const lastPunch =
      attendanceSummary?.outTime ??
      (logs.length > 0 ? logs[logs.length - 1].timestamp : null);
    const { isOnBreak, activeBreakSince } = this.deriveBreakState(logs);

    return {
      logs,
      punchInTime,
      lastPunch,
      isOnBreak,
      activeBreakSince,
      attendanceStatus: attendanceSummary?.status ?? null,
      workStartTime: shiftConfig.workStartTime ?? null,
      graceMinutes: shiftConfig.graceMinutes ?? null,
      lateThresholdMinutes: shiftConfig.lateThresholdMinutes ?? null,
      timezone: shiftConfig.timezone ?? 'Asia/Kolkata',
    };
  }

  async toggleBreakStatus(dto: ToggleBreakDto): Promise<{
    status: 'success';
    action: 'break-start' | 'break-end';
    isOnBreak: boolean;
    activeBreakSince: Date | null;
    data: AttendanceLog;
  }> {
    const actionTime = dto.timestamp ? new Date(dto.timestamp) : new Date();
    const shiftConfig = await this.resolveShiftConfig(
      dto.organizationId,
      dto.userId,
    );
    const shiftTz = (shiftConfig as any).timezone || 'Asia/Kolkata';
    const { windowStart, windowEnd } = this.computeShiftWindow(
      actionTime,
      shiftConfig.workStartTime,
      shiftConfig.workEndTime,
      shiftTz,
    );
    const isOvernight = this.isOvernightShift(
      shiftConfig.workStartTime,
      shiftConfig.workEndTime,
    );
    const dayBounds = this.getDayBoundsInZone(actionTime, shiftTz);
    const logsWindowStart = isOvernight ? windowStart : dayBounds.start;
    const logsWindowEnd = isOvernight ? windowEnd : dayBounds.end;

    const logs = await this.attendanceLogRepo.find({
      where: {
        user: { id: dto.userId },
        organization: { id: dto.organizationId },
        timestamp: Between(logsWindowStart, logsWindowEnd),
      },
      order: { timestamp: 'ASC' },
    });

    const latestCheckIn = [...logs]
      .reverse()
      .find((log) => log.type === 'check-in');
    const latestCheckOut = [...logs]
      .reverse()
      .find((log) => log.type === 'check-out');

    if (
      !latestCheckIn ||
      (latestCheckOut && latestCheckOut.timestamp > latestCheckIn.timestamp)
    ) {
      throw new BadRequestException(
        'Please check in first before using break toggle.',
      );
    }

    const breakState = this.deriveBreakState(logs);
    const action: 'break-start' | 'break-end' = breakState.isOnBreak
      ? 'break-end'
      : 'break-start';

    const created = this.attendanceLogRepo.create({
      organization: { id: dto.organizationId },
      user: { id: dto.userId },
      timestamp: actionTime,
      type: action,
      source: dto.source || 'web',
      latitude: dto.latitude,
      longitude: dto.longitude,
      locationAddress: dto.locationAddress,
      wifiSsid: dto.wifiSsid,
      wifiBssid: dto.wifiBssid,
      deviceInfo: dto.deviceInfo,
      anomalyFlag: false,
      anomalyReason: null,
      branch: shiftConfig.branchId ? { id: shiftConfig.branchId } : undefined,
    });
    const saved = await this.attendanceLogRepo.save(created);

    this.messageGateway?.emitAttendanceChanged?.(dto.organizationId, dto.userId);
    return {
      status: 'success',
      action,
      isOnBreak: action === 'break-start',
      activeBreakSince: action === 'break-start' ? saved.timestamp : null,
      data: saved,
    };
  }

  async getCurrentBreakStatus(
    organizationId: string,
    userId: string,
  ): Promise<{
    organizationId: string;
    userId: string;
    isOnBreak: boolean;
    activeBreakSince: Date | null;
    breakSessionsToday: number;
    activeBreakMinutes: number;
  }> {
    const logsResult = await this.getTodayLogsByUserOrg(organizationId, userId);
    const logs = logsResult.logs || [];
    const breakState = this.deriveBreakState(logs);

    return {
      organizationId,
      userId,
      isOnBreak: breakState.isOnBreak,
      activeBreakSince: breakState.activeBreakSince,
      breakSessionsToday: logs.filter((log) => log.type === 'break-start')
        .length,
      activeBreakMinutes:
        breakState.isOnBreak && breakState.activeBreakSince
          ? Math.max(
              0,
              Math.floor(
                (Date.now() - new Date(breakState.activeBreakSince).getTime()) /
                  60000,
              ),
            )
          : 0,
    };
  }

  async getLiveBreakOverview(organizationId: string): Promise<{
    organizationId: string;
    generatedAt: string;
    totalOnBreak: number;
    employees: {
      userId: string;
      employeeName: string;
      email: string;
      activeBreakSince: Date;
      breakMinutes: number;
    }[];
  }> {
    const tz = await this.resolveTimezone(organizationId);
    const { start: from, end: to } = this.getDayBoundsInZone(new Date(), tz);

    const logs = await this.attendanceLogRepo.find({
      where: {
        organization: { id: organizationId },
        timestamp: Between(from, to),
        anomalyFlag: false,
      },
      relations: ['user'],
      order: { timestamp: 'ASC' },
    });
    await this.overlayEmployeeNames(logs.map((l) => l.user));

    const logsByUser = new Map<string, AttendanceLog[]>();
    for (const log of logs) {
      const key = log.user?.id;
      if (!key) continue;
      if (!logsByUser.has(key)) logsByUser.set(key, []);
      logsByUser.get(key).push(log);
    }

    const employees: {
      userId: string;
      employeeName: string;
      email: string;
      activeBreakSince: Date;
      breakMinutes: number;
    }[] = [];

    logsByUser.forEach((userLogs, userId) => {
      const breakState = this.deriveBreakState(userLogs);
      if (!breakState.isOnBreak || !breakState.activeBreakSince) return;
      const user = userLogs[0]?.user;
      const employeeName = [user?.firstName, user?.middleName, user?.lastName]
        .filter(Boolean)
        .join(' ')
        .trim();
      employees.push({
        userId,
        employeeName: employeeName || user?.userName || 'Employee',
        email: user?.email || '',
        activeBreakSince: breakState.activeBreakSince,
        breakMinutes: Math.max(
          0,
          Math.floor(
            (Date.now() - new Date(breakState.activeBreakSince).getTime()) /
              60000,
          ),
        ),
      });
    });

    employees.sort((a, b) => b.breakMinutes - a.breakMinutes);

    return {
      organizationId,
      generatedAt: new Date().toISOString(),
      totalOnBreak: employees.length,
      employees,
    };
  }

  async getDailyAttendance(
    userId: string,
    date: string,
  ): Promise<Attendance | null> {
    return this.attendanceRepo.findOne({
      where: {
        user: { id: userId },
        attendanceDate: date,
      },
      relations: ['user', 'organization'],
    });
  }

  async getHolidaysForFinancialYear(
    organizationId: string,
    fromYear: number,
  ): Promise<Holiday[]> {
    const fromDate = new Date(fromYear, 3, 1); // April 1st (month is 0-indexed)
    const toDate = new Date(fromYear + 1, 2, 31); // March 31st of next year

    return this.holidayRepo.find({
      where: {
        organizationId,
        date: Between(fromDate, toDate),
      },
      order: {
        date: 'ASC',
      },
    });
  }

  async createHoliday(dto: CreateHolidayDto): Promise<Holiday> {
    const { organizationId, date, ...rest } = dto;
    const holiday = this.holidayRepo.create({
      ...rest,
      organization: { id: organizationId },
      organizationId,
      date: typeof date === 'string' ? new Date(date) : date,
    });
    return this.holidayRepo.save(holiday);
  }

  async updateHoliday(id: number, dto: UpdateHolidayDto): Promise<Holiday> {
    const holiday = await this.holidayRepo.findOne({ where: { id } });
    if (!holiday) {
      throw new NotFoundException(`Holiday with ID ${id} not found`);
    }
    if (dto.date) {
      holiday.date =
        typeof dto.date === 'string' ? new Date(dto.date) : dto.date;
    }
    if (dto.name !== undefined) holiday.name = dto.name;
    if (dto.description !== undefined) holiday.description = dto.description;
    if (dto.isOptional !== undefined) holiday.isOptional = dto.isOptional;
    return this.holidayRepo.save(holiday);
  }

  async deleteHoliday(id: number): Promise<void> {
    const result = await this.holidayRepo.delete(id);
    if (result.affected === 0) {
      throw new NotFoundException(`Holiday with ID ${id} not found`);
    }
  }

  async getMonthlyAttendanceByUser(
    userId: string,
    month: number,
    year: number,
    organizationId: string,
  ): Promise<
    {
      date: string;
      status: Attendance['status'] | 'absent' | 'pending';
      displayStatus: string;
      completionStatus: Attendance['completionStatus'];
      punctualityStatus: Attendance['punctualityStatus'];
      tripType: string | null;
      isSunday: boolean;
      isHoliday: boolean;
      holidayName?: string;
      isOptional?: boolean;
      inTime?: string;
      outTime?: string;
      inPhotoUrl?: string;
      outPhotoUrl?: string;
      workingMinutes?: number;
      anomalyFlag?: boolean;
      anomalyReason?: string;
      inLocationAddress?: string;
      outLocationAddress?: string;
      workEndTime?: string;
      inVerificationMethod?: string | null;
      inVerificationStatus?: string | null;
      inFallbackReason?: string | null;
      outVerificationMethod?: string | null;
      outVerificationStatus?: string | null;
      outFallbackReason?: string | null;
    }[]
  > {
    const monthlyTz =
      await this.timezoneService.getOrganizationTimezone(organizationId);
    const fromDate = DateTime.fromObject(
      { year, month, day: 1 },
      { zone: monthlyTz },
    ).toJSDate();
    const toDate = DateTime.fromObject(
      { year, month, day: 1 },
      { zone: monthlyTz },
    )
      .endOf('month')
      .toJSDate();

    const formatDateLocal = (date: Date): string => {
      return DateTime.fromJSDate(date)
        .setZone(monthlyTz)
        .toFormat('yyyy-MM-dd');
    };

    const formatTime = (
      date: Date | string | null,
      timeZone = 'Asia/Kolkata',
    ): string | undefined => {
      if (!date) return undefined;
      const parsedDate = typeof date === 'string' ? new Date(date) : date;
      const zonedDate = toZonedTime(parsedDate, timeZone);
      return formatTZ(zonedDate, 'hh:mm a');
    };

    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);

    const shiftConfig = await this.resolveShiftConfig(organizationId, userId);
    const isWorkingDay = (d: Date) =>
      this.isWorkingDayForDate(
        d,
        shiftConfig,
        shiftConfig?.timezone || 'Asia/Kolkata',
      );

    // 1. Attendance full record map
    const attendanceRecords = await this.attendanceRepo.find({
      where: {
        user: { id: userId },
        organization: { id: organizationId },
        attendanceDate: Between(
          formatDateLocal(fromDate),
          formatDateLocal(toDate),
        ),
      },
      order: { attendanceDate: 'ASC' },
    });

    const attendanceMap = new Map<string, Attendance>();
    for (const entry of attendanceRecords) {
      attendanceMap.set(entry.attendanceDate, entry);
    }

    // 2. Log map
    const logRows = await this.attendanceLogRepo
      .createQueryBuilder('log')
      .select([
        "TO_CHAR(log.timestamp, 'YYYY-MM-DD') AS date",
        'MIN(log.timestamp) AS in_time',
        'MAX(log.timestamp) AS out_time',
      ])
      .where('log.user_id = :userId', { userId })
      .andWhere('log.organization_id = :organizationId', { organizationId })
      .andWhere('log.timestamp BETWEEN :start AND :end', {
        start: fromDate.toISOString(),
        end: toDate.toISOString(),
      })
      .groupBy("TO_CHAR(log.timestamp, 'YYYY-MM-DD')")
      .getRawMany();

    const logMap = new Map<string, { inTime?: string; outTime?: string }>();
    for (const log of logRows) {
      const dateStr = log.date;
      const inTime = formatTime(log.in_time);
      const outTime = formatTime(log.out_time);
      logMap.set(dateStr, { inTime, outTime });
    }

    // 3. Holiday map
    const holidays = await this.holidayRepo.find({
      where: {
        organizationId,
        date: Between(fromDate, toDate),
      },
    });

    const holidayMap = new Map<string, { name: string; isOptional: boolean }>();
    for (const h of holidays) {
      holidayMap.set(formatDateLocal(new Date(h.date)), {
        name: h.name,
        isOptional: h.isOptional,
      });
    }

    // 4. Approved leave map (full-day coverage)
    const approvedLeaves = await this.leaveRequestRepo.find({
      where: {
        user: { id: userId },
        status: 'APPROVED',
        startDate: LessThanOrEqual(formatDateLocal(toDate)),
        endDate: MoreThanOrEqual(formatDateLocal(fromDate)),
      },
    });

    const leaveSet = new Set<string>();
    for (const leave of approvedLeaves) {
      const start = new Date(leave.startDate);
      const end = new Date(leave.endDate);
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const key = formatDateLocal(d);
        leaveSet.add(key);
      }
    }

    // 4. Final result
    const results: {
      date: string;
      status: Attendance['status'] | 'absent' | 'pending';
      displayStatus: string;
      completionStatus: Attendance['completionStatus'];
      punctualityStatus: Attendance['punctualityStatus'];
      tripType: string | null;
      isSunday: boolean;
      isHoliday: boolean;
      holidayName?: string;
      isOptional?: boolean;
      inTime?: string;
      outTime?: string;
      inPhotoUrl?: string;
      outPhotoUrl?: string;
      workingMinutes?: number;
      anomalyFlag?: boolean;
      anomalyReason?: string;
      inLocationAddress?: string;
      outLocationAddress?: string;
      workEndTime?: string;
      inVerificationMethod?: string | null;
      inVerificationStatus?: string | null;
      inFallbackReason?: string | null;
      outVerificationMethod?: string | null;
      outVerificationStatus?: string | null;
      outFallbackReason?: string | null;
    }[] = [];

    for (let d = new Date(fromDate); d <= toDate; d.setDate(d.getDate() + 1)) {
      const dateStr = formatDateLocal(d);
      const isSunday = !isWorkingDay(d);
      const holidayInfo = holidayMap.get(dateStr);
      const isOnLeave = leaveSet.has(dateStr);

      const attendanceEntry = attendanceMap.get(dateStr);
      const logInfo = logMap.get(dateStr);

      const status: Attendance['status'] | 'absent' | 'pending' =
        attendanceEntry?.status ??
        (holidayInfo
          ? 'holiday'
          : isSunday
            ? 'weekend'
            : isOnLeave
              ? 'on-leave'
              : d > yesterday
                ? 'pending'
                : 'absent');

      const computedWorkingMinutes =
        attendanceEntry?.workingMinutes ??
        (attendanceEntry?.inTime && attendanceEntry?.outTime
          ? Math.max(
              0,
              Math.floor(
                (+new Date(attendanceEntry.outTime) -
                  +new Date(attendanceEntry.inTime)) /
                  60000,
              ),
            )
          : undefined);

      results.push({
        date: dateStr,
        status,
        // Keep raw status for existing calendar/payroll/report consumers,
        // and expose the same display status and metadata as the admin list.
        displayStatus: attendanceEntry ? resolveAttendanceDisplayStatus(attendanceEntry) : status,
        completionStatus: attendanceEntry?.completionStatus ?? null,
        punctualityStatus: attendanceEntry?.punctualityStatus ?? null,
        tripType: attendanceEntry?.tripType ?? null,
        isSunday,
        isHoliday: !!holidayInfo,
        holidayName: holidayInfo?.name,
        isOptional: holidayInfo?.isOptional,
        inTime: attendanceEntry?.inTime
          ? formatTime(attendanceEntry.inTime)
          : logInfo?.inTime,
        outTime: attendanceEntry?.outTime
          ? formatTime(attendanceEntry.outTime)
          : logInfo?.outTime,
        inPhotoUrl: attendanceEntry?.inPhotoUrl,
        outPhotoUrl: attendanceEntry?.outPhotoUrl,
        workingMinutes: computedWorkingMinutes,
        anomalyFlag: attendanceEntry?.anomalyFlag ?? false,
        anomalyReason: attendanceEntry?.anomalyReason,
        inLocationAddress: attendanceEntry?.inLocationAddress,
        outLocationAddress: attendanceEntry?.outLocationAddress,
        inVerificationMethod: attendanceEntry?.inVerificationMethod ?? null,
        inVerificationStatus: attendanceEntry?.inVerificationStatus ?? null,
        inFallbackReason: attendanceEntry?.inFallbackReason ?? null,
        outVerificationMethod: attendanceEntry?.outVerificationMethod ?? null,
        outVerificationStatus: attendanceEntry?.outVerificationStatus ?? null,
        outFallbackReason: attendanceEntry?.outFallbackReason ?? null,
        // Configured office end time (shift → branch → org settings) used by
        // clients to derive overtime: max(0, punchOut - workEndTime).
        workEndTime: shiftConfig?.workEndTime,
      });
    }

    return results;
  }

  /**
   * `users.firstName/lastName` is the raw login identity and is often left
   * at its account-creation default (e.g. "Admin" for accounts created via
   * an admin invite). The `employees` table (HR profile, kept up to date
   * via the Employees admin form) is the accurate name source. Overlay it
   * onto each already-loaded `user` relation in place so every admin-facing
   * attendance view shows the real employee name.
   */
  private async overlayEmployeeNames(
    users: Array<
      | {
          id: string;
          firstName?: string;
          middleName?: string;
          lastName?: string;
        }
      | null
      | undefined
    >,
  ): Promise<void> {
    const userIds = [
      ...new Set(
        users
          .filter(
            (
              u,
            ): u is {
              id: string;
              firstName?: string;
              middleName?: string;
              lastName?: string;
            } => !!u,
          )
          .map((u) => u.id),
      ),
    ];
    if (userIds.length === 0) return;

    const employees = await this.employeeRepo
      .createQueryBuilder('employee')
      .where('employee.userId IN (:...userIds)', { userIds })
      .select([
        'employee.userId',
        'employee.firstName',
        'employee.middleName',
        'employee.lastName',
      ])
      .getMany();

    const nameByUserId = new Map(
      employees
        .filter((e) => e.firstName)
        .map((e) => [
          e.userId,
          {
            firstName: e.firstName,
            middleName: e.middleName,
            lastName: e.lastName,
          },
        ]),
    );

    for (const user of users) {
      if (!user) continue;
      const resolved = nameByUserId.get(user.id);
      if (resolved) {
        user.firstName = resolved.firstName;
        user.middleName = resolved.middleName;
        user.lastName = resolved.lastName;
      }
    }
  }

  // ✅ UPDATED METHOD: Include user information in today's anomalies
  async getTodayAnomalies(organizationId?: string): Promise<any[]> {
    // "Today" is determined by the target organization's timezone — never a
    // hardcoded global zone. When no organization context is provided
    // (e.g. platform SUPERADMIN), fall back to the legacy default.
    const tz = organizationId
      ? await this.timezoneService.getOrganizationTimezone(organizationId)
      : 'Asia/Kolkata';
    const orgNow = DateTime.now().setZone(tz);
    const from = orgNow.startOf('day').toUTC().toJSDate();
    const to = orgNow.endOf('day').toUTC().toJSDate();

    const queryBuilder = this.attendanceLogRepo
      .createQueryBuilder('log')
      .leftJoinAndSelect('log.user', 'user')
      .where('log.anomalyFlag = :anomalyFlag', { anomalyFlag: true })
      .andWhere('log.timestamp BETWEEN :from AND :to', { from, to })
      .orderBy('log.timestamp', 'DESC');

    // Tenant isolation: scope anomaly logs to the organization context.
    if (organizationId) {
      queryBuilder.andWhere('log."organization_id" = :organizationId', {
        organizationId,
      });
    }

    const results = await queryBuilder.getMany();
    await this.overlayEmployeeNames(results.map((log) => log.user));

    // Transform the results to include userId at the root level and structured user info
    return results.map((log) => ({
      id: log.id,
      userId: log.user?.id, // Add userId to root level
      timestamp: log.timestamp,
      type: log.type,
      source: log.source,
      photoUrl: log.photoUrl,
      faceMatchScore: log.faceMatchScore,
      faceVerified: log.faceVerified,
      latitude: log.latitude,
      longitude: log.longitude,
      locationAddress: log.locationAddress,
      wifiSsid: log.wifiSsid,
      wifiBssid: log.wifiBssid,
      deviceInfo: log.deviceInfo,
      anomalyFlag: log.anomalyFlag,
      anomalyReason: log.anomalyReason,
      createdAt: log.createdAt,
      user: {
        id: log.user?.id,
        firstName: log.user?.firstName,
        lastName: log.user?.lastName,
        email: log.user?.email,
        userName: log.user?.userName,
        // Add any other user fields you need from the User entity
      },
    }));
  }

  private deriveBreakState(logs: AttendanceLog[]): {
    isOnBreak: boolean;
    activeBreakSince: Date | null;
  } {
    const sortedLogs = [...logs].sort(
      (a, b) =>
        new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
    );

    let isOnBreak = false;
    let activeBreakSince: Date | null = null;

    for (const log of sortedLogs) {
      if (log.type === 'check-out') {
        isOnBreak = false;
        activeBreakSince = null;
      } else if (log.type === 'break-start') {
        isOnBreak = true;
        activeBreakSince = log.timestamp;
      } else if (log.type === 'break-end') {
        isOnBreak = false;
        activeBreakSince = null;
      }
    }

    return { isOnBreak, activeBreakSince };
  }

  private calculateDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number {
    const toRad = (x: number) => (x * Math.PI) / 180;
    const R = 6371e3; // Earth radius in meters

    const φ1 = toRad(lat1);
    const φ2 = toRad(lat2);
    const Δφ = toRad(lat2 - lat1);
    const Δλ = toRad(lon2 - lon1);

    const a =
      Math.sin(Δφ / 2) ** 2 +
      Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return R * c;
  }

  /**
   * Normalize a geofence radius before comparing against a device GPS fix.
   *
   * Real-world phone GPS in urban/office environments routinely drifts
   * 30–80m from the true position (worse indoors), so a raw admin-configured
   * radius — e.g. the 100m default — produces false "GPS outside allowed
   * office radius" anomalies even when the employee is standing at their
   * desk. Two guards are applied:
   *
   * 1. A fixed GPS-accuracy buffer is added on top of the configured radius.
   * 2. Non-positive / NaN / unset radii (e.g. an admin cleared the field and
   *    a `0` was saved) are treated as the default 100m instead of turning
   *    every punch into an impossible-to-pass geofence.
   */
  private resolveGeofenceRadius(
    radius?: number | null,
    fallback: number | null = null,
  ): number {
    const GPS_ACCURACY_BUFFER_METERS = 50;
    for (const candidate of [radius, fallback, 100]) {
      if (
        typeof candidate === 'number' &&
        Number.isFinite(candidate) &&
        candidate > 0
      ) {
        return candidate + GPS_ACCURACY_BUFFER_METERS;
      }
    }
    return 100 + GPS_ACCURACY_BUFFER_METERS;
  }

  private isWithinAllowedLocations(
    latitude: number,
    longitude: number,
    primaryLat?: number | null,
    primaryLon?: number | null,
    defaultRadius?: number | null,
    altLocations: {
      latitude: number;
      longitude: number;
      radiusMeters?: number;
    }[] = [],
  ): boolean {
    const locations: { lat: number; lon: number; radius: number }[] = [];

    if (primaryLat != null && primaryLon != null) {
      locations.push({
        lat: Number(primaryLat),
        lon: Number(primaryLon),
        radius: this.resolveGeofenceRadius(defaultRadius),
      });
    }

    for (const loc of altLocations) {
      if (loc.latitude != null && loc.longitude != null) {
        locations.push({
          lat: Number(loc.latitude),
          lon: Number(loc.longitude),
          radius: this.resolveGeofenceRadius(loc.radiusMeters, defaultRadius),
        });
      }
    }

    // If no geofence configured, allow
    if (locations.length === 0) return true;

    return locations.some((loc) => {
      const dist = this.calculateDistance(
        latitude,
        longitude,
        loc.lat,
        loc.lon,
      );
      return dist <= loc.radius;
    });
  }

  private async performFaceMatch(
    userId: string,
    photoUrl: string,
  ): Promise<{ score: number; verified: boolean }> {
    const provider = (process.env.FACE_MATCH_PROVIDER || '').toLowerCase();
    if (provider === 'cloudinary') {
      try {
        const https = await import('https');
        const cloudName = process.env.CLOUDINARY_CLOUD_NAME || '';
        const apiKey = process.env.CLOUDINARY_API_KEY || '';
        const apiSecret = process.env.CLOUDINARY_API_SECRET || '';
        const publicId = photoUrl.split('/').pop()?.split('.')[0] || '';
        const url = `https://api.cloudinary.com/v1_1/${cloudName}/image/upload/${publicId}`;
        const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');
        const response = await fetch(url, {
          headers: { Authorization: `Basic ${auth}` },
        });
        const data = await response.json();
        const faces =
          data?.faces ||
          data?.info?.detection?.face_detection?.data?.faces ||
          [];
        return {
          score: faces.length > 0 ? 0.92 : 0,
          verified: faces.length > 0,
        };
      } catch {
        console.warn(
          '[FaceMatch] Cloudinary face detection failed, falling back to allowed',
        );
        return { score: 0.92, verified: true };
      }
    }
    if (provider === 'aws-rekognition' || provider === 'azure-face') {
      console.warn(
        `[FaceMatch] Provider "${provider}" configured but not yet implemented. Allowing check-in.`,
      );
      return { score: 0.92, verified: true };
    }
    if (provider && provider !== 'none') {
      console.warn(
        `[FaceMatch] Unknown provider "${provider}". Set FACE_MATCH_PROVIDER to "cloudinary", "aws-rekognition", "azure-face", or leave unset to bypass.`,
      );
    }
    return { score: 0.92, verified: true };
  }

  private combineDateTime(
    base: Date,
    timeStr: string,
    timezone = 'Asia/Kolkata',
  ): Date {
    const [hh, mm, ss] = timeStr.split(':').map((t) => parseInt(t, 10));
    const zoned = DateTime.fromJSDate(base).setZone(timezone);
    const combined = zoned.set({
      hour: hh || 0,
      minute: mm || 0,
      second: ss || 0,
      millisecond: 0,
    });
    return combined.toUTC().toJSDate();
  }

  private isOvernightShift(
    workStartTime: string,
    workEndTime: string,
  ): boolean {
    return (
      this.parseTimeToMinutes(workEndTime) <=
      this.parseTimeToMinutes(workStartTime)
    );
  }

  private getDayBoundsInZone(
    reference: Date,
    zone = 'Asia/Kolkata',
  ): { start: Date; end: Date; dateStr: string } {
    const zoned = DateTime.fromJSDate(reference).setZone(zone);
    return {
      start: zoned.startOf('day').toUTC().toJSDate(),
      end: zoned.endOf('day').toUTC().toJSDate(),
      dateStr: zoned.toFormat('yyyy-MM-dd'),
    };
  }

  private computeShiftWindow(
    punchTime: Date,
    workStartTime: string,
    workEndTime: string,
    timezone = 'Asia/Kolkata',
  ): { windowStart: Date; windowEnd: Date; attendanceDate: string } {
    const windowStart = this.combineDateTime(
      punchTime,
      workStartTime,
      timezone,
    );
    const windowEnd = this.combineDateTime(punchTime, workEndTime, timezone);
    const crossesMidnight = windowEnd <= windowStart;

    if (crossesMidnight) {
      windowEnd.setDate(windowEnd.getDate() + 1);
      // If punch happens after midnight but before shift start, shift belongs to previous day
      if (punchTime < windowStart) {
        windowStart.setDate(windowStart.getDate() - 1);
        windowEnd.setDate(windowEnd.getDate() - 1);
      }
    }

    const attendanceDate = DateTime.fromJSDate(windowStart)
      .setZone(timezone)
      .toFormat('yyyy-MM-dd');
    return { windowStart, windowEnd, attendanceDate };
  }

  private parseTimeToMinutes(timeStr: string): number {
    const [hh, mm] = timeStr.split(':').map((t) => parseInt(t, 10));
    const safeH = Number.isFinite(hh) ? hh : 0;
    const safeM = Number.isFinite(mm) ? mm : 0;
    return safeH * 60 + safeM;
  }

  private calculateShiftDurationMinutes(
    workStartTime: string,
    workEndTime: string,
  ): number {
    const start = this.parseTimeToMinutes(workStartTime);
    const end = this.parseTimeToMinutes(workEndTime);
    let diff = end - start;
    if (diff <= 0) diff += 24 * 60;
    return diff;
  }

  private calculateHalfDayThresholdMinutes(config: ShiftRuleSource): number {
    const effectiveFullDay =
      this.attendanceCalculation.calculateFullPresentThresholdMinutes(config);
    return Math.floor(effectiveFullDay / 2) + 60;
  }

  /**
   * @deprecated Use AttendanceCalculationService.determineAttendanceStatus instead.
   * This method delegates to the shared calculation service for backward compatibility.
   */
  private determineAttendanceStatus(
    workingMinutes: number,
    hasClockOut: boolean,
    config: ShiftRuleSource,
    inTime?: Date | null,
  ) {
    return this.attendanceCalculation.determineAttendanceStatus(
      workingMinutes,
      hasClockOut,
      config,
      inTime,
    );
  }

  private isLatePunchIn(inTime: Date, config: ShiftRuleSource): boolean {
    const tz = config.timezone || 'Asia/Kolkata';
    const { windowStart } = this.computeShiftWindow(
      inTime,
      config.workStartTime,
      config.workEndTime,
      tz,
    );
    const lateAfterRaw =
      config.graceMinutes ?? config.lateThresholdMinutes ?? 0;
    const lateAfterMinutes = Number(lateAfterRaw);
    const safeLateAfter = Math.max(0, lateAfterMinutes);
    const lateCutoff = new Date(windowStart.getTime() + safeLateAfter * 60_000);
    return inTime.getTime() > lateCutoff.getTime();
  }

  async resolveShiftConfig(organizationId: string, userId: string) {
    const employee = await this.employeeRepo.findOne({
      where: { userId, organizationId },
      relations: ['branch', 'shift'],
    });

    let activeBranch: Branch | null = null;

    if (employee?.branchId) {
      activeBranch = await this.branchRepo.findOne({
        where: { id: employee.branchId, organizationId, isActive: true },
      });
    }

    // Resolve the canonical timezone from the organization's settings via
    // OrganizationTimezoneService — the single source of truth. This must
    // NOT fall back to a hardcoded literal.
    const orgTimezone =
      await this.timezoneService.getOrganizationTimezone(organizationId);

    if (employee?.shiftId) {
      const shift = await this.shiftRepo.findOne({
        where: {
          id: employee.shiftId,
          organizationId,
          isActive: true,
        },
      });

      if (shift) {
        // requiredWorkingMinutes is an org-level setting, always fetch it
        const orgSettings =
          await this.getOrCreateAttendanceSettings(organizationId);

        return {
          shiftId: shift.id,
          branchId: activeBranch?.id ?? null,
          workStartTime: shift.workStartTime,
          workEndTime: shift.workEndTime,
          graceMinutes: shift.graceMinutes,
          lateThresholdMinutes: shift.lateThresholdMinutes,
          halfDayCutoffTime: shift.halfDayCutoffTime,
          workingDays: shift.workingDays,
          weekdayOffRules: shift.weekdayOffRules,
          timezone: orgTimezone,
          requiredWorkingMinutes: orgSettings.requiredWorkingMinutes ?? null,
          officeLatitude:
            activeBranch?.officeLatitude ?? orgSettings.officeLatitude ?? null,
          officeLongitude:
            activeBranch?.officeLongitude ??
            orgSettings.officeLongitude ??
            null,
          allowedRadiusMeters:
            activeBranch?.allowedRadiusMeters ??
            orgSettings.allowedRadiusMeters ??
            100,
          altLocations: activeBranch?.altLocations ?? [],
        };
      }
    }

    if (activeBranch) {
      const settings = await this.getOrCreateAttendanceSettings(organizationId);
      return {
        shiftId: null,
        branchId: activeBranch.id,
        workStartTime: activeBranch.workStartTime,
        workEndTime: activeBranch.workEndTime,
        graceMinutes: activeBranch.graceMinutes,
        lateThresholdMinutes: activeBranch.lateThresholdMinutes,
        halfDayCutoffTime: activeBranch.halfDayCutoffTime,
        workingDays: activeBranch.workingDays,
        weekdayOffRules: activeBranch.weekdayOffRules,
        timezone: orgTimezone,
        requiredWorkingMinutes: settings.requiredWorkingMinutes ?? null,
        officeLatitude: activeBranch.officeLatitude,
        officeLongitude: activeBranch.officeLongitude,
        allowedRadiusMeters: activeBranch.allowedRadiusMeters,
        altLocations: activeBranch.altLocations ?? [],
      };
    }

    const settings = await this.getOrCreateAttendanceSettings(organizationId);
    return {
      shiftId: null,
      branchId: null,
      workStartTime: settings.workStartTime,
      workEndTime: settings.workEndTime,
      graceMinutes: settings.graceMinutes,
      lateThresholdMinutes: settings.lateThresholdMinutes,
      halfDayCutoffTime: settings.halfDayCutoffTime,
      workingDays: settings.workingDays,
      weekdayOffRules: settings.weekdayOffRules,
      timezone: orgTimezone,
      requiredWorkingMinutes: settings.requiredWorkingMinutes ?? null,
      officeLatitude: settings.officeLatitude,
      officeLongitude: settings.officeLongitude,
      allowedRadiusMeters: settings.allowedRadiusMeters,
      altLocations: [],
    };
  }

  /**
   * Process daily attendance summaries for every organization, each using its
   * own local business date (organization timezone). Never mixes dates across
   * organizations. An explicitly provided date (admin override) is interpreted
   * as a calendar date in each organization's timezone.
   */
  async generateDailySummariesForAllOrganizations(
    date?: string,
  ): Promise<void> {
    const orgRepo = this.dataSource.getRepository(Organization);
    const organizations = await orgRepo.find({ select: ['id'] });
    this.logger.log(
      `Running daily attendance summary across ${organizations.length} organizations (per-org local timezone)`,
    );
    for (const org of organizations) {
      try {
        const localDate = date ?? (await this.timezoneService.getToday(org.id));
        await this.generateDailyAttendanceSummary(localDate, org.id);
        this.logger.log(
          `Daily attendance summary completed for org ${org.id} (date ${localDate})`,
        );
      } catch (error) {
        this.logger.error(
          `Daily attendance summary failed for org ${org.id}: ${error.message}`,
        );
      }
    }
  }

  async generateDailyAttendanceSummary(
    date: Date | string = new Date(),
    organizationId?: string,
  ): Promise<void> {
    // Resolve the effective date in the target organization's timezone.
    const tz = organizationId
      ? await this.timezoneService.getOrganizationTimezone(organizationId)
      : 'Asia/Kolkata';
    const dayInZone =
      typeof date === 'string'
        ? DateTime.fromISO(date, { zone: tz })
        : DateTime.fromJSDate(date).setZone(tz);
    const start = dayInZone.startOf('day').toUTC().toJSDate();
    const end = dayInZone.endOf('day').toUTC().toJSDate();
    const dateStr = dayInZone.toFormat('yyyy-MM-dd');
    const scopeOrg = organizationId ?? null;

    // Cache user-level shift configs so branch calendar rules are reused during this run.
    const shiftConfigCache = new Map<
      string,
      Awaited<ReturnType<AttendanceService['resolveShiftConfig']>>
    >();
    const getShiftConfig = async (orgId: string, userId: string) => {
      const cacheKey = `${orgId}|${userId}`;
      if (!shiftConfigCache.has(cacheKey)) {
        shiftConfigCache.set(
          cacheKey,
          await this.resolveShiftConfig(orgId, userId),
        );
      }
      return shiftConfigCache.get(cacheKey);
    };

    const holidays = await this.holidayRepo.find({
      where: {
        date: Between(start, end),
        ...(scopeOrg ? { organizationId: scopeOrg } : {}),
      },
    });
    const holidaySet = new Set(
      holidays.map((h) => formatLocal(new Date(h.date), 'yyyy-MM-dd')),
    );

    // 0️⃣ Determine who is WFH-approved for this date: ad-hoc approved
    // wfh_requests, plus PERMANENT_REMOTE employees on a working day (they
    // never file a per-day request). Tracked separately from attendance
    // logs/leave so these employees get a row generated even with zero
    // office punches.
    const wfhApprovedUserOrgKeys = new Set<string>();
    const approvedWfhRequests = await this.wfhRequestRepo
      .createQueryBuilder('req')
      .leftJoinAndSelect('req.user', 'user')
      .where('req.status = :status', { status: 'APPROVED' })
      .andWhere('req.date <= :dateStr', { dateStr })
      .andWhere('(req.endDate IS NULL OR req.endDate >= :dateStr)', {
        dateStr,
      })
      .andWhere(scopeOrg ? 'user.organization_id = :orgId' : '1 = 1', {
        orgId: scopeOrg,
      })
      .getMany();
    for (const req of approvedWfhRequests) {
      if (req.user?.id && req.user?.organizationId) {
        wfhApprovedUserOrgKeys.add(`${req.user.id}|${req.user.organizationId}`);
      }
    }

    const permanentRemoteArrangements = await this.workArrangementRepo.find({
      where: {
        arrangementType: 'PERMANENT_REMOTE',
        isActive: true,
        ...(scopeOrg ? { organization: { id: scopeOrg } } : {}),
      },
      relations: ['user'],
    });
    for (const arrangement of permanentRemoteArrangements) {
      const userId = arrangement.user?.id;
      const orgId = arrangement.user?.organizationId;
      if (!userId || !orgId) continue;
      const shiftConfig = await getShiftConfig(orgId, userId);
      if (this.isWorkingDayForDate(start, shiftConfig, shiftConfig.timezone)) {
        wfhApprovedUserOrgKeys.add(`${userId}|${orgId}`);
      }
    }

    const wfhStartedUserIds = new Set<string>();
    if (wfhApprovedUserOrgKeys.size > 0) {
      const wfhApprovedUserIds = [...wfhApprovedUserOrgKeys].map(
        (key) => key.split('|')[0],
      );
      const startedLogs = await this.wfhActivityLogRepo.find({
        where: { date: dateStr, user: { id: In(wfhApprovedUserIds) } },
        relations: ['user'],
      });
      for (const log of startedLogs) {
        if (log.workStartedAt) wfhStartedUserIds.add(log.user.id);
      }
    }

    // 1️⃣ Fetch attendance logs for the day (non-anomalous)
    const logs = await this.attendanceLogRepo.find({
      where: {
        timestamp: Between(start, end),
        anomalyFlag: false,
        ...(scopeOrg ? { organization: { id: scopeOrg } } : {}),
      },
      relations: ['user', 'organization'],
      order: { timestamp: 'ASC' },
    });

    // 2️⃣ Fetch approved leave requests for the day
    const leaveRequests = await this.leaveRequestRepo.find({
      where: {
        status: 'APPROVED',
        startDate: LessThanOrEqual(dateStr),
        endDate: MoreThanOrEqual(dateStr),
        ...(scopeOrg ? { user: { organizationId: scopeOrg } } : {}),
      },
      relations: ['user'],
    });

    // 3️⃣ Group logs and leaves
    const logGroups = new Map<string, AttendanceLog[]>();
    logs.forEach((log) => {
      const key = `${log.user.id}|${log.organization.id}`;
      if (!logGroups.has(key)) logGroups.set(key, []);
      logGroups.get(key).push(log);
    });

    const leaveMap = new Map<string, LeaveRequest>();
    leaveRequests.forEach((leave) => {
      const key = `${leave.user.id}`;
      leaveMap.set(key, leave);
    });

    const allUserOrgKeys = new Set([
      ...Array.from(logGroups.keys()),
      ...Array.from(leaveMap.keys()).map((userId) => {
        const orgKey = Array.from(logGroups.keys()).find((k) =>
          k.startsWith(`${userId}|`),
        );
        return orgKey ?? `${userId}|UNKNOWN`;
      }),
      ...wfhApprovedUserOrgKeys,
    ]);

    for (const key of allUserOrgKeys) {
      const [userId, organizationId] = key.split('|');

      const logs = logGroups.get(key) ?? [];
      const leave = leaveMap.get(userId);

      const attendanceDate = dateStr;

      const baseData: DeepPartial<Attendance> = {
        user: { id: userId },
        organization: {
          id: organizationId !== 'UNKNOWN' ? organizationId : undefined,
        },
        attendanceDate,
        processedAt: new Date(),
      };

      const orgId = organizationId !== 'UNKNOWN' ? organizationId : undefined;
      const shiftConfig = orgId ? await getShiftConfig(orgId, userId) : null;
      const isWorking = shiftConfig
        ? this.isWorkingDayForDate(
            start,
            shiftConfig,
            shiftConfig.timezone || 'Asia/Kolkata',
          )
        : true;
      const isHoliday = holidaySet.has(attendanceDate);

      // 💼 If on leave
      // Full-day leave OR half-day leave with no attendance logs → mark as on-leave
      // Half-day leave with attendance logs → fall through to log processing
      // (employee worked the other half of the day)
      if (leave && (leave.duration !== 0.5 || logs.length === 0)) {
        baseData.status = 'on-leave';
      }

      // 🗓️ Holiday or weekend (no logs, no leave)
      else if (!isWorking || isHoliday) {
        baseData.status = isHoliday ? 'holiday' : 'weekend';
      }

      // ✅ If attendance logs exist
      else if (logs.length > 0) {
        const sortedLogs = [...logs].sort(
          (a, b) =>
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
        );

        // Filter to punch-only logs for attendance calculation.
        // Break-start/break-end logs must NOT be used as effective in/out.
        const punchLogs = sortedLogs.filter(
          (l) => l.type === 'check-in' || l.type === 'check-out',
        );

        const inLog = sortedLogs[0]; // first log of any type for photo/GPS data
        const punchInLog = punchLogs[0] ?? inLog;
        const punchOutLog =
          punchLogs.length > 1 ? punchLogs[punchLogs.length - 1] : null;
        const tripLog = [...sortedLogs].reverse().find((l) => l.officeTripId);

        // Check for approved timeslip corrections (same logic as logAttendance)
        let timeslipCorrectedIn: Date | null = null;
        let timeslipCorrectedOut: Date | null = null;
        let timeslipMissingType: 'IN' | 'OUT' | 'BOTH' | null = null;
        try {
          const approvedTimeslip = await this.timeslipRepo.findOne({
            where: {
              employee: { userId },
              date: attendanceDate,
              status: 'APPROVED' as any,
            },
          });
          if (approvedTimeslip) {
            timeslipMissingType = approvedTimeslip.missing_type;
            if (approvedTimeslip.corrected_in) {
              timeslipCorrectedIn = new Date(approvedTimeslip.corrected_in);
            }
            if (approvedTimeslip.corrected_out) {
              timeslipCorrectedOut = new Date(approvedTimeslip.corrected_out);
            }
          }
        } catch {
          // Timeslip table may not exist in all deployments
        }

        // Use the authoritative resolution for effective punches
        const { effectiveIn, effectiveOut, hasClockOut } =
          this.attendanceCalculation.resolveEffectivePunches(
            sortedLogs,
            timeslipCorrectedIn,
            timeslipCorrectedOut,
            timeslipMissingType,
          );

        const workingMinutes =
          this.attendanceCalculation.calculateWorkingMinutes(
            effectiveIn,
            effectiveOut,
          );

        const calcResult = shiftConfig
          ? this.attendanceCalculation.determineAttendanceStatus(
              workingMinutes,
              hasClockOut,
              shiftConfig,
              effectiveIn,
            )
          : this.attendanceCalculation.determineAttendanceStatusFallback(
              workingMinutes,
              hasClockOut,
              effectiveIn,
              shiftConfig?.requiredWorkingMinutes,
            );

        Object.assign(baseData, {
          inTime: effectiveIn,
          outTime: effectiveOut,
          workingMinutes,
          status: calcResult.status,
          completionStatus: calcResult.completionStatus,
          punctualityStatus: calcResult.punctualityStatus,
          inPhotoUrl: inLog.photoUrl,
          inLatitude: inLog.latitude,
          inLongitude: inLog.longitude,
          inLocationAddress: inLog.locationAddress,
          inWifiSsid: inLog.wifiSsid,
          inWifiBssid: inLog.wifiBssid,
          inDeviceInfo: inLog.deviceInfo,
          inVerificationMethod: punchInLog?.verificationMethod ?? null,
          inVerificationStatus: punchInLog?.verificationStatus ?? null,
          inVerifiedAt: punchInLog?.verifiedAt ?? null,
          inCredentialReference: punchInLog?.credentialReference ?? null,
          inFallbackReason: punchInLog?.verificationFallbackReason ?? null,
          outPhotoUrl: punchOutLog?.photoUrl,
          outLatitude: punchOutLog?.latitude,
          outLongitude: punchOutLog?.longitude,
          outLocationAddress: punchOutLog?.locationAddress,
          outWifiSsid: punchOutLog?.wifiSsid,
          outWifiBssid: punchOutLog?.wifiBssid,
          outDeviceInfo: punchOutLog?.deviceInfo,
          outVerificationMethod: hasClockOut
            ? (punchOutLog?.verificationMethod ?? null)
            : null,
          outVerificationStatus: hasClockOut
            ? (punchOutLog?.verificationStatus ?? null)
            : null,
          outVerifiedAt: hasClockOut
            ? (punchOutLog?.verifiedAt ?? null)
            : null,
          outCredentialReference: hasClockOut
            ? (punchOutLog?.credentialReference ?? null)
            : null,
          outFallbackReason: hasClockOut
            ? (punchOutLog?.verificationFallbackReason ?? null)
            : null,
          officeTripId: tripLog?.officeTripId ?? null,
          tripType: tripLog?.tripType ?? null,
        });
      }

      // 🏠 WFH-approved (ad-hoc request or PERMANENT_REMOTE) with no office
      // punch: attendance depends on whether they actually started a WFH
      // Monitor session today, not just the approval itself.
      else if (wfhApprovedUserOrgKeys.has(key)) {
        if (wfhStartedUserIds.has(userId)) {
          baseData.status = 'work-from-home';
        } else {
          baseData.status = 'absent';
          baseData.anomalyReason =
            'WFH approved but monitoring session was not started';
        }
      }

      // 🚫 No logs, no leave → mark as absent
      else {
        baseData.status = 'absent';
      }

      // Use atomic upsert to prevent insert race condition.
      await this.attendanceRepo
        .createQueryBuilder()
        .insert()
        .into(Attendance)
        .values({
          user: { id: userId } as any,
          organization: { id: organizationId } as any,
          attendanceDate,
          inTime: baseData.inTime,
          outTime: baseData.outTime,
          workingMinutes: baseData.workingMinutes ?? 0,
          status: baseData.status as any,
          inPhotoUrl: baseData.inPhotoUrl,
          inLatitude: baseData.inLatitude,
          inLongitude: baseData.inLongitude,
          inLocationAddress: baseData.inLocationAddress,
          inWifiSsid: baseData.inWifiSsid,
          inWifiBssid: baseData.inWifiBssid,
          inDeviceInfo: baseData.inDeviceInfo,
          inVerificationMethod: baseData.inVerificationMethod,
          inVerificationStatus: baseData.inVerificationStatus,
          inVerifiedAt: baseData.inVerifiedAt,
          inCredentialReference: baseData.inCredentialReference,
          inFallbackReason: baseData.inFallbackReason,
          outPhotoUrl: baseData.outPhotoUrl,
          outLatitude: baseData.outLatitude,
          outLongitude: baseData.outLongitude,
          outLocationAddress: baseData.outLocationAddress,
          outWifiSsid: baseData.outWifiSsid,
          outWifiBssid: baseData.outWifiBssid,
          outDeviceInfo: baseData.outDeviceInfo,
          outVerificationMethod: baseData.outVerificationMethod,
          outVerificationStatus: baseData.outVerificationStatus,
          outVerifiedAt: baseData.outVerifiedAt,
          outCredentialReference: baseData.outCredentialReference,
          outFallbackReason: baseData.outFallbackReason,
          anomalyFlag: baseData.anomalyFlag ?? false,
          anomalyReason: baseData.anomalyReason,
          officeTripId: baseData.officeTripId,
          tripType: baseData.tripType,
          processedAt: new Date(),
        })
        .orUpdate({
          conflict_target: ['user_id', 'attendance_date'],
          overwrite: [
            'in_time',
            'out_time',
            'working_minutes',
            'status',
            'in_photo_url',
            'in_latitude',
            'in_longitude',
            'in_location_address',
            'in_wifi_ssid',
            'in_wifi_bssid',
            'in_device_info',
            'in_verification_method',
            'in_verification_status',
            'in_verified_at',
            'in_credential_reference',
            'in_fallback_reason',
            'out_photo_url',
            'out_latitude',
            'out_longitude',
            'out_location_address',
            'out_wifi_ssid',
            'out_wifi_bssid',
            'out_device_info',
            'out_verification_method',
            'out_verification_status',
            'out_verified_at',
            'out_credential_reference',
            'out_fallback_reason',
            'anomaly_flag',
            'anomaly_reason',
            'office_trip_id',
            'trip_type',
            'processed_at',
          ],
        })
        .execute();

      // 🔧 Reconcile leave balance if employee attended work on approved leave
      // Only runs when: leave exists AND final status is NOT 'on-leave'
      // This handles half-day leave with logs, or edge cases where full-day leave
      // was overridden by attendance.
      if (leave && baseData.status !== 'on-leave') {
        const orgId =
          leaveRequests.find((l) => l.user.id === userId)?.user
            ?.organizationId ??
          logs.find((l) => l.user.id === userId)?.organization?.id;
        if (orgId) {
          this.leaveService
            .reconcileLeaveForDate(userId, attendanceDate, orgId)
            .catch(() => undefined); // Best-effort, non-blocking
        }
      }
    }
  }

  async getAttendanceReport(
    organizationId: string,
    year: number,
    month: number,
    userIdsString: string = 'ALL',
  ) {
    // Parse userIds from string
    const userIds =
      userIdsString === 'ALL'
        ? []
        : userIdsString
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean);

    // Get date range for the month
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0);

    const formatDateLocal = (date: Date): string => {
      const yyyy = date.getFullYear();
      const mm = String(date.getMonth() + 1).padStart(2, '0');
      const dd = String(date.getDate()).padStart(2, '0');
      return `${yyyy}-${mm}-${dd}`;
    };

    // Build attendance query with CORRECTED joins
    let attendanceQuery = this.attendanceRepo
      .createQueryBuilder('att')
      .leftJoinAndSelect('att.user', 'user')
      .leftJoin(
        'employees',
        'emp',
        'emp.user_id = user.user_id AND emp.organization_id = :organizationId',
        { organizationId },
      )
      .leftJoin('departments', 'dept', 'emp.department_id = dept.id')
      .leftJoin('designations', 'desg', 'emp.designation_id = desg.id')
      // Manager's HR-profile record (employees, not users — see note below).
      .leftJoin('employees', 'managerEmp', 'managerEmp.id = emp.reporting_to')
      .where('att.organization_id = :organizationId', { organizationId })
      .andWhere('att.attendanceDate BETWEEN :startDate AND :endDate', {
        startDate: formatDateLocal(startDate),
        endDate: formatDateLocal(endDate),
      });

    // Apply user filter if specific users are selected
    if (userIds.length > 0) {
      attendanceQuery = attendanceQuery.andWhere(
        'user.user_id IN (:...userIds)',
        {
          userIds,
        },
      );
    }

    attendanceQuery = attendanceQuery
      .addSelect([
        'emp.employee_code AS "employeeCode"',
        'emp.branch_id AS "branchId"',
        'dept.name AS "departmentName"',
        'desg.name AS "designationName"',
        // `employees` (HR profile) is the accurate name source; `users`
        // (raw login identity) is often left at its account-creation
        // default — select both the employee's and manager's names from
        // `employees` here rather than `users`.
        'emp.first_name AS "empFirstName"',
        'emp.middle_name AS "empMiddleName"',
        'emp.last_name AS "empLastName"',
        "CONCAT_WS(' ', NULLIF(managerEmp.first_name, ''), NULLIF(managerEmp.middle_name, ''), NULLIF(managerEmp.last_name, '')) AS \"managerFullName\"",
      ])
      .orderBy('user.first_name', 'ASC')
      .addOrderBy('att.attendanceDate', 'ASC');

    const rawResults = await attendanceQuery.getRawAndEntities();

    // Get holidays for the organization and period
    const holidays = await this.holidayRepo.find({
      where: {
        organizationId,
        date: Between(startDate, endDate),
      },
    });

    const holidaySet = new Set(
      holidays.map((h) => formatDateLocal(new Date(h.date))),
    );

    const settings = await this.getOrCreateAttendanceSettings(organizationId);
    const activeBranches = await this.branchRepo.find({
      where: { organizationId, isActive: true },
    });
    const activeBranchMap = new Map(
      activeBranches.map((branch) => [branch.id, branch]),
    );
    const resolveWorkingDaySource = (
      branchId?: string | null,
    ): WorkingDayRuleSource => {
      if (branchId && activeBranchMap.has(branchId)) {
        return activeBranchMap.get(branchId);
      }
      return settings;
    };
    const isWorkingDayForBranch = (date: Date, branchId?: string | null) =>
      this.isWorkingDayForDate(
        date,
        resolveWorkingDaySource(branchId),
        settings.timezone || 'Asia/Kolkata',
      );

    // Generate all dates for the month
    const allDates: string[] = [];
    for (
      let d = new Date(startDate);
      d <= endDate;
      d.setDate(d.getDate() + 1)
    ) {
      allDates.push(formatDateLocal(new Date(d)));
    }

    // Calculate working days (excluding non-working days and holidays)
    const organizationWorkingDays = allDates.filter((date) => {
      return (
        isWorkingDayForBranch(new Date(date), null) && !holidaySet.has(date)
      );
    }).length;

    // Group attendance records by user
    const userAttendanceMap = new Map();

    // Process raw results to build user map
    // Build raw data map by attendance ID to avoid index-based alignment
    const rawMap = new Map<string, Record<string, unknown>>();
    for (const row of rawResults.raw) {
      const id = String(row.att_id ?? '');
      if (id) rawMap.set(id, row);
    }

    rawResults.entities.forEach((entry) => {
      const userId = entry.user?.id;
      if (!userId) return;
      const rawData = rawMap.get(entry.id) ?? {};
      const empCode = String(rawData?.employeeCode || 'N/A');
      const branchId = (rawData.branchId as string | null | undefined) || null;
      const departmentName = String(rawData.departmentName ?? '');
      const designationName = String(rawData.designationName ?? '');

      // Get the concatenated manager name from SQL and clean up spaces
      let managerName = String(rawData?.managerFullName ?? '');
      managerName = managerName.replace(/\s+/g, ' ').trim();

      if (!userAttendanceMap.has(userId)) {
        const empFirstName = rawData.empFirstName as string | null;
        userAttendanceMap.set(userId, {
          userId: userId,
          userName: empFirstName
            ? [empFirstName, rawData.empMiddleName, rawData.empLastName]
                .filter(Boolean)
                .join(' ')
            : [entry.user.firstName, entry.user.middleName, entry.user.lastName]
                .filter(Boolean)
                .join(' '),
          email: entry.user.email,
          employeeCode: empCode,
          branchId,
          department: departmentName,
          designation: designationName,
          reportingTo: managerName,
          dailyRecords: [],
          totalWorkingDays: 0,
          presentDays: 0,
          absentDays: 0,
          halfDays: 0,
          onLeaveDays: 0,
          totalWorkingMinutes: 0,
        });
      }

      const userData = userAttendanceMap.get(userId);

      // Format times using existing formatTime function
      const formatTime = (date?: Date): string | null => {
        if (!date) return null;
        const local = DateTime.fromJSDate(date, { zone: 'utc' }).setZone(
          'Asia/Kolkata',
        );
        const hours = local.hour.toString().padStart(2, '0');
        const minutes = local.minute.toString().padStart(2, '0');
        const formattedHour = (local.hour % 12 || 12)
          .toString()
          .padStart(2, '0');
        const suffix = local.hour >= 12 ? 'PM' : 'AM';
        return `${formattedHour}:${minutes} ${suffix}`;
      };

      const workingHours = entry.workingMinutes ? entry.workingMinutes / 60 : 0;

      userData.dailyRecords.push({
        date: entry.attendanceDate,
        status: entry.status,
        inTime: formatTime(entry.inTime),
        outTime: formatTime(entry.outTime),
        workingHours: Math.round(workingHours * 100) / 100,
        inVerificationMethod: entry.inVerificationMethod ?? null,
        inVerificationStatus: entry.inVerificationStatus ?? null,
        inFallbackReason: entry.inFallbackReason ?? null,
        outVerificationMethod: entry.outVerificationMethod ?? null,
        outVerificationStatus: entry.outVerificationStatus ?? null,
        outFallbackReason: entry.outFallbackReason ?? null,
        isHoliday: holidaySet.has(entry.attendanceDate),
        isSunday: !isWorkingDayForBranch(
          new Date(entry.attendanceDate),
          userData.branchId,
        ),
      });

      // Count status types
      switch (entry.status) {
        case 'present':
          userData.presentDays++;
          break;
        case 'absent':
          userData.absentDays++;
          break;
        case 'half-day':
          userData.halfDays++;
          break;
        case 'on-leave':
          userData.onLeaveDays++;
          break;
      }

      if (entry.workingMinutes) {
        userData.totalWorkingMinutes += entry.workingMinutes;
      }
    });

    // If ALL users selected, get all unique users using GROUP BY
    if (userIdsString === 'ALL') {
      const allOrgUsers = await this.attendanceRepo
        .createQueryBuilder('att')
        .select('user.user_id', 'userId')
        .addSelect('user.first_name', 'firstName')
        .addSelect('user.middle_name', 'middleName')
        .addSelect('user.last_name', 'lastName')
        .addSelect('user.email', 'email')
        .addSelect('emp.employee_code', 'employeeCode')
        .addSelect('emp.branch_id', 'branchId')
        .addSelect('dept.name', 'departmentName')
        .addSelect('desg.name', 'designationName')
        // `employees` (HR profile) is the accurate name source; `users`
        // (raw login identity) is often left at its account-creation
        // default — select both the employee's and manager's names from
        // `employees` here rather than `users`.
        .addSelect('emp.first_name', 'empFirstName')
        .addSelect('emp.middle_name', 'empMiddleName')
        .addSelect('emp.last_name', 'empLastName')
        .addSelect(
          "CONCAT_WS(' ', NULLIF(managerEmp.first_name, ''), NULLIF(managerEmp.middle_name, ''), NULLIF(managerEmp.last_name, '')) AS \"managerFullName\"",
        )
        .leftJoin('att.user', 'user')
        .leftJoin(
          'employees',
          'emp',
          'emp.user_id = user.user_id AND emp.organization_id = :organizationId',
          { organizationId },
        )
        .leftJoin('departments', 'dept', 'emp.department_id = dept.id')
        .leftJoin('designations', 'desg', 'emp.designation_id = desg.id')
        // Manager's HR-profile record (employees, not users — see note above).
        .leftJoin('employees', 'managerEmp', 'managerEmp.id = emp.reporting_to')
        .where('att.organization_id = :organizationId', { organizationId })
        .andWhere('att.attendanceDate BETWEEN :startDate AND :endDate', {
          startDate: formatDateLocal(startDate),
          endDate: formatDateLocal(endDate),
        })
        .groupBy('user.user_id')
        .addGroupBy('user.first_name')
        .addGroupBy('user.middle_name')
        .addGroupBy('user.last_name')
        .addGroupBy('user.email')
        .addGroupBy('emp.employee_code')
        .addGroupBy('emp.branch_id')
        .addGroupBy('emp.first_name')
        .addGroupBy('emp.middle_name')
        .addGroupBy('emp.last_name')
        .addGroupBy('dept.name')
        .addGroupBy('desg.name')
        .addGroupBy('managerEmp.first_name')
        .addGroupBy('managerEmp.middle_name')
        .addGroupBy('managerEmp.last_name')
        .getRawMany();

      allOrgUsers.forEach((user) => {
        if (!userAttendanceMap.has(user.userId)) {
          let managerName = user.managerFullName || '';
          managerName = managerName.replace(/\s+/g, ' ').trim();

          const nameParts = user.empFirstName
            ? [user.empFirstName, user.empMiddleName, user.empLastName]
            : [user.firstName, user.middleName, user.lastName];

          userAttendanceMap.set(user.userId, {
            userId: user.userId,
            userName: nameParts.filter(Boolean).join(' '),
            email: user.email,
            employeeCode: user.employeeCode || 'N/A',
            branchId: user.branchId || null,
            department: user.departmentName || '',
            designation: user.designationName || '',
            reportingTo: managerName,
            dailyRecords: [],
            totalWorkingDays: 0,
            presentDays: 0,
            absentDays: 0,
            halfDays: 0,
            onLeaveDays: 0,
            totalWorkingMinutes: 0,
          });
        }
      });
    }

    // Fill in missing dates for all users (rest of the method remains the same)
    userAttendanceMap.forEach((userData) => {
      userData.totalWorkingDays = allDates.filter((date) => {
        return (
          !holidaySet.has(date) &&
          isWorkingDayForBranch(new Date(date), userData.branchId)
        );
      }).length;
      const existingDates = new Set(userData.dailyRecords.map((r) => r.date));

      allDates.forEach((date) => {
        if (!existingDates.has(date)) {
          const isHoliday = holidaySet.has(date);
          const isSunday = !isWorkingDayForBranch(
            new Date(date),
            userData.branchId,
          );
          const isPending = new Date(date) > new Date();

          let status = 'absent';
          if (isPending) status = 'pending';
          else if (isHoliday) status = 'holiday';
          else if (isSunday) status = 'weekend';

          userData.dailyRecords.push({
            date: date,
            status: status,
            inTime: null,
            outTime: null,
            workingHours: 0,
            isHoliday: isHoliday,
            isSunday: isSunday,
          });

          if (!isHoliday && !isSunday && !isPending) {
            userData.absentDays++;
          }
        }
      });

      userData.dailyRecords.sort(
        (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
      );
    });

    // Format final report data
    const reportData = Array.from(userAttendanceMap.values()).map(
      (userData) => {
        const totalWorkingHours = userData.totalWorkingMinutes / 60;
        const attendedDays = userData.presentDays + userData.halfDays;
        const attendancePercentage =
          userData.totalWorkingDays > 0
            ? (attendedDays / userData.totalWorkingDays) * 100
            : 0;

        return {
          userId: userData.userId,
          userName: userData.userName,
          email: userData.email,
          employeeCode: userData.employeeCode,
          department: userData.department,
          designation: userData.designation,
          reportingTo: userData.reportingTo,
          totalWorkingDays: userData.totalWorkingDays,
          presentDays: userData.presentDays,
          absentDays: userData.absentDays,
          halfDays: userData.halfDays,
          onLeaveDays: userData.onLeaveDays,
          attendancePercentage: Math.round(attendancePercentage * 100) / 100,
          totalWorkingHours: Math.round(totalWorkingHours * 100) / 100,
          averageWorkingHours:
            attendedDays > 0
              ? Math.round((totalWorkingHours / attendedDays) * 100) / 100
              : 0,
          dailyRecords: userData.dailyRecords,
        };
      },
    );

    return {
      reportData,
      summary: {
        totalEmployees: reportData.length,
        period: `${new Date(year, month - 1).toLocaleString('default', {
          month: 'long',
        })} ${year}`,
        workingDays: organizationWorkingDays,
        holidays: holidays.length,
      },
    };
  }

  // ===== Branch Methods =====
  async createBranch(dto: CreateBranchDto): Promise<Branch> {
    const normalizedName = this.normalizeBranchName(dto.name);
    if (!normalizedName) {
      throw new BadRequestException('Branch name is required');
    }

    const existingBranches = await this.branchRepo.find({
      where: { organizationId: dto.organizationId },
      select: ['id', 'name'],
    });
    if (
      existingBranches.some(
        (branch) =>
          this.canonicalBranchName(branch.name) ===
          this.canonicalBranchName(normalizedName),
      )
    ) {
      throw new BadRequestException(
        `Branch "${normalizedName}" already exists`,
      );
    }

    const orgSettings = await this.getOrCreateAttendanceSettings(
      dto.organizationId,
    );
    const branch = this.branchRepo.create({
      ...dto,
      name: normalizedName,
      workStartTime: dto.workStartTime ?? orgSettings.workStartTime,
      workEndTime: dto.workEndTime ?? orgSettings.workEndTime,
      graceMinutes: dto.graceMinutes ?? orgSettings.graceMinutes,
      lateThresholdMinutes:
        dto.lateThresholdMinutes ?? orgSettings.lateThresholdMinutes,
      halfDayCutoffTime: dto.halfDayCutoffTime ?? orgSettings.halfDayCutoffTime,
      workingDays:
        Array.isArray(dto.workingDays) && dto.workingDays.length
          ? dto.workingDays
          : orgSettings.workingDays,
      weekdayOffRules: dto.weekdayOffRules ?? orgSettings.weekdayOffRules ?? {},
      officeLatitude: dto.officeLatitude ?? orgSettings.officeLatitude ?? null,
      officeLongitude:
        dto.officeLongitude ?? orgSettings.officeLongitude ?? null,
      allowedRadiusMeters:
        dto.allowedRadiusMeters ?? orgSettings.allowedRadiusMeters ?? 100,
      altLocations: dto.altLocations ?? [],
      isActive: dto.isActive ?? true,
    });
    return this.branchRepo.save(branch);
  }

  async listBranches(organizationId: string): Promise<Branch[]> {
    return this.branchRepo.find({
      where: { organizationId },
      order: { createdAt: 'DESC' },
    });
  }

  async updateBranch(id: string, dto: UpdateBranchDto): Promise<Branch> {
    const branch = await this.branchRepo.findOne({ where: { id } });
    if (!branch) {
      throw new NotFoundException(`Branch with ID ${id} not found`);
    }

    // Only validate name if it's being changed
    if (dto.name !== undefined) {
      const normalizedName = this.normalizeBranchName(dto.name);
      if (!normalizedName) {
        throw new BadRequestException('Branch name is required');
      }
      const targetCanonicalName = this.canonicalBranchName(normalizedName);
      const currentCanonicalName = this.canonicalBranchName(branch.name);

      // Only check for duplicates if the name is actually changing
      if (targetCanonicalName !== currentCanonicalName) {
        const existingBranches = await this.branchRepo.find({
          where: { organizationId: branch.organizationId },
          select: ['id', 'name'],
        });
        const hasDuplicate = existingBranches.some(
          (item) =>
            item.id !== id &&
            this.canonicalBranchName(item.name) === targetCanonicalName,
        );
        if (hasDuplicate) {
          throw new BadRequestException(
            `Branch "${normalizedName}" already exists`,
          );
        }
      }
      dto.name = normalizedName;
    }

    Object.assign(branch, dto);
    return this.branchRepo.save(branch);
  }

  async deleteBranch(id: string): Promise<void> {
    const result = await this.branchRepo.delete(id);
    if (!result.affected) {
      throw new NotFoundException(`Branch with ID ${id} not found`);
    }
  }

  // ===== Shift Methods =====
  async createShift(dto: CreateShiftDto): Promise<AttendanceShift> {
    const normalizedName = this.normalizeShiftName(dto.name);
    if (!normalizedName) {
      throw new BadRequestException('Shift name is required');
    }

    const existingShifts = await this.shiftRepo.find({
      where: { organizationId: dto.organizationId },
      select: ['id', 'name'],
    });
    if (
      existingShifts.some(
        (shift) =>
          this.canonicalShiftName(shift.name) ===
          this.canonicalShiftName(normalizedName),
      )
    ) {
      throw new BadRequestException(`Shift "${normalizedName}" already exists`);
    }

    const orgSettings = await this.getOrCreateAttendanceSettings(
      dto.organizationId,
    );
    const shift = this.shiftRepo.create({
      ...dto,
      name: normalizedName,
      description: dto.description?.trim() || null,
      workStartTime: dto.workStartTime ?? orgSettings.workStartTime,
      workEndTime: dto.workEndTime ?? orgSettings.workEndTime,
      graceMinutes: dto.graceMinutes ?? orgSettings.graceMinutes,
      lateThresholdMinutes:
        dto.lateThresholdMinutes ?? orgSettings.lateThresholdMinutes,
      halfDayCutoffTime: dto.halfDayCutoffTime ?? orgSettings.halfDayCutoffTime,
      workingDays:
        Array.isArray(dto.workingDays) && dto.workingDays.length
          ? dto.workingDays
          : orgSettings.workingDays,
      weekdayOffRules: dto.weekdayOffRules ?? orgSettings.weekdayOffRules ?? {},
      isActive: dto.isActive ?? true,
    });

    return this.shiftRepo.save(shift);
  }

  async listShifts(organizationId: string): Promise<AttendanceShift[]> {
    return this.shiftRepo.find({
      where: { organizationId },
      order: { createdAt: 'DESC' },
    });
  }

  async updateShift(id: string, dto: UpdateShiftDto): Promise<AttendanceShift> {
    const shift = await this.shiftRepo.findOne({ where: { id } });
    if (!shift) {
      throw new NotFoundException(`Shift with ID ${id} not found`);
    }

    if (dto.name !== undefined) {
      const normalizedName = this.normalizeShiftName(dto.name);
      if (!normalizedName) {
        throw new BadRequestException('Shift name is required');
      }
      const targetCanonicalName = this.canonicalShiftName(normalizedName);
      const currentCanonicalName = this.canonicalShiftName(shift.name);

      if (targetCanonicalName !== currentCanonicalName) {
        const existingShifts = await this.shiftRepo.find({
          where: { organizationId: shift.organizationId },
          select: ['id', 'name'],
        });
        const hasDuplicate = existingShifts.some(
          (item) =>
            item.id !== id &&
            this.canonicalShiftName(item.name) === targetCanonicalName,
        );
        if (hasDuplicate) {
          throw new BadRequestException(
            `Shift "${normalizedName}" already exists`,
          );
        }
      }

      dto.name = normalizedName;
    }

    if (dto.description !== undefined) {
      dto.description = dto.description?.trim() || undefined;
    }

    Object.assign(shift, dto);
    return this.shiftRepo.save(shift);
  }

  async deleteShift(id: string): Promise<void> {
    const result = await this.shiftRepo.delete(id);
    if (!result.affected) {
      throw new NotFoundException(`Shift with ID ${id} not found`);
    }
  }

  // ===== Attendance Settings Methods =====

  async getOrCreateAttendanceSettings(
    organizationId: string,
  ): Promise<AttendanceSettings> {
    let settings = await this.attendanceSettingsRepo.findOne({
      where: { organizationId },
    });

    if (!settings) {
      settings = this.attendanceSettingsRepo.create({
        organizationId,
        workStartTime: '09:00:00',
        workEndTime: '18:00:00',
        graceMinutes: 15,
        lateThresholdMinutes: 30,
        allowedRadiusMeters: 100,
        enableGpsValidation: true,
        enableWifiValidation: false,
        enableFaceValidation: true,
        enableCheckinValidation: true,
        enableCheckoutValidation: true,
        enableBiometricVerification: false,
        requireBiometricOnCheckin: false,
        requireBiometricOnCheckout: false,
        allowSelfieFallbackOnBiometricUnavailable: true,
        halfDayCutoffTime: '14:00:00',
        workingDays: [1, 2, 3, 4, 5, 6],
        weekdayOffRules: {},
        timezone: 'Asia/Kolkata',
      });
      settings = await this.attendanceSettingsRepo.save(settings);
    }

    return settings;
  }

  async resolveTimezone(organizationId: string): Promise<string> {
    return this.timezoneService.getOrganizationTimezone(organizationId);
  }

  private resolveWorkingDays(source?: WorkingDayRuleSource): number[] {
    const days = source?.workingDays;
    if (Array.isArray(days) && days.length) {
      return Array.from(
        new Set(
          days.filter(
            (day): day is number =>
              Number.isInteger(day) && day >= 0 && day <= 6,
          ),
        ),
      );
    }
    return [1, 2, 3, 4, 5, 6];
  }

  private resolveWeekdayOffRules(
    source?: WorkingDayRuleSource,
  ): Record<string, number[]> {
    const rules = source?.weekdayOffRules;
    if (!rules || typeof rules !== 'object') return {};
    const normalized: Record<string, number[]> = {};
    Object.entries(rules).forEach(([day, weeks]) => {
      const validDay = Number(day);
      if (!Number.isInteger(validDay) || validDay < 0 || validDay > 6) return;
      if (!Array.isArray(weeks)) return;
      const cleanWeeks = Array.from(
        new Set(
          weeks.filter(
            (week): week is number =>
              Number.isInteger(week) && week >= 1 && week <= 5,
          ),
        ),
      ).sort((a, b) => a - b);
      if (cleanWeeks.length) normalized[String(validDay)] = cleanWeeks;
    });
    return normalized;
  }

  private weekOfMonth(d: Date, timezone = 'Asia/Kolkata'): number {
    return Math.ceil(DateTime.fromJSDate(d).setZone(timezone).day / 7);
  }

  /**
   * Working-day check that computes the weekday in the SHIFT/ORG timezone
   * (default `Asia/Kolkata`), NOT the server's local timezone. Using
   * `d.getDay()` here would mislabel every weekday on servers that run in
   * UTC (e.g. Docker hosts): a Monday in India is Sunday in UTC, so a real
   * Monday was being rendered as a "Sunday" weekend row.
   */
  isWorkingDayForDate(
    d: Date,
    source: WorkingDayRuleSource,
    timezone = 'Asia/Kolkata',
  ): boolean {
    const dayOfWeek = DateTime.fromJSDate(d).setZone(timezone).weekday % 7;
    const workingDaySet = new Set(this.resolveWorkingDays(source));
    if (!workingDaySet.has(dayOfWeek)) return false;
    const week = this.weekOfMonth(d, timezone);
    const weekdayRules = this.resolveWeekdayOffRules(source);
    const ruleWeeks = weekdayRules[String(dayOfWeek)] || [];
    if (ruleWeeks.includes(week)) return false;
    return true;
  }

  /**
   * Number of working days (per the employee's own shift/branch/org
   * calendar) in the given calendar month. Used to turn a Hybrid
   * employee's "N mandatory office days" into a dynamic WFH quota
   * (workingDaysInMonth - mandatoryOfficeDays) instead of a static cap.
   */
  async countWorkingDaysInMonth(
    organizationId: string,
    userId: string,
    year: number,
    month: number, // 0-indexed, matches Date#getMonth()
  ): Promise<number> {
    const shiftConfig = await this.resolveShiftConfig(organizationId, userId);
    const lastDay = new Date(year, month + 1, 0).getDate();
    let count = 0;
    for (let day = 1; day <= lastDay; day++) {
      if (
        this.isWorkingDayForDate(
          new Date(year, month, day),
          shiftConfig,
          shiftConfig.timezone,
        )
      ) {
        count++;
      }
    }
    return count;
  }

  /**
   * True if `date` is either an approved ad-hoc WFH day (wfh_requests) or
   * falls on a working day for a PERMANENT_REMOTE employee (who never
   * files a per-day request — every working day is implicitly WFH).
   */
  async hasApprovedWfhForDate(
    userId: string,
    organizationId: string,
    dateStr: string,
  ): Promise<boolean> {
    const arrangement = await this.workArrangementRepo.findOne({
      where: { user: { id: userId }, isActive: true },
    });

    if (arrangement?.arrangementType === 'PERMANENT_REMOTE') {
      const shiftConfig = await this.resolveShiftConfig(organizationId, userId);
      return this.isWorkingDayForDate(
        new Date(`${dateStr}T00:00:00`),
        shiftConfig,
        shiftConfig.timezone || 'Asia/Kolkata',
      );
    }

    const req = await this.wfhRequestRepo
      .createQueryBuilder('req')
      .where('req.user_id = :userId', { userId })
      .andWhere('req.status = :status', { status: 'APPROVED' })
      .andWhere('req.date <= :date', { date: dateStr })
      .andWhere('(req.endDate IS NULL OR req.endDate >= :date)', {
        date: dateStr,
      })
      .getOne();
    return !!req;
  }

  async updateAttendanceSettings(
    organizationId: string,
    dto: UpdateAttendanceSettingsDto,
  ): Promise<AttendanceSettings> {
    const settings = await this.getOrCreateAttendanceSettings(organizationId);

    // Strip fields that should not be overwritten
    const { organizationId: _orgId, ...safeDto } = dto as any;
    delete safeDto.id;
    delete safeDto.createdAt;
    delete safeDto.updatedAt;

    // Update only provided fields
    Object.assign(settings, safeDto);

    return this.attendanceSettingsRepo.save(settings);
  }

  async getAttendanceSettings(
    organizationId: string,
  ): Promise<AttendanceSettings> {
    return this.getOrCreateAttendanceSettings(organizationId);
  }
}
