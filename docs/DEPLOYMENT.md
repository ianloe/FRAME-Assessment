# Deployment, TLS, and Backup Guide

## Reverse Proxy, Cloudflare Tunnel, and Client IP Handling

The `web` nginx container is configured with `ngx_http_realip_module` to accept `CF-Connecting-IP` from local Docker bridge / host networks (for a local `cloudflared` tunnel) and overwrites `X-Forwarded-For` with `$remote_addr` before proxying `/api/` to Fastify.
- Set `TRUST_PROXY` in `.env` to the trusted Docker/proxy CIDR list (default `172.16.0.0/12,10.0.0.0/8,192.168.0.0/16`) or an explicit hop count (for example `1`).
- If you do not use Cloudflare Tunnel (for example, direct Caddy or Nginx TLS termination), update `real_ip_header` in `apps/web/nginx.conf` to `X-Forwarded-For` and narrow `set_real_ip_from` to the exact reverse proxy IP address.

## Reverse Proxy & TLS (Caddy Example)

Place Caddy or Nginx in front of the `web` service on port `8080`. Ensure `APP_BASE_URL`, `CORS_ORIGIN`, `WEBAUTHN_ORIGIN`, and `WEBAUTHN_RP_ID` in `.env` match your public HTTPS domain.

Example `Caddyfile`:
```caddyfile
frame.example.com {
    encode gzip zstd
    reverse_proxy localhost:8080
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains; preload"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "strict-origin-when-cross-origin"
    }
}
```

## Outbound Email (SMTP with TLS)

In production (`NODE_ENV=production`), `docker-compose.yml` does not include MailHog and the API requires TLS for all SMTP connections:
- For **STARTTLS (port 587)**: set `SMTP_HOST`, `SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_REQUIRE_TLS=true`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM` in `.env`.
- For **implicit TLS (port 465)**: set `SMTP_HOST`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM` in `.env`.
- Ensure port `8025` is not exposed on your host firewall.

## Encryption Key Rotation Runbook

All TOTP secrets and stored AI Insights LLM API keys are encrypted at rest with AES-256-GCM using `TOTP_ENCRYPTION_KEYS`.

1. Generate a new 32-byte key:
   ```bash
   openssl rand -hex 32
   ```
2. Add the new key version alongside the existing key in `.env` and set `TOTP_ACTIVE_KEY_VERSION`:
   ```env
   TOTP_ENCRYPTION_KEYS=v1:<old-64-hex-key>,v2:<new-64-hex-key>
   TOTP_ACTIVE_KEY_VERSION=v2
   ```
3. Run the re-encryption script inside the `api` container (or against your environment):
   ```bash
   docker compose exec api npm run keys:rotate --workspace=apps/api
   ```
4. Once all rows are re-encrypted under `v2`, remove `v1` from `TOTP_ENCRYPTION_KEYS` and restart the `api` container.
5. **Important**: If your deployment previously used the public example key (`0123456789abcdef...`), rotating the key at rest is not sufficient on its own because the old ciphertext may have been exposed. You must also require all users to re-enrol TOTP and rotate any stored LLM provider API keys.

## Least-Privilege Database Role

Run database migrations with a dedicated owner/migration role, and configure the runtime `DATABASE_URL` to use a least-privilege application role that cannot alter schema or tamper with `audit_logs`:

```sql
CREATE ROLE frame_app WITH LOGIN PASSWORD 'replace-with-strong-password';
GRANT CONNECT ON DATABASE frame_db TO frame_app;
GRANT USAGE ON SCHEMA public TO frame_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO frame_app;
-- Remove UPDATE and DELETE on audit_logs so the runtime role is append-only
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs FROM frame_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO frame_app;
```

## Backup and Restore

Use `scripts/backup.sh` to create a timestamped PostgreSQL dump and uploads archive:
```bash
./scripts/backup.sh ./backups
```

To restore from a backup:
```bash
./scripts/restore.sh ./backups/frame-db-YYYYMMDD-HHMMSS.sql.gz ./backups/frame-uploads-YYYYMMDD-HHMMSS.tar.gz
```
