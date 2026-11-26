CREATE TYPE "public"."anonymous_delivery_status" AS ENUM('PENDING', 'DELIVERED', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."anonymous_direction" AS ENUM('TO_RECIPIENT', 'TO_SANTA');--> statement-breakpoint
ALTER TYPE "public"."notification_type" ADD VALUE 'ANONYMOUS_REPORT';--> statement-breakpoint
CREATE TABLE "anonymous_blocks" (
	"assignment_id" uuid NOT NULL,
	"blocker_participant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "anonymous_blocks_assignment_id_blocker_participant_id_pk" PRIMARY KEY("assignment_id","blocker_participant_id")
);
--> statement-breakpoint
CREATE TABLE "anonymous_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"assignment_id" uuid NOT NULL,
	"direction" "anonymous_direction" NOT NULL,
	"sender_participant_id" uuid NOT NULL,
	"recipient_participant_id" uuid NOT NULL,
	"content" text NOT NULL,
	"delivery_status" "anonymous_delivery_status" DEFAULT 'PENDING' NOT NULL,
	"ai_assisted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "anonymous_messages_length" CHECK (char_length("anonymous_messages"."content") between 1 and 1000),
	CONSTRAINT "anonymous_messages_not_self" CHECK ("anonymous_messages"."sender_participant_id" <> "anonymous_messages"."recipient_participant_id")
);
--> statement-breakpoint
CREATE TABLE "anonymous_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_id" uuid,
	"event_id" uuid NOT NULL,
	"reporter_participant_id" uuid NOT NULL,
	"reported_participant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "anonymous_reports_once" UNIQUE("message_id","reporter_participant_id")
);
--> statement-breakpoint
ALTER TABLE "anonymous_blocks" ADD CONSTRAINT "anonymous_blocks_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anonymous_blocks" ADD CONSTRAINT "anonymous_blocks_blocker_participant_id_participants_id_fk" FOREIGN KEY ("blocker_participant_id") REFERENCES "public"."participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anonymous_messages" ADD CONSTRAINT "anonymous_messages_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anonymous_messages" ADD CONSTRAINT "anonymous_messages_sender_participant_id_participants_id_fk" FOREIGN KEY ("sender_participant_id") REFERENCES "public"."participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anonymous_messages" ADD CONSTRAINT "anonymous_messages_recipient_participant_id_participants_id_fk" FOREIGN KEY ("recipient_participant_id") REFERENCES "public"."participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anonymous_reports" ADD CONSTRAINT "anonymous_reports_message_id_anonymous_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."anonymous_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anonymous_reports" ADD CONSTRAINT "anonymous_reports_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anonymous_reports" ADD CONSTRAINT "anonymous_reports_reporter_participant_id_participants_id_fk" FOREIGN KEY ("reporter_participant_id") REFERENCES "public"."participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anonymous_reports" ADD CONSTRAINT "anonymous_reports_reported_participant_id_participants_id_fk" FOREIGN KEY ("reported_participant_id") REFERENCES "public"."participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "anonymous_messages_sender_idx" ON "anonymous_messages" USING btree ("sender_participant_id","created_at");--> statement-breakpoint
CREATE INDEX "anonymous_messages_assignment_idx" ON "anonymous_messages" USING btree ("assignment_id","created_at");--> statement-breakpoint
CREATE INDEX "anonymous_messages_created_idx" ON "anonymous_messages" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "anonymous_reports_reported_idx" ON "anonymous_reports" USING btree ("event_id","reported_participant_id");