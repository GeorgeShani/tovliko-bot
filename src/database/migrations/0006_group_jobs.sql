ALTER TABLE "notification_jobs" DROP CONSTRAINT "notification_jobs_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "notification_jobs" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD COLUMN "telegram_chat_id" bigint;--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD CONSTRAINT "notification_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD CONSTRAINT "notification_jobs_has_target" CHECK ("notification_jobs"."user_id" is not null or "notification_jobs"."telegram_chat_id" is not null);