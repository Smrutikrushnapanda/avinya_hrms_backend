import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { JwtAuthGuard } from '../auth-core/guards/jwt-auth.guard';
import { GetUser } from '../auth-core/decorators/get-user.decorator';
import {
  AttendanceVerificationService,
  AuthenticatedAttendanceActor,
} from './attendance-verification.service';
import {
  AuthorizeFallbackDto,
  CreateBiometricExceptionDto,
  NativeBiometricChallengeDto,
  NativeBiometricRegisterDto,
  NativeBiometricRevokeDto,
  NativeBiometricVerifyDto,
  WebAuthnAuthOptionsDto,
  WebAuthnAuthVerifyDto,
  WebAuthnRecoverDto,
  WebAuthnRegisterOptionsDto,
  WebAuthnRegisterVerifyDto,
} from './dto';

@ApiTags('Attendance Verification')
@ApiBearerAuth()
@Controller('attendance/verification')
@UseGuards(JwtAuthGuard)
@Throttle({ default: { limit: 25, ttl: 60000 } })
export class AttendanceVerificationController {
  constructor(
    private readonly verificationService: AttendanceVerificationService,
  ) {}

  @Get('status')
  @ApiOperation({
    summary:
      'Get attendance biometric/WebAuthn policy and registered credentials for current employee',
  })
  async getStatus(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
  ) {
    return this.verificationService.getVerificationStatus(actor, req);
  }

