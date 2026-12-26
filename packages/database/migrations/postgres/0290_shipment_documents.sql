-- See ../0290_shipment_documents.sql.
CREATE TABLE "shipment_documents" (
	"shipment_id" text COLLATE "C" NOT NULL,
	"position" bigint NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"object_key" text COLLATE "C",
	"url" text COLLATE "C",
	"missing" text COLLATE "C",
	PRIMARY KEY("shipment_id", "position"),
	FOREIGN KEY ("shipment_id") REFERENCES "delivery_shipments"("id") ON UPDATE no action ON DELETE restrict DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "shipment_documents_position_check" CHECK("shipment_documents"."position" BETWEEN 0 AND 4 AND ("shipment_documents"."position" = 0) = ("shipment_documents"."kind" = 'label')),
	CONSTRAINT "shipment_documents_kind_check" CHECK("shipment_documents"."kind" IN ('label', 'commercial_invoice', 'customs_declaration', 'other')),
	CONSTRAINT "shipment_documents_name_length" CHECK(length("shipment_documents"."name") BETWEEN 1 AND 120),
	CONSTRAINT "shipment_documents_object_key_private" CHECK("shipment_documents"."object_key" IS NULL OR substr("shipment_documents"."object_key", 1, 27) = 'private/shipment-documents/'),
	CONSTRAINT "shipment_documents_missing_check" CHECK("shipment_documents"."missing" IS NULL OR "shipment_documents"."missing" IN ('too_large', 'not_pdf', 'bad_link', 'not_stored')),
	CONSTRAINT "shipment_documents_one_place" CHECK(CASE WHEN "shipment_documents"."missing" IS NULL THEN ("shipment_documents"."object_key" IS NULL) <> ("shipment_documents"."url" IS NULL) ELSE "shipment_documents"."url" IS NULL AND ("shipment_documents"."object_key" IS NULL OR "shipment_documents"."missing" = 'not_stored') END)
);
--> statement-breakpoint
ALTER TABLE "customer_erasure_tasks" DROP CONSTRAINT "customer_erasure_tasks_shape";
--> statement-breakpoint
ALTER TABLE "customer_erasure_tasks" ADD CONSTRAINT "customer_erasure_tasks_shape" CHECK(("customer_erasure_tasks"."kind" = 'delete_file' AND "customer_erasure_tasks"."provider_id" IS NULL AND substr("customer_erasure_tasks"."ref", 1, 8) = 'private/') OR ("customer_erasure_tasks"."kind" = 'detach_payment_method' AND "customer_erasure_tasks"."provider_id" IS NOT NULL AND length("customer_erasure_tasks"."ref") >= 1));
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (290, '0290_shipment_documents', 'c4644c68016f0315e90cb841bb510c2c13c5608ed78e23ba5a64dde50f72ac63');
