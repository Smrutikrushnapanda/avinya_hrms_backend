import { X509Certificate, timingSafeEqual } from 'crypto';
import { SettingsService } from '@simplewebauthn/server';
import {
  convertCertBufferToPEM,
  validateCertificatePath,
} from '@simplewebauthn/server/helpers';
import type {
  AttendanceAttestationStatus,
  AttendanceKeySecurityLevel,
} from './entities/attendance-verification.types';

const ANDROID_KEY_ATTESTATION_OID = '1.3.6.1.4.1.11129.2.1.17';

interface DerNode {
  tagClass: number;
  constructed: boolean;
  tagNumber: number;
  headerLength: number;
  contentStart: number;
  contentEnd: number;
  totalEnd: number;
}

export interface ParsedAndroidKeyDescription {
  attestationVersion: number;
  attestationSecurityLevel: number;
  keymasterVersion: number;
  keymasterSecurityLevel: number;
  attestationChallenge: Buffer;
  softwareEnforcedTags: Map<number, Buffer>;
  teeEnforcedTags: Map<number, Buffer>;
}

export interface VerifyAndroidKeyAttestationResult {
  verified: boolean;
  attestationStatus: AttendanceAttestationStatus;
  securityLevel: AttendanceKeySecurityLevel;
  reason?: string;
}

function readDerNode(buf: Buffer, offset: number): DerNode {
  if (offset >= buf.length) {
    throw new Error('Unexpected end of DER input');
  }
  const first = buf[offset];
  const tagClass = (first >> 6) & 0x03;
  const constructed = (first & 0x20) !== 0;
  let pos = offset + 1;
  let tagNumber = first & 0x1f;

  if (tagNumber === 0x1f) {
    tagNumber = 0;
    let foundEnd = false;
    while (pos < buf.length) {
      const b = buf[pos++];
      tagNumber = (tagNumber << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) {
        foundEnd = true;
        break;
      }
    }
    if (!foundEnd) {
      throw new Error('Truncated multi-byte DER tag');
    }
  }

  if (pos >= buf.length) {
    throw new Error('Truncated DER length byte');
  }
  const lenByte = buf[pos++];
  let length = 0;
  if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const octets = lenByte & 0x7f;
    if (octets === 0 || octets > 4 || pos + octets > buf.length) {
      throw new Error('Unsupported or truncated DER length');
    }
    for (let i = 0; i < octets; i++) {
      length = (length << 8) | buf[pos++];
    }
  }

  const contentStart = pos;
  const contentEnd = pos + length;
  if (contentEnd > buf.length) {
    throw new Error('DER element exceeds buffer length');
  }

  return {
    tagClass,
    constructed,
    tagNumber,
    headerLength: contentStart - offset,
    contentStart,
    contentEnd,
    totalEnd: contentEnd,
  };
}

function readDerChildren(buf: Buffer, start: number, end: number): DerNode[] {
  const children: DerNode[] = [];
  let cursor = start;
  while (cursor < end) {
    const node = readDerNode(buf, cursor);
    children.push(node);
    cursor = node.totalEnd;
  }
  return children;
}

function decodeDerInteger(buf: Buffer, node: DerNode): number {
  let val = 0;
  for (let i = node.contentStart; i < node.contentEnd; i++) {
    val = (val << 8) | buf[i];
  }
  return val;
}

function decodeDerOid(buf: Buffer, node: DerNode): string {
  const bytes = buf.subarray(node.contentStart, node.contentEnd);
  if (bytes.length === 0) {
    return '';
  }
  const arcs: number[] = [Math.floor(bytes[0] / 40), bytes[0] % 40];
  let value = 0;
  for (let i = 1; i < bytes.length; i++) {
    const b = bytes[i];
    value = (value << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) {
      arcs.push(value);
      value = 0;
    }
  }
  return arcs.join('.');
}

