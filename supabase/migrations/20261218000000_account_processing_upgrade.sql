alter table public.account_documents
  add column if not exists content_sha256 text,
  add column if not exists processing_started_at timestamptz,
  add column if not exists processing_attempt_id uuid not null default gen_random_uuid();

alter table public.account_document_chunks
  add column if not exists processing_attempt_id uuid;

update public.account_document_chunks as chunk
set processing_attempt_id = document.processing_attempt_id
from public.account_documents as document
where chunk.document_id = document.id
  and chunk.owner_id = document.owner_id
  and chunk.processing_attempt_id is null;

alter table public.account_document_chunks
  alter column processing_attempt_id set not null;

alter table public.account_document_chunks
  drop constraint if exists account_document_chunks_owner_id_document_id_chunk_index_key;

alter table public.account_document_chunks
  drop constraint if exists account_document_chunks_owner_id_document_id_processing_attempt_id_chunk_index_key;

alter table public.account_document_chunks
  add constraint account_document_chunks_owner_id_document_id_processing_attempt_id_chunk_index_key
  unique (owner_id, document_id, processing_attempt_id, chunk_index);

alter table public.account_documents
  drop constraint if exists account_documents_content_sha256_check;

alter table public.account_documents
  add constraint account_documents_content_sha256_check
  check (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$');

alter table public.account_documents
  drop constraint if exists account_documents_status_check;

alter table public.account_documents
  add constraint account_documents_status_check
  check (status in ('uploading', 'processing', 'ready', 'failed', 'deleting'));

alter table public.account_preferences
  add column if not exists theme text not null default 'dark',
  add column if not exists appearance jsonb not null default '{}'::jsonb,
  add column if not exists top_k smallint not null default 0;

alter table public.account_preferences
  drop constraint if exists account_preferences_theme_check,
  drop constraint if exists account_preferences_appearance_check,
  drop constraint if exists account_preferences_top_k_check;

alter table public.account_preferences
  add constraint account_preferences_theme_check
    check (theme in ('dark', 'light')),
  add constraint account_preferences_appearance_check
    check (jsonb_typeof(appearance) = 'object'),
  add constraint account_preferences_top_k_check
    check (top_k between 0 and 20);
