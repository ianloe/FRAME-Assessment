# Deployment, TLS, and Backup Guide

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

## Backup and Restore

Use `scripts/backup.sh` to create a timestamped PostgreSQL dump and uploads archive:
```bash
./scripts/backup.sh ./backups
```

To restore from a backup:
```bash
./scripts/restore.sh ./backups/frame-db-YYYYMMDD-HHMMSS.sql.gz ./backups/frame-uploads-YYYYMMDD-HHMMSS.tar.gz
```
