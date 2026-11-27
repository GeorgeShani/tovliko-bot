DROP TABLE "anonymous_blocks" CASCADE;--> statement-breakpoint
DROP TABLE "anonymous_messages" CASCADE;--> statement-breakpoint
DROP TABLE "anonymous_reports" CASCADE;--> statement-breakpoint
ALTER TABLE "events" DROP COLUMN "anonymous_messaging_enabled";--> statement-breakpoint
DROP TYPE "public"."anonymous_delivery_status";--> statement-breakpoint
DROP TYPE "public"."anonymous_direction";