CREATE TABLE "chunk_embeddings" (
	"profile_id" uuid NOT NULL,
	"dimension" integer NOT NULL,
	"document_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"embedding" vector NOT NULL,
	CONSTRAINT "chunk_embeddings_profile_id_document_id_ordinal_pk" PRIMARY KEY("profile_id","document_id","ordinal"),
	CONSTRAINT "chunk_embeddings_dimension" CHECK (vector_dims("chunk_embeddings"."embedding") = "chunk_embeddings"."dimension")
);
--> statement-breakpoint
CREATE TABLE "embedding_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_kind" text NOT NULL,
	"model_id" text NOT NULL,
	"version" text NOT NULL,
	"dimension" integer NOT NULL,
	"licence" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "embedding_profiles_identity" UNIQUE("provider_kind","model_id","version","dimension"),
	CONSTRAINT "embedding_profiles_id_dimension" UNIQUE("id","dimension"),
	CONSTRAINT "embedding_profiles_dimension" CHECK ("embedding_profiles"."dimension" > 0)
);
--> statement-breakpoint
ALTER TABLE "chunk_embeddings" ADD CONSTRAINT "chunk_embeddings_profile_fk" FOREIGN KEY ("profile_id","dimension") REFERENCES "public"."embedding_profiles"("id","dimension") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunk_embeddings" ADD CONSTRAINT "chunk_embeddings_chunk_fk" FOREIGN KEY ("document_id","ordinal") REFERENCES "public"."document_chunks"("document_id","ordinal") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chunk_embeddings_chunk_idx" ON "chunk_embeddings" USING btree ("document_id","ordinal");