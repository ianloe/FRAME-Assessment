import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as emailModule from '../services/email.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../..');

describe('C2: MailHog removal and production SMTP TLS configuration', () => {
  it('removes mailhog from production docker-compose.yml and parameterises SMTP settings', () => {
    const compose = fs.readFileSync(path.join(repoRoot, 'docker-compose.yml'), 'utf8');
    assert.equal(compose.includes('mailhog'), false, 'docker-compose.yml must not reference mailhog');
    assert.equal(compose.includes('8025'), false, 'docker-compose.yml must not expose port 8025');
    for (const key of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']) {
      assert.equal(compose.includes(key), true, `docker-compose.yml must parameterise ${key}`);
    }
  });

  it('provides docker-compose.dev.yml with MailHog bound to 127.0.0.1', () => {
    const devComposePath = path.join(repoRoot, 'docker-compose.dev.yml');
    assert.equal(fs.existsSync(devComposePath), true, 'docker-compose.dev.yml must exist');
    const devCompose = fs.readFileSync(devComposePath, 'utf8');
    assert.equal(devCompose.includes('mailhog'), true);
    assert.equal(devCompose.includes('127.0.0.1:8025:8025'), true);
  });

  it('requires TLS for SMTP in production', () => {
    const createSmtpTransportOptions = (
      emailModule as unknown as {
        createSmtpTransportOptions?: (cfg: {
          nodeEnv: string;
          smtpHost: string;
          smtpPort: number;
          smtpSecure: boolean;
          smtpRequireTls: boolean;
          smtpUser: string;
          smtpPass: string;
        }) => unknown;
      }
    ).createSmtpTransportOptions;

    assert.equal(
      typeof createSmtpTransportOptions,
      'function',
      'createSmtpTransportOptions must be exported from email.ts'
    );

    assert.throws(() => {
      createSmtpTransportOptions!({
        nodeEnv: 'production',
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        smtpSecure: false,
        smtpRequireTls: false,
        smtpUser: 'user',
        smtpPass: 'pass'
      });
    }, /TLS/i);

    const implicitTls = createSmtpTransportOptions!({
      nodeEnv: 'production',
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      smtpSecure: true,
      smtpRequireTls: false,
      smtpUser: 'user',
      smtpPass: 'pass'
    }) as { secure: boolean };
    assert.equal(implicitTls.secure, true);

    const startTls = createSmtpTransportOptions!({
      nodeEnv: 'production',
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      smtpSecure: false,
      smtpRequireTls: true,
      smtpUser: 'user',
      smtpPass: 'pass'
    }) as { secure: boolean; requireTLS?: boolean };
    assert.equal(startTls.secure, false);
    assert.equal(startTls.requireTLS, true);
  });
});
