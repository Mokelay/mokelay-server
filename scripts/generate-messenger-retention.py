"""Generate Messenger retention admin and isolated mTLS assets.
Run from mokelay-server using python3 -B scripts/generate-messenger-retention.py.
Only these endpoints, contracts and their private leaves are generated.
"""
from messenger_dsl import (DB, F, ID, ROOT, ROOT_TX, TX, UUID, branch, call, check, clock, cond, eq, exists, graph,
                           leaf, node, obj, original, p, read, result, save, t, values)

AT = dict(type='string', format='date-time')
HASH = dict(type='string', pattern='^[a-f0-9]{64}$')
BOOL = dict(type='boolean')
NUM = dict(type='integer', minimum=0, maximum=9007199254740991)
VERSION = {**NUM, 'minimum':1}
DAYS = dict(type=['integer','null'], minimum=1, maximum=3650)
SEQ = dict(type='string', pattern='^(0|[1-9][0-9]{0,18})$')
KEY = dict(type='string', minLength=8, maxLength=128)
TENANT = t('identity.tenantId')
MEMBER = t('identity.memberId')
NOW = t('blocks.clock.outputs.data.at')
PLUS = p('integer_add',dict(addend='1',representation='int64'))
NUMERIC = p('integer_add',0)
DAY_OFFSET = p('datetime_normalize',dict(offsetSeconds=600,precision='microsecond'))

def optional(fields, required):
    return {**obj(fields), 'required': required}

preview_req = optional(dict(proposed_days=DAYS,expected_version=VERSION),['expected_version'])
apply_req = obj(dict(preview_id=UUID,impact_hash=HASH,expected_version=VERSION))
run_req = optional(dict(tenant_id=UUID,after_id=SEQ,batch_size=dict(type='integer',minimum=1,maximum=1000)),['tenant_id'])
preview = obj(dict(id=UUID,policy_version=VERSION,proposed_days=DAYS,affected_messages=NUM,
                   affected_attachments=NUM,impact_hash=HASH,expires_at=AT))
defaults = dict(edit_allowed=True, edit_window_seconds=86400, recall_allowed=True, recall_window_seconds=86400,
                external_allowed=True, public_group_allowed=True, department_leave_allowed=True,
                member_export_allowed=False, group_limit=500)
policy = obj(dict(version=VERSION, **{k:BOOL if isinstance(v,bool) else NUM for k,v in defaults.items()},retention_days=DAYS))
mutation = obj(dict(id=UUID,version=VERSION,replayed=BOOL))

def db(table, **items):
    return dict(datasource=DB, table='feishu_admin.'+table, **items)


def uid(name='uuid'):
    return node(name,'randomId',dict(format='uuid'),['value'])


def create(name,table,fields,public_id=None):
    return node(name,'create',db(table,idField='public_id',fields=dict(public_id=public_id or t('blocks.uuid.outputs.value'),**fields)),['uuid'])


def update(name,table,fields,conditions):
    return node(name,'update',db(table,fields=fields,conditions=conditions,increments=dict(row_version='1')),['affected'])


def single(name,code='VERSION_CONFLICT'):
    return check(name+'_one',eq('blocks.'+name+'.outputs.affected',1),code)


def compare(path,op,kind,val):
    return t(path,p('compare',dict(operator=op,type=kind,value=val)))


def digest(path):
    return t(path,'canonical_json',p('digest','hex'))


def endpoint(op, uuid, req, response, service=False):
    path='messenger_retention_'+op.lower()
    header=obj({'Idempotency-Key':KEY})
    apply=call('apply','messenger__retention_'+op.lower(),command=t('request.body'),idempotency_key=t('request.header["Idempotency-Key"]'))
    if service:
        apply['inputs']['routing']=dict(fragmentUuid='messenger__retention_route',params=dict(tenant_id=t('request.body.tenant_id')))
    api=dict(schemaVersion=2,module='messenger',uuid=uuid,alias='retention'+op,method='POST',
             request=dict(header=list(header['properties']),query=[],body=[dict(key=k) for k in req['properties']]),
             inputSchema=obj(dict(header=header,query=obj({}),body=req)),resultSchema=response,
             blocks=graph([apply]),response=result('apply'))
    save(ROOT/'apis'/(path+'.json'),api)
    for suffix,value in [('request',req),('response',response)]:
        save(ROOT/'contracts/messenger'/('retention_'+op.lower()+'.'+suffix+'.json'),value)


