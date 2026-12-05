import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../..');

describe('M7: Nginx security headers across all location blocks and Markdown remote image blocking', () => {
  it('configures CSP, X-Frame-Options, nosniff, Referrer-Policy, and HSTS in nginx.conf and repeats them in every add_header location block', () => {
    const nginxConf = fs.readFileSync(path.join(repoRoot, 'apps/web/nginx.conf'), 'utf8');
    const requiredHeaders = [
      'Content-Security-Policy',
      'X-Frame-Options',
      'X-Content-Type-Options',
      'Referrer-Policy',
      'Strict-Transport-Security'
    ];
    for (const hdr of requiredHeaders) {
      assert.equal(nginxConf.includes(hdr), true, `nginx.conf must include ${hdr}`);
    }

    // Every location block that uses add_header must include all required security headers
    const locationBlocks = nginxConf.split(/location\s+[^\{]+\{/).slice(1);
    assert.ok(locationBlocks.length >= 4);
    for (const block of locationBlocks) {
      const body = block.split('}')[0] ?? '';
      if (body.includes('add_header')) {
        for (const hdr of requiredHeaders) {
          assert.equal(
            body.includes(hdr),
            true,
            `Location block with add_header must repeat ${hdr} so it is not dropped`
          );
        }
      }
    }
  });

  it('blocks remote images in MarkdownView.tsx', () => {
    const mdView = fs.readFileSync(
      path.join(repoRoot, 'apps/web/src/components/MarkdownView.tsx'),
      'utf8'
    );
    assert.equal(
      mdView.includes("disallowedElements={['img']}") || mdView.includes('img: () => null'),
      true,
      'MarkdownView.tsx must block img elements'
    );
  });
});
