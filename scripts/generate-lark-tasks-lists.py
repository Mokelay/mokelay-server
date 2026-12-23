"""Tasks v2 list commands and shared actor, receipt and cursor fragments.

Regenerate from the fixed migration manifest, never the current HTTP address.
"""
import json, os, re
from pathlib import Path
from messenger_dsl import (DB, F, ID, ROOT, ROOT_TX, TX, UUID, branch, call, check, clock, cond, eq, exists, graph,
                           leaf, node, obj, original, p, read, result, save, t, values)

DESIGN=Path(os.getenv('LARK_SPEC_ROOT',Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
SPECS=json.loads((DESIGN/'tasks/tech-doc/api/openapi.json').read_text())['components']['schemas']
OPS={o['operationId']:o for o in json.loads((DESIGN/'platform/dsl/operation-manifest.json').read_text())['operations'] if o['module']=='tasks'}
BOOL=dict(type='boolean')
NUM=dict(type='integer',minimum=0,maximum=2147483647)
VERSION={**NUM,'minimum':1}
HASH=dict(type='string',pattern='^[a-f0-9]{64}$')
KEY=dict(type='string',minLength=1,maxLength=128)
AT=dict(type='string',format='date-time')
CURSOR=dict(type='string',minLength=1,maxLength=2048)
OP=dict(type='string',pattern='^[a-zA-Z][a-zA-Z0-9_]{0,79}$')
TARGET=dict(type='string',minLength=1,maxLength=120)
RECEIPT=obj(dict(id=UUID,version=VERSION))
TENANT=t('identity.tenantId')
MEMBER=t('identity.memberId')
NOW=t('blocks.clock.outputs.data.at')
NUMERIC=p('integer_add',0)
PLUS=p('integer_add',dict(addend='1',representation='int64'))
LIST='LIST_UNAVAILABLE'
CAS='VERSION_CONFLICT'
CONFLICT='IDEMPOTENCY_CONFLICT'
STALE='CURSOR_STALE'


def db(table, **items):
    return dict(datasource=DB,table='feishu_admin.'+table,**items)


def uid(name='uuid'):
    return node(name,'randomId',dict(format='uuid'),['value'])


def create(name,table,fields,public_id=None):
    return node(name,'create',db(table,idField='public_id',fields=dict(public_id=public_id or t('blocks.uuid.outputs.value'),**fields)),['uuid'])


def update(name,table,fields,conditions,**increments):
    return node(name,'update',db(table,fields=fields,conditions=conditions,increments=dict(row_version='1',**increments)),['affected'])


def delete(name,table,conditions):
    return node(name,'delete',db(table,conditions=conditions),['affected'])


def one(name,code=CAS):
    return check(name+'_one',eq('blocks.'+name+'.outputs.affected',1),code)


def cmp(path,op,kind,val):
    return t(path,p('compare',dict(operator=op,type=kind,value=val)))


def digest(path):
    return t(path,'canonical_json',p('digest','hex'))


def loop(name,items,target,params,following,maximum=1000):
    return dict(uuid=name,type='controller',functionName='for_each_controller',inputs=dict(items=items,maxItems=maximum,
                fragmentUuid=target,params=params),nodes=[dict(uuid=name+'_done',value='done',nextBlock=following)])


def routine(name,fn,args,fields,limit=1):
    return node(name,'callDbFunction',dict(datasource=DB,functionName='feishu_admin.'+fn,
         args=args,mode='read',fields=fields.split(),limit=limit),['data' if limit==1 else 'datas'])


def stop(block):
    return {**block,'nextBlock':None}


def default(path,fallback):
    return t(path,p('default_value',fallback))


leaf('tasks__session',{},obj(dict(allowed=BOOL)),[
   call('session','auth__require_session'),call('active','organization__require_active_tenant')],dict(allowed=True))

# Claim by immutable actor, command and target. The provisional empty reference
# is never committed: every command calls finish or rolls back the transaction.
actor=[cond('actor_tenant_id',TENANT),cond('actor_member_id',MEMBER)]
scope=[*actor,cond('operation_id',t('params.operation')),cond('target_key',t('params.target_key')),cond('request_key',t('params.key'))]
claim={k['fieldName']:k['fieldValue'] for k in scope}
expiry=p('datetime_normalize',dict(precision='microsecond',offsetSeconds=86400))
claimed=dict(id=t('blocks.row.outputs.data.id'),replayed=False,result=None)
receipt_fields=dict(tenant_id=t('params.tenant_id'),result_ref='',request_hash=t('params.request_hash'))
leaf('tasks__request_begin',dict(tenant_id=ID,operation=OP,target_key=TARGET,key=KEY,request_hash=HASH),
     obj(dict(id=ID,replayed=BOOL,result=dict(anyOf=[RECEIPT,dict(type='null')]))),[
       uid(),clock('started'),node('claim','upsert',db('task_idempotency',idField='public_id',conflictAction='doNothing',
        conflictFields=['actor_member_id','operation_id','target_key','request_key'],
        fields=dict(public_id=t('blocks.uuid.outputs.value'),**claim,**receipt_fields,expires_at=t('blocks.started.outputs.data.at',expiry))),['uuid']),
       read('row','task_idempotency','id tenant_id public_id expires_at request_hash result_ref row_version',scope,'update'),
       exists('row',CONFLICT),clock(),
       branch('expired',cmp('blocks.row.outputs.data.expires_at','le','datetime',NOW),'reset','new'),
       update('reset','task_idempotency',dict(**receipt_fields,expires_at=t('blocks.clock.outputs.data.at',expiry),updated_at=NOW),
         [*scope,cond('id',t('blocks.row.outputs.data.id')),cond('row_version',t('blocks.row.outputs.data.row_version'))]),
       stop(one('reset',CONFLICT)),branch('new',eq('blocks.row.outputs.data.public_id',t('blocks.uuid.outputs.value')),None,'tenant'),
       check('tenant',eq('blocks.row.outputs.data.tenant_id',t('params.tenant_id')),CONFLICT),
       check('same',eq('blocks.row.outputs.data.request_hash',t('params.request_hash')),CONFLICT),
       check('saved',cmp('blocks.row.outputs.data.result_ref','ne','strict',''),CONFLICT)],
     responses=dict(reset_one=claimed,new_yes=claimed,saved=dict(id=t('blocks.row.outputs.data.id'),replayed=True,
         result=t('blocks.row.outputs.data.result_ref','json_parse',p('schema_check',RECEIPT)))))
leaf('tasks__request_finish',dict(id=ID,request_hash=HASH,result=RECEIPT),obj(dict(saved=BOOL)),[
     clock(),update('save','task_idempotency',dict(result_ref=t('params.result','canonical_json'),updated_at=NOW),
       [*actor,cond('id',t('params.id')),cond('request_hash',t('params.request_hash')),cond('result_ref',''),
        cond('expires_at',NOW,'GT')]),one('save',CONFLICT)],dict(saved=True))

# AEAD binds each cursor to its route, filters, identity and session generation.
cursor_scope=dict(scope=OP,filter_hash=HASH)
aad={'template':'tasks.cursor.v1:{{params.scope}}:{{params.filter_hash}}:{{identity.tenantPublicId}}:{{identity.memberPublicId}}:{{identity.accountPublicId}}:{{identity.sessionPublicId}}:{{identity.authVersion}}'}
position=dict(type='object')
content=obj(dict(position=position,expires_at=AT))
leaf('tasks__cursor_encode',content['properties'],obj(dict(value=dict(type='string',maxLength=1400))),[
    check('subject',t('identity.memberId','not_null'),'SESSION_REVOKED')],dict(value=t('params','canonical_json')),tx=None)
leaf('tasks__cursor_seal',dict(**cursor_scope,position=position),obj(dict(cursor=CURSOR)),[
    clock(),call('encode','tasks__cursor_encode',position=t('params.position'),expires_at=t('blocks.clock.outputs.data.at',
        p('datetime_normalize',dict(precision='microsecond',offsetSeconds=900)))),
    node('seal','secretCrypto',dict(operation='encrypt',credentialRef='lark.tasks.cursor',
        data=t('blocks.encode.outputs.result.value'),aad=aad),['value'])],dict(cursor=t('blocks.seal.outputs.value')))
leaf('tasks__cursor_decode',dict(value=dict(type='string')),obj(dict(claims=content)),[
    check('subject',t('identity.memberId','not_null'),'SESSION_REVOKED')],
    dict(claims=t('params.value','json_parse',p('schema_check',content))),tx=None)
leaf('tasks__cursor_open',dict(**cursor_scope,cursor=CURSOR),obj(dict(position=position)),[
    node('decrypt','secretCrypto',dict(operation='decrypt',credentialRef='lark.tasks.cursor',data=t('params.cursor'),aad=aad),['value','valid']),
    check('valid',t('blocks.decrypt.outputs.valid'),STALE),
    call('decoded','tasks__cursor_decode',value=t('blocks.decrypt.outputs.value')),clock(),
    check('live',cmp('blocks.decoded.outputs.result.claims.expires_at','gt','datetime',NOW),STALE)],
    dict(position=t('blocks.decoded.outputs.result.claims.position')))

# Cross-tenant policy checks run twice using each actual subject, including
# the Contacts visibility scope calculation. No caller may supply member IDs.
allowed=obj(dict(allowed=BOOL))
leaf('tasks__list_policy',{},allowed,[
   call('contacts','contacts__files_collaboration_eligibility'),
   branch('external',t('blocks.contacts.outputs.result.allowed'),'row',None),
   read('row','task_policy','external_allowed',[cond('tenant_id',t('subject.tenantId'))],None),
   branch('present',t('blocks.row.outputs.data','not_null'),None,None)],
   responses=dict(external_no=dict(allowed=False),present_no=dict(allowed=True),
                  present_yes=dict(allowed=t('blocks.row.outputs.data.external_allowed','boolean_value'))))

def resolve_schema(schema):
    if isinstance(schema,list): return [resolve_schema(v) for v in schema]
    if not isinstance(schema,dict):return schema
    if '$ref' in schema:return resolve_schema(SPECS[schema['$ref'].split('/')[-1]])
    return {k:resolve_schema(v) for k,v in schema.items() if k not in ['example','default'] and (k!='description' or isinstance(v,dict))}


def spec(key):
    return resolve_schema(SPECS[key])


LIST_RESULT=spec('List')
GROUP=spec('Group')
DEP=spec('Dependency')
MUTATION=spec('Mutation')
ID_LIST=t('params.list_id')
FACTS='list_id public_id tenant_id tenant_public_id owner_member_id owner_public_id owner_status actor_owner actor_editor actor_viewer'
SLOT=dict(list_id=UUID)
ROLE=dict(enum=['owner','editor','viewer'])
ACCESS=obj(dict(tenant_id=ID,id=ID,owner_member_id=ID,row_version=ID,acl_version=ID,role=ROLE,can_edit=BOOL,
      row=dict(type='object'),facts=dict(type='object')))
VISIBILITY=obj(dict(can_read=BOOL,can_edit=BOOL))
LIST_FIELDS='id public_id tenant_id owner_tenant_id owner_member_id name description icon deleted_at archived_at row_version acl_version'
ASSIGN='blocks.facts.outputs.data.'


def facts(name='facts',list_id=ID_LIST):
    return routine(name,'read_task_list_facts',[list_id],FACTS)


def scoped(block,list_id=ID_LIST,subject='owner',write=False):
    block['inputs']['writeScope' if write else 'readScope']=dict(fragmentUuid='tasks__list_subject',params=dict(list_id=list_id,subject=subject))
    return block


leaf('tasks__list_subject',dict(list_id=UUID,subject=dict(enum=['owner','actor'])),obj(dict(tenantId=ID,memberId=ID)),[
    facts(),exists('facts',LIST),branch('issuer',eq('params.subject','owner'),None,None)],
    responses=dict(issuer_yes=dict(tenantId=t(ASSIGN+'tenant_id'),memberId=t(ASSIGN+'owner_member_id')),
                   issuer_no=dict(tenantId=TENANT,memberId=MEMBER)))
leaf('tasks__list_cross',SLOT,allowed,[
    facts(),
    exists('facts',LIST),branch('local',eq(ASSIGN+'tenant_id',TENANT),None,'caller'),
    scoped(call('caller','tasks__list_policy'),subject='actor'),
    branch('accepted',t('blocks.caller.outputs.result.allowed'),'owner',None),
    scoped(call('owner','tasks__list_policy'))],
    responses=dict(local_yes=dict(allowed=True),accepted_no=dict(allowed=False),
                   owner=dict(allowed=t('blocks.owner.outputs.result.allowed'))))

# Tenant locks always precede the list lock. Proof is recalculated under
# the lock: route facts are never used to authorize the final write.
def owner_lock(name):
    return scoped(call(name,'organization__lock_tenant_exclusive',tenant_id=t(ASSIGN+'tenant_id')),write=True)


leaf('tasks__list_lock_tenants',SLOT,allowed,[
    facts(),exists('facts',LIST),
    branch('same',eq(ASSIGN+'tenant_id',TENANT),'local','ascending'),
    stop(call('local','organization__lock_tenant_exclusive',tenant_id=TENANT)),
    branch('ascending',cmp('identity.tenantId','lt','integer',t(ASSIGN+'tenant_id')),'caller_first','owner_first'),
    call('caller_first','organization__lock_tenant_exclusive',tenant_id=TENANT),stop(owner_lock('owner_last')),
    owner_lock('owner_first'),call('caller_last','organization__lock_tenant_exclusive',tenant_id=TENANT)],
    responses={k:dict(allowed=True) for k in ['local','owner_last','caller_last']})
leaf('tasks__list_row',SLOT,obj(dict(row=dict(type='object'))),[
    read('row','task_list',LIST_FIELDS,[cond('tenant_id',t('subject.tenantId')),cond('owner_member_id',t('subject.memberId')),
         cond('public_id',ID_LIST)],'update'),exists('row',LIST)],dict(row=t('blocks.row.outputs.data')))

row_path='blocks.locked.outputs.result.row.'
access={k:t(row_path+k) for k in ['id','tenant_id','owner_member_id','row_version','acl_version']}
access.update(row=t('blocks.locked.outputs.result.row'),facts=t('blocks.facts.outputs.data'))
leaf('tasks__list_authority',SLOT,ACCESS,[
    call('tenants','tasks__list_lock_tenants',list_id=ID_LIST),call('session','tasks__session'),
    scoped(call('locked','tasks__list_row',list_id=ID_LIST),write=True),facts(),exists('facts',LIST),
    check('owner_same',eq(ASSIGN+'owner_member_id',t(row_path+'owner_member_id')),LIST),
    call('cross','tasks__list_cross',list_id=ID_LIST),check('permitted',t('blocks.cross.outputs.result.allowed'),LIST),
    branch('owner',eq(ASSIGN+'actor_owner','1'),None,'editor'),
    branch('editor',eq(ASSIGN+'actor_editor','1'),None,None)],
    responses=dict(owner_yes=dict(**access,role='owner',can_edit=True),
                   editor_yes=dict(**access,role='editor',can_edit=True),editor_no=dict(**access,role='viewer',can_edit=False)))
A='blocks.access.outputs.result.'
leaf('tasks__list_access',SLOT,ACCESS,[
    call('access','tasks__list_authority',list_id=ID_LIST),
    check('live',eq(A+'row.deleted_at',None),LIST),
    branch('active',eq(A+'row.archived_at',None),None,None)],
    responses=dict(active_yes=values('access',ACCESS['properties']),active_no={**values('access',ACCESS['properties']),'can_edit':False}))

# Visibility is also used to redact a task's unrelated list references.
leaf('tasks__list_visibility',SLOT,VISIBILITY,[
    facts(),branch('candidate',t('blocks.facts.outputs.data','not_null'),'cross',None),
    call('cross','tasks__list_cross',list_id=ID_LIST),branch('policy',t('blocks.cross.outputs.result.allowed'),'locked',None),
    scoped(call('locked','tasks__list_row',list_id=ID_LIST),write=True),
    branch('live',eq(row_path+'deleted_at',None),'active',None),
    branch('active',eq(row_path+'archived_at',None),'owner',None),
    branch('owner',eq(ASSIGN+'actor_owner','1'),None,None)],
    responses={**{k:dict(can_read=False,can_edit=False) for k in ['candidate_no','policy_no','live_no']},
      'active_no':dict(can_read=True,can_edit=False),'owner_yes':dict(can_read=True,can_edit=True),
      'owner_no':dict(can_read=True,can_edit=eq(ASSIGN+'actor_editor','1'))})

def endpoint(operation,req,res):
    meta=OPS[operation]
    name=Path(meta['targetAssetFile']).stem
    slug='tasks__'+name[len('tasks_'):]
    method=meta['target']['method']
    write=method=='POST'
    match=write and operation!='listCreate'
    headers={}
    args=dict(command=t('request.body' if write else 'request.query'))
    if write:
        headers['Idempotency-Key']=KEY
        args['key']=t('request.header["Idempotency-Key"]')
    if match:
        headers['If-Match']=dict(type='string',pattern='^"[1-9][0-9]{0,9}"$')
        args['if_match']=t('request.header["If-Match"]')
    fields=[dict(key=k) for k in req['properties']]
    if operation=='listList':
        for field in fields:
            name_field=field['key']
            field['processors']=[p('default_value',[dict(limit=30,category='all',search='',cursor='')[name_field],'missing'])]
            if name_field=='limit':field['processors'].append(NUMERIC)
    save(ROOT/'apis'/(name+'.json'),dict(schemaVersion=2,module='tasks',uuid=meta['reservedDslUuid'],
        alias=operation,method=method,request=dict(header=list(headers),query=[] if write else fields,body=fields if write else []),
        inputSchema=obj(dict(header=obj(headers),query=obj({}) if write else req,body=req if write else obj({}))),
        resultSchema=res,blocks=graph([call('command',slug,**args)]),response=result('command')))
    for kind,schema in [('request',req),('response',res)]:
        save(ROOT/'contracts/tasks'/(name[len('tasks_'):]+'.'+kind+'.json'),schema)
    return slug


def relation(table,alias,key,public_key):
    return dict(type='inner',table='feishu_admin.'+table,alias=alias,localField=key,foreignField='id',
                fields=[dict(field='public_id',**{'as':public_key})])


def group_view(path):
    return dict(id=t(path+'public_id'),name=t(path+'name'),position=t(path+'position',p('number_check','json-safe'),'json_parse'),
                version=t(path+'row_version',NUMERIC))


def summary(path):
    return dict(id=t(path+'row.public_id'),owner_tenant_id=t(path+'facts.tenant_public_id'),name=t(path+'row.name'),
         description=t(path+'row.description'),archived=t(path+'row.archived_at','not_null'),version=t(path+'row_version',NUMERIC),
         acl_version=t(path+'acl_version',NUMERIC),owner=dict(tenant_id=t(path+'facts.tenant_public_id'),member_id=t(path+'facts.owner_public_id')),
         capabilities=dict(can_read=True,can_comment=False,can_edit=t(path+'can_edit'),can_complete=False,
            can_delete=eq(path+'role','owner'),can_share=t(path+'can_edit')))


leaf('tasks__list_group_project',dict(row=dict(type='object')),GROUP,[
     check('position',t('params.row.position','not_null'),'VALIDATION')],group_view('params.row.'))
leaf('tasks__list_dependency_project',dict(row=dict(type='object'),list_id=UUID),DEP,[
     check('visible',t('params.row.public_id','not_null'),LIST)],dict(id=t('params.row.public_id'),list_id=ID_LIST,
        predecessor_id=t('params.row.predecessor'),successor_id=t('params.row.successor'),lag_days=t('params.row.lag_days',NUMERIC),
        version=t('params.row.row_version',NUMERIC)))
owned=[cond('tenant_id',t('subject.tenantId')),cond('list_id',t('params.access.id'))]
leaf('tasks__list_details',dict(access=ACCESS),LIST_RESULT,[
    check('owner',eq('params.access.tenant_id',t('subject.tenantId')),LIST),
    node('groups','list',db('task_group',fields=['public_id','name','position','row_version'],conditions=owned,
        orderBy=[dict(fieldName='position',direction='ASC'),dict(fieldName='id',direction='ASC')],limit=101),['datas']),
    check('bounded',cmp('blocks.groups.outputs.datas.length','le','integer',100),'VALIDATION'),
    loop('mapped',t('blocks.groups.outputs.datas'),'tasks__list_group_project',dict(row=t('iteration.item')),'dependencies',100),
    node('dependencies','page',db('task_dependency',fields=['public_id','lag_days','row_version'],
        relations=[relation('task_item','pred','predecessor_id','predecessor'),relation('task_item','succ','successor_id','successor')],
        conditions=[*owned,cond('pred.deleted_at',None,'ISNULL'),cond('succ.deleted_at',None,'ISNULL')],
        page=1,pageSize=100,orderBy=[dict(fieldName='id',direction='ASC')]),['datas','hasNextPage']),
    check('complete',eq('blocks.dependencies.outputs.hasNextPage',False),'VALIDATION'),
    loop('edges',t('blocks.dependencies.outputs.datas'),'tasks__list_dependency_project',
         dict(row=t('iteration.item'),list_id=t('params.access.row.public_id')),'assemble',100),
    check('assemble',eq('params.access.owner_member_id',t('subject.memberId')),LIST)],
    {**summary('params.access.'),'groups':t('blocks.mapped.outputs.results'),'dependencies':t('blocks.edges.outputs.results')})
leaf('tasks__list_view',SLOT,LIST_RESULT,[
    call('access','tasks__list_access',list_id=ID_LIST),
    scoped(call('view','tasks__list_details',access=result('access')),write=True)],result('view'))

def request(operation):
    req=spec(operation+'Request')
    path_args=re.findall(r'\{(\w+)\}',OPS[operation]['canonicalOperation'])
    req['properties'].update({k:UUID for k in path_args})
    req['required']=[*path_args,*req.get('required',[])]
    if 'name' in req['properties']:req['properties']['name'].update(minLength=1,pattern=r'\S')
    if operation=='listUpdate':req['minProperties']=2
    if operation=='listTaskReorder':req['properties']['task_ids'].update(uniqueItems=True,minItems=1)
    if operation=='groupSave':req['properties']['position'].update(minimum=-9007199254,maximum=9007199254)
    return req


def begin(operation,tenant_id,target_key):
    return call('receipt','tasks__request_begin',tenant_id=tenant_id,operation=operation,target_key=target_key,
                key=t('params.key'),request_hash=digest('params'))


def finish(result_value):
    return call('finish','tasks__request_finish',id=t('blocks.receipt.outputs.result.id'),request_hash=digest('params'),result=result_value)


def record(action,list_id,public_id,changes,task_id=None):
    return call('record','tasks__record_change',task_id=task_id,list_id=list_id,public_id=public_id,
         actor=dict(tenant_id=TENANT,member_id=MEMBER,reason='user'),action=action,changes=changes)


get=request('listGet')
leaf(endpoint('listGet',get,LIST_RESULT),dict(command=get),LIST_RESULT,
     [call('view','tasks__list_view',list_id=t('params.command.list_id'))],result('view'),tx=ROOT_TX)
initial=request('listCreate')
new=t('blocks.uuid.outputs.value')
internal=t('blocks.list.outputs.data.id')
leaf(endpoint('listCreate',initial,LIST_RESULT),dict(command=initial,key=KEY),LIST_RESULT,[
    call('tenant','organization__lock_tenant_exclusive',tenant_id=TENANT),call('session','tasks__session'),
    begin('listCreate',TENANT,TENANT),branch('replayed',t('blocks.receipt.outputs.result.replayed'),'prior','uuid'),
    stop(call('prior','tasks__list_view',list_id=t('blocks.receipt.outputs.result.result.id'))),
    uid(),clock(),create('insert','task_list',dict(tenant_id=TENANT,owner_tenant_id=TENANT,owner_member_id=MEMBER,
          name=t('params.command.name'),description=default('params.command.description',''),created_at=NOW,updated_at=NOW)),
    read('list','task_list','id',[cond('tenant_id',TENANT),cond('public_id',new)],'update'),exists('list',LIST),uid('group_id'),
    create('group','task_group',dict(tenant_id=TENANT,list_id=internal,name='默认分组',position=1000),t('blocks.group_id.outputs.value')),
    record('listCreate',internal,new,dict(version=1,group_id=t('blocks.group_id.outputs.value'))),
    finish(dict(id=new,version=1)),call('view','tasks__list_view',list_id=new)],
    responses=dict(prior=result('prior'),view=result('view')),tx=ROOT_TX)

# A list's own activity and outbox belong to its owner partition. The audit
# event records the actual initiator; an external member is an identity pair,
# not a local actor foreign key. Public event payloads contain no list content.
subject=t('subject.tenantId')
activity=t('blocks.activity_id.outputs.value')
detail=dict(tenant_id=ID,actor_tenant_id=ID,actor_member_id=ID,action=OP,activity_id=UUID,list_id=UUID,version=VERSION)
payload=dict(object_id=ID_LIST,action=t('params.action'),version=t('params.version'))
audit_fields=dict(tenant_id=subject,action=t('params.action'),object_type='task_activity',object_key=t('params.activity_id'),
         outcome='success',request_id=t('traceId'),changes=dict(**payload,actor_tenant_id=TENANT,actor_member_id=MEMBER))
leaf('audit__task_list_actor',detail,obj(dict(recorded=BOOL)),[
    branch('local',eq('identity.tenantId',subject),'member','external'),
    stop(node('member','create',db('audit_event',idField='public_id',fields=dict(**audit_fields,actor_member_id=MEMBER)),['uuid'])),
    node('external','create',db('audit_event',idField='public_id',fields=audit_fields),['uuid'])],
    responses={k:dict(recorded=True) for k in ['member','external']})
leaf('platformjobs__task_list_event',detail,obj(dict(recorded=BOOL)),[
    node('event','create',db('outbox_event',idField='event_key',fields=dict(tenant_id=subject,event_type='tasks.changed',
        aggregate_type='task_activity',aggregate_key=t('params.activity_id'),payload=payload)),['uuid'])],dict(recorded=True))

a='params.access.'
lid=t(a+'id')
when=t('params.at')
action=t('params.action')
next_version=t(a+'row_version',p('integer_add',1))
public_list=t(a+'row.public_id')
details=dict(tenant_id=subject,actor_tenant_id=TENANT,actor_member_id=MEMBER,action=action,
        activity_id=activity,list_id=public_list,version=next_version)
leaf('tasks__list_advance',dict(access=ACCESS,action=OP,at=AT,acl=BOOL),RECEIPT,[
    check('resource',eq(a+'tenant_id',subject),LIST),
    branch('scope',t('params.acl'),'acl','normal'),
    update('acl','task_list',dict(updated_at=when),[cond('id',lid),cond('tenant_id',subject),cond('row_version',t(a+'row_version'))],acl_version='1'),
    {**one('acl'),'nextBlock':'activity_id'},
    update('normal','task_list',dict(updated_at=when),[cond('id',lid),cond('tenant_id',subject),cond('row_version',t(a+'row_version'))]),
    one('normal'),uid('activity_id'),
    create('activity','task_activity',dict(tenant_id=subject,actor_tenant_id=TENANT,actor_member_id=MEMBER,
           event_key=activity,list_id=lid,action=action,changes=dict(list_id=public_list,version=next_version)),activity),
    call('audit','audit__task_list_actor',**details),call('event','platformjobs__task_list_event',**details)],
    dict(id=public_list,version=next_version))

list_conditions=[cond('id',lid),cond('tenant_id',subject),cond('row_version',t(a+'row_version'))]
def edit(fields):
    # The shared CAS in list_advance increments row_version exactly once.
    return node('edit','update',db('task_list',fields={**fields,'updated_at':when},conditions=list_conditions),['affected'])


def advance(operation,acl=False):
    return call('advance','tasks__list_advance',access=t('params.access'),action=operation,at=when,acl=acl)


CMD='params.command.'
list_uuid=t(CMD+'list_id')
AUTH='blocks.auth.outputs.result.'
command_types=[]
def write_operation(operation,steps,*,acl=False,extra=None):
    req=request(operation)
    view=operation in ('listUpdate','ownerTransfer')
    group=operation=='groupSave'
    response=LIST_RESULT if view else GROUP if group else MUTATION
    name=endpoint(operation,req,response)
    command_types.append(name+'_write')
    fields=dict(access=ACCESS,command=req,at=AT)
    if extra:fields.update(extra)
    leaf(name+'_write',fields,RECEIPT,[
         check('partition',eq(a+'tenant_id',subject),LIST),
         check('resource',eq(CMD+'list_id',t(a+'row.public_id')),LIST),
         *steps,advance(operation,acl)],
         dict(id=t('blocks.group.outputs.result.id'),version=t('blocks.group.outputs.result.version')) if group else result('advance'))
    # Re-authorize first. Only an exact replay may bypass stale version and
    # transition preconditions, and no response content comes from a receipt.
    bindings={}
    before=[]
    if operation=='listTaskAdd':
        before=[call('task','tasks__task_access',task_id=t(CMD+'task_id')),
              check('task_edit',t('blocks.task.outputs.result.can_edit'),'FORBIDDEN'),
              check('same_tenant',eq(AUTH+'tenant_id',t('blocks.task.outputs.result.tenant_id')),'OWNER_TENANT_MISMATCH')]
        bindings['task_id']=t('blocks.task.outputs.result.id')
    guard=[]
    if operation in ('listRestore','listDelete','ownerTransfer'):
        guard.append(check('owner',eq(AUTH+'role','owner'),'CREATOR_REQUIRED' if operation=='listRestore' else 'FORBIDDEN'))
    if operation=='listRestore':
        guard.extend([branch('removed',t(AUTH+'row.deleted_at','not_null'),'window','archived'),
            {**check('window',cmp(AUTH+'row.deleted_at','gt','datetime',t('blocks.clock.outputs.data.at',
                p('datetime_normalize',dict(subtractDays=30,precision='microsecond')))),'RESTORE_EXPIRED'),'nextBlock':'match'},
            check('archived',t(AUTH+'row.archived_at','not_null'),'VALIDATION')])
    else:
        guard.append(check('available',eq(AUTH+'row.deleted_at',None),LIST))
        if operation!='listDelete':guard.append(check('active',eq(AUTH+'row.archived_at',None),'FORBIDDEN'))
    guard.append(check('match',eq('params.if_match',{'template':'"{{blocks.auth.outputs.result.row_version}}"'}),CAS))
    if operation=='listTaskAdd':
        guard.extend([routine('audience','read_task_list_audience_facts',[list_uuid,t(CMD+'task_id')],'new_recipient'),
           exists('audience','TASK_UNAVAILABLE'),
           branch('expands',eq('blocks.audience.outputs.data.new_recipient','1'),'confirm','write'),
           check('confirm',t(CMD+'confirm_audience_expansion'),'FORBIDDEN')])
    process=[call('auth','tasks__list_authority',list_id=list_uuid),
      check('editor',t(AUTH+'can_edit'),'FORBIDDEN'),*before,
      begin(operation,t(AUTH+'tenant_id'),list_uuid),
      branch('replay',t('blocks.receipt.outputs.result.replayed'),'view' if view else 'historical' if group else None,'clock'),
      clock(),*guard,
      scoped(call('write',name+'_write',command=t('params.command'),access=result('auth'),at=NOW,**bindings),list_uuid,write=True),
      finish(result('write'))]
    output={}
    if view:process.append(call('view','tasks__list_view',list_id=list_uuid))
    elif group:
        process.extend([stop(scoped(call('actual','tasks__list_group_result',list_id=list_uuid,
            group_id=t('blocks.write.outputs.result.id')),list_uuid,write=True)),
            scoped(call('historical','tasks__list_group_result',list_id=list_uuid,
            group_id=t('blocks.receipt.outputs.result.result.id')),list_uuid,write=True)])
        output={'responses':dict(historical=result('historical'),actual=result('actual'))}
    else:output={'responses':dict(replay_yes=dict(id=t('blocks.receipt.outputs.result.result.id'),
              version=t('blocks.receipt.outputs.result.result.version'),replayed=True),finish=dict(**values('write',['id','version']),replayed=False))}
    leaf(name,dict(command=req,key=KEY,if_match=dict(type='string',pattern='^"[1-9][0-9]{0,9}"$')),
         response,process,result('view') if view else None,tx=ROOT_TX,**output)


write_operation('listUpdate',[edit({k:default(CMD+k,t(a+'row.'+k)) for k in ['name','description','icon']})])
write_operation('listArchive',[edit(dict(archived_at=when))],acl=True)
write_operation('listDelete',[edit(dict(deleted_at=when))],acl=True)
write_operation('listRestore',[edit(dict(deleted_at=None,archived_at=None))],acl=True)

nominee='blocks.nominee.outputs.data.'
old_owner=[*owned,cond('subject_kind','member'),cond('subject_tenant_id',subject),cond('subject_member_id',t(a+'owner_member_id'))]
write_operation('ownerTransfer',[
    check('local',eq(CMD+'new_owner.tenant_id',t(a+'facts.tenant_public_id')),'INVALID_OWNER'),
    read('nominee','member','id',[cond('tenant_id',subject),cond('public_id',t(CMD+'new_owner.member_id')),
        cond('account_status','active'),cond('employment_status','active'),cond('deleted_at',None,'ISNULL')]),
    exists('nominee','INVALID_OWNER'),check('different',cmp(nominee+'id','ne','strict',t(a+'owner_member_id')),'INVALID_OWNER'),
    read('account','tenant_account','id',[cond('tenant_id',subject),cond('member_id',t(nominee+'id')),cond('status','active')]),
    exists('account','INVALID_OWNER'),
    update('revoke','task_grant',dict(revoked_at=when,updated_at=when),
          [*owned,cond('subject_kind','member'),cond('subject_member_id',t(nominee+'id')),cond('revoked_at',None,'ISNULL')]),
    read('old','task_grant','id',old_owner,'update'),
    branch('existing',t('blocks.old.outputs.data','not_null'),'promote','uuid'),
    {**update('promote','task_grant',dict(revoked_at=None,role='editor',grantor_member_id=MEMBER,grantor_tenant_id=TENANT,
                updated_at=when),old_owner),'nextBlock':'edit'},
    uid(),create('grant','task_grant',dict(tenant_id=subject,list_id=lid,subject_kind='member',subject_tenant_id=subject,
        subject_member_id=t(a+'owner_member_id'),role='editor',grantor_tenant_id=TENANT,grantor_member_id=MEMBER)),
    edit(dict(owner_member_id=t(nominee+'id')))],acl=True)


# Groups are list-local. Preserve the default group ID when renamed;
# deletion moves bindings to the ungrouped bucket under the list lock.
group_req=request('groupSave')
group_id=t(CMD+'group_id')
group_key=[*owned,cond('public_id',group_id)]
group_fields=dict(name=t(CMD+'name'),position=t(CMD+'position'),updated_at=when)
leaf('tasks__list_save_group',dict(access=ACCESS,command=group_req,at=AT),RECEIPT,[
   branch('edit',t(CMD+'group_id',p('default_value',[None,'missing']),'not_null'),'prior','groups'),
   read('prior','task_group','id row_version',group_key,'update'),exists('prior',LIST),
   update('edit_group','task_group',group_fields,group_key),stop(one('edit_group')),
   node('groups','list',db('task_group',fields=['id'],conditions=owned,limit=100),['datas']),
   check('bounded',cmp('blocks.groups.outputs.datas.length','lt','integer',100),'VALIDATION'),
   uid(),create('create_group','task_group',dict(tenant_id=subject,list_id=lid,created_at=when,**group_fields))],
   responses=dict(edit_group_one=dict(id=group_id,version=t('blocks.prior.outputs.data.row_version',p('integer_add',1))),
        create_group=dict(id=new,version=1)))
leaf('tasks__list_group_result',dict(list_id=UUID,group_id=UUID),GROUP,[
   read('list','task_list','id',[cond('tenant_id',subject),cond('owner_member_id',t('subject.memberId')),
              cond('public_id',ID_LIST),cond('deleted_at',None,'ISNULL')]),exists('list',LIST),
   read('group','task_group','public_id name position row_version',[cond('tenant_id',subject),
     cond('list_id',t('blocks.list.outputs.data.id')),cond('public_id',t('params.group_id'))]),exists('group',LIST)],
   group_view('blocks.group.outputs.data.'))
write_operation('groupSave',[call('group','tasks__list_save_group',command=t('params.command'),access=t('params.access'),at=when)])
def lock_group():
    return [read('group','task_group','id',group_key,'update'),exists('group',LIST)]

in_group=[*owned,cond('group_id',t('blocks.group.outputs.data.id'))]
write_operation('groupDelete',[
   *lock_group(),update('move','task_list_item',dict(group_id=None,updated_at=when),in_group),
   delete('remove','task_group',group_key),one('remove',LIST)])


# Add an existing task under a locked list. Facts reflect the union of all
# active audience sources. Confirmation is mandatory only for a real delta.
leaf('tasks__list_binding_group',dict(access=ACCESS,command=request('listTaskAdd')),obj(dict(id=dict(anyOf=[ID,dict(type='null')]))),[
    branch('present',t(CMD+'group_id',p('default_value',[None,'missing']),'not_null'),'group',None),*lock_group()],
    responses=dict(present_no=dict(id=None),group_exists=dict(id=t('blocks.group.outputs.data.id'))))
tail=read('tail','task_list_item','position',owned,'update')
tail['inputs']['orderBy']=[dict(fieldName='position',direction='DESC'),dict(fieldName='id',direction='DESC')]
leaf('tasks__list_append_rank',dict(access=ACCESS),obj(dict(position=VERSION)),[
     tail,branch('found',t('blocks.tail.outputs.data','not_null'),None,None)],
     responses=dict(found_yes=dict(position=t('blocks.tail.outputs.data.position','json_parse',p('integer_add',1000))),
                    found_no=dict(position=1000)))
binding_key=[*owned,cond('task_id',t('params.task_id'))]
write_operation('listTaskAdd',[
   read('task_row','task_item','id',[cond('tenant_id',subject),cond('id',t('params.task_id')),
         cond('public_id',t(CMD+'task_id')),cond('deleted_at',None,'ISNULL')],'update'),exists('task_row','TASK_UNAVAILABLE'),
   read('duplicate','task_list_item','id',binding_key,'update'),check('distinct',eq('blocks.duplicate.outputs.data',None),CAS),
   call('group','tasks__list_binding_group',access=t('params.access'),command=t('params.command')),
   call('position','tasks__list_append_rank',access=t('params.access')),uid(),create('binding','task_list_item',dict(tenant_id=subject,list_id=lid,task_id=t('params.task_id'),
       group_id=t('blocks.group.outputs.result.id'),position=t('blocks.position.outputs.result.position'),created_at=when,updated_at=when))],acl=True,extra=dict(task_id=ID))

task_internal=t('blocks.task_row.outputs.data.id')
write_operation('listTaskRemove',[
   read('task_row','task_item','id',[cond('tenant_id',subject),cond('public_id',t(CMD+'task_id'))],'update'),
   exists('task_row','TASK_UNAVAILABLE'),
   delete('edges','task_dependency',[*owned,dict(group=True,groupType='OR',
       groups=[cond('predecessor_id',task_internal),cond('successor_id',task_internal)])]),
   delete('remove','task_list_item',[*owned,cond('task_id',task_internal)]),one('remove','TASK_UNAVAILABLE')],acl=True)
leaf('tasks__list_set_rank',dict(list_id=ID,group_id=ID,task_id=UUID,rank=NUM,at=AT),obj(dict(saved=BOOL)),[
    read('task_row','task_item','id',[cond('tenant_id',subject),cond('public_id',t('params.task_id')),
         cond('deleted_at',None,'ISNULL')],'update'),exists('task_row','TASK_UNAVAILABLE'),
    update('rank','task_list_item',dict(position=t('params.rank'),updated_at=when),[cond('tenant_id',subject),
       cond('list_id',ID_LIST),cond('group_id',t('params.group_id')),cond('task_id',task_internal)]),one('rank',CAS)],dict(saved=True))
write_operation('listTaskReorder',[
    *lock_group(),node('size','count',db('task_list_item',conditions=in_group),['total']),
    check('complete',eq('blocks.size.outputs.total',t(CMD+'task_ids.length')),CAS),
    loop('order',t(CMD+'task_ids'),'tasks__list_set_rank',dict(list_id=lid,group_id=t('blocks.group.outputs.data.id'),
         task_id=t('iteration.item'),rank=t('iteration.index',p('integer_add',1)),at=when),'advance',100)])

# Use the checked migration SQL itself to capture transitive table usage.
for migration in ['0037-tasks-visibility','0038-tasks-relation-target']:
    for addition in json.loads((DESIGN/'platform/db/mysql/migrations'/(migration+'.json')).read_text())['additions']:
        fn=addition['name']
        tables=sorted(set(re.findall(r'\{\{base\}\}.`([a-z_]+)`',addition['sql'])))
        if not tables:raise ValueError(fn)
        save(ROOT/'contracts/tasks'/('db-'+fn.replace('_','-')+'.json'),{
            'type':'object','description':'Current member scoped Tasks routing facts, without task content.',
            'x-database-function':'feishu_admin.'+fn,'x-read-tables':tables})


# Resolve candidates by live source relation. Compute the count, page and
# cursor exclusively from re-authorized summaries, including ACL versions.
QUERY=obj(dict(limit=dict(type='integer',minimum=1,maximum=100),cursor=dict(type='string',maxLength=2048),
     search=dict(type='string',maxLength=300),category=dict(enum=['all','created','joined','archived'])))
PAGE=spec('ListPage')
PICK=obj(dict(include=BOOL,value=dict(anyOf=[LIST_RESULT,dict(type='null')])))
OMIT=dict(include=False,value=None)
search=t('params.command.search')
category=CMD+'category'
matching=[cond('id',lid),cond('tenant_id',subject),cond('owner_member_id',t('subject.memberId')),cond('deleted_at',None,'ISNULL'),
    dict(group=True,groupType='OR',groups=[dict(**cond(field,search,'CONTAINS'),optional=True) for field in ['name','description']])]
leaf('tasks__list_query_row',dict(command=QUERY,access=ACCESS),PICK,[
   branch('archive',eq(category,'archived'),'archived','current'),
   read('archived','task_list','id',[*matching,cond('archived_at',None,'NOTNULL')]),
   branch('archived_visible',t('blocks.archived.outputs.data','not_null'),None,None),
   read('current','task_list','id',[*matching,cond('archived_at',None,'ISNULL')]),
   branch('current_visible',t('blocks.current.outputs.data','not_null'),None,None)],
   responses={k+'_visible_'+choice:(dict(include=True,value=summary('params.access.')) if choice=='yes' else OMIT)
          for k in ['archived','current'] for choice in ['yes','no']})
leaf('tasks__list_candidate',dict(list_id=UUID,command=QUERY),PICK,[
   facts(),branch('present',t('blocks.facts.outputs.data','not_null'),'creator',None),
   branch('creator',eq(ASSIGN+'actor_owner','1'),'owned','invited'),
   branch('owned',eq(category,'joined'),None,'cross'),
   branch('invited',eq(category,'created'),None,'cross'),
   call('cross','tasks__list_cross',list_id=ID_LIST),branch('eligible',t('blocks.cross.outputs.result.allowed'),'access',None),
   call('access','tasks__list_access',list_id=ID_LIST),
   scoped(call('matched','tasks__list_query_row',access=result('access'),command=t('params.command')),write=True)],
   responses={**{k:OMIT for k in ['present_no','owned_yes','invited_yes','eligible_no']},
      'matched':values('matched',['include','value'])})
leaf('tasks__list_slice_item',dict(item=LIST_RESULT,index=NUM,limit=NUM),PICK,[
   check('allowed',t('params.item.capabilities.can_read'),LIST)],
   dict(value=t('params.item'),include=cmp('params.index','lt','integer',t('params.limit'))),tx=None)

items_schema=dict(type='array',items=LIST_RESULT,maxItems=1000)
leaf('tasks__list_filter_hash',dict(search=QUERY['properties']['search'],limit=NUM,category=QUERY['properties']['category'],
        items=items_schema),obj(dict(hash=HASH)),[
     check('signed',t('identity.sessionId','not_null'))],dict(hash=digest('params')),tx=None)
cursor_args=dict(scope='listList',filter_hash=t('blocks.filter.outputs.result.hash'))
leaf('tasks__list_offset',dict(cursor=QUERY['properties']['cursor'],filter_hash=HASH),obj(dict(offset=NUM)),[
   branch('first',eq('params.cursor',''),None,'open'),
   call('open','tasks__cursor_open',scope='listList',filter_hash=t('params.filter_hash'),cursor=t('params.cursor'))],
   responses=dict(first_yes=dict(offset=0),open=dict(offset=t('blocks.open.outputs.result.position.offset'))))
def selected(block):
    return t('blocks.'+block+'.outputs.results',p('array_filter',dict(properties=dict(include=dict(const=True)),required=['include'])),
             p('array_map','/value'))
offset='blocks.offset.outputs.result.offset'
page=dict(items=selected('slice'),total_visible=t('params.items.length'))
leaf('tasks__list_page',dict(command=QUERY,items=items_schema),PAGE,[
    call('filter','tasks__list_filter_hash',items=t('params.items'),**{k:t(CMD+k) for k in ['search','limit','category']}),
    call('offset','tasks__list_offset',cursor=t(CMD+'cursor'),filter_hash=t('blocks.filter.outputs.result.hash')),
    loop('slice',t('params.items',p('array_slice',[t(offset),100])),'tasks__list_slice_item',
         dict(index=t('iteration.index'),item=t('iteration.item'),limit=t(CMD+'limit')),'more',100),
    branch('more',t(offset,p('integer_add',t(CMD+'limit')),p('compare',dict(operator='lt',type='integer',value=t('params.items.length')))),'seal',None),
    call('seal','tasks__cursor_seal',**cursor_args,position=dict(offset=t(offset,p('integer_add',t(CMD+'limit')))))],
    responses=dict(more_no=dict(**page,next_cursor=''),seal=dict(**page,next_cursor=t('blocks.seal.outputs.result.cursor'))))
candidate_fields='list_id public_id tenant_id'
leaf(endpoint('listList',QUERY,PAGE),dict(command=QUERY),PAGE,[
    call('session','tasks__session'),
    routine('candidates','read_visible_task_lists',['0'],candidate_fields,1000),
    branch('full',eq('blocks.candidates.outputs.datas.length',1000),'overflow','match'),
    routine('overflow','read_visible_task_lists',[t('blocks.candidates.outputs.datas[999].list_id')],candidate_fields,1000),
    check('budget',eq('blocks.overflow.outputs.datas.length',0),'VALIDATION'),
    loop('match',t('blocks.candidates.outputs.datas'),'tasks__list_candidate',
       dict(list_id=t('iteration.item.public_id'),command=t('params.command')),'page'),
    call('page','tasks__list_page',command=t('params.command'),items=selected('match'))],result('page'),tx=ROOT_TX)


# Empty cursor and search strings are intentional and validated by inputSchema.
for fn,key in [('tasks__list_offset','cursor'),('tasks__list_filter_hash','search')]:
    definition=original(fn)
    definition['params']=[dict(key=k) if k==key else k for k in definition['params']]
    save(F/(fn+'.json'),definition)

