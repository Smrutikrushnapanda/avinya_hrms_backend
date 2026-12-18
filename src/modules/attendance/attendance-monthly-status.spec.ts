import { AttendanceService } from './attendance.service';
import { resolveAttendanceDisplayStatus } from './attendance-display-status';

describe('Monthly and daily attendance status parity', () => {
  const sample = (status: string, overrides: Record<string, unknown> = {}) => ({
    status,
    completionStatus: null,
    punctualityStatus: null,
    anomalyFlag: false,
    inTime: null,
    outTime: null,
    workingMinutes: null,
    ...overrides,
  });

  it.each([
    [sample('present', { punctualityStatus: 'late' }), 'present'],
    [sample('present', { completionStatus: 'complete' }), 'present'],
    [sample('present', { completionStatus: 'incomplete-hours' }), 'incomplete-hours'],
    [sample('pending', { anomalyFlag: true }), 'incomplete-hours'],
    [sample('half-day', { inTime: new Date(0), outTime: new Date(30 * 60_000), workingMinutes: 30 }), 'incomplete-hours'],
    [sample('absent'), 'absent'],
    [sample('on-leave'), 'on-leave'],
    [sample('weekend'), 'weekend'],
  ])('resolves the same daily and monthly presentation status', (record, expected) => {
    expect(resolveAttendanceDisplayStatus(record as any)).toBe(expected);
  });

  it('returns the stored punctuality/completion fields and shared display status without changing raw status', async () => {
    const records = [
      { attendanceDate: '2020-01-02', ...sample('present', { punctualityStatus: 'late', tripType: 'CLIENT_VISIT' }) },
      { attendanceDate: '2020-01-03', ...sample('present', { completionStatus: 'complete', punctualityStatus: 'late' }) },
      { attendanceDate: '2020-01-06', ...sample('present', { completionStatus: 'incomplete-hours' }) },
      { attendanceDate: '2020-01-07', ...sample('half-day', { inTime: new Date('2020-01-07T09:00:00Z'), outTime: new Date('2020-01-07T09:30:00Z'), workingMinutes: 30 }) },
    ];
    const query = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
    };
    const service = Object.assign(Object.create(AttendanceService.prototype), {
      timezoneService: { getOrganizationTimezone: jest.fn().mockResolvedValue('UTC') },
      resolveShiftConfig: jest.fn().mockResolvedValue({ timezone: 'UTC', workEndTime: '18:00:00' }),
      isWorkingDayForDate: jest.fn().mockReturnValue(true),
      attendanceRepo: { find: jest.fn().mockResolvedValue(records) },
      attendanceLogRepo: { createQueryBuilder: jest.fn().mockReturnValue(query) },
      holidayRepo: { find: jest.fn().mockResolvedValue([]) },
      leaveRequestRepo: { find: jest.fn().mockResolvedValue([]) },
    }) as AttendanceService;
    const monthly = await service.getMonthlyAttendanceByUser('user', 1, 2020, 'org');
    expect(monthly.find(row => row.date === '2020-01-02')).toMatchObject({
      status: 'present', displayStatus: 'present', punctualityStatus: 'late', completionStatus: null, tripType: 'CLIENT_VISIT',
    });
    expect(monthly.find(row => row.date === '2020-01-03')).toMatchObject({
      status: 'present', displayStatus: 'present', punctualityStatus: 'late', completionStatus: 'complete',
    });
    expect(monthly.find(row => row.date === '2020-01-06')).toMatchObject({
      status: 'present', displayStatus: 'incomplete-hours', completionStatus: 'incomplete-hours',
    });
    expect(monthly.find(row => row.date === '2020-01-07')).toMatchObject({
      status: 'half-day', displayStatus: 'incomplete-hours',
    });
    expect(monthly.find(row => row.date === '2020-01-08')).toMatchObject({
      status: 'absent', displayStatus: 'absent', completionStatus: null, punctualityStatus: null, tripType: null,
    });
  });
});