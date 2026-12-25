DROP INDEX "offers_expiry_idx";--> statement-breakpoint
DROP INDEX "orders_waiting_for_rider_idx";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "next_dispatch_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "orders_next_dispatch_idx" ON "orders" USING btree ("next_dispatch_at") WHERE "orders"."next_dispatch_at" IS NOT NULL;