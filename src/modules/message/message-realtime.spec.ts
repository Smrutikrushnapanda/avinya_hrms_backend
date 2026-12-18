import { MessageGateway } from './message.gateway';
import { AttendanceController } from '../attendance/attendance.controller';
import { WfhMonitoringController } from '../wfh-monitoring/wfh-monitoring.controller';
import { ForbiddenException } from '@nestjs/common';

describe('Tenant-scoped realtime updates', () => {
  const organizationId = 'org-a';
  const userId = 'user-a';
  const role = (roleName: string) => ({ id: roleName, roleName });
  const fixture = () => {
    const emissions: Array<{ room: string; event: string; payload: any }> = [];
    const jwt = { verify: jest.fn() };
    const gateway = new MessageGateway(jwt as any, {} as any, {} as any);
    gateway.server = {
      to: (room: string) => ({
        emit: (event: string, payload: any) => emissions.push({ room, event, payload }),
      }),
    } as any;
    const connect = (roles: any[], orgId = organizationId) => {
      jwt.verify.mockReturnValue({ userId, organizationId: orgId, roles });
      const socket = {
        id: Math.random().toString(),
        handshake: { auth: { token: 'test-token' }, headers: {} },
        join: jest.fn(),
        emit: jest.fn(),
        disconnect: jest.fn(),
      };
      gateway.handleConnection(socket as any);
      return socket;
    };
    return { gateway, emissions, connect };
  };

  it('joins authorized rooms from signed role objects, not employee rooms', () => {
    const { connect } = fixture();
    const admin = connect([role('ADMIN')]);
    expect(admin.join).toHaveBeenCalledWith('attendance-admin:org-a');
    expect(admin.join).toHaveBeenCalledWith('wfh-admin:org-a');
    const hr = connect([role('HR')]);
    expect(hr.join).toHaveBeenCalledWith('attendance-admin:org-a');
    expect(hr.join).not.toHaveBeenCalledWith('wfh-admin:org-a');
    const employee = connect([role('EMPLOYEE')], 'org-b');
    expect(employee.join).toHaveBeenCalledWith('attendance-user:org-b:user-a');
    expect(employee.join).not.toHaveBeenCalledWith('attendance-admin:org-b');
    expect(employee.join).not.toHaveBeenCalledWith('attendance-admin:org-a');
    expect(employee.join).not.toHaveBeenCalledWith('wfh-admin:org-b');
  });

  it('publishes minimal invalidations only to matching tenant rooms', () => {
    const { gateway, emissions } = fixture();
    gateway.emitAttendanceChanged(organizationId, userId);
    gateway.emitWfhActivityChanged(organizationId);
    expect(emissions).toEqual([
      { room: 'attendance-admin:org-a', event: 'attendance:changed', payload: { organizationId } },
      { room: 'attendance-user:org-a:user-a', event: 'attendance:own-changed', payload: { organizationId } },
      { room: 'wfh-admin:org-a', event: 'wfh:activity-changed', payload: { organizationId } },
    ]);
  });

  it('does not invalidate the admin break widget on an ordinary check-in', () => {
    const { gateway, emissions } = fixture();
    gateway.emitAttendanceChanged(organizationId, userId, false);
    expect(emissions).toEqual([
      { room: 'attendance-user:org-a:user-a', event: 'attendance:own-changed', payload: { organizationId } },
    ]);
  });

  it('denies unauthorized break reads and cross-user toggles', async () => {
    const service = { getLiveBreakOverview: jest.fn(), toggleBreakStatus: jest.fn() };
    const controller = new AttendanceController(service as any, {} as any, {} as any);
    const employee = { userId, organizationId, roles: [role('EMPLOYEE')] } as any;
    const admin = { ...employee, roles: [role('ADMIN')] };
    await expect(controller.getLiveBreakOverview(organizationId, employee)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.getLiveBreakOverview('org-b', admin)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.toggleBreak({ organizationId, userId: 'other-user' } as any, employee)).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.getLiveBreakOverview).not.toHaveBeenCalled();
    expect(service.toggleBreakStatus).not.toHaveBeenCalled();
    await controller.getLiveBreakOverview(organizationId, admin);
    await controller.toggleBreak({ organizationId, userId } as any, employee);
    expect(service.getLiveBreakOverview).toHaveBeenCalledWith(organizationId);
    expect(service.toggleBreakStatus).toHaveBeenCalledTimes(1);
  });

  it('notifies WFH viewers only after successful activity writes', async () => {
    const service = { logAppActivity: jest.fn() };
    const gateway = { emitWfhActivityChanged: jest.fn() };
    const controller = new WfhMonitoringController(service as any, {} as any, gateway as any);
    const actor = { organizationId, userId } as any;
    service.logAppActivity.mockRejectedValueOnce(new Error('DB write failed'));
    await expect(controller.logAppActivity(actor, {} as any)).rejects.toThrow('DB write failed');
    expect(gateway.emitWfhActivityChanged).not.toHaveBeenCalled();
    service.logAppActivity.mockResolvedValueOnce({ accepted: 0 });
    await controller.logAppActivity(actor, {} as any);
    expect(gateway.emitWfhActivityChanged).not.toHaveBeenCalled();
    service.logAppActivity.mockResolvedValueOnce({ accepted: 3 });
    await controller.logAppActivity(actor, {} as any);
    expect(gateway.emitWfhActivityChanged).toHaveBeenCalledTimes(1);
    expect(gateway.emitWfhActivityChanged).toHaveBeenCalledWith(organizationId);
  });
});