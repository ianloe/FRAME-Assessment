import path from 'node:path';

const PUBLIC_EXAMPLE_TOTP_KEYS = new Set([
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
]);

const PUBLIC_EXAMPLE_DB_PASSWORDS = new Set([
  '',
  'frame_dev_password',
  'replace-with-strong-db-password',
  'postgres',
  'password',
  'changeme',
  'change-me'
]);

const DEV_DEFAULT_TOTP_KEYS =
  'v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const DEV_DEFAULT_AUDIT_HMAC_KEY =
  'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

export function parseAuditHmacKey(raw?: string): Buffer {
  const hexKey = raw?.trim() ?? '';
  if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) {
    throw new Error('AUDIT_LOG_HMAC_KEY must be exactly 64 hex characters');
  }
  return Buffer.from(hexKey, 'hex');
}

export function parseEncryptionKeys(raw: string): Record<string, Buffer> {
  const result: Record<string, Buffer> = {};
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) {
      throw new Error('Invalid TOTP_ENCRYPTION_KEYS entry: expected <version>:<64-hex-chars>');
    }
    const version = trimmed.slice(0, colonIdx).trim();
    const hexKey = trimmed.slice(colonIdx + 1).trim();
    if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) {
      throw new Error(`Invalid encryption key for version "${version}": must be exactly 64 hex characters`);
    }
    result[version] = Buffer.from(hexKey, 'hex');
  }
  if (Object.keys(result).length === 0) {
    throw new Error('TOTP_ENCRYPTION_KEYS must contain at least one valid <version>:<64-hex-chars> key');
  }
  return result;
}

export function validateProductionConfig(
  env: Record<string, string | undefined> = process.env
): void {
  if ((env.NODE_ENV ?? 'development') !== 'production') {
    return;
  }

  const rawKeys = env.TOTP_ENCRYPTION_KEYS?.trim();
  if (!rawKeys) {
    throw new Error('TOTP_ENCRYPTION_KEYS must be set in production');
  }

  const parsedKeys = parseEncryptionKeys(rawKeys);
  const activeVersion = env.TOTP_ACTIVE_KEY_VERSION?.trim() || 'v1';
  if (!parsedKeys[activeVersion]) {
    throw new Error(`TOTP_ACTIVE_KEY_VERSION "${activeVersion}" is not present in TOTP_ENCRYPTION_KEYS`);
  }

  for (const [version, buf] of Object.entries(parsedKeys)) {
    if (PUBLIC_EXAMPLE_TOTP_KEYS.has(buf.toString('hex').toLowerCase())) {
      throw new Error(
        `TOTP_ENCRYPTION_KEYS version "${version}" matches a public repository example key and is forbidden in production`
      );
    }
  }

  const dbUrlRaw = env.DATABASE_URL?.trim();
  if (!dbUrlRaw) {
    throw new Error('DATABASE_URL must be set in production');
  }
  let parsedDbUrl: URL;
  try {
    parsedDbUrl = new URL(dbUrlRaw);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }
  const dbPassword = decodeURIComponent(parsedDbUrl.password ?? '');
  if (PUBLIC_EXAMPLE_DB_PASSWORDS.has(dbPassword)) {
    throw new Error(
      'DATABASE_URL password is missing or matches a public repository example password and is forbidden in production'
    );
  }

  const rawHmacKey = env.AUDIT_LOG_HMAC_KEY?.trim();
  if (!rawHmacKey) {
    throw new Error('AUDIT_LOG_HMAC_KEY must be set in production');
  }
  const hmacBuf = parseAuditHmacKey(rawHmacKey);
  if (
    PUBLIC_EXAMPLE_TOTP_KEYS.has(hmacBuf.toString('hex').toLowerCase()) ||
    hmacBuf.toString('hex').toLowerCase() === DEV_DEFAULT_AUDIT_HMAC_KEY
  ) {
    throw new Error('AUDIT_LOG_HMAC_KEY matches a public repository example key and is forbidden in production');
  }
}

export function parseTrustProxy(
  raw?: string
): boolean | string[] | ((_address: string, hop: number) => boolean) {
  const trimmed = raw?.trim();
  if (!trimmed) {
    // Trust private Docker bridge networks (nginx / cloudflared) by default, never 0.0.0.0/0 or 127.0.0.1
    return ['172.16.0.0/12', '10.0.0.0/8', '192.168.0.0/16'];
  }
  if (trimmed === 'false' || trimmed === '0') {
    return false;
  }
  if (trimmed === 'true') {
    throw new Error('TRUST_PROXY=true is not permitted; specify a hop count or trusted IP/CIDR list');
  }
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    return (_address: string, hop: number) => hop < hops;
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

validateProductionConfig(process.env);

const nodeEnv = process.env.NODE_ENV ?? 'development';

export const config = {
  nodeEnv,
  port: Number(process.env.PORT ?? 3001),
  appBaseUrl: process.env.APP_BASE_URL ?? 'http://localhost:8080',
  corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:8080',
  defaultTimezone: process.env.DEFAULT_TIMEZONE ?? 'Asia/Singapore',
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgresql://frame:frame_dev_password@localhost:5432/frame_db',
  totpEncryptionKeys: parseEncryptionKeys(
    process.env.TOTP_ENCRYPTION_KEYS ?? (nodeEnv === 'production' ? '' : DEV_DEFAULT_TOTP_KEYS)
  ),
  totpActiveKeyVersion: process.env.TOTP_ACTIVE_KEY_VERSION ?? 'v1',
  auditLogHmacKey: parseAuditHmacKey(
    process.env.AUDIT_LOG_HMAC_KEY ?? (nodeEnv === 'production' ? '' : DEV_DEFAULT_AUDIT_HMAC_KEY)
  ),
  auditCheckpointPath:
    process.env.AUDIT_CHECKPOINT_PATH ?? path.join(process.env.UPLOAD_DIR ?? './uploads', 'audit-checkpoint.json'),
  webauthnRpName: process.env.WEBAUTHN_RP_NAME ?? 'FRAME Assessment Platform',
  webauthnRpId: process.env.WEBAUTHN_RP_ID ?? 'localhost',
  webauthnOrigin: process.env.WEBAUTHN_ORIGIN ?? 'http://localhost:8080',
  adminName: process.env.ADMIN_NAME ?? 'Platform Administrator',
  adminEmail: (process.env.ADMIN_EMAIL ?? 'admin@frame.local').toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD ?? '',
  seedDemo: process.env.SEED_DEMO === 'true',
  smtpHost: process.env.SMTP_HOST ?? 'localhost',
  smtpPort: Number(process.env.SMTP_PORT ?? 1025),
  smtpSecure: process.env.SMTP_SECURE === 'true',
  smtpRequireTls:
    process.env.SMTP_REQUIRE_TLS !== undefined
      ? process.env.SMTP_REQUIRE_TLS === 'true'
      : nodeEnv === 'production',
  smtpUser: process.env.SMTP_USER ?? '',
  smtpPass: process.env.SMTP_PASS ?? '',
  smtpFrom: process.env.SMTP_FROM ?? 'noreply@frame.local',
  storageDriver: process.env.STORAGE_DRIVER ?? 'local',
  uploadDir: process.env.UPLOAD_DIR ?? './uploads',
  maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES ?? 10 * 1024 * 1024),
  antivirusHookUrl: process.env.ANTIVIRUS_HOOK_URL ?? ''
};
