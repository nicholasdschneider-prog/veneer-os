#!/bin/bash
# Read-only. Real vs background open chats, no next step, stale, untouched tasks. Same rule for every before/after report.
DB=$HOME/.local/share/veneer-pro/veneer-pro.db
date -u +%FT%TZ
sqlite3 -readonly -header -separator ' | ' "$DB" "
create temp table o as select c.id,coalesce(j.started_by,'?') sb,c.last_active_at la,coalesce(j.status,'open') st,
 c.id in (select conversation_id from bot_registrations where active=1) bot,
 (exists(select 1 from conversation_wakeups w where w.conversation_id=c.id and w.status='pending') or exists(select 1 from build_queue b where b.conversation_id=c.id and b.status in ('queued','running','failed','stopped')) or exists(select 1 from pending_turns p where p.conversation_id=c.id and p.status='pending') or exists(select 1 from queued_messages q where q.conversation_id=c.id) or exists(select 1 from questions q where q.conversation_id=c.id and q.status='pending') or exists(select 1 from approved_actions a where a.conversation_id=c.id and a.state in ('open','progress')) or exists(select 1 from bot_tasks t where t.owner_conversation_id=c.id and t.status<>'done') or exists(select 1 from scheduled_tasks s where s.enabled=1 and instr(s.prompt,c.id)>0)
 or exists(select 1 from bot_decisions d where d.conversation_id=c.id and d.state in ('needs_input','action_pending','running','blocked'))) nxt
 from conversations c left join james_threads j on j.conversation_id=c.id where c.archived=0 and c.side_chat_of is null and c.channel<>'automation';
select 'real' k,count(*) n,sum(not bot and not nxt and st not like 'waiting%') no_next_step,sum(la<datetime('now','-14 day') and not bot and not nxt and st not like 'waiting%') stale14 from o;
select sb,count(*) n,sum(not bot and not nxt and st not like 'waiting%') no_next_step from o group by 1;
select 'background' k,count(*) n,sum(side_chat_of is not null) side,sum(side_chat_of is null) automation from conversations where archived=0 and (side_chat_of is not null or channel='automation');
select 'tasks untouched 7d' k,count(*) n from bot_tasks where status<>'done' and updated_at<datetime('now','-7 day');"

# Official numbers once step 2 is live: the same SQL GET /api/james/agenda uses (backlog).
sqlite3 -readonly -header -separator ' | ' "$DB" "
select 'work records' k,coalesce(t.work_state,'(none)') state,count(*) n from james_threads t join conversations c on c.id=t.conversation_id
 where c.archived=0 and c.side_chat_of is null and c.channel<>'automation' and not exists(select 1 from bot_registrations r where r.conversation_id=c.id and r.active=1) group by 2;" 2>/dev/null || true
