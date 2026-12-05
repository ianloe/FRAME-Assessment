ALTER TABLE "totp_secrets" ADD COLUMN "pending_encrypted_secret" text;--> statement-breakpoint
ALTER TABLE "totp_secrets" ADD COLUMN "pending_key_version" text;--> statement-breakpoint
ALTER TABLE "totp_secrets" ADD COLUMN "pending_created_at" timestamp with time zone;