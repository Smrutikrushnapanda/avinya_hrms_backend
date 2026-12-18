import {
  Body,
  Controller,
  Get,
  Param,
  Optional,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { WfhMonitoringService } from './wfh-monitoring.service';
import { HeartbeatDto } from './dto/heartbeat.dto';
import { LogAppActivityDto } from './dto/log-app-activity.dto';
import { AcceptTermsDto } from './dto/accept-terms.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ForbiddenException } from '@nestjs/common';
import { Employee } from '../employee/entities/employee.entity';
import { JwtAuthGuard } from '../auth-core/guards/jwt-auth.guard';
import { RolesGuard } from '../auth-core/guards/roles.guard';
import { Roles } from '../auth-core/decorators/roles.decorator';
import { GetUser } from '../auth-core/decorators/get-user.decorator';
import { JwtPayload } from '../auth-core/dto/auth.dto';
import { RequireProPlan } from '../pricing/decorators/require-plan-types.decorator';
import { MessageGateway } from '../message/message.gateway';

@Controller('wfh-monitoring')
@UseGuards(JwtAuthGuard, RolesGuard)
export class WfhMonitoringController {
  constructor(
    private readonly service: WfhMonitoringService,
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    @Optional() private readonly messageGateway?: MessageGateway,
  ) {}

  private async assertEmployeeInSameOrg(
    viewer: JwtPayload,
    targetUserId: string,
  ) {
    const employee = await this.employeeRepo.findOne({
      where: { userId: targetUserId },
    });
    if (
      !employee ||
      (viewer.organizationId &&
        employee.organizationId !== viewer.organizationId)
    ) {
      throw new ForbiddenException(
        'You can only view activity of employees in your own organization.',
      );
    }
  }

  @Post('heartbeat')
  heartbeat(@GetUser() user: JwtPayload, @Body() dto: HeartbeatDto) {
    return this.service.heartbeat(user.userId, user.organizationId, dto);
  }

  @Post('lunch/toggle')
  toggleLunch(@GetUser() user: JwtPayload) {
    return this.service.toggleLunch(user.userId);
  }

  @Post('work/toggle')
  toggleWork(@GetUser() user: JwtPayload) {
    return this.service.toggleWork(user.userId);
  }

  @Get('today')
  getMyToday(@GetUser() user: JwtPayload) {
    return this.service.getMyToday(user.userId);
  }

  /** Employee's own interactive work-session timeline (self-service). */
  @Get('timeline')
  getMyTimeline(@GetUser() user: JwtPayload, @Query('date') date?: string) {
    return this.service.getMyTimeline(user.userId, date);
  }

  @Get('employee/:userId')
  @Roles('ADMIN', 'MANAGER')
  async getEmployeeActivity(
    @Param('userId') userId: string,
    @Query('date') date?: string,
    @GetUser() viewer?: JwtPayload,
  ) {
    if (viewer) {
      await this.assertEmployeeInSameOrg(viewer, userId);
    }
    return this.service.getEmployeeActivity(userId, date);
  }

  @Get('chart')
  @Roles('ADMIN', 'MANAGER')
  getChartData(@GetUser() user: JwtPayload, @Query('date') date?: string) {
    return this.service.getChartData(user.organizationId, date);
  }

  @Get('team')
  @Roles('ADMIN', 'MANAGER')
  getTeamActivity(@GetUser() user: JwtPayload, @Query('date') date?: string) {
    return this.service.getTeamActivity(user.organizationId, date);
  }

  // ─── Desktop app monitoring ──────────────────────────────────────────

  @Post('app-activity')
  @RequireProPlan()
  async logAppActivity(@GetUser() user: JwtPayload, @Body() dto: LogAppActivityDto) {
    const result = await this.service.logAppActivity(user.userId, user.organizationId, dto);
    if (result.accepted > 0) this.messageGateway?.emitWfhActivityChanged(user.organizationId);
    return result;
  }

  @Post('session/start')
  @RequireProPlan()
  async startSession(@GetUser() user: JwtPayload) {
    const result = await this.service.startSession(user.userId);
    this.messageGateway?.emitWfhActivityChanged(user.organizationId);
    return result;
  }

  @Post('session/end')
  @RequireProPlan()
  async endSession(@GetUser() user: JwtPayload) {
    const result = await this.service.endSession(user.userId);
    this.messageGateway?.emitWfhActivityChanged(user.organizationId);
    return result;
  }

  @Get('app-summary')
  @RequireProPlan()
  getMyAppSummary(@GetUser() user: JwtPayload, @Query('date') date?: string) {
    return this.service.getAppSummary(user.userId, date);
  }

  @Get('employee/:userId/app-summary')
  @RequireProPlan()
  @Roles('ADMIN', 'MANAGER')
  async getEmployeeAppSummary(
    @Param('userId') userId: string,
    @Query('date') date?: string,
    @GetUser() viewer?: JwtPayload,
  ) {
    if (viewer) {
      await this.assertEmployeeInSameOrg(viewer, userId);
    }
    return this.service.getAppSummary(userId, date);
  }

  @Get('team/app-summary')
  @RequireProPlan()
  @Roles('ADMIN', 'MANAGER')
  getTeamAppSummary(@GetUser() user: JwtPayload, @Query('date') date?: string) {
    return this.service.getTeamAppSummary(user.organizationId, date);
  }

  @Get('team/current-activity')
  @RequireProPlan()
  @Roles('ADMIN', 'MANAGER')
  getTeamCurrentActivity(@GetUser() user: JwtPayload) {
    return this.service.getTeamCurrentActivity(user.organizationId);
  }

  @Post('terms-acceptance')
  @RequireProPlan()
  acceptTerms(@GetUser() user: JwtPayload, @Body() dto: AcceptTermsDto) {
    return this.service.acceptTerms(user.userId, dto);
  }

  @Get('terms-acceptance/status')
  @RequireProPlan()
  getTermsStatus(@GetUser() user: JwtPayload) {
    return this.service.getTermsStatus(user.userId);
  }

  @Get('terms-text')
  @RequireProPlan()
  getTermsText() {
    return this.service.getTermsText();
  }
}
