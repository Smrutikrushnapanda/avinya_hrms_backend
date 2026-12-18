import type { Attendance } from './entities/attendance.entity';

type AttendanceStatusSource = Pick<
  Attendance,
  'status' | 'completionStatus' | 'anomalyFlag' | 'inTime' | 'outTime' | 'workingMinutes'
>;

/** Presentation-only status shared by daily/admin and monthly/employee APIs. */
export function resolveAttendanceDisplayStatus(att: AttendanceStatusSource): string {
  const workedMinutes = att.workingMinutes ?? 0;
  const isAnomalyPending = att.status === 'pending' && att.anomalyFlag === true;
  const legacyIncompleteHours =
    !att.completionStatus &&
    (att.status === 'absent' || att.status === 'half-day') &&
    Boolean(att.inTime) &&
    Boolean(att.outTime) &&
    workedMinutes > 0 &&
    workedMinutes < 60;

  return isAnomalyPending || att.completionStatus === 'incomplete-hours' || legacyIncompleteHours
    ? 'incomplete-hours'
    : att.status;
}