-- For installations still using Supabase REST with QC tracking, run once in
-- the Supabase SQL editor before enabling booked Send. Not for db/schema.sql:
-- the direct PostgreSQL backend maintains additional summaries itself.
begin;
create or replace function public.commit_qc_issue(movements jsonb, custody jsonb, ticket jsonb)
returns void language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  changed integer;
begin
  insert into events (event_id,batch_id,item_id,action,from_person,to_person,hub,status_after,
    occurred_at,recorded_at,recorded_by,note,from_id,to_id,from_hub)
  select event_id,batch_id,item_id,action,from_person,to_person,hub,status_after,
    occurred_at,recorded_at,recorded_by,note,from_id,to_id,from_hub
  from jsonb_populate_recordset(null::events, movements);

  update items i set status=x.status, current_holder=x.current_holder, current_hub=x.current_hub,
    sub_team=x.sub_team, last_event_id=x.last_event_id, updated_at=x.updated_at
  from jsonb_populate_recordset(null::items, custody) x where i.item_id=x.item_id;
  get diagnostics changed = row_count;
  if changed = 0 or changed <> jsonb_array_length(custody) then
    raise exception 'QC checkout item missing';
  end if;

  update qc_tracker set handover_owner='', handover_name='',
    reported_at=case when reported_at='' then ticket->>'reported_at' else reported_at end,
    reported_by=case when reported_at='' then coalesce(ticket->>'reported_by','') else reported_by end,
    hand_at=ticket->>'issued_at', hand_by=ticket->>'issued_by', issued_at=ticket->>'issued_at',
    issued_by=ticket->>'issued_by', issue_batch=ticket->>'issue_batch', updated_at=ticket->>'issued_at'
  where booking_id=ticket->>'booking_id' and issued_at='' and issue_batch='' and cancel_at='' and leave_at='' and exit_at=''
    and fo_id=ticket->>'fo_id' and rig_ids=ticket->>'rig_ids'
    and ready_at=ticket->>'ready_at' and report_at=ticket->>'report_at';
  if not found then raise exception 'QC ticket changed. Reopen it before sending.'; end if;
end;
$$;
revoke execute on function public.commit_qc_issue(jsonb,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.commit_qc_issue(jsonb,jsonb,jsonb) to service_role;
commit;
