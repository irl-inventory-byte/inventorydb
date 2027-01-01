// Match the very next movement for this send, never a receipt from a later cycle.
// Bound the set first, then use events' primary key and (item_id, _seq) index.
export const receiptQuery = `
select l.id,l.ic,l.cycle,l.name,l.city,l.remark,l.at_ms::float8 as "at",l.copies,l.recipient,
  l.is_valid as "isValid",
  case when l.cycle='qc-im' then s.from_person end as "sentBy",
  case when s._seq is null or s.action <> 'check_out' or s.status_after <> expected.status then 'review'
       when n.action='receive' and n.status_after=expected.destination then 'received'
       when n.action is null and i.last_event_id=l.id and i.status=expected.status then 'pending'
       else 'review' end as receipt,
  case when n.action='receive' then n.to_person end as "receivedBy",
  case when n.action='receive' then n.occurred_at end as "receivedAt"
from (select * from qc_handoff_labels order by at_ms desc,id limit 5000) l
join (values ('im-qc','pending_qc','with_qc'),('hw-qc','pending_qc','with_qc'),
             ('qc-im','pending','in_stock'),('qc-hw','pending_hardware','with_hardware'))
  expected(cycle,status,destination) on expected.cycle=l.cycle
left join items i on i.item_id='IC-'||l.ic
left join lateral (select e._seq,e.item_id,e.action,e.status_after,e.from_person from events e
   where e.event_id=l.id and e.item_id='IC-'||l.ic limit 1) s on true
left join lateral (select e.action,e.status_after,e.to_person,e.occurred_at from events e
   where e.item_id=s.item_id and e._seq>s._seq order by e._seq limit 1) n on true
order by l.at_ms desc,l.id`;