def save_leaf(name, source):
    source['uuid']=name
    save(F/(name+'.json'),source)


# Same 24h claim, expiry, replay and CAS semantics as native push, with two
# typed results. Retention replies have no message bodies or private secrets.
for suffix in ['begin','finish']:
    claim=original('messenger__push_idempotency_'+suffix)
    props=claim['inputSchema']['properties']
    receipt=dict(oneOf=[preview,policy])
    for i,b in enumerate(claim['blocks']):
        if b['uuid']=='validate':
            if suffix=='begin':
                props['operation']=dict(enum=['retentionPreview','retentionApply'])
                props['target_key']=ID
                claim['resultSchema']['oneOf'][1]['properties']['result']=receipt
                b.update(check('validate',t('blocks.row.outputs.data.result_json','not_null'),'IDEMPOTENCY_CONFLICT'))
            else:
                props['result']=receipt
                b.update(check('validate',t('blocks.row.outputs.data.operation_id',p('compare',dict(operator='eq',type='strict',
                    value=t('params.operation')))),'IDEMPOTENCY_CONFLICT'))
                props['operation']=dict(enum=['retentionPreview','retentionApply'])
                claim['inputSchema']['required'].append('operation')
                claim['params'].append('operation')
    save_leaf('messenger__retention_idempotency_'+suffix,claim)

# Lock tenancy first, then authorize the live admin membership and all-scope
# permission even for replays. All state transitions join this transaction.
def administrator(op,req,response):
    operation='retention'+op
    fields=dict(command=req,idempotency_key=KEY)
    idempotent=call('receipt','messenger__retention_idempotency_begin',operation=operation,target_key=TENANT,
                    key=t('params.idempotency_key'),request_hash=digest('params.command'))
    steps=[call('tenant','organization__lock_tenant_exclusive',tenant_id=TENANT),
           call('access','organization__require_global_permission',permission='messenger.retention.manage'),
           idempotent,branch('replay',eq('blocks.receipt.outputs.result.state','completed'),None,'command'),
           call('command','messenger__retention_'+op.lower()+'_commit',command=t('params.command')),
           call('finish','messenger__retention_idempotency_finish',operation=operation,
                id=t('blocks.receipt.outputs.result.id'),request_hash=digest('params.command'),result=result('command'))]
    leaf('messenger__retention_'+op.lower(),fields,response,steps,tx=ROOT_TX,
         responses=dict(replay_yes={k:t('blocks.receipt.outputs.result.result.'+k) for k in response['properties']},
                        finish=values('command',response['properties'])))


def lock_policy(tenant):
    return call('policy','messenger__retention_policy',tenant_id=tenant)


# Return a stable default version even before a tenant has changed policy.
leaf('messenger__retention_policy',dict(tenant_id=ID),
     obj(dict(version=VERSION,days=dict(type=['string','null'],pattern='^[1-9][0-9]{0,3}$'))),[
       read('policy','msg_policy','row_version retention_days',[cond('tenant_id',t('params.tenant_id'))],'update'),
       branch('present',t('blocks.policy.outputs.data','not_null'),None,None)],
     responses=dict(present_yes=dict(version=t('blocks.policy.outputs.data.row_version',NUMERIC),
                                     days=t('blocks.policy.outputs.data.retention_days')),
                    present_no=dict(version=1,days=None)))

# The snapshot binds the tenant, admin, locked policy version, proposed days,
# creation instant and DB aggregates. Commit compares with a fresh cutoff.
impact = obj(dict(affected_messages=NUM,affected_attachments=NUM,impact_hash=HASH))
snapshot = dict(proposed_days=DAYS,policy_version=VERSION,preview_at=AT,tenant_id=ID,actor_member_id=ID)
summary = obj(dict(n=SEQ,ids=dict(type=['string','null']),versions=dict(type=['string','null']),
                   max_id=dict(type=['string','null']),updated=dict(type=['string','null'])))