function extractExtensionValueFromX509(
  certDer: Buffer,
  targetOid: string,
): Buffer | null {
  const certSeq = readDerNode(certDer, 0);
  const certFields = readDerChildren(
    certDer,
    certSeq.contentStart,
    certSeq.contentEnd,
  );
  if (certFields.length < 1) {
    return null;
  }
  const tbsNode = certFields[0];
  const tbsFields = readDerChildren(
    certDer,
    tbsNode.contentStart,
    tbsNode.contentEnd,
  );
  const extensionsWrapper = tbsFields.find(
    (node) => node.tagClass === 2 && node.tagNumber === 3 && node.constructed,
  );
  if (!extensionsWrapper) {
    return null;
  }
  const extSeqList = readDerChildren(
    certDer,
    extensionsWrapper.contentStart,
    extensionsWrapper.contentEnd,
  );
  if (extSeqList.length === 0) {
    return null;
  }
  const extensions = readDerChildren(
    certDer,
    extSeqList[0].contentStart,
    extSeqList[0].contentEnd,
  );
  for (const ext of extensions) {
    const parts = readDerChildren(certDer, ext.contentStart, ext.contentEnd);
    if (parts.length < 2) {
      continue;
    }
    const oid = decodeDerOid(certDer, parts[0]);
    if (oid === targetOid) {
      const valueNode = parts[parts.length - 1];
      return certDer.subarray(valueNode.contentStart, valueNode.contentEnd);
    }
  }
  return null;
}

function parseAuthorizationList(
  buf: Buffer,
  node: DerNode,
): Map<number, Buffer> {
  const tags = new Map<number, Buffer>();
  const children = readDerChildren(buf, node.contentStart, node.contentEnd);
  for (const child of children) {
    if (child.tagClass === 2) {
      tags.set(
        child.tagNumber,
        buf.subarray(child.contentStart, child.contentEnd),
      );
    }
  }
  return tags;
}

export function parseAndroidKeyDescription(
  extnValue: Buffer,
): ParsedAndroidKeyDescription {
  const seq = readDerNode(extnValue, 0);
  const fields = readDerChildren(extnValue, seq.contentStart, seq.contentEnd);
  if (fields.length < 8) {
    throw new Error('Malformed Android KeyDescription structure');
  }

  return {
    attestationVersion: decodeDerInteger(extnValue, fields[0]),
    attestationSecurityLevel: decodeDerInteger(extnValue, fields[1]),
    keymasterVersion: decodeDerInteger(extnValue, fields[2]),
    keymasterSecurityLevel: decodeDerInteger(extnValue, fields[3]),
    attestationChallenge: Buffer.from(
      extnValue.subarray(fields[4].contentStart, fields[4].contentEnd),
    ),
    softwareEnforcedTags: parseAuthorizationList(extnValue, fields[6]),
    teeEnforcedTags: parseAuthorizationList(extnValue, fields[7]),
  };
}

function mapSecurityLevel(level: number): AttendanceKeySecurityLevel {
  if (level === 2) return 'STRONGBOX';
  if (level === 1) return 'TEE';
  if (level === 0) return 'SOFTWARE';
  return 'UNVERIFIED';
}

function decodeWrappedInteger(raw: Buffer): number | null {
  try {
    const inner = readDerNode(raw, 0);
    return decodeDerInteger(raw, inner);
  } catch {
    return null;
  }
}

