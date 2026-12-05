import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as configModule from '../config.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { hashPassword } from '../services/crypto.js';

describe('H1: Production secrets validation, 64-hex key parsing, and key rotation', () => {
  it('rejects keys that are not exactly 64 hex characters', () => {
    const parseEncryptionKeys = (
      configModule as unknown as {
        parseEncryptionKeys?: (raw: string) => Record<string, Buffer>;
      }
    ).parseEncryptionKeys;

    assert.equal(typeof parseEncryptionKeys, 'function', 'parseEncryptionKeys must be exported');

    assert.throws(() => parseEncryptionKeys!('v1:not-64-hex'), /64 hex/i);
    assert.throws(() => parseEncryptionKeys!('v1:zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'), /64 hex/i);
    assert.throws(() => parseEncryptionKeys!(''), /at least one/i);

    const validHex = crypto.randomBytes(32).toString('hex');
    const parsed = parseEncryptionKeys!(`v1:${validHex}`);
    assert.equal(parsed.v1.length, 32);
  });

  it('refuses production startup when TOTP key or DB password is missing or matches example defaults', () => {
    const validateProductionConfig = (
      configModule as unknown as {
        validateProductionConfig?: (env: Record<string, string | undefined>) => void;
      }
    ).validateProductionConfig;

    assert.equal(typeof validateProductionConfig, 'function', 'validateProductionConfig must be exported');

    const strongHex = crypto.randomBytes(32).toString('hex');

    // Missing TOTP key
    assert.throws(() => {
      validateProductionConfig!({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://frame:StrongDbPass99!@db:5432/frame_db',
        TOTP_ENCRYPTION_KEYS: undefined,
        TOTP_ACTIVE_KEY_VERSION: 'v1'
      });
    });

    // Public example TOTP key
    assert.throws(() => {
      validateProductionConfig!({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://frame:StrongDbPass99!@db:5432/frame_db',
        TOTP_ENCRYPTION_KEYS: 'v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        TOTP_ACTIVE_KEY_VERSION: 'v1'
      });
    });

    // Public example DB password
    assert.throws(() => {
      validateProductionConfig!({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://frame:frame_dev_password@db:5432/frame_db',
        TOTP_ENCRYPTION_KEYS: `v1:${strongHex}`,
        TOTP_ACTIVE_KEY_VERSION: 'v1'
      });
    });

    // Valid production config passes
    assert.doesNotThrow(() => {
      validateProductionConfig!({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://frame:StrongDbPass99!@db:5432/frame_db',
        TOTP_ENCRYPTION_KEYS: `v1:${strongHex}`,
        TOTP_ACTIVE_KEY_VERSION: 'v1',
        AUDIT_LOG_HMAC_KEY: crypto.randomBytes(32).toString('hex')
      });
    });
  });

  it('removes unused sessionSecret from config', () => {
    assert.equal('sessionSecret' in configModule.config, false, 'sessionSecret must be removed from config');
  });

  it('re-encrypts TOTP secrets and stored LLM API keys under a new key version', async () => {
    await runMigrations();
    const { rotateEncryptionKeys } = await import('../scripts/rotate-encryption-keys.js');

    const v1Key = crypto.randomBytes(32);
    const v2Key = crypto.randomBytes(32);
    const encryptWith = (plain: string, key: Buffer) => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
    };
    const decryptWith = (cipherText: string, key: Buffer) => {
      const [ivHex, tagHex, dataHex] = cipherText.split(':');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
      decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
      return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
    };

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const passHash = await hashPassword('StrongTestPass2026!@#');
    const [user] = await db
      .insert(schema.users)
      .values({
        email: `h1-rotate-${suffix}@frame.local`,
        name: 'H1 Rotate User',
        role: 'user',
        passwordHash: passHash,
        isActive: true
      })
      .returning();

    const plainTotp = 'JBSWY3DPEHPK3PXP';
    await db.insert(schema.totpSecrets).values({
      userId: user.id,
      encryptedSecret: encryptWith(plainTotp, v1Key),
      keyVersion: 'v1',
      verified: true
    });

    const settingKey = `ai_insights_user_${user.id}`;
    const plainLlmKey = 'sk-test-rotate-secret-key';
    await db
      .insert(schema.settings)
      .values({
        key: settingKey,
        valueJson: {
          enabled: true,
          provider: 'openai',
          model: 'gpt-4o-mini',
          encryptedApiKey: encryptWith(plainLlmKey, v1Key),
          keyVersion: 'v1'
        }
      })
      .onConflictDoUpdate({
        target: schema.settings.key,
        set: {
          valueJson: {
            enabled: true,
            provider: 'openai',
            model: 'gpt-4o-mini',
            encryptedApiKey: encryptWith(plainLlmKey, v1Key),
            keyVersion: 'v1'
          }
        }
      });

    const summary = await rotateEncryptionKeys({ v1: v1Key, v2: v2Key }, 'v2', {
      userIds: [user.id],
      settingKeys: [settingKey]
    });
    assert.ok(summary.totpRotated >= 1);
    assert.ok(summary.llmKeysRotated >= 1);

    const [totpAfter] = await db
      .select()
      .from(schema.totpSecrets)
      .where(eq(schema.totpSecrets.userId, user.id))
      .limit(1);
    assert.equal(totpAfter.keyVersion, 'v2');
    assert.equal(decryptWith(totpAfter.encryptedSecret, v2Key), plainTotp);

    const [llmAfter] = await db
      .select()
      .from(schema.settings)
      .where(eq(schema.settings.key, settingKey))
      .limit(1);
    const val = llmAfter.valueJson as { encryptedApiKey: string; keyVersion: string };
    assert.equal(val.keyVersion, 'v2');
    assert.equal(decryptWith(val.encryptedApiKey, v2Key), plainLlmKey);
  });
});