leaf('messenger__retention_impact_digest',{**snapshot,'messages':summary,'attachments':summary},impact,
     [check('bound',eq('params.tenant_id',TENANT),'STALE_PREVIEW')],
     dict(affected_messages=t('params.messages.n',NUMERIC),affected_attachments=t('params.attachments.n',NUMERIC),impact_hash=digest('params')))

def aggregate(name,table,conditions,subquery):
    metrics=[dict(operation='count',**{'as':'n'})]+[dict(operation=op,field=f,**{'as':a}) for op,f,a in [
        ('sum','id','ids'),('sum','row_version','versions'),('max','id','max_id'),('max','updated_at','updated')]]
    return node(name,'aggregate',db(table,conditions=conditions,metrics=metrics,exists=[subquery]),['datas'])


def correlated(table, local, foreign, conditions, **extra):
    return dict(table='feishu_admin.'+table,localFields=local.split(),foreignFields=foreign.split(),conditions=conditions,**extra)

owner=correlated('msg_conversation','conversation_id','id',[cond('owner_tenant_id',TENANT)])
due=[cond('status','active'),cond('sent_at',t('params.at',p('datetime_normalize',
     dict(subtractDays=t('params.proposed_days'),precision='microsecond'))),'LE')]
parent=correlated('msg_message','message_id conversation_id','id conversation_id',due,exists=[owner])
zero=dict(n='0',ids=None,versions=None,max_id=None,updated=None)
snap={k:t('params.'+k) for k in snapshot}
leaf('messenger__retention_impact',{**snapshot,'at':AT},impact,[
        branch('finite',t('params.proposed_days','not_null'),'messages','unlimited'),
        aggregate('messages','msg_message',due,owner),
        aggregate('attachments','msg_attachment',[cond('owner_tenant_id',TENANT),cond('state','available')],parent),
        {**call('hash','messenger__retention_impact_digest',**snap,messages=t('blocks.messages.outputs.datas[0]'),
                attachments=t('blocks.attachments.outputs.datas[0]')),'nextBlock':None},
        call('unlimited','messenger__retention_impact_digest',**snap,messages=zero,attachments=zero)],
        responses={k:values(k,impact['properties']) for k in ['unlimited','hash']})

def snapshot_call(days,at):
    return call('impact','messenger__retention_impact',tenant_id=TENANT,actor_member_id=MEMBER,policy_version=t('params.command.expected_version'),
                proposed_days=days,at=NOW,preview_at=at)


proposal=t('params.command.proposed_days',p('default_value',None))
preview_values=dict(policy_version=t('params.command.expected_version'),proposed_days=proposal,expires_at=t('blocks.clock.outputs.data.at',DAY_OFFSET),
                    **values('impact',impact['properties']))
leaf('messenger__retention_preview_commit',dict(command=preview_req),preview,[
        lock_policy(TENANT),check('version',eq('params.command.expected_version',t('blocks.policy.outputs.result.version')),'VERSION_CONFLICT'),
        clock(),snapshot_call(proposal,NOW),uid(),
        create('save','msg_retention_preview',dict(tenant_id=TENANT,actor_member_id=MEMBER,created_at=NOW,updated_at=NOW,**preview_values))],
        dict(id=t('blocks.uuid.outputs.value'),**preview_values))

# Do not expose BIGINT text as JSON numbers until the null cases have been
# handled explicitly. The published policy preserves every unrelated field.
days_nullable=dict(type=['null','string'],pattern='^[1-9][0-9]{0,3}$')
leaf('messenger__retention_days',dict(value=days_nullable),obj(dict(value=DAYS)),
     [branch('finite',t('params.value','not_null'),None,None)],
     responses=dict(finite_yes=dict(value=t('params.value',NUMERIC)),finite_no=dict(value=None)))
def audit(action,tenant,actor,request,details):
    return [uid('audit_id'),create('audit','msg_audit',dict(tenant_id=tenant,actor_member_id=actor,conversation_id=None,
       action=action,request_id=request,details=details,outcome='success'),t('blocks.audit_id.outputs.value'))]


