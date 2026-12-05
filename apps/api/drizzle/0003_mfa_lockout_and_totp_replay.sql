ALTER TABLE "totp_secrets" ADD COLUMN "last_used_timestep" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "failed_mfa_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "mfa_locked_until" timestamp with time zone;