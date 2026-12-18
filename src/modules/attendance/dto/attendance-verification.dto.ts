import {
  ArrayMaxSize,
  IsArray,
  IsISO8601,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class NativeBiometricRegisterDto {
  @ApiProperty({
    description: 'Client-generated Keystore key alias / credential ID',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  credentialId: string;

  @ApiProperty({
    description: 'Base64-encoded DER SPKI ECDSA P-256 public key',
  })
  @IsString()
  @IsNotEmpty()
  publicKeySpkiBase64: string;

  @ApiPropertyOptional({
    description:
      'Server-issued challenge UUID used as Android Keystore attestationChallenge',
  })
  @IsOptional()
  @IsUUID()
  challengeId?: string;

  @ApiPropertyOptional({
    description:
      'Base64-encoded X.509 certificate chain returned by Android Keystore attestation (leaf first)',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  attestationCertificateChainBase64?: string[];

  @ApiPropertyOptional({ description: 'Non-sensitive device label' })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  deviceLabel?: string;
}

export class NativeBiometricRevokeDto {
  @ApiPropertyOptional({ description: 'Specific credential ID to revoke' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  credentialId?: string;

  @ApiPropertyOptional({ description: 'Reason for revocation' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}

export class NativeBiometricChallengeDto {
  @ApiProperty({ enum: ['check-in', 'check-out'] })
  @IsIn(['check-in', 'check-out'])
  action: 'check-in' | 'check-out';

  @ApiProperty({ description: 'Registered Keystore credential ID' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  credentialId: string;
}

export class NativeBiometricVerifyDto {
  @ApiProperty({ description: 'Challenge UUID' })
  @IsUUID()
  challengeId: string;

  @ApiProperty({ description: 'Registered Keystore credential ID' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  credentialId: string;

  @ApiProperty({
    description: 'Base64-encoded ASN.1 DER ECDSA SHA-256 signature',
  })
  @IsString()
  @IsNotEmpty()
  signatureBase64: string;
}

export class WebAuthnRegisterOptionsDto {
  @ApiProperty({ description: 'Approved enrollment request UUID for the current session' })
  @IsUUID()
  enrollmentRequestId: string;

  @ApiPropertyOptional({ description: 'Non-sensitive browser/device label' })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  deviceLabel?: string;
}

export class WebAuthnRegisterVerifyDto {
  @ApiProperty({ description: 'Challenge UUID' })
  @IsUUID()
  challengeId: string;

  @ApiProperty({
    description: 'RegistrationResponseJSON from @simplewebauthn/browser',
  })
  @IsObject()
  response: Record<string, any>;

  @ApiPropertyOptional({ description: 'Non-sensitive browser/device label' })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  deviceLabel?: string;
}

export class WebAuthnAuthOptionsDto {
  @ApiProperty({ enum: ['check-in', 'check-out'] })
  @IsIn(['check-in', 'check-out'])
  action: 'check-in' | 'check-out';
}

export class WebAuthnAuthVerifyDto {
  @ApiProperty({ description: 'Challenge UUID' })
  @IsUUID()
  challengeId: string;

  @ApiProperty({
    description: 'AuthenticationResponseJSON from @simplewebauthn/browser',
  })
  @IsObject()
  response: Record<string, any>;
}

export class WebAuthnRecoverDto {
  @ApiProperty({
    description:
      'Employee account password to request passkey enrollment approval',
  })
  @IsString()
  @IsNotEmpty()
  currentPassword: string;

  @ApiPropertyOptional({ description: 'Browser/device label for HR review' })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  deviceLabel?: string;

  @ApiPropertyOptional({ description: 'Optional reason for recovery' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}

export class AuthorizeFallbackDto {
  @ApiProperty({ enum: ['check-in', 'check-out'] })
  @IsIn(['check-in', 'check-out'])
  action: 'check-in' | 'check-out';

  @ApiProperty({ enum: ['PWA', 'ANDROID'] })
  @IsIn(['PWA', 'ANDROID'])
  source: 'PWA' | 'ANDROID';

  @ApiProperty({
    description: 'Normalized biometric unavailability reason code',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  reason: string;

  @ApiPropertyOptional({
    description: 'Client-reported non-sensitive capability snapshot for audit',
  })
  @IsOptional()
  @IsObject()
  capabilitySnapshot?: Record<string, any>;
}

export class CreateBiometricExceptionDto {
  @ApiProperty({
    description: 'Employee User UUID to grant temporary exception',
  })
  @IsUUID()
  userId: string;

  @ApiProperty({ description: 'HR-approved reason for biometric exception' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  reason: string;

  @ApiPropertyOptional({
    description: 'Optional ISO-8601 expiry timestamp (defaults to 30 days)',
  })
  @IsOptional()
  @IsISO8601()
  expiresAt?: string;
}