previous='blocks.preview.outputs.data.'
days=t('blocks.days.outputs.result.value')
current_version=t('params.command.expected_version')
fresh=t('params.command.expected_version',p('integer_add',1))
leaf('messenger__retention_apply_commit',dict(command=apply_req),policy,[
    lock_policy(TENANT),check('version',eq('params.command.expected_version',t('blocks.policy.outputs.result.version')),'STALE_PREVIEW'),
    read('preview','msg_retention_preview','id public_id proposed_days expires_at created_at impact_hash row_version',
        [cond('tenant_id',TENANT),cond('actor_member_id',MEMBER),cond('public_id',t('params.command.preview_id')),
         cond('consumed_at',None,'ISNULL'),cond('policy_version',current_version)],'update'),
    exists('preview','STALE_PREVIEW'),clock(),
    check('live',compare(previous+'expires_at','gt','datetime',NOW),'STALE_PREVIEW'),
    check('hash',eq(previous+'impact_hash',t('params.command.impact_hash')),'STALE_PREVIEW'),
    call('days','messenger__retention_days',value=t(previous+'proposed_days')),
    snapshot_call(days,t(previous+'created_at')),
    check('same',eq('blocks.impact.outputs.result.impact_hash',t(previous+'impact_hash')),'STALE_PREVIEW'),
    uid(),node('ensure','upsert',db('msg_policy',idField='public_id',conflictFields=['tenant_id'],conflictAction='doNothing',
            fields=dict(public_id=t('blocks.uuid.outputs.value'),tenant_id=TENANT,**defaults)),['uuid']),
    update('install','msg_policy',dict(retention_days=days,updated_at=NOW),[cond('tenant_id',TENANT),cond('row_version',current_version)]),
    single('install','STALE_PREVIEW'),
    update('consume','msg_retention_preview',dict(consumed_at=NOW,updated_at=NOW),
            [cond('tenant_id',TENANT),cond('id',t(previous+'id')),cond('row_version',t(previous+'row_version')),cond('consumed_at',None,'ISNULL')]),
    single('consume','STALE_PREVIEW'),
    *audit('retention.apply',TENANT,MEMBER,t(previous+'public_id'),dict(version=fresh,days=days,**values('impact',impact['properties']))),
    read('published','msg_policy','row_version '+' '.join(defaults),[cond('tenant_id',TENANT),cond('row_version',fresh)],'update'),
    exists('published','STALE_PREVIEW')],
    dict(version=t('blocks.published.outputs.data.row_version',NUMERIC),retention_days=days,
         **{k:t('blocks.published.outputs.data.'+k,'boolean_value' if isinstance(v,bool) else NUMERIC) for k,v in defaults.items()}))

administrator('Preview',preview_req,preview)
administrator('Apply',apply_req,policy)
endpoint('Preview','a50af899-8a3d-5c2a-bbef-f66ed531509a',preview_req,preview)
endpoint('Apply','9bf29b9b-0199-528c-bb27-ef9e5023abd4',apply_req,policy)

# The restricted listener authenticates the service. Routing may only discover
# an exact public tenant identifier. Domain, code, context and member hints
# never authorize a queue operation.
BINDING='messenger.retention.run'
DENIED='SERVICE_FORBIDDEN'
def service_guard():
    return [check('mtls',eq('service.authentication','mtls'),DENIED),check('authorized',eq('service.binding',BINDING),DENIED)]


leaf('messenger__retention_route',dict(tenant_id=UUID),obj(dict(tenantId=ID)),[
        *service_guard(),node('route','callDbFunction',dict(datasource=DB,functionName='feishu_admin.resolve_tenant_route',
            mode='read',args=[t('params.tenant_id')],fields=['tenant_id','public_id','status'],limit=1),['data']),
        exists('route',DENIED),check('exact',eq('blocks.route.outputs.data.public_id',t('params.tenant_id')),DENIED),
        check('active',eq('blocks.route.outputs.data.status','active'),DENIED)],
     dict(tenantId=t('blocks.route.outputs.data.tenant_id')))

