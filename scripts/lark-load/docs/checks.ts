import {createHash} from 'node:crypto'
import type {createLarkMysqlTestDatabase} from '../../../tests/helpers/lark-mysql'
import type {Collaboration} from './collaboration'

export type Database=Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
export async function resourceState(db:Database,id:string){
  const [row]=await db.admin`SELECT r.id,r.row_version,c.epoch,c.head_seq,c.body_bytes,c.block_count,c.state_vector
      FROM feishu_admin.doc_resource r JOIN feishu_admin.doc_content c ON c.resource_id=r.id WHERE r.public_id=${id}`
  if(!row)throw new Error('resource_missing')
  return {id:String(row.id),version:Number(row.row_version),epoch:Number(row.epoch),head:Number(row.head_seq),
    bytes:Number(row.body_bytes),blocks:Number(row.block_count),vector:Buffer.from(row.state_vector as Uint8Array)}
}

/** Separate scans avoid quadratic JSON joins at 24,000 updates. Verify every
 * request, persisted digest, author, resource version, audit and content event
 * in the isolated MySQL database; the exported report contains only counts. */
export async function verifyCommits(db:Database,resourceId:string,initial:Awaited<ReturnType<typeof resourceState>>,room:Collaboration){
  const final=await resourceState(db,resourceId)
  const rows=await db.admin`SELECT seq,actor_member_id,public_id,update_id,payload_hash,SHA2(payload,256) AS actual_sha
    FROM feishu_admin.doc_update WHERE resource_id=${initial.id} AND epoch=1 AND seq>${initial.head} ORDER BY seq`
  const audits=await db.admin`SELECT actor_member_id,JSON_UNQUOTE(JSON_EXTRACT(changes,'$.update_id')) AS u,
      JSON_UNQUOTE(JSON_EXTRACT(changes,'$.content_seq')) AS n FROM feishu_admin.audit_event
      WHERE object_type='doc' AND object_key=${resourceId} AND action='docUpdateAppend' AND outcome='success'`
  const events=await db.admin`SELECT resource_version,JSON_UNQUOTE(JSON_EXTRACT(payload,'$.update_id')) AS u
      FROM feishu_admin.doc_event WHERE resource_id=${initial.id} AND event_type='content'`
  const eventById=new Map(events.map(row=>[String(row.u),row]))
  const auditById=new Map(audits.map(row=>[String(row.u),row]))
  const unique=new Set<string>(), checksum=createHash('sha256')
  let verified=0,lost=0,invalidRows=0,committedUnacked=0
  for(const [i,row] of rows.entries()){
    const key=String(row.update_id),posted=room.posted.get(key),seq=Number(row.seq)
    const audit=auditById.get(key),event=eventById.get(key)
    const ok=posted&&!unique.has(key)&&seq===initial.head+i+1&&posted.hash===row.payload_hash&&row.actual_sha===row.payload_hash&&
      posted.actor===String(row.actor_member_id)&&Number(audit?.n)===seq&&String(audit?.actor_member_id)===posted.actor&&
      Number(event?.resource_version)===initial.version+i+1
    if(!ok)invalidRows++
    if(!posted?.ack)committedUnacked++
    else if(ok&&posted.ack.seq===seq&&posted.ack.requestId===row.public_id)verified++
    unique.add(key)
    checksum.update(JSON.stringify([key,seq,row.public_id,row.payload_hash])).update('\n')
  }
  for(const [id,op] of room.posted)if(op.ack&&!unique.has(id))lost++
  const converged=room.checkConvergence(final.vector)
  const consistent=verified===room.acks.count&&!lost&&!invalidRows&&!committedUnacked&&rows.length===room.posted.size&&
    audits.length===auditById.size&&audits.length===final.head&&events.length===eventById.size&&events.length===final.head&&
    final.head===initial.head+rows.length&&final.version===initial.version+rows.length&&final.epoch===1&&final.blocks===initial.blocks&&
    final.bytes===initial.bytes+rows.length&&converged===room.readers.length
  return {consistent,verified,lost,invalidRows,committedUnacked,converged,updates:rows.length,orderedUpdatesSha256:checksum.digest('hex'),
      initialSeq:initial.head,finalSeq:final.head,initialVersion:initial.version,finalVersion:final.version,
      auditRows:audits.length,contentEvents:events.length,bodyBytesBefore:initial.bytes,bodyBytesAfter:final.bytes}
}

export async function queueProbe(db:Database,tenant:string,id:string){
  const [jobs]=await db.admin`SELECT COUNT(CASE WHEN state='pending' AND available_at<=NOW(6) THEN 1 END) AS due,
    COALESCE(MAX(CASE WHEN state='pending' THEN GREATEST(0,TIMESTAMPDIFF(MICROSECOND,available_at,NOW(6))) END),0) AS oldest,
    COUNT(CASE WHEN state='dead' THEN 1 END) AS dead,COUNT(CASE WHEN state='succeeded' THEN 1 END) AS completed
    FROM feishu_admin.platform_job WHERE tenant_id=${tenant} AND kind LIKE 'docs.%'`
  const [projection]=await db.admin`SELECT c.head_seq,IFNULL(s.seq,0) AS indexed FROM feishu_admin.doc_content c
    LEFT JOIN feishu_admin.doc_search s ON c.resource_id=s.resource_id AND c.epoch=s.epoch WHERE c.resource_id=${id}`
  const globals=await db.admin`SELECT VARIABLE_NAME AS k,VARIABLE_VALUE AS v FROM performance_schema.global_status
    WHERE VARIABLE_NAME IN ('Innodb_row_lock_time','Innodb_row_lock_waits','Innodb_deadlocks','Threads_connected')`
  return {due:Number(jobs!.due),oldestDueMs:Math.round(Number(jobs!.oldest)/1000),dead:Number(jobs!.dead),
    completed:Number(jobs!.completed),head:Number(projection!.head_seq),indexed:Number(projection!.indexed),
    database:Object.fromEntries(globals.map(v=>[v.k,Number(v.v)]))}
}