  @Post('native/register/challenge')
  @ApiOperation({
    summary:
      'Issue short-lived single-use attestation challenge for Android Keystore key generation',
  })
  async createNativeRegistrationChallenge(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req, actor);
    return this.verificationService.createNativeRegistrationChallenge(
      actor,
      fp,
    );
  }

  @Post('native/register')
  @ApiOperation({
    summary:
      'Verify Android Keystore hardware attestation and register ECDSA P-256 biometric public key',
  })
  async registerNativeKey(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
    @Body() dto: NativeBiometricRegisterDto,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req, actor);
    return this.verificationService.registerNativeBiometricKey(actor, fp, dto);
  }

  @Post('native/revoke')
  @ApiOperation({
    summary:
      'Revoke Android Keystore biometric key(s) (e.g. after biometric enrollment change)',
  })
  async revokeNativeKey(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Body() dto: NativeBiometricRevokeDto,
  ) {
    return this.verificationService.revokeNativeBiometricKey(actor, dto);
  }

  @Post('native/challenge')
  @ApiOperation({
    summary:
      'Issue short-lived single-use challenge for Android Keystore biometric punch',
  })
  async createNativeChallenge(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
    @Body() dto: NativeBiometricChallengeDto,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req, actor);
    return this.verificationService.createNativeBiometricChallenge(
      actor,
      fp,
      dto,
    );
  }

  @Post('native/verify')
  @ApiOperation({
    summary:
      'Verify Android Keystore ECDSA signature and issue single-use attendance proof token',
  })
  async verifyNativeChallenge(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
    @Body() dto: NativeBiometricVerifyDto,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req, actor);
    return this.verificationService.verifyNativeBiometricChallenge(
      actor,
      fp,
      dto,
    );
  }

  @Post('webauthn/register/options')
  @ApiOperation({ summary: 'Generate WebAuthn registration options for PWA' })
  async webauthnRegisterOptions(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
    @Body() dto: WebAuthnRegisterOptionsDto,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req);
    return this.verificationService.generateWebAuthnRegistrationOptions(
      actor,
      fp,
      req,
      dto.enrollmentRequestId,
    );
  }

  @Post('webauthn/register/verify')
  @ApiOperation({ summary: 'Verify WebAuthn registration response for PWA' })
  async webauthnRegisterVerify(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
    @Body() dto: WebAuthnRegisterVerifyDto,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req);
    return this.verificationService.verifyWebAuthnRegistration(
      actor,
      fp,
      {
        challengeId: dto.challengeId,
        response: dto.response as unknown as RegistrationResponseJSON,
        deviceLabel: dto.deviceLabel,
      },
      req,
    );
  }

  @Post('webauthn/authentication/options')
  @ApiOperation({
    summary: 'Generate WebAuthn authentication options for attendance punch',
  })
  async webauthnAuthOptions(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
    @Body() dto: WebAuthnAuthOptionsDto,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req, actor);
    return this.verificationService.generateWebAuthnAuthenticationOptions(
      actor,
      fp,
      dto,
      req,
    );
  }

  @Post('webauthn/authentication/verify')
  @ApiOperation({
    summary:
      'Verify WebAuthn assertion and issue single-use attendance proof token',
  })
  async webauthnAuthVerify(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
    @Body() dto: WebAuthnAuthVerifyDto,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req, actor);
    return this.verificationService.verifyWebAuthnAuthentication(
      actor,
      fp,
      {
        challengeId: dto.challengeId,
        response: dto.response as unknown as AuthenticationResponseJSON,
      },
      req,
    );
  }

  @Delete('webauthn/credentials/:id')
  @ApiOperation({ summary: 'HR/Admin: revoke one registered WebAuthn credential' })
  async revokeWebAuthnCredentialDelete(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.verificationService.revokeWebAuthnCredential(actor, id);
  }

  @Post('webauthn/credentials/:id/revoke')
  @ApiOperation({ summary: 'HR/Admin: revoke one registered WebAuthn credential' })
  async revokeWebAuthnCredentialPost(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.verificationService.revokeWebAuthnCredential(actor, id);
  }

  @Post('webauthn/recover')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Request passkey enrollment approval after HRMS password verification',
  })
  async recoverWebAuthn(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
    @Body() dto: WebAuthnRecoverDto,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req);
    return this.verificationService.recoverWebAuthnCredentials(
      actor,
      fp,
      dto,
      req,
    );
  }

  @Get('webauthn/enrollment-requests')
  async listMyEnrollments(@GetUser() actor: AuthenticatedAttendanceActor, @Req() req: Request) {
    return this.verificationService.listMyPasskeyEnrollmentRequests(actor, this.verificationService.extractSessionFingerprint(req));
  }

  @Post('webauthn/enrollment-requests/:id/approval/options')
  async enrollmentApprovalOptions(@GetUser() actor: AuthenticatedAttendanceActor, @Req() req: Request, @Param('id', ParseUUIDPipe) id: string) {
    return this.verificationService.generatePasskeyApprovalOptions(actor, this.verificationService.extractSessionFingerprint(req), id, req);
  }

  @Post('webauthn/enrollment-requests/:id/approval/verify')
  async enrollmentApprovalVerify(@GetUser() actor: AuthenticatedAttendanceActor, @Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() dto: WebAuthnAuthVerifyDto) {
    return this.verificationService.verifyPasskeyEnrollmentApproval(actor, this.verificationService.extractSessionFingerprint(req), id, {
      challengeId: dto.challengeId, response: dto.response as unknown as AuthenticationResponseJSON,
    }, req);
  }

  @Get('webauthn/admin/enrollment-requests')
  async listAdminEnrollments(@GetUser() actor: AuthenticatedAttendanceActor) {
    return this.verificationService.listAdminPasskeyEnrollmentRequests(actor);
  }

  @Post('webauthn/admin/enrollment-requests/:id/approve')
  async approveEnrollment(@GetUser() actor: AuthenticatedAttendanceActor, @Param('id', ParseUUIDPipe) id: string) {
    return this.verificationService.reviewPasskeyEnrollmentRequest(actor, id, true);
  }

  @Post('webauthn/admin/enrollment-requests/:id/reject')
  async rejectEnrollment(@GetUser() actor: AuthenticatedAttendanceActor, @Param('id', ParseUUIDPipe) id: string) {
    return this.verificationService.reviewPasskeyEnrollmentRequest(actor, id, false);
  }

  @Get('webauthn/admin/credentials')
  async listAdminCredentials(@GetUser() actor: AuthenticatedAttendanceActor, @Query('page') page?: string) {
    return this.verificationService.listAdminPasskeyCredentials(actor, Number(page || 1));
  }

  @Post('fallback/authorize')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Audit client capability/exception and issue single-use server-signed fallback proof token when permitted',
  })
  async authorizeFallback(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Req() req: Request,
    @Body() dto: AuthorizeFallbackDto,
  ) {
    const fp = this.verificationService.extractSessionFingerprint(req, actor);
    return this.verificationService.authorizeFallback(actor, fp, dto, req);
  }

  @Get('exceptions')
  @ApiOperation({
    summary:
      'List active HR-authorized biometric attendance exceptions for the organization',
  })
  async listExceptions(@GetUser() actor: AuthenticatedAttendanceActor) {
    return this.verificationService.listBiometricExceptions(actor);
  }

  @Post('exceptions')
  @ApiOperation({
    summary:
      'Grant an HR-authorized biometric attendance exception to an employee',
  })
  async createException(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Body() dto: CreateBiometricExceptionDto,
  ) {
    return this.verificationService.createBiometricException(actor, dto);
  }

  @Delete('exceptions/:id')
  @ApiOperation({
    summary: 'Revoke an HR-authorized biometric attendance exception',
  })
  async revokeException(
    @GetUser() actor: AuthenticatedAttendanceActor,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.verificationService.revokeBiometricException(actor, id);
  }
}
