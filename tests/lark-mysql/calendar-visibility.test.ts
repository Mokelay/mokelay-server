import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { mysqlRole } from '../helpers/lark-mysql-role'

it('Calendar routing facts protect private rosters, exclude subscription-only access, recheck current actor on a reused connection',async()=>{
  const db=await createLarkMysqlTestDatabase()
  try{
    const sql=db.admin
    async function actor(){
      const [org]=await sql`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Calendar') RETURNING id,public_id`
      const [person]=await sql`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${org!.id},${randomUUID()},'Person','active') RETURNING id,public_id`
      return {t:String(org!.id),m:String(person!.id),tp:String(org!.public_id),mp:String(person!.public_id)}
    }
    const a=await actor(),b=await actor()
    const cal=randomUUID(),event=randomUUID(),occ=randomUUID(),grant=randomUUID(),sub=randomUUID()
    const [calendar]=await sql`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone)
      VALUES(${cal},${a.t},${a.t},${a.m},'primary','private calendar','UTC') RETURNING id`
    const cid=String(calendar!.id)
    const [item]=await sql`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at,visibility)
      VALUES(${event},${a.t},${cid},${a.t},${a.m},'private title','{}','timed','UTC','2030-01-01 10:00','2030-01-01 11:00','private') RETURNING id`
    const eid=String(item!.id)
    await sql`INSERT INTO feishu_admin.cal_occurrence(public_id,tenant_id,event_id,original_key,time_kind,timezone,start_at,end_at,snapshot_title,materialized_at)
      VALUES(${occ},${a.t},${eid},'2030-01-01T10:00','timed','UTC','2030-01-01 10:00','2030-01-01 11:00','private title',now())`
    await sql`INSERT INTO feishu_admin.cal_subscription(public_id,tenant_id,calendar_id,subscriber_tenant_id,subscriber_member_id)
      VALUES(${sub},${a.t},${cid},${b.t},${b.m})`
    const client=await mysqlRole()
    try{
      const login=(x:typeof a)=>client.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[x.t,x.m])
      await client.assertRestricted('web')
      await login(b)
      expect(await client.call('read_calendar_facts',[cal])).toEqual([])
      expect(await client.call('read_visible_calendars_after',['0'])).toEqual([])
      expect(await client.call('read_calendar_relation_target',['subscription',sub])).toEqual([{calendar_public_id:cal,event_public_id:null,occurrence_public_id:null}])
      expect(await client.call('read_calendar_event_facts',[event])).toEqual([])
      await sql`INSERT INTO feishu_admin.cal_grant(public_id,tenant_id,calendar_id,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
        VALUES(${grant},${a.t},${cid},${b.t},${b.m},'reader',${a.t},${a.m})`
      expect(await client.call('read_calendar_facts',[cal])).toMatchObject([{grant_role:'reader',actor_owner:'0'}])
      expect(await client.call('read_visible_calendars_after',['0'])).toEqual([{public_id:cal,calendar_id:cid,tenant_id:a.t,subscribed:'1',granted:'1'}])
      expect(await client.call('read_calendar_grant_facts',[cal])).toEqual([])
      expect(await client.call('read_calendar_grant_target',[grant])).toEqual([])
      expect(await client.call('read_calendar_visible_grants',[cal])).toMatchObject([{public_id:grant,subject_member_public_id:b.mp}])
      const log=randomUUID()
      await sql`INSERT INTO feishu_admin.cal_activity(public_id,tenant_id,event_id,calendar_id,actor_tenant_id,actor_member_id,event_key,action,changes)
        VALUES(${log},${a.t},${eid},${cid},${b.t},${b.m},${log},'eventUpdate','{"private":"hidden"}')`
      expect(await client.call('read_calendar_audit_facts',['0'])).toEqual([])
      expect(await client.call('read_calendar_busy_subject',[a.tp,a.mp])).toEqual([{tenant_id:a.t,member_id:a.m,calendar_id:cid}])
      expect(await client.call('read_visible_calendar_events_after',['0'])).toEqual([{event_id:eid,public_id:event,calendar_public_id:cal,tenant_id:a.t}])
      expect(await client.call('read_calendar_occurrence_target',[occ])).toEqual([])
      expect(await client.call('read_calendar_preview_target',[randomUUID()])).toEqual([])
      await login(a)
      expect(await client.call('read_calendar_relation_target',['subscription',sub])).toEqual([])
      expect(await client.call('read_calendar_grant_facts',[cal])).toMatchObject([{public_id:grant,subject_member_public_id:b.mp}])
      expect(await client.call('read_calendar_grant_target',[grant])).toMatchObject([{calendar_public_id:cal,subject_member_id:b.m}])
      const audit=await client.call('read_calendar_audit_facts',['0'])
      expect(audit).toMatchObject([{activity_public_id:log,actor_tenant_public_id:b.tp,actor_member_public_id:b.mp,action:'eventUpdate',resource_public_id:event}])
      expect(audit[0]).not.toHaveProperty('changes')
      expect(await client.call('read_calendar_audit_facts',[audit[0]!.activity_id])).toEqual([])
      const facts=await client.call('read_calendar_event_facts',[event])
      expect(facts).toMatchObject([{actor_owner:'1',actor_organizer:'1'}])
      expect(facts[0]).not.toHaveProperty('title')
      expect(await client.call('read_calendar_occurrence_target',[occ])).toEqual([{event_public_id:event}])
      await login(b)
      await sql`UPDATE feishu_admin.cal_grant SET revoked_at=now() WHERE public_id=${grant}`
      expect(await client.call('read_visible_calendar_events_after',['0'])).toEqual([])
      await sql`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id)
        VALUES(${randomUUID()},${a.t},${eid},${b.t},${b.m})`
      expect(await client.call('read_calendar_event_facts',[event])).toMatchObject([{actor_attendee:'1',grant_role:null}])
      expect(await client.call('read_calendar_attendee_facts',[event])).toMatchObject([{tenant_id:b.t,member_public_id:b.mp}])
      const reminder=randomUUID()
      await sql`INSERT INTO feishu_admin.cal_reminder(public_id,tenant_id,occurrence_id,recipient_tenant_id,recipient_member_id,reminder_key,fire_at,schedule_version)
         SELECT ${reminder},${a.t},o.id,${b.t},${b.m},'15m','2030-01-01 09:45',1 FROM feishu_admin.cal_occurrence o WHERE o.public_id=${occ}`
      const proof=()=>client.call('read_calendar_reminder_recipient',[reminder])
      await login(a)
      expect(await proof()).toEqual([])
      await client.query("SET @mokelay_app_service_scope='mtls',@mokelay_app_member_id=NULL")
      expect(await proof()).toEqual([{recipient_tenant_active:'1',recipient_member_active:'1',external_allowed:'1',reminders_enabled:'1',notifications_enabled:'1'}])
      await sql`INSERT INTO feishu_admin.cal_policy(public_id,tenant_id,external_allowed) VALUES(${randomUUID()},${b.t},false)`
      expect(await proof()).toMatchObject([{external_allowed:'0'}])
      await login(b)
      expect(await proof()).toEqual([])
      await client.query("SET @mokelay_app_service_scope=NULL")
      await sql`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${b.m}`
      expect(await client.call('read_calendar_event_facts',[event])).toEqual([])
      expect(await client.call('read_calendar_attendee_facts',[event])).toEqual([])
    }finally{await client.close()}
  }finally{await db.close()}
},90000)
