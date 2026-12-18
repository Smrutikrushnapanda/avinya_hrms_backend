export type AttendanceVerificationMethod =
  | 'NATIVE_BIOMETRIC'
  | 'WEBAUTHN_USER_VERIFICATION'
  | 'SELFIE_ONLY'
  | 'NOT_REQUIRED';

export type AttendanceVerificationStatus =
  | 'VERIFIED'
  | 'FALLBACK_SELFIE'
  | 'NOT_REQUIRED'
  | 'FAILED';

export type AttendanceCredentialType = 'WEBAUTHN' | 'ANDROID_KEYSTORE';

export type AttendanceVerificationAction =
  | 'check-in'
  | 'check-out'
  | 'register';

export type AttendanceVerificationPurpose =
  | 'WEBAUTHN_REGISTRATION'
  | 'WEBAUTHN_ENROLLMENT_APPROVAL'
  | 'WEBAUTHN_ATTENDANCE'
  | 'NATIVE_KEY_ATTESTATION'
  | 'NATIVE_BIOMETRIC_ATTENDANCE'
  | 'FALLBACK_AUTHORIZATION';

export type AttendanceAttestationStatus =
  | 'HARDWARE_ATTESTED'
  | 'UNVERIFIED'
  | 'WEBAUTHN_VERIFIED';

export type AttendanceKeySecurityLevel =
  | 'STRONGBOX'
  | 'TEE'
  | 'SOFTWARE'
  | 'UNVERIFIED'
  | 'WEBAUTHN_PLATFORM';

export type AttendanceVerificationFallbackReason =
  | 'BIOMETRIC_HARDWARE_UNAVAILABLE'
  | 'BIOMETRICS_NOT_ENROLLED'
  | 'WEBAUTHN_UNSUPPORTED'
  | 'STRONG_BIOMETRIC_UNAVAILABLE'
  | 'HARDWARE_ATTESTATION_UNAVAILABLE'
  | 'HR_AUTHORIZED_EXCEPTION'
  | 'POLICY_DISABLED'
  | 'POLICY_EXCEPTION'
  | 'ADMIN_BYPASS';

export const ALLOWED_CLIENT_FALLBACK_REASONS: ReadonlySet<AttendanceVerificationFallbackReason> =
  new Set<AttendanceVerificationFallbackReason>([
    'BIOMETRIC_HARDWARE_UNAVAILABLE',
    'BIOMETRICS_NOT_ENROLLED',
    'WEBAUTHN_UNSUPPORTED',
    'STRONG_BIOMETRIC_UNAVAILABLE',
    'HARDWARE_ATTESTATION_UNAVAILABLE',
  ]);
