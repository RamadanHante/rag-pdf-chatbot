create table if not exists public.account_documents (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  request_id uuid,
  name text not null,
  storage_path text not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  content_type text not null default 'application/pdf'
    check (content_type = 'application/pdf'),
  check (storage_path = owner_id::text || '/' || id::text || '.pdf'),
  size_bytes bigint not null check (size_bytes > 0),
  status text not null default 'uploading'
    check (status in ('uploading', 'processing', 'ready', 'failed', 'deleting')),
  progress smallint not null default 0 check (progress between 0 and 100),
  pages integer not null default 0 check (pages >= 0),
  chunks integer not null default 0 check (chunks >= 0),
  embedding_provider text not null,
  error text,
  processing_started_at timestamptz,
  processing_attempt_id uuid not null default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, owner_id),
  unique (owner_id, storage_path),
  unique (owner_id, request_id)
);

create index if not exists account_documents_owner_created_idx
  on public.account_documents (owner_id, created_at desc);

create table if not exists public.account_document_chunks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  document_id uuid not null,
  processing_attempt_id uuid not null,
  chunk_index integer not null check (chunk_index >= 0),
  page integer not null check (page >= 1),
  content text not null,
  embedding jsonb not null check (jsonb_typeof(embedding) = 'array'),
  created_at timestamptz not null default now(),
  unique (owner_id, document_id, processing_attempt_id, chunk_index),
  foreign key (document_id, owner_id)
    references public.account_documents (id, owner_id) on delete cascade
);

create index if not exists account_document_chunks_owner_document_idx
  on public.account_document_chunks (owner_id, document_id, chunk_index);

create table if not exists public.account_conversations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  mode text not null check (mode in ('normal', 'agent')),
  document_id uuid,
  title text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, owner_id),
  foreign key (document_id, owner_id)
    references public.account_documents (id, owner_id) on delete set null (document_id)
);

create index if not exists account_conversations_owner_updated_idx
  on public.account_conversations (owner_id, updated_at desc);

create table if not exists public.account_messages (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  conversation_id uuid not null,
  request_id uuid,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  sources jsonb not null default '[]'::jsonb
    check (jsonb_typeof(sources) = 'array'),
  created_at timestamptz not null default now(),
  unique (owner_id, conversation_id, id),
  unique (owner_id, conversation_id, request_id, role),
  foreign key (conversation_id, owner_id)
    references public.account_conversations (id, owner_id) on delete cascade
);

create index if not exists account_messages_conversation_created_idx
  on public.account_messages (owner_id, conversation_id, created_at);

create table if not exists public.account_quizzes (
  id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  document_id uuid,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (document_id, owner_id)
    references public.account_documents (id, owner_id) on delete set null (document_id)
);

create index if not exists account_quizzes_owner_updated_idx
  on public.account_quizzes (owner_id, updated_at desc);

create table if not exists public.account_coder_projects (
  id text not null,
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (id, owner_id)
);

create index if not exists account_coder_projects_owner_updated_idx
  on public.account_coder_projects (owner_id, updated_at desc);

create table if not exists public.account_coder_versions (
  id text not null,
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  project_id text not null,
  code text not null,
  language text not null,
  label text not null,
  created_at timestamptz not null default now(),
  primary key (id, owner_id, project_id),
  foreign key (project_id, owner_id)
    references public.account_coder_projects (id, owner_id) on delete cascade
);

create index if not exists account_coder_versions_project_created_idx
  on public.account_coder_versions (owner_id, project_id, created_at desc);

create table if not exists public.account_preferences (
  owner_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  theme text not null default 'dark' check (theme in ('dark', 'light')),
  appearance jsonb not null default '{}'::jsonb
    check (jsonb_typeof(appearance) = 'object'),
  top_k smallint not null default 0 check (top_k between 0 and 20),
  preferences jsonb not null default '{}'::jsonb
    check (jsonb_typeof(preferences) = 'object'),
  updated_at timestamptz not null default now()
);

create table if not exists public.account_import_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  idempotency_key uuid not null,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'completed', 'failed')),
  result jsonb not null default '{}'::jsonb
    check (jsonb_typeof(result) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, idempotency_key)
);

alter table public.account_documents enable row level security;
alter table public.account_document_chunks enable row level security;
alter table public.account_conversations enable row level security;
alter table public.account_messages enable row level security;
alter table public.account_quizzes enable row level security;
alter table public.account_coder_projects enable row level security;
alter table public.account_coder_versions enable row level security;
alter table public.account_preferences enable row level security;
alter table public.account_import_jobs enable row level security;

revoke all on public.account_documents from anon, public;
revoke all on public.account_document_chunks from anon, public;
revoke all on public.account_conversations from anon, public;
revoke all on public.account_messages from anon, public;
revoke all on public.account_quizzes from anon, public;
revoke all on public.account_coder_projects from anon, public;
revoke all on public.account_coder_versions from anon, public;
revoke all on public.account_preferences from anon, public;
revoke all on public.account_import_jobs from anon, public;

grant select, insert, update, delete on public.account_documents to authenticated;
grant select, insert, update, delete on public.account_document_chunks to authenticated;
grant select, insert, update, delete on public.account_conversations to authenticated;
grant select, insert, update, delete on public.account_messages to authenticated;
grant select, insert, update, delete on public.account_quizzes to authenticated;
grant select, insert, update, delete on public.account_coder_projects to authenticated;
grant select, insert, update, delete on public.account_coder_versions to authenticated;
grant select, insert, update, delete on public.account_preferences to authenticated;
grant select, insert, update, delete on public.account_import_jobs to authenticated;

drop policy if exists "account_documents_owner_only" on public.account_documents;
create policy "account_documents_owner_only" on public.account_documents
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "account_document_chunks_owner_only" on public.account_document_chunks;
create policy "account_document_chunks_owner_only" on public.account_document_chunks
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "account_conversations_owner_only" on public.account_conversations;
create policy "account_conversations_owner_only" on public.account_conversations
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "account_messages_owner_only" on public.account_messages;
create policy "account_messages_owner_only" on public.account_messages
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "account_quizzes_owner_only" on public.account_quizzes;
create policy "account_quizzes_owner_only" on public.account_quizzes
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "account_coder_projects_owner_only" on public.account_coder_projects;
create policy "account_coder_projects_owner_only" on public.account_coder_projects
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "account_coder_versions_owner_only" on public.account_coder_versions;
create policy "account_coder_versions_owner_only" on public.account_coder_versions
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "account_preferences_owner_only" on public.account_preferences;
create policy "account_preferences_owner_only" on public.account_preferences
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "account_import_jobs_owner_only" on public.account_import_jobs;
create policy "account_import_jobs_owner_only" on public.account_import_jobs
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('account-pdfs', 'account-pdfs', false, 26214400, array['application/pdf'])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "account_pdf_owner_select" on storage.objects;
create policy "account_pdf_owner_select" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'account-pdfs'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "account_pdf_owner_insert" on storage.objects;
create policy "account_pdf_owner_insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'account-pdfs'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "account_pdf_owner_update" on storage.objects;
create policy "account_pdf_owner_update" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'account-pdfs'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'account-pdfs'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "account_pdf_owner_delete" on storage.objects;
create policy "account_pdf_owner_delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'account-pdfs'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
