CREATE TABLE "document_chunks" (
	"document_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"revision" char(64) NOT NULL,
	"start_offset" integer NOT NULL,
	"end_offset" integer NOT NULL,
	"title" text NOT NULL,
	"heading" text NOT NULL,
	"text" text NOT NULL,
	"search" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('simple', heading), 'B') || setweight(to_tsvector('simple', text), 'C')) STORED NOT NULL,
	CONSTRAINT "document_chunks_document_id_ordinal_pk" PRIMARY KEY("document_id","ordinal"),
	CONSTRAINT "document_chunks_offsets" CHECK ("document_chunks"."start_offset" >= 0 AND "document_chunks"."end_offset" >= "document_chunks"."start_offset")
);
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "indexed_revision" char(64);--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "failed_revision" char(64);--> statement-breakpoint
ALTER TABLE "document_chunks" ADD CONSTRAINT "document_chunks_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_chunks_search_idx" ON "document_chunks" USING gin ("search");--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express.
CREATE FUNCTION "public"."documents_drop_chunks"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.status <> 'active' THEN
		DELETE FROM "public"."document_chunks" WHERE document_id = NEW.id;
		NEW.indexed_revision := NULL;
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "documents_drop_chunks_update"
	BEFORE UPDATE ON "documents"
	FOR EACH ROW EXECUTE FUNCTION "public"."documents_drop_chunks"();
