# Security Architecture & OWASP ASVS Level 2

## Threat Model Summary

| Threat | Mitigation |
|---|---|
| Unauthorised account creation | No public self-registration; invite-only via Admin with 72h single-use hashed token, rejected if account already exists, and revoked on user create/disable/delete. |
| Credential stuffing / brute force | Argon2id password hashing, breached-password rejection, progressive account and MFA lockout, per-route rate limiting with trusted proxy IP handling, generic login/reset error messages. |
| Session hijacking & CSRF | Server-side sessions, `HttpOnly; SameSite=Strict` cookies (`Secure` behind TLS proxy), idle (30m) and absolute (12h) timeouts, session rotation on login/MFA/step-up/password change, per-session `X-CSRF-Token` validation. |
| Privilege escalation / BOLA | Server-side RBAC enforcement (`assertPermission`) + organisation/BU/system scope checks (`isEntityInScope`) and ownership checks on every endpoint; strict four-eyes rule on assessment approval. |
| Sensitive action abuse | Step-up re-authentication (requiring a fresh MFA assertion via TOTP or passkey) before MFA factor changes, user invites/updates, security policy edits, record archival, and report exports. |
| Malicious file uploads | Extension & MIME allow-list, magic-byte sniffing, OOXML internal structure validation for DOCX/XLSX, configurable antivirus hook, 10 MB size cap, randomised UUID storage keys, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`. |
| Audit log tampering | Append-only `audit_logs` table (least-privilege DB role) with PostgreSQL advisory-locked HMAC-SHA256 hash chain (`v2` covering IP and user agent), external checkpoint truncation detection, and integrity verification endpoint. |

## TOTP Encryption Key Rotation

TOTP secrets and stored AI Insights LLM API keys are encrypted at rest using AES-256-GCM and tagged with `key_version` (e.g. `v1`).
To rotate keys:
1. Add a new 64-hex-character version to `TOTP_ENCRYPTION_KEYS`, e.g. `v1:<old-hex>,v2:<new-hex>`.
2. Set `TOTP_ACTIVE_KEY_VERSION=v2`.
3. Run `npm run keys:rotate --workspace=apps/api` to re-encrypt existing records under `v2`.
4. Remove `v1` from `TOTP_ENCRYPTION_KEYS` once rotation completes.

## OWASP ASVS Level 2 Checklist

Only controls backed by passing automated tests in this repository are marked `Met`.

| ASVS Area | Requirement | Status | Implementation & Test Evidence |
|---|---|---|---|
| V2.1 Password Security | Min 12 chars, breached password check, Argon2id | Met | `PasswordSchema`, `evaluatePasswordStrength`, `argon2.argon2id`; tested in `api.integration.test.ts` |
| V2.2 General Authenticator | Rate limiting & progressive lockout | Met | `@fastify/rate-limit`, `TRUST_PROXY`, `failedLoginAttempts`, `failedMfaAttempts`; tested in `h2-proxy-and-mfa-lockout.test.ts`, `l1-l4-auth-hardening.test.ts` |
| V2.5 Credential Recovery | Single-use expiring tokens, no enumeration | Met | `password_reset_tokens` (1h, SHA-256 hashed), bulk invalidation on reset/change; tested in `m3-session-and-reset-revocation.test.ts` |
| V2.8 One-Time Verifiers | TOTP (RFC 6238), replay protection, encrypted at rest, 10-char recovery codes | Met | `otpauth`, `lastUsedTimeStep`, AES-256-GCM `totp_secrets`, 10-char `recovery_codes`; tested in `c1-mfa-enrolment.test.ts`, `h1-secrets-and-rotation.test.ts`, `h2-proxy-and-mfa-lockout.test.ts`, `l1-l4-auth-hardening.test.ts` |
| V2.9 Cryptographic Auth | WebAuthn/FIDO2 with pinned RP ID and user verification | Partial | `@simplewebauthn/server` (`userVerification: 'required'`), pinned `rpID`; RP pinning & step-up options tested in `l1-l4-auth-hardening.test.ts` & `m4-mfa-challenge-and-stepup.test.ts` (full WebAuthn signature round-trip requires browser/authenticator) |
| V3.2 Session Binding | Server-side sessions, rotation on auth/privilege change | Met | `sessions` table, `createSession`, `rotateSession`, revocation on password change; tested in `m3-session-and-reset-revocation.test.ts` |
| V3.3 Session Termination | Idle & absolute timeout, logout & remote revoke | Partial | `idleExpiresAt`, `absoluteExpiresAt`, `DELETE /api/auth/sessions/:id`; full-auth requirement on session routes tested in `m3-session-and-reset-revocation.test.ts` (idle/absolute expiry not time-travel tested) |
| V3.4 Cookie Attributes | HttpOnly, SameSite=Strict, Secure behind TLS proxy | Met | `SESSION_COOKIE_NAME` cookie options with `request` passed to `createSession` and `rotateSession`; tested in `l1-l4-auth-hardening.test.ts` |
| V4.1 Access Control | Server-side RBAC + scoping & ownership on every endpoint | Met | `assertPermission`, `isEntityInScope`, `ownership.ts`; tested in `rbac.test.ts`, `api.integration.test.ts`, `h3-cross-org-writes.test.ts`, `l9-l14-hardening.test.ts` |
| V4.2 Operation Level | Four-eyes approval, status locking, step-up for sensitive actions | Met | `isAssessmentContributor`, `reviewRevision`, `requireStepUp`, `requireMfaEnrolmentAuth`; tested in `c1-mfa-enrolment.test.ts`, `h4-four-eyes.test.ts`, `m4-mfa-challenge-and-stepup.test.ts` |
| V5.1 Input Validation | Strict Zod schema validation on all inputs | Met | `@frame/shared` Zod schemas (`HttpUrlSchema`, strict checklist/scoring schemas); tested in `l5-l8-validation-and-scoping.test.ts` |
| V5.3 Output / SQLi | Parameterised queries, CSV formula neutralisation, Markdown image blocking | Met | Drizzle ORM, `stringifySafeCsv`, `MarkdownView.tsx`; tested in `m6-csv-formula-injection.test.ts`, `m7-headers-and-markdown.test.ts` |
| V7.1 Log Content | No secrets/tokens logged; HMAC tamper-evident chain with checkpoint | Met | Fastify `redact`, POST `/api/auth/invite/inspect`, HMAC-SHA256 `audit_logs` + checkpoint; tested in `m5-audit-log-hmac.test.ts`, `l9-l14-hardening.test.ts` |
| V12.1 File Upload | Allow-list, magic bytes, OOXML validation, AV hook, size limit | Met | `LocalStorageProvider` + OOXML check + configurable AV hook; tested in `l9-l14-hardening.test.ts` |
| V14.4 HTTP Security | CSP, HSTS, X-Frame-Options, nosniff, Referrer-Policy | Met | `@fastify/helmet` + `apps/web/nginx.conf` across all location blocks; tested in `m7-headers-and-markdown.test.ts` |
