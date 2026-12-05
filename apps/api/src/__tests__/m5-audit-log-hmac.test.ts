import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { desc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { verifyAuditLogChain, writeAuditLog } from '../services/audit.js';
import { config } from '../config.js';

describe('M5: Audit log HMAC, IP/UA coverage, versioning, and external checkpoint', () => {
  before(async () => {
    await runMigrations();
  });

  it('includes IP address and user agent in v2 HMAC rowHash and detects tampering', async () => {
    await writeAuditLog({
      actorRole: 'system',
      action: 'test.m5_hmac',
      entityType: 'test',
      entityId: 'm5-1',
      ipAddress: '203.0.113.42',
      userAgent: 'M5-Test-Agent/1.0'
    });

    const [latest] = await db
      .select()
      .from(schema.auditLogs)
      .orderBy(desc(schema.auditLogs.seq))
      .limit(1);

    assert.equal((latest as { hashVersion?: number }).hashVersion, 2);

    const okBefore = await verifyAuditLogChain();
    assert.equal(okBefore.valid, true);

    // Tamper with ipAddress in DB -> must be detected!
    await db
      .update(schema.auditLogs)
      .set({ ipAddress: '198.51.100.99' })
      .where(eq(schema.auditLogs.id, latest.id));

    const afterTamper = await verifyAuditLogChain();
    assert.equal(afterTamper.valid, false);
    assert.equal(afterTamper.brokenAtSeq, latest.seq);

    // Restore original ipAddress so subsequent tests see a valid chain
    await db
      .update(schema.auditLogs)
      .set({ ipAddress: '203.0.113.42' })
      .where(eq(schema.auditLogs.id, latest.id));
  });

  it('records an external checkpoint and detects database truncation', async () => {
    const checkpointPath = (config as { auditCheckpointPath?: string }).auditCheckpointPath;
    assert.ok(checkpointPath && fs.existsSync(checkpointPath), 'External audit checkpoint file must exist');

    const raw = JSON.parse(fs.readFileSync(checkpointPath, 'utf8')) as { seq: number; rowHash: string };
    assert.ok(raw.seq >= 1);
    assert.ok(raw.rowHash.length === 64);

    // Simulate truncation by writing a checkpoint ahead of DB
    const backup = fs.readFileSync(checkpointPath, 'utf8');
    try {
      fs.writeFileSync(
        checkpointPath,
        JSON.stringify({ ...raw, seq: raw.seq + 5 }),
        'utf8'
      );
      const res = await verifyAuditLogChain();
      assert.equal(res.valid, false, 'Truncation behind external checkpoint must fail verification');
    } finally {
      fs.writeFileSync(checkpointPath, backup, 'utf8');
    }
  });
});
