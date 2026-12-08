-- Records the db/schema.sql just applied in the schema_applied table. scripts/post-merge.sh runs it right after
-- schema.sql in the same psql -1 call (one transaction), so the record is written only if the apply succeeded.
-- Needs psql variables: schema_file (path to schema.sql), schema_sha (its sha256), git_commit.
\set schema_text `cat :'schema_file'`
insert into schema_applied (sha256, git_commit, applied_by, schema_sql)
values (:'schema_sha', :'git_commit', 'post-merge', :'schema_text')
on conflict (sha256) do update
  set last_applied_at = now(), git_commit = excluded.git_commit, applied_by = excluded.applied_by;