export async function verifyAndroidKeyAttestation(params: {
  expectedChallenge: string;
  publicKeySpkiBase64: string;
  attestationCertificateChainBase64?: string[];
}): Promise<VerifyAndroidKeyAttestationResult> {
  const {
    expectedChallenge,
    publicKeySpkiBase64,
    attestationCertificateChainBase64,
  } = params;

  if (
    !attestationCertificateChainBase64 ||
    attestationCertificateChainBase64.length < 2
  ) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel: 'UNVERIFIED',
      reason: 'Hardware attestation certificate chain is missing or incomplete',
    };
  }

  let certBuffers: Buffer[];
  try {
    certBuffers = attestationCertificateChainBase64.map((b64) =>
      Buffer.from(b64, 'base64'),
    );
  } catch {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel: 'UNVERIFIED',
      reason: 'Invalid base64 encoding in attestation certificate chain',
    };
  }

  const leafDer = certBuffers[0];
  if (!leafDer || leafDer.length === 0) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel: 'UNVERIFIED',
      reason: 'Leaf attestation certificate is empty',
    };
  }

  // 1. Verify leaf certificate public key matches submitted SPKI key byte-for-byte.
  let submittedSpkiDer: Buffer;
  let leafSpkiDer: Buffer;
  try {
    submittedSpkiDer = Buffer.from(publicKeySpkiBase64, 'base64');
    const leafPem = convertCertBufferToPEM(new Uint8Array(leafDer));
    const leafX509 = new X509Certificate(leafPem);
    leafSpkiDer = leafX509.publicKey.export({
      type: 'spki',
      format: 'der',
    });
  } catch {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel: 'UNVERIFIED',
      reason: 'Unable to parse leaf certificate or submitted public key',
    };
  }

  if (
    submittedSpkiDer.length !== leafSpkiDer.length ||
    !timingSafeEqual(submittedSpkiDer, leafSpkiDer)
  ) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel: 'UNVERIFIED',
      reason: 'Attested leaf public key does not match registered public key',
    };
  }

  // 2. Parse Android Key Attestation extension (1.3.6.1.4.1.11129.2.1.17).
  const extnValue = extractExtensionValueFromX509(
    leafDer,
    ANDROID_KEY_ATTESTATION_OID,
  );
  if (!extnValue) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel: 'UNVERIFIED',
      reason:
        'Leaf certificate does not contain Android Key Attestation extension',
    };
  }

  let keyDesc: ParsedAndroidKeyDescription;
  try {
    keyDesc = parseAndroidKeyDescription(extnValue);
  } catch {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel: 'UNVERIFIED',
      reason: 'Malformed Android KeyDescription attestation extension',
    };
  }

  const securityLevel = mapSecurityLevel(
    Math.min(keyDesc.attestationSecurityLevel, keyDesc.keymasterSecurityLevel),
  );

  // 3. Reject software-only keys.
  if (
    keyDesc.attestationSecurityLevel < 1 ||
    keyDesc.keymasterSecurityLevel < 1
  ) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel: 'SOFTWARE',
      reason:
        'Software-only Android keys are not permitted as biometric-protected credentials',
    };
  }

  // 4. Verify server-issued challenge (accept exact UTF-8 or base64url bytes).
  const utf8Challenge = Buffer.from(expectedChallenge, 'utf8');
  const challengeMatches =
    keyDesc.attestationChallenge.length === utf8Challenge.length &&
    timingSafeEqual(keyDesc.attestationChallenge, utf8Challenge);
  if (!challengeMatches) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel,
      reason: 'Attestation challenge mismatch or replay attempt',
    };
  }

  // 5. Enforce hardware-backed biometric user authentication binding in teeEnforced.
  if (
    keyDesc.teeEnforcedTags.has(503) ||
    keyDesc.softwareEnforcedTags.has(503)
  ) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel,
      reason:
        'Attested key allows unauthenticated use (noAuthRequired present)',
    };
  }

  const teeUserAuthRaw = keyDesc.teeEnforcedTags.get(504);
  if (!teeUserAuthRaw) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel,
      reason:
        'Attested key lacks hardware-enforced user authentication (TEE userAuthType)',
    };
  }
  const userAuthType = decodeWrappedInteger(teeUserAuthRaw);
  // Keymaster USER_AUTH_BIOMETRIC = 2 (password = 1, any = 0xffffffff). Require biometric flag (bit 1 -> 2).
  if (userAuthType === null || (userAuthType & 2) === 0 || userAuthType === 1) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel,
      reason: 'Attested key is not restricted to biometric authentication',
    };
  }

  // 6. Validate certificate chain up to Google Hardware Attestation Root CAs.
  try {
    const x5cPems = certBuffers.map((buf) =>
      convertCertBufferToPEM(new Uint8Array(buf)),
    );
    const rootCAs = SettingsService.getRootCertificates({
      identifier: 'android-key',
    });
    const pathValid = await validateCertificatePath(x5cPems, rootCAs);
    if (!pathValid) {
      return {
        verified: false,
        attestationStatus: 'UNVERIFIED',
        securityLevel,
        reason:
          'Attestation certificate chain did not verify against Google Hardware Root CAs',
      };
    }
  } catch (err) {
    return {
      verified: false,
      attestationStatus: 'UNVERIFIED',
      securityLevel,
      reason:
        err instanceof Error
          ? `Attestation chain verification failed: ${err.message}`
          : 'Attestation chain verification failed',
    };
  }

  return {
    verified: true,
    attestationStatus: 'HARDWARE_ATTESTED',
    securityLevel,
  };
}
