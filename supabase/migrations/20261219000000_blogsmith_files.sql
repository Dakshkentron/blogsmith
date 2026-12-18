-- Blogsmith storage: every run file (run.json, meta.json, blog.md, research.md) and settings.json, by path.
create table if not exists public.blogsmith_files (
  path text primary key,
  body text not null,
  updated_at timestamptz not null default now()
);
-- Only the server's secret key reads/writes (it bypasses RLS); no policies = the public key gets nothing.
alter table public.blogsmith_files enable row level security;
