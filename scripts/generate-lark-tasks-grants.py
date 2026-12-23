"""Tasks v2 sharing and access request fragments.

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


def resolve_schema(schema):
    if isinstance(schema,list): return [resolve_schema(v) for v in schema]
    if not isinstance(schema,dict):return schema
    if '$ref' in schema:return resolve_schema(SPECS[schema['$ref'].split('/')[-1]])
    return {k:resolve_schema(v) for k,v in schema.items() if k not in ['example','default'] and (k!='description' or isinstance(v,dict))}


def spec(key):
    return resolve_schema(SPECS[key])


def begin(operation,tenant_id,target_key):
    return call('receipt','tasks__request_begin',tenant_id=tenant_id,operation=operation,target_key=target_key,
                key=t('params.key'),request_hash=digest('params'))


def finish(result_value):
    return call('finish','tasks__request_finish',id=t('blocks.receipt.outputs.result.id'),request_hash=digest('params'),result=result_value)


# Use the checked migration SQL itself to capture transitive table usage.
for migration in ['0039-tasks-grants']:
    for addition in json.loads((DESIGN/'platform/db/mysql/migrations'/(migration+'.json')).read_text())['additions']:
        fn=addition['name']
        tables=sorted(set(re.findall(r'\{\{base\}\}.`([a-z_]+)`',addition['sql'])))
        if not tables:raise ValueError(fn)
        save(ROOT/'contracts/tasks'/('db-'+fn.replace('_','-')+'.json'),{
            'type':'object','description':'Current member scoped Tasks routing facts, without task content.',
            'x-database-function':'feishu_admin.'+fn,'x-read-tables':tables})


def endpoint(operation,req,res):
    meta=OPS[operation]
    name=Path(meta['targetAssetFile']).stem
    slug='tasks__'+name[len('tasks_'):]
    method=meta['target']['method']
    write=method=='POST'
    match=write and operation!='accessRequestCreate'
    headers={}
    args=dict(command=t('request.body' if write else 'request.query'))
    if write:
        headers['Idempotency-Key']=KEY
        args['key']=t('request.header["Idempotency-Key"]')
    if match:
        headers['If-Match']=dict(type='string',pattern='^"[1-9][0-9]{0,9}"$')
        args['if_match']=t('request.header["If-Match"]')
    fields=[dict(key=k) for k in req['properties']]
    if operation=='candidateList':
        for field in fields:
            name_field=field['key']
            if name_field not in ("limit","search","cursor"): continue
            field['processors']=[p('default_value',[dict(limit=30,category='all',search='',cursor='')[name_field],'missing'])]
            if name_field=='limit':field['processors'].append(NUMERIC)
    save(ROOT/'apis'/(name+'.json'),dict(schemaVersion=2,module='tasks',uuid=meta['reservedDslUuid'],
        alias=operation,method=method,request=dict(header=list(headers),query=[] if write else fields,body=fields if write else []),
        inputSchema=obj(dict(header=obj(headers),query=obj({}) if write else req,body=req if write else obj({}))),
        resultSchema=res,blocks=graph([call('command',slug,**args)]),response=result('command')))
    for kind,schema in [('request',req),('response',res)]:
        save(ROOT/'contracts/tasks'/(name[len('tasks_'):]+'.'+kind+'.json'),schema)
    return slug



TASK='TASK_UNAVAILABLE'
DENY='FORBIDDEN'
CHECK='VALIDATION'
ROLE=dict(enum=['editor','viewer'])
KIND=dict(enum=['task','list'])
CMD='params.command.'
TARGET_FIELDS=dict(task_id=UUID,list_id=UUID)
IDENTITY=spec('Identity')
GRANT=spec('Grant')
MUTATION=spec('Mutation')
GRANT_PAGE=spec('GrantPage')
CANDIDATE=spec('Candidate')
CANDIDATE_PAGE=spec('CandidatePage')
REQUEST=spec('AccessRequest')
MATCH=dict(type='string',pattern='^"[1-9][0-9]{0,9}"$')
auth='blocks.authority.outputs.result.'
subject=t('subject.tenantId')
actor=t('identity.memberId')
when=t('params.at')
direct=t('params.public_id')
grant_id=t(CMD+'grant_id')
new=t('blocks.uuid.outputs.value')
CURRENT='blocks.current.outputs.data.'
access='params.access.'
permission=obj(dict(id=ID,tenant_id=ID,public_id=UUID,kind=KIND,version=ID,owner=BOOL,owner_member_id=ID))
ACCESS=t('params.access')
key=t(access+'id')
kind=t(access+'kind')
public=t(access+'public_id')

def req(name):
    definition=spec(name+'Request')
    paths=re.findall(r'\{(\w+)\}',OPS[name]['canonicalOperation'])
    definition['properties'].update({k:UUID for k in paths})
    definition['required']=[*paths,*definition.get('required',[])]
    return definition

def target_schema(fields=None,required=None):
    return dict(type='object',properties={**TARGET_FIELDS,**(fields or {})},required=required or [],additionalProperties=False,
       oneOf=[dict(required=[k]) for k in TARGET_FIELDS])

def exists_param(path):
    return t(path,p('default_value',[None,'missing']),'not_null')

def delegate(block,resolver,params,write=False):
    block['inputs']['writeScope' if write else 'readScope']=dict(fragmentUuid=resolver,params=params)
    return block

def write(block):
    return delegate(block,'tasks__grant_subject',dict(kind=t(auth+'kind'),public_id=t(auth+'public_id')),True)

def cas(path):
    return check('cas',eq('params.if_match',{'template':'"{{'+path+'}}"'}),CAS)

def optional_fields(fn,*keys):
    definition=original(fn)
    definition['params']=[dict(key=k) if k in keys else k for k in definition['params']]
    save(F/(fn+'.json'),definition)

def target_view(name):
    q='blocks.'+name+'.outputs.result.'
    return dict(id=t(q+'id'),tenant_id=t(q+'tenant_id'),public_id=t(CMD+name+'_id'),kind=name,
         owner=t(q+'can_delete') if name=='task' else eq(q+'role','owner'),version=t(q+'row_version'),
         owner_member_id=t(q+('facts.creator_member_id' if name=='task' else 'owner_member_id')))

leaf('tasks__grant_authority',dict(command={**target_schema(),'additionalProperties':True}),permission,[
   branch('target',exists_param(CMD+'task_id'),'task','list'),
   call('task','tasks__task_access',task_id=t(CMD+'task_id')),stop(check('edit_task',t('blocks.task.outputs.result.can_edit'),DENY)),
   call('list','tasks__list_access',list_id=t(CMD+'list_id')),check('edit_list',t('blocks.list.outputs.result.can_edit'),DENY)],
   responses=dict(edit_task=target_view('task'),edit_list=target_view('list')))
leaf('tasks__grant_subject',dict(kind=KIND,public_id=UUID),obj(dict(tenantId=ID,memberId=ID)),[
   branch('target',eq('params.kind','task'),'task','list'),
   stop(call('task','tasks__task_subject',task_id=direct)),call('list','tasks__list_subject',list_id=direct,subject='owner')],
   responses=dict(task=result('task'),list=result('list')))
def authority():
    return call('authority','tasks__grant_authority',command=t('params.command'))

# Stable member and group projections return public IDs only. The grant UUID,
# version and role are read again on replay after an edit-authority check.
row='params.row.'
projection={k:t(row+k) for k in ['role','subject_kind']}
projection.update(id=t(row+'public_id'),version=t(row+'row_version',NUMERIC))
def format_row(kind_name,member):
    return {**projection,kind_name+'_id':direct,
        **(dict(identity=dict(tenant_id=t(row+'tenant_public_id'),member_id=t(row+'member_public_id'))) if member
           else dict(conversation_id=t(row+'conversation_public_id')))}
leaf('tasks__grant_project',dict(kind=KIND,public_id=UUID,row=dict(type='object')),GRANT,[
    branch('task',eq('params.kind','task'),'task_member','list_member'),
    branch('task_member',eq(row+'subject_kind','member'),None,None),
    branch('list_member',eq(row+'subject_kind','member'),None,None)],
    responses={k+'_member_'+suffix:format_row(k,suffix=='yes') for k in ['task','list'] for suffix in ['yes','no']},tx=None)
rows='blocks.facts.outputs.datas'
leaf('tasks__grant_page',dict(access=permission),GRANT_PAGE,[
   routine('facts','read_task_grant_facts',[kind,public],'id public_id subject_kind role row_version tenant_public_id member_public_id conversation_public_id',101),
   check('budget',cmp(rows+'.length','le','integer',100),CHECK),
   loop('map',t(rows),'tasks__grant_project',dict(kind=kind,public_id=public,row=t('iteration.item')),'complete',100),
   check('complete',eq('blocks.map.outputs.results.length',t(rows+'.length')),CAS)],
   dict(items=t('blocks.map.outputs.results'),next_cursor='',total_visible=t(rows+'.length')))
leaf(endpoint('grantList',target_schema(),GRANT_PAGE),dict(command=target_schema()),GRANT_PAGE,[
   call('authority','tasks__grant_authority',command=t('params.command')),
   call('view','tasks__grant_page',access=result('authority'))],result('view'),tx=ROOT_TX)
leaf('tasks__grant_view',dict(access=permission,grant_id=UUID),GRANT,[
   call('page','tasks__grant_page',access=ACCESS),
   call('pick','tasks__grant_pick',rows=t('blocks.page.outputs.result.items',p('array_filter',
        dict(type='object',properties=dict(id=dict(const=t('params.grant_id'))),required=['id']))))],result('pick'))
leaf('tasks__grant_pick',dict(rows=dict(type='array',items=GRANT,maxItems=1)),GRANT,[
   check('found',eq('params.rows.length',1),DENY)],t('params.rows[0]'),tx=None)

# Mutate in the owner's partition. Never use the owner as the actor.
def event_detail(k):
    return dict(tenant_id=subject,event_type='tasks.changed',aggregate_type='task_activity',
       aggregate_key=direct,payload=dict(action=t('params.action'),object_id=t('params.target'),kind=t('params.kind'),version=t('params.version')))
params=dict(public_id=UUID,target=UUID,kind=KIND,action=OP,version=VERSION)
event=event_detail('activity')
leaf('platformjobs__task_grant_event',params,obj(dict(recorded=BOOL)),[
     node('event','create',db('outbox_event',idField='event_key',fields=event),['uuid'])],dict(recorded=True))
audit_fields=dict(tenant_id=subject,action=t('params.action'),object_type='task_activity',object_key=direct,
     outcome='success',request_id=t('traceId'),changes=dict(**event['payload'],actor_tenant_id=TENANT,actor_member_id=MEMBER))
leaf('audit__task_grant_actor',params,obj(dict(recorded=BOOL)),[
    branch('local',eq('identity.tenantId',subject),'member','external'),
    stop(node('member','create',db('audit_event',idField='public_id',fields=dict(**audit_fields,actor_member_id=MEMBER)),['uuid'])),
    node('external','create',db('audit_event',idField='public_id',fields=audit_fields),['uuid'])],
    responses={k:dict(recorded=True) for k in ['member','external']})
detail=dict(public_id=new,target=public,kind=kind,action=t('params.action'),version=t('params.version'))
fields=dict(tenant_id=subject,actor_tenant_id=TENANT,actor_member_id=MEMBER,event_key=new,action=t('params.action'),
    changes=dict(object_id=public,version=t('params.version')))
leaf('tasks__grant_record',dict(access=permission,action=OP,version=VERSION),obj(dict(recorded=BOOL)),[
    check('tenant',eq(access+'tenant_id',subject),DENY),uid(),
    branch('target',eq(access+'kind','task'),'task','list'),
    {**create('task','task_activity',dict(**fields,task_id=key)),'nextBlock':'audit'},
    create('list','task_activity',dict(**fields,list_id=key)),
    call('audit','audit__task_grant_actor',**detail),call('outbox','platformjobs__task_grant_event',**detail)],dict(recorded=True))
where=[cond('tenant_id',subject),cond('id',key),cond('row_version',t(access+'version'))]
leaf('tasks__grant_advance',dict(access=permission,action=OP,at=AT),obj(dict(recorded=BOOL)),[
    check('partition',eq(access+'tenant_id',subject),DENY),
    check('member',eq(access+'owner_member_id',t('subject.memberId')),DENY),
    branch('is_task',eq(access+'kind','task'),'task','list'),
    update('task','task_item',dict(updated_at=when),where),
    {**one('task'),'nextBlock':'record'},
    update('list','task_list',dict(updated_at=when),where,acl_version='1'),one('list'),
    call('record','tasks__grant_record',access=ACCESS,action=t('params.action'),version=t(access+'version',p('integer_add',1)))],dict(recorded=True))


nullable=dict(anyOf=[ID,dict(type='null')])
party=obj(dict(subject_kind=dict(enum=['member','group']),tenant_id=nullable,member_id=nullable,conversation_id=nullable))
person=t('params.identity')
issuer='blocks.target.outputs.result.'
def requested_member():
    return dict(subject_kind='member',conversation_id=None,tenant_id=t(issuer+'tenant_id'),member_id=t(issuer+'member_id'))
leaf('tasks__grant_member',dict(identity=IDENTITY),party,[
   call('target','contacts__target_candidate',target=person),
   branch('local',eq(issuer+'tenant_id',TENANT),None,'sender'),
   delegate(call('sender','tasks__list_policy'),'tasks__task_caller_scope',{}),
   check('permits',t('blocks.sender.outputs.result.allowed'),'EXTERNAL_DISABLED'),
   delegate(call('other','tasks__list_policy'),'tasks__task_assignee_subject',dict(target=person)),
   check('enabled',t('blocks.other.outputs.result.allowed'),'EXTERNAL_DISABLED')],
   responses=dict(local_yes=requested_member(),enabled=requested_member()))

upsert={**req('grantUpsert'), 'allOf':[
    dict(oneOf=[dict(required=[k]) for k in TARGET_FIELDS]),
    dict(oneOf=[dict(properties=dict(subject_kind=dict(const='member')),required=['identity'],**{'not':dict(required=['conversation_id'])}),
               dict(properties=dict(subject_kind=dict(const='group')),required=['conversation_id'],**{'not':dict(required=['identity'])})])]}
leaf('tasks__grant_party',dict(command=upsert),party,[
    branch('member',eq(CMD+'subject_kind','member'),'person','room'),
    stop(call('person','tasks__grant_member',identity=t(CMD+'identity'))),
    routine('room','read_task_group_facts',[t(CMD+'conversation_id')],'conversation_id'),exists('room',DENY)],
    responses=dict(person=values('person',party['properties']),room_exists=dict(subject_kind='group',
          tenant_id=None,member_id=None,conversation_id=t('blocks.room.outputs.data.conversation_id'))))

# The target row is locked first. A re-invitation revives the unique edge
# instead of adding a duplicate. Only an owner may edit a current role.
s='params.party.'
binding=dict(tenant_id=subject,subject_kind=t(s+'subject_kind'),subject_tenant_id=t(s+'tenant_id'),
        subject_member_id=t(s+'member_id'),conversation_id=t(s+'conversation_id'))
edge_fields=dict(grantor_tenant_id=TENANT,grantor_member_id=MEMBER,role=t('params.role'),updated_at=when)
for shape in ['task','list']:
    selector=[cond('tenant_id',subject),cond(shape+'_id',key)]
    columns='id public_id role row_version revoked_at'
    leaf('tasks__grant_save_'+shape,dict(access=permission,party=party,role=ROLE,at=AT),RECEIPT,[
       branch('member',eq(s+'subject_kind','member'),'member_edge','group_edge'),
       {**read('member_edge','task_grant',columns,[*selector,cond('subject_member_id',t(s+'member_id'))],'update'),
           'nextBlock':'member_present'},
       branch('member_present',t('blocks.member_edge.outputs.data','not_null'),'edit_member','uuid'),
       stop(call('edit_member','tasks__grant_edit',access=ACCESS,row=t('blocks.member_edge.outputs.data'),role=t('params.role'),at=when)),
       read('group_edge','task_grant',columns,[*selector,cond('conversation_id',t(s+'conversation_id'))],'update'),
       branch('group_present',t('blocks.group_edge.outputs.data','not_null'),'edit_group','uuid'),
       stop(call('edit_group','tasks__grant_edit',access=ACCESS,row=t('blocks.group_edge.outputs.data'),role=t('params.role'),at=when)),
       uid(),create('create','task_grant',{**binding,**edge_fields,shape+'_id':key})],
       responses=dict(edit_member=values('edit_member',['id','version']),edit_group=values('edit_group',['id','version']),
             create=dict(id=new,version=1)))
leaf('tasks__grant_edit',dict(access=permission,row=dict(type='object'),role=ROLE,at=AT),RECEIPT,[
   branch('active',eq(row+'revoked_at',None),'owner','update'),check('owner',t(access+'owner'),DENY),
   update('update','task_grant',dict(**edge_fields,revoked_at=None),
          [cond('tenant_id',subject),cond('id',t(row+'id')),cond('row_version',t(row+'row_version'))]),one('update')],
   dict(id=t(row+'public_id'),version=t(row+'row_version',p('integer_add',1))))
leaf('tasks__grant_save',dict(access=permission,party=party,role=ROLE,at=AT),RECEIPT,[
   check('partition',eq(access+'tenant_id',subject),DENY),
   check('external_owner',cmp(s+'member_id','ne','strict',t(access+'owner_member_id')),DENY),
   branch('is_task',eq(access+'kind','task'),'task','list'),
   *[stop(call(k,'tasks__grant_save_'+k,access=ACCESS,party=t('params.party'),role=t('params.role'),at=when)) for k in ['task','list']]],
   responses=dict(task=result('task'),list=result('list')))
leaf('tasks__grant_write',dict(access=permission,party=party,role=ROLE,at=AT),RECEIPT,[
    call('save','tasks__grant_save',access=ACCESS,party=t('params.party'),role=t('params.role'),at=when),
    call('next','tasks__grant_advance',access=ACCESS,action='grantUpsert',at=when)],result('save'))
def replay():
    return t('blocks.receipt.outputs.result.replayed')
historical='blocks.receipt.outputs.result.result.'
leaf(endpoint('grantUpsert',upsert,GRANT),dict(command=upsert,key=KEY,if_match=MATCH),GRANT,[
    authority(),begin('grantUpsert',t(auth+'tenant_id'),t(auth+'public_id')),
    branch('replay',replay(),'prior','cas'),
    stop(call('prior','tasks__grant_view',access=result('authority'),grant_id=t(historical+'id'))),
    cas(auth+'version'),call('party','tasks__grant_party',command=t('params.command')),clock(),
    write(call('write','tasks__grant_write',access=result('authority'),party=result('party'),role=t(CMD+'role'),at=NOW)),
    finish(result('write')),call('view','tasks__grant_view',access=result('authority'),grant_id=t('blocks.write.outputs.result.id'))],
    responses=dict(prior=result('prior'),view=result('view')),tx=ROOT_TX)

# A grant UUID routes to an object. Authority and grant revision are checked
# again under lock, and independent access sources keep their notifications.
revoke=req('grantRevoke')
FRESH='blocks.edge.outputs.data.'
def edge_target(k):
    return dict(**{k+'_id':t('blocks.'+k+'.outputs.data.public_id')})
leaf('tasks__grant_route',dict(grant_id=UUID),target_schema(),[
   read('edge','task_grant','task_id list_id',[cond('tenant_id',TENANT),cond('public_id',t('params.grant_id'))],None),
   exists('edge',DENY),branch('kind',t(FRESH+'task_id','not_null'),'task','list'),
   *[block for k in ['task','list'] for block in [read(k,'task_item' if k=='task' else 'task_list','public_id',
       [cond('tenant_id',TENANT),cond('id',t(FRESH+k+'_id'))],None),stop(exists(k,DENY))]]],
   responses=dict(task_exists=edge_target('task'),list_exists=edge_target('list')))
leaf('tasks__grant_cancel_notice',dict(id=ID,at=AT),obj(dict(cancelled=BOOL)),[
   update('cancel','task_notification',dict(state='cancelled',updated_at=when),[cond('id',t('params.id')),
           cond('state','pending'),cond('tenant_id',subject)])],dict(cancelled=eq('blocks.cancel.outputs.affected',1)))
leaf('tasks__grant_revoke_write',dict(access=permission,grant_id=UUID,if_match=MATCH,at=AT),RECEIPT,[
   read('edge','task_grant','id task_id list_id row_version',[cond('tenant_id',subject),cond('public_id',t('params.grant_id')),
      cond('revoked_at',None,'ISNULL')],'update'),exists('edge',DENY),cas(FRESH+'row_version'),
   branch('kind',eq(access+'kind','task'),'task','list'),
   {**check('task',eq(FRESH+'task_id',key),DENY),'nextBlock':'revoke'},
   check('list',eq(FRESH+'list_id',key),DENY),
   update('revoke','task_grant',dict(revoked_at=when,updated_at=when),
       [cond('tenant_id',subject),cond('id',t(FRESH+'id')),cond('row_version',t(FRESH+'row_version'))]),one('revoke'),
   routine('orphans','read_task_orphan_notifications',[t('params.grant_id')],'notification_id',1000),
   check('bounded',cmp('blocks.orphans.outputs.datas.length','lt','integer',1000),CHECK),
   loop('cancel',t('blocks.orphans.outputs.datas'),'tasks__grant_cancel_notice',
        dict(id=t('iteration.item.notification_id'),at=when),'advance'),
   call('advance','tasks__grant_advance',access=ACCESS,action='grantRevoke',at=when)],
   dict(id=t('params.grant_id'),version=t(FRESH+'row_version',p('integer_add',1))))
leaf(endpoint('grantRevoke',revoke,MUTATION),dict(command=revoke,key=KEY,if_match=MATCH),MUTATION,[
   call('session','tasks__session'),call('target','tasks__grant_route',grant_id=grant_id),
   call('authority','tasks__grant_authority',command=result('target')),check('owner',t(auth+'owner'),DENY),
   begin('grantRevoke',t(auth+'tenant_id'),grant_id),branch('replay',replay(),None,'clock'),
   clock(),write(call('write','tasks__grant_revoke_write',access=result('authority'),grant_id=grant_id,if_match=t('params.if_match'),at=NOW)),
   finish(result('write'))],
   responses=dict(replay_yes=dict(id=grant_id,version=t(historical+'version'),replayed=True),
      finish=dict(id=grant_id,version=t('blocks.write.outputs.result.version'),replayed=False)),tx=ROOT_TX)


# Shape-union responses must use a single expression on every graph exit.
for fn in ['tasks__grant_route','tasks__grant_project']:
    definition=original(fn)
    out=fn+'_result'
    leaf(out,dict(value=definition['resultSchema']),definition['resultSchema'],[
        check('valid',t('params.value','not_null'),CHECK)],t('params.value'),tx=None)
    responses=definition['responses']
    for name,value in list(responses.items()):
        for block in definition['blocks']:
            for node_def in block.get('nodes',[block]):
                if node_def['uuid']==name:node_def['nextBlock']='output_'+name
        definition['blocks'].append(stop(call('output_'+name,out,value=value)))
        del responses[name]
        responses['output_'+name]=result('output_'+name)
    save(F/(fn+'.json'),definition)


# Requesters holding only a UUID get neither a content view nor an arbitrary
# owner scope. The resolver is restricted to one live list's request methods.
list_uuid=t('params.list_id')
ROUTE='blocks.route.outputs.data.'
ACCESS_ROUTE='tenant_id owner_member_id list_id'
def request_route():
    return routine('route','read_task_access_request_route',[list_uuid],ACCESS_ROUTE)
def request_scope(block,write=True,list_id=list_uuid):
    return delegate(block,'tasks__grant_request_subject',dict(list_id=list_id),write)
leaf('tasks__grant_request_subject',dict(list_id=UUID),obj(dict(tenantId=ID,memberId=ID)),[
    request_route(),exists('route',LIST)],dict(tenantId=t(ROUTE+'tenant_id'),memberId=t(ROUTE+'owner_member_id')))
def request_owner_lock(name):
    return request_scope(call(name,'organization__lock_tenant_exclusive',tenant_id=t(ROUTE+'tenant_id')))
leaf('tasks__grant_request_access',dict(list_id=UUID),obj(dict(tenant_id=ID)),[
   request_route(),exists('route',LIST),
   branch('local',eq(ROUTE+'tenant_id',TENANT),'lock','order'),
   {**call('lock','organization__lock_tenant_exclusive',tenant_id=TENANT),'nextBlock':'session'},
   branch('order',cmp('identity.tenantId','lt','integer',t(ROUTE+'tenant_id')),'caller_first','owner_first'),
   call('caller_first','organization__lock_tenant_exclusive',tenant_id=TENANT),
   {**request_owner_lock('owner_last'),'nextBlock':'caller'},
   request_owner_lock('owner_first'),call('caller_last','organization__lock_tenant_exclusive',tenant_id=TENANT),
   delegate(call('caller','tasks__list_policy'),'tasks__task_caller_scope',{}),
   check('outbound',t('blocks.caller.outputs.result.allowed'),LIST),
   request_scope(call('owner','tasks__list_policy'),False),check('inbound',t('blocks.owner.outputs.result.allowed'),LIST),
   call('session','tasks__session')],dict(tenant_id=t(ROUTE+'tenant_id')))
req_create=req('accessRequestCreate')
req_decide=req('accessRequestDecide')
requested=t(CMD+'list_id')
list_row='blocks.list.outputs.data.'
rid=t(CMD+'request_id')
request_cols='id public_id requested_role state row_version requester_tenant_id requester_member_id'
def lock_request_list():
    return [read('list','task_list','id owner_member_id row_version',[cond('tenant_id',subject),cond('public_id',list_uuid),
       cond('owner_member_id',t('subject.memberId')),cond('deleted_at',None,'ISNULL'),cond('archived_at',None,'ISNULL')],'update'),
       exists('list',LIST)]
requester=[cond('tenant_id',subject),cond('list_id',t(list_row+'id')),cond('requester_tenant_id',TENANT),
           cond('requester_member_id',MEMBER)]
def req_view(path,public_id):
    return dict(id=t(path+'public_id'),version=t(path+'row_version',NUMERIC),list_id=public_id,state=t(path+'state'),
             requested_role=t(path+'requested_role'))
list_scope=dict(id=t(list_row+'id'),kind='list',public_id=list_uuid,tenant_id=subject,version=t(list_row+'row_version'),
    owner=False,owner_member_id=t('subject.memberId'))
leaf('tasks__request_write',dict(list_id=UUID,role=ROLE,at=AT),RECEIPT,[
    *lock_request_list(),
    check('other',cmp(list_row+'owner_member_id','ne','strict',MEMBER),LIST),
    read('current','task_access_request',request_cols,[*requester,cond('state','pending')],'update'),
    branch('reuse',t('blocks.current.outputs.data','not_null'),None,'uuid'),
    uid(),create('request','task_access_request',dict(tenant_id=subject,list_id=t(list_row+'id'),requester_tenant_id=TENANT,
      requester_member_id=MEMBER,requested_role=t('params.role'),created_at=when,updated_at=when)),
    uid('notice_id'),create('notice','task_notification',dict(tenant_id=subject,list_id=t(list_row+'id'),recipient_tenant_id=subject,
      recipient_member_id=t('subject.memberId'),kind='access_request',event_key=new),t('blocks.notice_id.outputs.value')),
    call('record','tasks__grant_record',access=list_scope,action='accessRequestCreate',version=1)],
    responses=dict(reuse_yes=dict(id=t(CURRENT+'public_id'),version=t(CURRENT+'row_version',NUMERIC)),record=dict(id=new,version=1)))
leaf('tasks__request_current',dict(list_id=UUID,request_id=UUID),REQUEST,[
    *lock_request_list(),read('current','task_access_request',request_cols,[*requester,cond('public_id',t('params.request_id'))]),
    exists('current',LIST)],req_view(CURRENT,list_uuid))
def current_request(name,path):
    return request_scope(call(name,'tasks__request_current',list_id=requested,request_id=t(path+'id')),list_id=requested)
leaf(endpoint('accessRequestCreate',req_create,REQUEST),dict(command=req_create,key=KEY),REQUEST,[
    call('authorization','tasks__grant_request_access',list_id=requested),
    begin('accessRequestCreate',t('blocks.authorization.outputs.result.tenant_id'),requested),
    branch('replay',replay(),'prior','clock'),stop(current_request('prior',historical)),
    clock(),request_scope(call('write','tasks__request_write',list_id=requested,role=t(CMD+'requested_role'),at=NOW),list_id=requested),
    finish(result('write')),current_request('current','blocks.write.outputs.result.')],
    responses=dict(prior=result('prior'),current=result('current')),tx=ROOT_TX)
leaf('tasks__grant_decision',dict(decision=dict(enum=['approve','reject'])),obj(dict(state=dict(enum=['approved','rejected']))),[
    branch('accept',eq('params.decision','approve'),None,None)],
    responses=dict(accept_yes=dict(state='approved'),accept_no=dict(state='rejected')),tx=None)
R='blocks.request.outputs.data.'
decision='blocks.decision.outputs.result.state'
decided_target=t(ROUTE+'list_public_id')
locked=[cond('tenant_id',TENANT),cond('list_id',t(auth+'id')),cond('public_id',rid)]
leaf('tasks__request_decide_write',dict(access=permission,request_id=UUID,request=dict(type='object'),decision=dict(enum=['approved','rejected']),at=AT),RECEIPT,[
   check('owner',t(access+'owner'),DENY),
   update('request','task_access_request',dict(state=t('params.decision'),decided_at=when,updated_at=when),[
      cond('tenant_id',subject),cond('list_id',key),cond('public_id',t('params.request_id')),cond('state','pending'),
      cond('row_version',t('params.request.row_version'))]),one('request'),
   branch('allow',eq('params.decision','approved'),'grant','record'),
   call('grant','tasks__grant_save',access=ACCESS,party=dict(subject_kind='member',conversation_id=None,
        tenant_id=t('params.request.requester_tenant_id'),member_id=t('params.request.requester_member_id')),
        role=t('params.request.requested_role'),at=when),
   {**call('advance','tasks__grant_advance',access=ACCESS,action='accessRequestDecide',at=when),'nextBlock':'uuid'},
   call('record','tasks__grant_record',access=ACCESS,action='accessRequestDecide',version=t('params.request.row_version',p('integer_add',1))),
   uid(),create('notice','task_notification',dict(tenant_id=subject,list_id=key,recipient_tenant_id=t('params.request.requester_tenant_id'),
      recipient_member_id=t('params.request.requester_member_id'),kind='access_decision',event_key=new))],
   dict(id=t('params.request_id'),version=t('params.request.row_version',p('integer_add',1))))
def decision_ref(path):
    return dict(id=rid,version=t(path+'row_version',NUMERIC))
leaf(endpoint('accessRequestDecide',req_decide,REQUEST),dict(command=req_decide,key=KEY,if_match=MATCH),REQUEST,[
    call('session','tasks__session'),
    routine('route','read_task_request_facts',[rid],'list_public_id requester_tenant_public_id requester_member_public_id'),
    exists('route',DENY),call('authority','tasks__grant_authority',command=dict(list_id=decided_target)),
    check('owner',t(auth+'owner'),DENY),
    read('request','task_access_request',request_cols,locked,'update'),exists('request',DENY),
    begin('accessRequestDecide',TENANT,rid),
    call('decision','tasks__grant_decision',decision=t(CMD+'decision')),
    branch('replay',replay(),'current','pending'),
    branch('pending',eq(R+'state','pending'),'cas','same'),
    check('same',eq(R+'state',t(decision)),CAS),
    {**dict(finish(decision_ref(R)),uuid='reuse'),'nextBlock':'current'},
    cas(R+'row_version'),branch('approve',eq(decision,'approved'),'party','clock'),
    call('party','tasks__grant_member',identity=dict(tenant_id=t(ROUTE+'requester_tenant_public_id'),
          member_id=t(ROUTE+'requester_member_public_id'))),
    check('member',eq('blocks.party.outputs.result.member_id',t(R+'requester_member_id')),DENY),
    clock(),write(call('write','tasks__request_decide_write',access=result('authority'),request_id=rid,
       request=t('blocks.request.outputs.data'),decision=t(decision),at=NOW)),
    finish(result('write')),read('current','task_access_request',request_cols,locked),exists('current',DENY)],
    req_view(CURRENT,decided_target),tx=ROOT_TX)


# Contacts owns profile visibility and relationship freshness. Apply Tasks
# policy only after the authorized directory snapshot, before counting rows.
candidate=target_schema(dict(search=dict(type='string',maxLength=300),cursor=dict(type='string',maxLength=2048),
    limit=dict(type='integer',minimum=1,maximum=100)),['search','cursor','limit'])
PICK=obj(dict(include=BOOL,value=dict(anyOf=[CANDIDATE,dict(type='null')])))
OMIT=dict(include=False,value=None)
CARDS=dict(type='array',items=dict(type='object'),maxItems=200)
ITEMS=dict(type='array',items=CANDIDATE,maxItems=200)
leaf('tasks__candidate_combine',dict(parts=dict(type='array',items=CARDS,maxItems=2)),obj(dict(cards=CARDS)),[
   check('subject',t('identity.memberId','not_null'))],dict(cards=t('params.parts','array_flatten')),tx=None)
profile='params.card.'
def candidate_view(invite):
    return dict(include=True,value=dict(identity=t(profile+'identity'),display_name=t(profile+'display_name'),
       external=t(profile+'external'),can_invite=invite,reason='' if invite else 'self'))
match_name=p('text_match',dict(query=t('params.search'),mode='contains'))
leaf('tasks__candidate_public',dict(card=dict(type='object'),search=dict(type='string',maxLength=300)),PICK,[
   
   branch('display',t(profile+'display_name',match_name),'external','name'),
   branch('name',t(profile+'name',match_name),'external',None),
   branch('external',t(profile+'external'),'caller','self'),
   delegate(call('caller','tasks__list_policy'),'tasks__task_caller_scope',{}),
   branch('outbound',t('blocks.caller.outputs.result.allowed'),'peer',None),
   delegate(call('peer','tasks__list_policy'),'tasks__task_assignee_subject',dict(target=t(profile+'identity'))),
   branch('inbound',t('blocks.peer.outputs.result.allowed'),'self',None),
   branch('self',eq(profile+'identity.member_id',t('identity.memberPublicId')),None,None)],
   responses=dict(name_no=OMIT,outbound_no=OMIT,inbound_no=OMIT,
        self_yes=candidate_view(False),self_no=candidate_view(True)))
optional_fields('tasks__candidate_public','search')
leaf('tasks__candidate_slice',dict(index=NUM,limit=NUM,item=CANDIDATE),PICK,[
   check('subject',t('identity.memberId','not_null'))],
   dict(include=cmp('params.index','lt','integer',t('params.limit')),value=t('params.item')),tx=None)
leaf('tasks__candidate_filter',dict(access=permission,limit=NUM,search=dict(type='string'),items=ITEMS),obj(dict(hash=HASH)),[
   check('subject',t('identity.memberId','not_null'))],dict(hash=digest('params')),tx=None)
optional_fields('tasks__candidate_filter','search')
leaf('tasks__candidate_offset',dict(cursor=dict(type='string'),filter_hash=HASH),obj(dict(offset=NUM)),[
    branch('first',eq('params.cursor',''),None,'open'),
    call('open','tasks__cursor_open',scope='candidateList',filter_hash=t('params.filter_hash'),cursor=t('params.cursor'))],
    responses=dict(first_yes=dict(offset=0),open=dict(offset=t('blocks.open.outputs.result.position.offset'))))
optional_fields('tasks__candidate_offset','cursor')
def selected(block):
    return t('blocks.'+block+'.outputs.results',p('array_filter',dict(properties=dict(include=dict(const=True)),required=['include'])),
             p('array_map','/value'))
offset='blocks.offset.outputs.result.offset'
page=dict(items=selected('slice'),total_visible=t('params.items.length'))
leaf('tasks__candidate_page',dict(command=candidate,access=permission,items=ITEMS),CANDIDATE_PAGE,[
    call('filter','tasks__candidate_filter',items=t('params.items'),access=ACCESS,search=t(CMD+'search'),limit=t(CMD+'limit')),
    call('offset','tasks__candidate_offset',cursor=t(CMD+'cursor'),filter_hash=t('blocks.filter.outputs.result.hash')),
    loop('slice',t('params.items',p('array_slice',[t(offset),100])),'tasks__candidate_slice',
         dict(index=t('iteration.index'),item=t('iteration.item'),limit=t(CMD+'limit')),'more',100),
    branch('more',t(offset,p('integer_add',t(CMD+'limit')),p('compare',dict(operator='lt',type='integer',value=t('params.items.length')))),'seal',None),
    call('seal','tasks__cursor_seal',scope='candidateList',filter_hash=t('blocks.filter.outputs.result.hash'),
         position=dict(offset=t(offset,p('integer_add',t(CMD+'limit')))))],
    responses=dict(more_no=dict(**page,next_cursor=''),seal=dict(**page,next_cursor=t('blocks.seal.outputs.result.cursor'))))
leaf('tasks__candidate_length',dict(terms=dict(type='array',items=dict(type='string'),maxItems=1)),obj(dict(matches=dict(type='array'))),[
   check('session',t('identity.memberId','not_null'))],
   dict(matches=t('params.terms',p('array_filter',dict(type='string',maxLength=256)))),tx=None)
leaf(endpoint('candidateList',candidate,CANDIDATE_PAGE),dict(command=candidate),CANDIDATE_PAGE,[
    authority(),call('terms','tasks__candidate_length',terms=[t(CMD+'search')]),
    branch('bounded_term',eq('blocks.terms.outputs.result.matches.length',1),'local','empty'),
    stop(call('empty','tasks__candidate_page',command=t('params.command'),access=result('authority'),items=[])),
    call('local','contacts__member_list',department_id=None,include_descendants=False,q='',limit=100,cursor=None),
    check('bounded',eq('blocks.local.outputs.result.next_cursor',None),CHECK),
    call('external','contacts__external_list',q='',limit=100,cursor=None),
    check('complete',eq('blocks.external.outputs.result.next_cursor',None),CHECK),
    call('combined','tasks__candidate_combine',parts=[t('blocks.local.outputs.result.items'),t('blocks.external.outputs.result.items')]),
    loop('pick',t('blocks.combined.outputs.result.cards'),'tasks__candidate_public',dict(card=t('iteration.item'),search=t(CMD+'search')),'page',200),
    call('page','tasks__candidate_page',command=t('params.command'),access=result('authority'),items=selected('pick'))],responses=dict(empty=result('empty'),page=result('page')),tx=ROOT_TX)

