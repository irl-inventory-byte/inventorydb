-- For installations still using Supabase REST with QC tracking, run once in
-- the Supabase SQL editor before enabling booked Send. Re-run before enabling QC pullback. Not for db/schema.sql:
-- the direct PostgreSQL backend maintains additional summaries itself.
begin;
alter table qc_tracker add column if not exists returned_at text not null default '';
alter table qc_tracker add column if not exists release_log text not null default '';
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

  if ticket ? 'returnBatch' then
    insert into qc_checks(check_id,item_id,recorded_at,recorded_by,recorded_by_name,qc_status,comment)
    select 'qc-return-' || event_id,item_id,recorded_at,recorded_by,to_person,'qc_pending',note
    from jsonb_populate_recordset(null::events, movements);
    update items i set status=x.status, current_holder=x.current_holder, current_hub=ticket->>'hub',
      sub_team='', last_event_id=x.last_event_id, updated_at=ticket->>'returned_at'
    from jsonb_populate_recordset(null::items, custody) x, events e
    where x.status in ('in_stock','with_qc') and i.item_id=x.item_id and i.item_type='rig' and i.current_holder=ticket->>'fo_id' and i.status in ('with_fo','traveling')
      and e.event_id=i.last_event_id and e.item_id=i.item_id and e.status_after=i.status and e.hub=i.current_hub
      and e.action='check_out' and e.to_id=ticket->>'fo_id'
      and e.batch_id=coalesce((ticket->>'returnBatches')::jsonb ->> x.item_id,ticket->>'returnBatch')
      and not exists (select 1 from events later where later.item_id=i.item_id and later._seq>e._seq and later.event_id<>x.last_event_id);
    get diagnostics changed = row_count;
    if changed = 0 or changed <> jsonb_array_length(custody) then raise exception 'Rig custody changed'; end if;
    update qc_tracker set rig_ids=ticket->>'rig_ids', release_log=coalesce(ticket->>'release_log',release_log),
      prep_at=case when ticket->>'rig_ids'='' then '' else prep_at end,
      prep_by=case when ticket->>'rig_ids'='' then '' else prep_by end,
      ready_at=case when ticket->>'rig_ids'='' then '' else ready_at end,
      ready_by=case when ticket->>'rig_ids'='' then '' else ready_by end,
      handover_owner=case when ticket->>'rig_ids'='' then '' else handover_owner end,
      handover_name=case when ticket->>'rig_ids'='' then '' else handover_name end,
      hand_at=case when ticket->>'rig_ids'='' then '' else hand_at end,
      hand_by=case when ticket->>'rig_ids'='' then '' else hand_by end,
      issued_at=case when ticket->>'rig_ids'='' then '' else issued_at end,
      issued_by=case when ticket->>'rig_ids'='' then '' else issued_by end,
      issue_batch=case when ticket->>'rig_ids'='' then '' else issue_batch end,
      confirmed_at=case when ticket->>'rig_ids'='' then '' else confirmed_at end,
      confirmed_by=case when ticket->>'rig_ids'='' then '' else confirmed_by end,
      returned_at=ticket->>'returned_at', updated_at=ticket->>'returned_at', edit_at=ticket->>'returned_at',
      edit_reason=ticket->>'edit_reason', edit_count=ticket->>'edit_count'
    where booking_id=ticket->>'booking_id' and issue_batch=ticket->>'returnBatch' and issued_at=ticket->>'returnIssuedAt'
      and rig_ids=ticket->>'returnRigs' and fo_id=ticket->>'fo_id' and hub=ticket->>'hub' and rigs=ticket->>'rigs'
      and release_log=coalesce(ticket->>'returnLog',release_log)
      and exit_at='' and cancel_at='' and leave_at='';
    if not found then raise exception 'Checkout changed before QC return'; end if;
    return;
  end if;

  update items i set status=x.status, current_holder=x.current_holder, current_hub=x.current_hub,
    sub_team=x.sub_team, last_event_id=x.last_event_id, updated_at=x.updated_at
  from jsonb_populate_recordset(null::items, custody) x where i.item_id=x.item_id;
  get diagnostics changed = row_count;
  if changed = 0 or changed <> jsonb_array_length(custody) then
    raise exception 'QC checkout item missing';
  end if;

  if ticket ? 'swapBatch' then
    update qc_tracker set rig_ids=ticket->>'rig_ids', release_log=ticket->>'release_log',
      issued_at=ticket->>'issued_at', issued_by=ticket->>'issued_by', issue_batch=ticket->>'issue_batch',
      updated_at=ticket->>'issued_at', confirmed_at='', confirmed_by='', handover_owner='', handover_name=''
    where booking_id=ticket->>'booking_id' and issue_batch=ticket->>'swapBatch'
      and rig_ids=ticket->>'swapRigs' and release_log=ticket->>'swapLog' and fo_id=ticket->>'fo_id'
      and handover_owner=ticket->>'swapOwner' and cancel_at='' and leave_at='' and exit_at='';
    if not found then raise exception 'Replacement reservation changed'; end if;
    return;
  end if;
  update qc_tracker set handover_owner='', handover_name='',
    fo_id=case when ticket ? 'previousFoId' then ticket->>'fo_id' else fo_id end,
    fo_name=case when ticket ? 'previousFoId' then ticket->>'fo_name' else fo_name end,
    fo_phone=case when ticket ? 'previousFoId' then ticket->>'fo_phone' else fo_phone end,
    edit_reason=case when ticket ? 'previousFoId' then ticket->>'edit_reason' else edit_reason end,
    edit_count=case when ticket ? 'previousFoId' then ticket->>'edit_count' else edit_count end,
    edit_at=case when ticket ? 'previousFoId' then ticket->>'edit_at' else edit_at end,
    reported_at=case when reported_at='' then ticket->>'reported_at' else reported_at end,
    reported_by=case when reported_at='' then coalesce(ticket->>'reported_by','') else reported_by end,
    hand_at=coalesce(nullif(ticket->>'hand_at',''),ticket->>'issued_at'),
    hand_by=coalesce(nullif(ticket->>'hand_by',''),ticket->>'issued_by'), issued_at=ticket->>'issued_at',
    issued_by=ticket->>'issued_by', issue_batch=ticket->>'issue_batch', updated_at=ticket->>'issued_at'
  where booking_id=ticket->>'booking_id' and issued_at='' and issue_batch='' and cancel_at='' and leave_at='' and exit_at=''
    and fo_id=coalesce(ticket->>'previousFoId',ticket->>'fo_id')
    and (not (ticket ? 'previousFoId') or (handover_owner=ticket->>'previousOwner' and updated_at=ticket->>'previousUpdate'))
    and rig_ids=ticket->>'rig_ids'
    and ready_at=ticket->>'ready_at' and report_at=ticket->>'report_at';
  if not found then raise exception 'QC ticket changed. Reopen it before sending.'; end if;
end;
$$;
revoke execute on function public.commit_qc_issue(jsonb,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.commit_qc_issue(jsonb,jsonb,jsonb) to service_role;
commit;
