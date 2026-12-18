import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import {
  Attendance,
  AttendanceLog,
  BiometricDevice,
  WifiLocation,
  AttendanceSettings,
  Branch,
  AttendanceShift,
  AttendanceAuthCredential,
  AttendancePasskeyEnrollmentRequest,
  AttendanceVerificationChallenge,
  AttendanceBiometricException,
} from './entities';

import { AttendanceService } from './attendance.service';
import { AttendanceCalculationService } from './attendance-calculation.service';
import { AttendanceController } from './attendance.controller';
import { AttendanceVerificationService } from './attendance-verification.service';
import { AttendanceVerificationController } from './attendance-verification.controller';
import { Common } from '../common/common.service';
import { LeaveRequest } from '../leave/entities';
import { Holiday } from '../leave/entities';
import { Employee } from '../employee/entities/employee.entity';
import { User } from '../auth-core/entities/user.entity';
import { StorageService } from './storage.service';
import { OfficeTripRequest } from '../office-trip/entities/office-trip-request.entity';
import { WfhRequest, EmployeeWorkArrangement } from '../wfh/entities';
import { WfhActivityLog } from '../wfh-monitoring/entities/wfh-activity-log.entity';
import { Timeslip } from '../workflow/timeslip/entities/timeslip.entity';
import { LeaveModule } from '../leave/leave.module';
import { MessageModule } from '../message/message.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      AttendanceLog,
      Attendance,
      BiometricDevice,
      WifiLocation,
      AttendanceSettings,
      Branch,
      AttendanceShift,
      AttendanceAuthCredential,
      AttendancePasskeyEnrollmentRequest,
      AttendanceVerificationChallenge,
      AttendanceBiometricException,
      LeaveRequest,
      Holiday,
      Employee,
      User,
      OfficeTripRequest,
      WfhRequest,
      EmployeeWorkArrangement,
      WfhActivityLog,
      Timeslip,
    ]),
    forwardRef(() => LeaveModule),
    MessageModule,
  ],
  controllers: [AttendanceController, AttendanceVerificationController],
  providers: [
    AttendanceService,
    AttendanceCalculationService,
    AttendanceVerificationService,
    Common,
    StorageService,
  ],
  exports: [
    TypeOrmModule,
    AttendanceService,
    AttendanceCalculationService,
    AttendanceVerificationService,
  ],
})
export class AttendanceModule {}