leaf('organization__retention_tenant',dict(tenant_id=UUID),obj(dict(id=ID)),[
        *service_guard(),read('tenant','tenant','id',[cond('public_id',t('params.tenant_id')),cond('status','active')],'update'),
        exists('tenant',DENIED)],dict(id=t('blocks.tenant.outputs.data.id')))

# Files alone owns reference writes. A detached object is a cleanup candidate,
# never proof that bytes may be removed. The existing Files GC worker takes
# resource hierarchy locks, probes all live references and holds, fences scan
# generations, and synchronizes msg_upload only after verified removal.
tid=t('params.tenant_id')
at=t('params.at')
gc_dedupe={'template':'retention:{{params.binding_id}}'}
leaf('platformjobs__retention_file_gc',dict(tenant_id=ID,binding_id=UUID,object_id=UUID,scan_version=ID,available_at=AT),
     obj(dict(queued=BOOL)),[uid(),
        node('enqueue','upsert',db('platform_job',idField='public_id',conflictFields=['kind','dedupe_key'],conflictAction='doNothing',
            fields=dict(public_id=t('blocks.uuid.outputs.value'),tenant_id=tid,kind='files.gc',source_event_id=gc_dedupe,
                     dedupe_key=gc_dedupe,available_at=t('params.available_at'),max_attempts=100,
                     payload=dict(object_id=t('params.object_id'),scan_version=t('params.scan_version'),candidate_key=None))),['uuid'])],
     dict(queued=True))
object_id=t('params.object_id')
object_filter=[cond('tenant_id',tid),cond('stored_object_id',object_id)]
released=obj(dict(released=BOOL))
leaf('files__retention_message_release',dict(tenant_id=ID,message_id=UUID,binding_id=UUID,object_id=ID,at=AT),released,[
        *service_guard(),
        read('object','stored_object','public_id scan_version',[cond('tenant_id',tid),cond('id',object_id)],'update'),
        exists('object',DENIED),
        update('release','file_reference',dict(removed_at=at,updated_at=at),[*object_filter,cond('resource_kind','message'),
                cond('resource_public_id',t('params.message_id')),cond('binding_public_id',t('params.binding_id')),
                cond('removed_at',None,'ISNULL')]),
        read('live','file_reference','id',[*object_filter,cond('removed_at',None,'ISNULL')],None),
        branch('referenced',t('blocks.live.outputs.data','not_null'),None,'upload'),
        read('upload','file_upload','expires_at',[*object_filter,cond('purpose','messenger')]),
        branch('physical',t('blocks.upload.outputs.data','not_null'),'enqueue',None),
        call('enqueue','platformjobs__retention_file_gc',tenant_id=tid,binding_id=t('params.binding_id'),
             object_id=t('blocks.object.outputs.data.public_id'),scan_version=t('blocks.object.outputs.data.scan_version'),
             available_at=t('blocks.upload.outputs.data.expires_at'))],
     responses={k:dict(released=eq('blocks.release.outputs.affected',1)) for k in ['referenced_yes','physical_no','enqueue']})

binding=obj(dict(public_id=UUID,stored_object_id=dict(type=['string','null'],pattern='^[1-9][0-9]{0,18}$')))
leaf('messenger__retention_binding',dict(tenant_id=ID,message_id=UUID,binding=binding,at=AT),released,[
        branch('backed',t('params.binding.stored_object_id','not_null'),'release',None),
        call('release','files__retention_message_release',tenant_id=tid,message_id=t('params.message_id'),
             binding_id=t('params.binding.public_id'),object_id=t('params.binding.stored_object_id'),at=at)],
     responses=dict(backed_no=dict(released=False),release=values('release',['released'])))

def each(name,items,max_items,leaf_id,params,target):
    return dict(uuid=name,type='controller',functionName='for_each_controller',
          inputs=dict(items=items,maxItems=max_items,fragmentUuid=leaf_id,params=params),
          nodes=[dict(uuid=name+'_done',value='done',nextBlock=target)])


