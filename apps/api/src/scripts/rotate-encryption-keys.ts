import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { eq, inArray, like, or } from 'drizzle-orm';
import { config } from '../config.js';
import { db, pool, schema } from '../db/index.js';

function decryptWithKey(cipherText: string, key: Buffer): string {
  const [ivHex, tagHex, dataHex] = cipherText.split(':');
  if (!ivHex || !tagHex || !dataHex) {
    throw new Error('Malformed encrypted payload');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}

function encryptWithKey(plainText: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export interface RotateKeysOptions {
  userIds?: string[];
  settingKeys?: string[];
}

export async function rotateEncryptionKeys(
  keys: Record<string, Buffer>,
  targetVersion: string,
  options?: RotateKeysOptions
): Promise<{ totpRotated: number; llmKeysRotated: number }> {
  const targetKey = keys[targetVersion];
  if (!targetKey) {
    throw new Error(`Target key version "${targetVersion}" not found in provided keys`);
  }

  let totpRotated = 0;
  let llmKeysRotated = 0;

  await db.transaction(async (tx) => {
    const totpRows = options?.userIds?.length
      ? await tx.select().from(schema.totpSecrets).where(inArray(schema.totpSecrets.userId, options.userIds))
      : await tx.select().from(schema.totpSecrets);

    for (const row of totpRows) {
      let changed = false;
      let nextEncrypted = row.encryptedSecret;
      let nextVersion = row.keyVersion;
      let nextPendingEncrypted = row.pendingEncryptedSecret;
      let nextPendingVersion = row.pendingKeyVersion;

      if (row.keyVersion !== targetVersion) {
        const oldKey = keys[row.keyVersion];
        if (!oldKey) {
          throw new Error(`Missing decryption key for TOTP row ${row.id} (version ${row.keyVersion})`);
        }
        const plain = decryptWithKey(row.encryptedSecret, oldKey);
        nextEncrypted = encryptWithKey(plain, targetKey);
        nextVersion = targetVersion;
        changed = true;
      }

      if (row.pendingEncryptedSecret && row.pendingKeyVersion && row.pendingKeyVersion !== targetVersion) {
        const oldPendingKey = keys[row.pendingKeyVersion];
        if (!oldPendingKey) {
          throw new Error(
            `Missing decryption key for pending TOTP row ${row.id} (version ${row.pendingKeyVersion})`
          );
        }
        const plainPending = decryptWithKey(row.pendingEncryptedSecret, oldPendingKey);
        nextPendingEncrypted = encryptWithKey(plainPending, targetKey);
        nextPendingVersion = targetVersion;
        changed = true;
      }

      if (changed) {
        await tx
          .update(schema.totpSecrets)
          .set({
            encryptedSecret: nextEncrypted,
            keyVersion: nextVersion,
            pendingEncryptedSecret: nextPendingEncrypted,
            pendingKeyVersion: nextPendingVersion,
            updatedAt: new Date()
          })
          .where(eq(schema.totpSecrets.id, row.id));
        totpRotated++;
      }
    }

    const settingRows = options?.settingKeys?.length
      ? await tx.select().from(schema.settings).where(inArray(schema.settings.key, options.settingKeys))
      : await tx
          .select()
          .from(schema.settings)
          .where(
            or(
              eq(schema.settings.key, 'ai_insights_config'),
              like(schema.settings.key, 'ai_insights_user:%'),
              like(schema.settings.key, 'ai_insights_user_%')
            )
          );

    for (const row of settingRows) {
      const val = row.valueJson as Record<string, unknown> | null;
      if (!val || typeof val.encryptedApiKey !== 'string' || !val.encryptedApiKey) continue;
      const currentVersion = typeof val.keyVersion === 'string' && val.keyVersion ? val.keyVersion : 'v1';
      if (currentVersion === targetVersion) continue;

      const oldKey = keys[currentVersion];
      if (!oldKey) {
        throw new Error(`Missing decryption key for setting "${row.key}" (version ${currentVersion})`);
      }
      const plainApiKey = decryptWithKey(val.encryptedApiKey, oldKey);
      const nextEncryptedApiKey = encryptWithKey(plainApiKey, targetKey);

      await tx
        .update(schema.settings)
        .set({
          valueJson: {
            ...val,
            encryptedApiKey: nextEncryptedApiKey,
            keyVersion: targetVersion
          },
          updatedAt: new Date()
        })
        .where(eq(schema.settings.key, row.key));
      llmKeysRotated++;
    }
  });

  return { totpRotated, llmKeysRotated };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  rotateEncryptionKeys(config.totpEncryptionKeys, config.totpActiveKeyVersion)
    .then(async (summary) => {
      console.log(
        `Key rotation complete (target=${config.totpActiveKeyVersion}): ` +
          `${summary.totpRotated} TOTP secrets, ${summary.llmKeysRotated} LLM API keys rotated.`
      );
      await pool.end();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('Key rotation failed:', err);
      await pool.end();
      process.exit(1);
    });
}
