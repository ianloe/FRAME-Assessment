import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as OTPAuth from 'otpauth';
import { eq } from 'drizzle-orm';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { encryptTotpSecret, generateOpaqueToken, hashPassword, sha256Hex } from '../services/crypto.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const first = arr[0] ?? '';
  return first.split(';')[0] ?? '';
}

describe('M2: Invitation acceptance and revocation lifecycle', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let adminCookie = '';
  let adminCsrf = '';
  let adminId = '';
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  before(async () => {
    await runMigrations();
    app = await buildApp();

    const pass = 'StrongTestPass2026!@#';
    const passHash = await hashPassword(pass);
    const adminEmail = `m2-admin-${suffix}@frame.local`;
    const [admin] = await db
      .insert(schema.users)
      .values({ email: adminEmail, name: 'M2 Admin', role: 'admin', passwordHash: passHash, isActive: true })
      .returning();
    adminId = admin.id;

    const secret = new OTPAuth.Secret({ size: 20 });
    const { encryptedSecret, keyVersion } = encryptTotpSecret(secret.base32);
    await db.insert(schema.totpSecrets).values({
      userId: admin.id,
      encryptedSecret,
      keyVersion,
      verified: true
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: adminEmail, password: pass }
    });
    const loginCookie = extractCookie(loginRes.headers['set-cookie']);
    const loginCsrf = loginRes.json().csrfToken as string;
    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secret.base32)
    });
    const mfaRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify',
      headers: { cookie: loginCookie, 'x-csrf-token': loginCsrf },
      payload: { code: totp.generate() }
    });
    adminCookie = extractCookie(mfaRes.headers['set-cookie']) || loginCookie;
    adminCsrf = (mfaRes.json().csrfToken as string) || loginCsrf;
  });

  it('rejects invitation acceptance if a user with that email already exists', async () => {
    const email = `m2-existing-${suffix}@frame.local`;
    const originalHash = await hashPassword('OriginalStrongPass2026!');
    await db.insert(schema.users).values({
      email,
      name: 'Existing User',
      role: 'user',
      passwordHash: originalHash,
      isActive: false
    });

    const rawToken = generateOpaqueToken(24);
    await db.insert(schema.invitations).values({
      email,
      name: 'Invited Name',
      role: 'user',
      scopeJson: { organisationIds: [], businessUnitIds: [], aiSystemIds: [] },
      tokenHash: sha256Hex(rawToken),
      expiresAt: new Date(Date.now() + 3600_000),
      invitedBy: adminId
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/invite/accept',
      payload: {
        token: rawToken,
        password: 'AttackerNewStrongPass2026!'
      }
    });
    assert.equal(res.statusCode, 409);

    const [userAfter] = await db.select().from(schema.users).where(eq(schema.users.email, email)).limit(1);
    assert.equal(userAfter.passwordHash, originalHash);
    assert.equal(userAfter.isActive, false);
  });

  it('revokes open invitations when a user is created, disabled, or deleted', async () => {
    // 1. User created directly
    const emailCreate = `m2-create-${suffix}@frame.local`;
    await db.insert(schema.invitations).values({
      email: emailCreate,
      name: 'Inv Create',
      role: 'user',
      scopeJson: { organisationIds: [], businessUnitIds: [], aiSystemIds: [] },
      tokenHash: sha256Hex(generateOpaqueToken(24)),
      expiresAt: new Date(Date.now() + 3600_000),
      invitedBy: adminId
    });
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
      payload: {
        name: 'Created User',
        email: emailCreate,
        password: 'StrongTestPass2026!@#',
        role: 'user'
      }
    });
    assert.equal(createRes.statusCode, 201);
    const [invAfterCreate] = await db
      .select()
      .from(schema.invitations)
      .where(eq(schema.invitations.email, emailCreate))
      .limit(1);
    assert.ok(invAfterCreate.revokedAt !== null, 'Open invitation must be revoked on user create');

    // 2. User disabled
    const emailDisable = `m2-disable-${suffix}@frame.local`;
    const [uDisable] = await db
      .insert(schema.users)
      .values({ email: emailDisable, name: 'To Disable', role: 'user', isActive: true })
      .returning();
    await db.insert(schema.invitations).values({
      email: emailDisable,
      name: 'Inv Disable',
      role: 'user',
      scopeJson: { organisationIds: [], businessUnitIds: [], aiSystemIds: [] },
      tokenHash: sha256Hex(generateOpaqueToken(24)),
      expiresAt: new Date(Date.now() + 3600_000),
      invitedBy: adminId
    });
    const disableRes = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${uDisable.id}`,
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
      payload: { isActive: false }
    });
    assert.equal(disableRes.statusCode, 200);
    const [invAfterDisable] = await db
      .select()
      .from(schema.invitations)
      .where(eq(schema.invitations.email, emailDisable))
      .limit(1);
    assert.ok(invAfterDisable.revokedAt !== null, 'Open invitation must be revoked on user disable');

    // 3. User deleted
    const emailDelete = `m2-delete-${suffix}@frame.local`;
    const [uDelete] = await db
      .insert(schema.users)
      .values({ email: emailDelete, name: 'To Delete', role: 'user', isActive: true })
      .returning();
    await db.insert(schema.invitations).values({
      email: emailDelete,
      name: 'Inv Delete',
      role: 'user',
      scopeJson: { organisationIds: [], businessUnitIds: [], aiSystemIds: [] },
      tokenHash: sha256Hex(generateOpaqueToken(24)),
      expiresAt: new Date(Date.now() + 3600_000),
      invitedBy: adminId
    });
    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${uDelete.id}`,
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf }
    });
    assert.equal(deleteRes.statusCode, 200);
    const [invAfterDelete] = await db
      .select()
      .from(schema.invitations)
      .where(eq(schema.invitations.email, emailDelete))
      .limit(1);
    assert.ok(invAfterDelete.revokedAt !== null, 'Open invitation must be revoked on user delete');
  });
});