row=obj(dict(id=ID,conversation_id=ID,row_version=ID,owner_tenant_id=ID))
row_id=t('params.row.id')
cid=t('params.row.conversation_id')
owner_id=t('params.row.owner_tenant_id')
version=t('params.row.row_version')
message_uuid=t('blocks.message.outputs.data.public_id')
expired=obj(dict(expired=BOOL))
links=[cond('conversation_id',cid),cond('message_id',row_id)]
same=[cond('id',row_id),cond('conversation_id',cid),cond('row_version',version),cond('status','active')]
clear=dict(body_json=None,plain_text=None,updated_at=at)
leaf('messenger__retention_expire',dict(tenant_id=ID,row=row,at=AT),expired,[
    check('owner',eq('params.row.owner_tenant_id',tid),DENIED),
    read('conversation','msg_conversation','id',[cond('owner_tenant_id',tid),cond('id',cid)],'update'),
    exists('conversation',DENIED),
    read('message','msg_message','public_id',same,'update'),exists('message','VERSION_CONFLICT'),
    update('expire','msg_message',dict(status='expired',**clear),same),single('expire'),
    update('revisions','msg_revision',clear,links),
    update('copies','msg_forward_item',clear,[cond('conversation_id',cid),cond('bundle_message_id',row_id)]),
    node('bindings','list',db('msg_attachment',fields=['public_id','stored_object_id'],
        conditions=[*links,cond('owner_tenant_id',tid)],orderBy=[dict(fieldName='stored_object_id',direction='ASC')],limit=11),['datas']),
    check('bounded',compare('blocks.bindings.outputs.datas.length','le','integer',10),'VERSION_CONFLICT'),
    each('detach',t('blocks.bindings.outputs.datas'),10,'messenger__retention_binding',
         dict(tenant_id=tid,message_id=message_uuid,binding=t('iteration.item'),at=at),'attachments'),
    update('attachments','msg_attachment',dict(state='unavailable',updated_at=at),
           [*links,cond('owner_tenant_id',tid),cond('state','available')]),
    node('pins','delete',db('msg_pin',conditions=links),['affected']),
    call('event','messenger__append_event',conversation_id=cid,event_type='message.expired',
         resource_version=t('params.row.row_version',PLUS),payload=dict(message_id=message_uuid))],
    dict(expired=True))

# Claim one bounded page, ordered by the internal sequence. Only public IDs
# appear in event payloads. No message body is loaded, even during replay.
batch_result=obj(dict(expired=NUM,next_after_id=SEQ,has_more=BOOL))
batch_params=dict(tenant_id=ID,days=days_nullable,at=AT,after_id=SEQ,batch_size=run_req['properties']['batch_size'])
leaf('messenger__retention_last',dict(rows=dict(type='array',minItems=1,maxItems=1000,items=row)),
     obj(dict(last=dict(type='array',minItems=1,maxItems=1,items=row))),
     [check('nonempty',compare('params.rows.length','ge','integer',1),'VERSION_CONFLICT')],
     dict(last=t('params.rows',p('array_slice',[t('params.rows.length',p('integer_add',-1)),1]))))
for finite in [True,False]:
    conditions=[cond('conversation.owner_tenant_id',tid),cond('status','active'),cond('id',t('params.after_id'),'GT')]
    explicit=cond('expires_at',at,'LE')
    if finite:
        cutoff=t('params.at',p('datetime_normalize',dict(subtractDays=t('params.days',NUMERIC),precision='microsecond')))
        conditions.append(dict(group=True,groupType='OR',groups=[explicit,cond('sent_at',cutoff,'LE')]))
    else:
        conditions.append(explicit)
    page=node('page','page',db('msg_message',fields=['id','conversation_id','row_version'],
        relations=[dict(type='inner',table='feishu_admin.msg_conversation',alias='conversation',localField='conversation_id',foreignField='id',
                        fields=[dict(field='owner_tenant_id',**{'as':'owner_tenant_id'})])],
        conditions=conditions,orderBy=[dict(fieldName='id',direction='ASC')],page=1,pageSize=t('params.batch_size')),['datas','hasNextPage'])
    leaf('messenger__retention_batch_'+('policy' if finite else 'explicit'),batch_params,batch_result,[
        page,branch('empty',eq('blocks.page.outputs.datas.length',0),None,'expire'),
        each('expire',t('blocks.page.outputs.datas'),1000,'messenger__retention_expire',
                dict(tenant_id=tid,row=t('iteration.item'),at=at),'last'),
        call('last','messenger__retention_last',rows=t('blocks.page.outputs.datas'))],
        responses=dict(empty_yes=dict(expired=0,next_after_id=t('params.after_id'),has_more=False),
             last=dict(expired=t('blocks.page.outputs.datas.length'),next_after_id=t('blocks.last.outputs.result.last[0].id'),
                       has_more=t('blocks.page.outputs.hasNextPage'))))
