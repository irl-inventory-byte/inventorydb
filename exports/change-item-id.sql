-- CHANGE ITEM IDs, KEEPING ALL PAST DATA
-- Moves every record of an item (history, receipts, QC checks, hardware updates, reports, audits, notes,
-- check-outs and the ready-made counts) from its old ID to its new ID, all at once. If anything is wrong
-- (old ID not found, new ID already used, same ID twice) nothing changes and it says why.
--
-- HOW TO USE
-- 1. Put your IDs in the list below: ('OLD ID', 'NEW ID'), one pair per line, comma between lines.
-- 2. Paste the whole file into the SQL console and run it.
-- 3. It ends with a small table: each new ID and how many history rows it now has.
-- Saves wait a moment while it runs (a second or two), then carry on.
-- The rig / SD card / mobile Google Sheets are not changed: update the ID there too if it is listed.

begin;

create temp table id_map (old_id text primary key, new_id text not null unique) on commit drop;

insert into id_map (old_id, new_id) values
  ('OLD-ID-1', 'NEW-ID-1')
  -- , ('OLD-ID-2', 'NEW-ID-2')
;

-- Hold saves for the moment this takes, so nothing is written under the old ID halfway through.
lock table items, events in exclusive mode;

do $$
declare bad text;
begin
  update id_map set old_id = trim(old_id), new_id = trim(new_id);
  select string_agg(old_id, ', ') into bad from id_map where old_id = '' or new_id = '' or old_id = new_id;
  if bad is not null then raise exception 'Empty or unchanged ID in the list: %', bad; end if;
  select string_agg(m.old_id, ', ') into bad from id_map m where not exists (select 1 from items i where i.item_id = m.old_id);
  if bad is not null then raise exception 'These old IDs are not in the inventory: %', bad; end if;
  select string_agg(m.new_id, ', ') into bad from id_map m
    where exists (select 1 from items i where lower(i.item_id) = lower(m.new_id))
       or exists (select 1 from events e where lower(e.item_id) = lower(m.new_id));
  if bad is not null then raise exception 'These new IDs are already used: %', bad; end if;
  select string_agg(m.new_id, ', ') into bad from id_map m where exists (select 1 from id_map o where lower(o.old_id) = lower(m.new_id));
  if bad is not null then raise exception 'A new ID is also an old ID in the list (do those in two runs): %', bad; end if;
end $$;

-- The item and its history
update items t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update events t set item_id = m.new_id from id_map m where t.item_id = m.old_id;

-- Records about the item
update qc_checks t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update hardware_updates t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update rig_reports t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update lost_notes t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update lost_attachments t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update audits t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update delay_notes t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update deletions t set item_id = m.new_id from id_map m where t.item_id = m.old_id;

-- Ready-made summaries (latest move, field usage, rig board, receipts), so pages stay correct without a rebuild
update item_latest t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update item_person_latest t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update rig_board t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update rig_board_state t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update fo_checkouts t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update fo_use_days t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update fo_use_spans t set item_id = m.new_id from id_map m where t.item_id = m.old_id;
update receipt_heads t set item_id = m.new_id from id_map m where t.item_id = m.old_id;

-- Lists of IDs inside one text: receipts (lower case, chr(1) between) and QC tracker bookings (";" between)
update receipt_heads t set item_ids = (
  select string_agg(coalesce(lower(m.new_id), p.x), chr(1) order by p.n)
  from unnest(string_to_array(t.item_ids, chr(1))) with ordinality p(x, n)
  left join id_map m on lower(m.old_id) = p.x)
where exists (select 1 from id_map m where lower(m.old_id) = any (string_to_array(t.item_ids, chr(1))));

update receipt_search t set doc = (
  select string_agg(coalesce(lower(m.new_id), p.x), chr(1) order by p.n)
  from unnest(string_to_array(t.doc, chr(1))) with ordinality p(x, n)
  left join id_map m on lower(m.old_id) = p.x)
where exists (select 1 from id_map m where lower(m.old_id) = any (string_to_array(t.doc, chr(1))));

update qc_tracker t set rig_ids = (
  select string_agg(coalesce(m.new_id, p.x), ';' order by p.n)
  from unnest(string_to_array(t.rig_ids, ';')) with ordinality p(x, n)
  left join id_map m on m.old_id = p.x)
where exists (select 1 from id_map m where m.old_id = any (string_to_array(t.rig_ids, ';')));

-- Result: each new ID, and how much history it now has
select m.old_id, m.new_id,
       (select count(*) from items i where i.item_id = m.new_id) as item_found,
       (select count(*) from events e where e.item_id = m.new_id) as history_rows,
       (select count(*) from events e where e.item_id = m.old_id) as left_on_old_id
from id_map m order by 1;

commit;