all_params={key:t('params.'+key) for key in batch_params}
leaf('messenger__retention_batch',batch_params,batch_result,[
      branch('finite',t('params.days','not_null'),'policy','explicit'),
      {**call('policy','messenger__retention_batch_policy',**all_params),'nextBlock':None},
      call('explicit','messenger__retention_batch_explicit',**all_params)],
      responses={k:values(k,batch_result['properties']) for k in ['policy','explicit']})

# No synthetic account for mTLS. Bind the inbox key to the verified principal
# and the resolved tenant. A successful receipt replays the original policy
# version, even after subsequent changes, without re-running cleanup.
leaf('messenger__retention_key',dict(tenant_id=ID,service_id=dict(type='string',minLength=1,maxLength=100),key=KEY),
     obj(dict(value=HASH)),[check('bound',eq('params.service_id',t('service.id')),DENIED)],dict(value=digest('params')))
tenant=t('blocks.tenant.outputs.result.id')
inbox_key=t('blocks.key.outputs.result.value')
original_id=t('blocks.prior.outputs.data.public_id')
after_id=t('params.command.after_id',p('default_value','0'))
limit=t('params.command.batch_size',p('default_value',500))
request_id=t('blocks.uuid.outputs.value')
applied_version=t('blocks.policy.outputs.result.version')
leaf('messenger__retention_run',dict(command=run_req,idempotency_key=KEY),mutation,[
    *service_guard(),call('tenant','organization__retention_tenant',tenant_id=t('params.command.tenant_id')),
    call('key','messenger__retention_key',tenant_id=tenant,service_id=t('service.id'),key=t('params.idempotency_key')),
    read('prior','msg_inbox','public_id payload_hash',[cond('provider',BINDING),cond('event_key',inbox_key)],'update'),
    branch('replay',t('blocks.prior.outputs.data','not_null'),'same','policy'),
    check('same',eq('blocks.prior.outputs.data.payload_hash',digest('params.command')),'IDEMPOTENCY_CONFLICT'),
    read('receipt','msg_audit','details',[cond('tenant_id',tenant),cond('action','retention.run'),cond('request_id',original_id)]),
    {**exists('receipt','VERSION_CONFLICT'),'nextBlock':None},
    lock_policy(tenant), clock(),uid(),
    call('batch','messenger__retention_batch',tenant_id=tenant,days=t('blocks.policy.outputs.result.days'),
         at=NOW,after_id=after_id,batch_size=limit),
    create('inbox','msg_inbox',dict(provider=BINDING,event_key=inbox_key,payload_hash=digest('params.command'),processed_at=NOW)),
    *audit('retention.run',tenant,None,request_id,dict(service=t('service.id'),version=applied_version,
           after_id=after_id,batch_size=limit,**values('batch',batch_result['properties'])))],
    responses=dict(receipt_exists=dict(id=original_id,version=t('blocks.receipt.outputs.data.details.version'),replayed=True),
                   audit=dict(id=request_id,version=applied_version,replayed=False)),tx=ROOT_TX)
endpoint('Run','14eb34d8-cc65-5da3-878b-a74524cfb338',run_req,mutation,True)


# v2's bare parameter names reject null before schema validation. Nullable
# inputs retain the schema's explicit null and bypass only that legacy gate.
for path in sorted(F.glob('messenger__retention_*.json')):
    value=original(path.stem)
    nullable=[k for k,v in value['inputSchema']['properties'].items() if isinstance(v.get('type'),list) and 'null' in v['type']]
    if nullable:
        value['params']=[dict(key=k) if k in nullable else k for k in value['params']]
        save(path,value)
