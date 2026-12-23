"""Tasks v2 field and option fragments.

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
for migration in ['0040-tasks-relations']:
    for addition in json.loads((DESIGN/'platform/db/mysql/migrations'/(migration+'.json')).read_text())['additions']:
        fn=addition['name']
        if fn=='read_task_notification_target': continue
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

def replay():
    return t('blocks.receipt.outputs.result.replayed')
historical='blocks.receipt.outputs.result.result.'

FIELD=spec('Field')
FIELD_PAGE=spec('FieldPage')
VALUE=spec('FieldValue')
INVALID='FIELD_VALUE_INVALID'
FIELDS=spec('Task')['properties']['fields']
CURRENT=t('params.list_id')
DEFINITION=t('params.field_id')
TASK_ID=t('params.task_id')
VISIBLE=obj(dict(fields=FIELDS))
SOURCE='blocks.source.outputs.data.'
SOURCE_FIELDS='id public_id tenant_id configuration kind name row_version'
CAP=original('tasks__list_access')['resultSchema']
def join(table,alias,key,**mapping):
    return dict(type='inner',table='feishu_admin.'+table,alias=alias,localField=key,foreignField='id',
          fields=[{'field':column,'as':name} for name,column in mapping.items()])
def page(name,table,fields,conditions,relations,order='id'):
    return node(name,'page',db(table,fields=fields.split(),conditions=conditions,relations=relations,page=1,pageSize=100,
            orderBy=[dict(fieldName=order,direction='ASC')]),['datas','hasNextPage'])
def items(name,table,fields,conditions,order='id',limit=101):
    return node(name,'list',db(table,fields=fields.split(),conditions=conditions,
            orderBy=[dict(fieldName=order,direction='ASC')],limit=limit),['datas'])
def task_scoped(block):
    return delegate(block,'tasks__field_task_scope',dict(task_id=TASK_ID),True)
def owned(block,list_id=CURRENT):
    return delegate(block,'tasks__field_scope',dict(list_id=list_id),True)
def authorized(path='blocks.access.outputs.result.'):
    return dict(id=t(path+'id'),tenant_id=t(path+'tenant_id'),public_id=t(path+'row.public_id'),kind='list',version=t(path+'row_version'),
            owner=eq(path+'role','owner'),owner_member_id=t(path+'owner_member_id'))
leaf('tasks__field_scope',dict(list_id=UUID),obj(dict(tenantId=ID,memberId=ID)),[
    call('list','tasks__list_subject',list_id=CURRENT,subject='owner')],result('list'))
leaf('tasks__field_task_scope',dict(task_id=UUID),obj(dict(tenantId=ID,memberId=ID)),[
    call('task','tasks__task_subject',task_id=TASK_ID)],result('task'))
VISIBLE_INPUT=dict(task_id=UUID,list_ids=dict(type='array',items=UUID,maxItems=100,uniqueItems=True))
leaf('tasks__field_visibility',dict(list_id=UUID),obj(dict(allowed=BOOL,list_id=UUID)),[
    call('visibility','tasks__list_visibility',list_id=CURRENT)],
    dict(allowed=t('blocks.visibility.outputs.result.can_read'),list_id=CURRENT))
leaf('tasks__field_visible_locked',VISIBLE_INPUT,VISIBLE,[
    branch('any',cmp('params.list_ids.length','gt','integer',0),'task',None),
    read('task','task_item','id',[cond('tenant_id',subject),cond('public_id',TASK_ID),cond('deleted_at',None,'ISNULL')],None),
    exists('task',TASK),
    page('lists','task_list_item','list_id',[cond('tenant_id',subject),cond('task_id',t('blocks.task.outputs.data.id')),
        cond('visible.public_id',t('params.list_ids'),'IN'),cond('visible.deleted_at',None,'ISNULL')],[join('task_list','visible','list_id')]),
    check('bounded',eq('blocks.lists.outputs.hasNextPage',False),CHECK),
    branch('joined',cmp('blocks.lists.outputs.datas.length','gt','integer',0),'mounts',None),
    items('mounts','task_field_mount','field_id',[cond('tenant_id',subject),
         cond('list_id',t('blocks.lists.outputs.datas',p('array_map','/list_id')),'IN')],limit=1000),
    check('complete',cmp('blocks.mounts.outputs.datas.length','lt','integer',1000),CHECK),
    branch('mounted',cmp('blocks.mounts.outputs.datas.length','gt','integer',0),'fields',None),
    page('fields','task_field_value','value',[cond('tenant_id',subject),cond('task_id',t('blocks.task.outputs.data.id')),
         cond('field_id',t('blocks.mounts.outputs.datas',p('array_map','/field_id'),'array_unique'),'IN'),
         cond('definition.deleted_at',None,'ISNULL')],[join('task_field','definition','field_id',field_id='public_id')]),
    check('all',eq('blocks.fields.outputs.hasNextPage',False),CHECK)],
    responses=dict(any_no=dict(fields=[]),joined_no=dict(fields=[]),mounted_no=dict(fields=[]),
          all=dict(fields=t('blocks.fields.outputs.datas'))))
leaf('tasks__visible_fields',VISIBLE_INPUT,VISIBLE,[
   call('task','tasks__task_visibility',task_id=TASK_ID),check('read',t('blocks.task.outputs.result.can_read'),TASK),
   loop('scope',t('params.list_ids'),'tasks__field_visibility',dict(list_id=t('iteration.item')),'view',100),
   task_scoped(call('view','tasks__field_visible_locked',task_id=TASK_ID,list_ids=t('blocks.scope.outputs.results',
         p('array_filter',dict(properties=dict(allowed=dict(const=True)),required=['allowed'])),p('array_map','/list_id'))))],
   result('view'))


# Metadata can be shared across lists, but a list detail projection only
# discloses its own mount. Field IDs, not labels, are the stable identity.
definition=t(SOURCE+'id')
target=t(CMD+'list_id')
field=t(CMD+'field_id')
own=[cond('tenant_id',subject)]
visible=[*own,cond('deleted_at',None,'ISNULL')]
attached=[*own,cond('list_id',key)]
mount=[*attached,cond('field_id',definition)]
item='iteration.item'
leaf('tasks__field_view',dict(access=permission,field_id=UUID),FIELD,[
   read('source','task_field',SOURCE_FIELDS,[*visible,cond('public_id',DEFINITION)]),exists('source',DENY),
   read('mount','task_field_mount','id',mount),exists('mount',DENY),
   items('options','task_field_option','public_id label color',[*own,cond('field_id',definition)],order='position'),
   check('size',cmp('blocks.options.outputs.datas.length','le','integer',100),CHECK)],
   dict(id=DEFINITION,name=t(SOURCE+'name'),kind=t(SOURCE+'kind'),version=t(SOURCE+'row_version',NUMERIC),mounted_list_ids=[public],
        options=t('blocks.options.outputs.datas',p('array_map',dict(fields={k:dict(pointer='/'+v)
           for k,v in [('id','public_id'),('label','label'),('color','color')]})))))
leaf('tasks__field_page',dict(access=permission),FIELD_PAGE,[
   page('mounts','task_field_mount','id',[*attached,cond('field.deleted_at',None,'ISNULL')],
        [join('task_field','field','field_id',field_id='public_id')],order='position'),
   check('bounded',eq('blocks.mounts.outputs.hasNextPage',False),CHECK),
   loop('view',t('blocks.mounts.outputs.datas'),'tasks__field_view',dict(access=ACCESS,field_id=t(item+'.field_id')),'count',100),
   check('count',eq('blocks.mounts.outputs.datas.length',t('blocks.view.outputs.results.length')),CAS)],
   dict(items=t('blocks.view.outputs.results'),next_cursor='',total_visible=t('blocks.view.outputs.results.length')))
list_query=obj(dict(list_id=UUID))
leaf(endpoint('fieldList',list_query,FIELD_PAGE),dict(command=list_query),FIELD_PAGE,[
    call('access','tasks__list_access',list_id=target),owned(call('view','tasks__field_page',access=authorized()),target)],
    result('view'),tx=ROOT_TX)

create_req=req('fieldCreate')
create_req['properties']['name'].update(minLength=1,pattern=r'\S')
options=create_req['properties']['options']
options.update(minItems=1,uniqueItems=True)
options['items']['properties']['label'].update(minLength=1,pattern=r'\S')
options['items']['properties']['color'].update(pattern='^#[0-9a-fA-F]{6}$')
create_req['oneOf']=[dict(properties=dict(kind=dict(enum=['single','multi'])),required=['options']),
    dict(properties=dict(kind=dict(enum=['text','number','date','person'])),**{'not':dict(required=['options'])})]
update_req=req('fieldUpdate')
update_req['properties']['name'].update(minLength=1,pattern=r'\S')
update_req['properties']['kind']=FIELD['properties']['kind']
mount_req=req('fieldMount')
remove_req=req('fieldOptionRemove')
remove_req['oneOf']=[dict(properties=dict(strategy=dict(const='replace')),required=['replacement_id']),
        dict(properties=dict(strategy=dict(enum=['clear','reject_if_used'])),**{'not':dict(required=['replacement_id'])})]
value_req=req('fieldValueSet')
value_req['properties']['value']['oneOf']=[dict(properties=dict(kind=dict(const=k)),required=[prop],maxProperties=2)
    for k,prop in [('text','text'),('number','number'),('date','date'),('person','person'),('single','option_id'),('multi','option_ids')]]
value_req['properties']['value']['properties']['option_ids'].update(minItems=1,uniqueItems=True)
fn_req={'fieldCreate':create_req,'fieldUpdate':update_req,'fieldMount':mount_req,'fieldValueSet':value_req,'fieldOptionRemove':remove_req}
leaf('tasks__field_create_option',dict(field_id=ID,option=options['items'],position=NUM),obj(dict(saved=BOOL)),[
   uid(),create('save','task_field_option',dict(tenant_id=subject,field_id=DEFINITION,label=t('params.option.label'),
                                          color=t('params.option.color'),position=t('params.position')))],dict(saved=True))
leaf('tasks__field_unique_labels',dict(options=options),obj(dict(labels=dict(type='array',items=dict(type='string')))),[
    check('valid',t('identity.memberId','not_null'))],
    dict(labels=t('params.options',p('array_map','/label'),'array_unique')),tx=None)
categories=[cond('tenant_id',subject),cond('list_id',key)]
def check_mount_limit():
    return [node('capacity','count',db('task_field_mount',conditions=categories),['total']),
            check('bounded',cmp('blocks.capacity.outputs.total','lt','integer',100),CHECK)]
def add_mount():
    return [uid('link'),create('mount','task_field_mount',dict(tenant_id=subject,list_id=key,field_id=definition,
           position=t('blocks.capacity.outputs.total',p('integer_add',1))),t('blocks.link.outputs.value'))]
def advance(action):
    return call('advance','tasks__grant_advance',access=ACCESS,action=action,at=when)
leaf('tasks__field_create_write',dict(access=permission,command=create_req,at=AT),RECEIPT,[
    *check_mount_limit(),uid(),create('create','task_field',dict(tenant_id=subject,name=t(CMD+'name'),kind=t(CMD+'kind'),
       configuration=dict(creator_tenant_id=TENANT,creator_member_id=MEMBER,origin_list_id=public),created_at=when,updated_at=when)),
    read('source','task_field','id',[*own,cond('public_id',new)],'update'),exists('source',DENY),
    branch('choices',exists_param(CMD+'options'),'labels','link'),
    call('labels','tasks__field_unique_labels',options=t(CMD+'options')),check('unique',eq('blocks.labels.outputs.result.labels.length',t(CMD+'options.length')),CHECK),
    loop('options',t(CMD+'options'),'tasks__field_create_option',
          dict(field_id=definition,option=t(item),position=t('iteration.index',p('integer_add',1))),'link',100),
    *add_mount(),advance('fieldCreate')],dict(id=new,version=1))

def locked_source():
    return [read('source','task_field',SOURCE_FIELDS,[*visible,cond('public_id',field)],'update'),exists('source',DENY)]
def attached_source():
    return [read('mounted','task_field_mount','id',mount,'update'),exists('mounted',DENY)]
def manages():
    # A field creator must still have an editable mount. Ownership transfer
    # delegates management to the current owner of the original list.
    return [branch('creator',eq(SOURCE+'configuration.creator_member_id',MEMBER),'managed','original'),
       check('original',eq(SOURCE+'configuration.origin_list_id',public),DENY),check('owner',t(access+'owner'),DENY),
       check('managed',eq(SOURCE+'tenant_id',subject),DENY)]
def revision():
    return [cas(SOURCE+'row_version')]
field_key=[*own,cond('id',definition),cond('row_version',t(SOURCE+'row_version'))]
leaf('tasks__field_update_write',dict(access=permission,command=update_req,if_match=MATCH,at=AT),RECEIPT,[
    *locked_source(),*attached_source(),*manages(),*revision(),
    branch('kind',exists_param(CMD+'kind'),'immutable','edit'),
    check('immutable',eq(CMD+'kind',t(SOURCE+'kind')),'TYPE_IMMUTABLE'),
    update('edit','task_field',dict(name=t(CMD+'name'),updated_at=when),field_key),one('edit'),
    call('record','tasks__grant_record',access=ACCESS,action='fieldUpdate',version=t(SOURCE+'row_version',p('integer_add',1)))],
    dict(id=field,version=t(SOURCE+'row_version',p('integer_add',1))))
leaf('tasks__field_mount_write',dict(access=permission,source_access=permission,command=mount_req,at=AT),RECEIPT,[
    *locked_source(),check('manager',eq(SOURCE+'configuration.creator_member_id',MEMBER),DENY),
    check('same',eq('params.source_access.tenant_id',subject),'OWNER_TENANT_MISMATCH'),
    read('present','task_field_mount','id',mount,'update'),
    branch('add',t(CMD+'mounted'),'confirm','detach'),
    check('confirm',t(CMD+'confirm_audience_expansion'),DENY),check('fresh',eq('blocks.present.outputs.data',None),CAS),
    *check_mount_limit(),*add_mount(),
    {**advance('fieldMount'),'nextBlock':None},
    delete('detach','task_field_mount',mount),one('detach'),
    {**advance('fieldMount'),'uuid':'detached'}],
    responses={k:dict(id=field,version=t(access+'version',p('integer_add',1))) for k in ['advance','detached']})


# Validate the chosen union arm against its live definition and option set.
# One task/field row is shared by every mount and guarded by the task CAS.
value=t(CMD+'value')
typ=CMD+'value.kind'
task=t('params.task')
task_id=t('params.task.id')
task_key=[*own,cond('id',task_id),cond('row_version',t('params.task.version'))]
binding=[*own,cond('task_id',task_id),cond('field_id',definition)]
choice=[*own,cond('field_id',definition)]
leaf('tasks__field_value_write',dict(access=permission,task=permission,command=value_req,at=AT),RECEIPT,[
   *locked_source(),*attached_source(),
   read('relation','task_list_item','id',[*attached,cond('task_id',task_id)]),exists('relation',DENY),
   check('kind',eq(SOURCE+'kind',t(typ)),INVALID),
   branch('single',eq(typ,'single'),'option','multi'),
   read('option','task_field_option','id',[*choice,cond('public_id',t(CMD+'value.option_id'))]),
   {**exists('option',INVALID),'nextBlock':'existing'},
   branch('multi',eq(typ,'multi'),'choices','existing'),
   node('choices','count',db('task_field_option',conditions=[*choice,cond('public_id',t(CMD+'value.option_ids'),'IN')]),['total']),
   check('valid',eq('blocks.choices.outputs.total',t(CMD+'value.option_ids.length')),INVALID),
   read('existing','task_field_value','id public_id row_version',binding,'update'),
   branch('exists',t('blocks.existing.outputs.data','not_null'),'replace','uuid'),
   update('replace','task_field_value',dict(value=value,updated_at=when),binding),
   {**one('replace'),'nextBlock':'bump'},
   uid(),create('insert','task_field_value',dict(tenant_id=subject,task_id=task_id,field_id=definition,value=value,updated_at=when)),
   update('bump','task_item',dict(updated_at=when),task_key),one('bump'),
   call('event','tasks__grant_record',access=task,action='fieldValueSet',version=t('params.task.version',p('integer_add',1)))],
   dict(id=t('params.task.public_id'),version=t('params.task.version',p('integer_add',1))))

def route(operation):
    target_list=target
    blocks=[]
    if operation!='fieldCreate':
        blocks.extend([routine('route','read_task_field_editor',[field,t(CMD+'task_id') if operation=='fieldValueSet' else None],
             'list_public_id'),exists('route',DENY)])
        target_list=t('blocks.route.outputs.data.list_public_id')
    if operation=='fieldMount':
        blocks.extend([call('source','tasks__list_access',list_id=target_list),check('manager',t('blocks.source.outputs.result.can_edit'),DENY)])
        target_list=target
    blocks.extend([call('access','tasks__list_access',list_id=target_list),
            check('editor',t('blocks.access.outputs.result.can_edit'),DENY)])
    if operation=='fieldMount':
        blocks.append(check('partition',eq('blocks.source.outputs.result.tenant_id',t('blocks.access.outputs.result.tenant_id')),'OWNER_TENANT_MISMATCH'))
    if operation=='fieldValueSet':
        blocks.extend([call('task','tasks__task_access',task_id=t(CMD+'task_id')),
          check('task_editor',t('blocks.task.outputs.result.can_edit'),DENY),
          check('partition',eq('blocks.task.outputs.result.tenant_id',t('blocks.access.outputs.result.tenant_id')),DENY)])
    return blocks,target_list

def operation(name):
    command=fn_req[name]
    returns_field=name in ['fieldCreate','fieldUpdate']
    response=FIELD if returns_field else MUTATION
    uuid=endpoint(name,command,response)
    target_path=target if name=='fieldCreate' else t(CMD+'task_id') if name=='fieldValueSet' else field
    root_steps,list_id=route(name)
    root_steps.extend([begin(name,t('blocks.access.outputs.result.tenant_id'),target_path),
         branch('replay',replay(),'prior' if returns_field else None,'clock')])
    outputs={}
    if returns_field:
        root_steps.append(stop(owned(call('prior','tasks__field_view',access=authorized(),field_id=t(historical+'id')),list_id)))
    root_steps.append(clock())
    extra={}
    if name in ['fieldCreate','fieldMount']:root_steps.append(cas('blocks.access.outputs.result.row_version'))
    if name=='fieldValueSet':
        root_steps.extend([cas('blocks.task.outputs.result.row_version'),
            branch('person',eq(typ,'person'),'verify','write'),
            call('verify','tasks__grant_member',identity=t(CMD+'value.person'))])
        q='blocks.task.outputs.result.'
        extra['task']=dict(id=t(q+'id'),tenant_id=t(q+'tenant_id'),kind='task',public_id=t(CMD+'task_id'),version=t(q+'row_version'),
                   owner=t(q+'can_delete'),owner_member_id=t(q+'facts.creator_member_id'))
    if name=='fieldUpdate':extra['if_match']=t('params.if_match')
    if name=='fieldMount':extra['source_access']=authorized('blocks.source.outputs.result.')
    if name=='fieldOptionRemove':
        root_steps.extend([owned(call('plan','tasks__field_option_plan',command=t('params.command'),access=authorized(),
             if_match=t('params.if_match')),list_id),
             loop('check_tasks',t('blocks.plan.outputs.result.rows'),'tasks__field_option_authorize',
                  dict(row=t('iteration.item')),'write',1000)])
        extra['plan']=result('plan')
    root_steps.extend([owned(call('write','tasks__field_option_write' if name=='fieldOptionRemove' else 'tasks__field_value_write' if name=='fieldValueSet' else uuid+'_write',
                access=authorized(),command=t('params.command'),at=NOW,**extra),list_id),finish(result('write'))])
    if returns_field:
        root_steps.append(owned(call('view','tasks__field_view',access=authorized(),field_id=t('blocks.write.outputs.result.id')),list_id))
        outputs=dict(prior=result('prior'),view=result('view'))
    else:
        outputs=dict(replay_yes=dict(id=t(historical+'id'),version=t(historical+'version'),replayed=True),
         finish=dict(**values('write',['id','version']),replayed=False))
    leaf(uuid,dict(command=command,key=KEY,if_match=MATCH),response,root_steps,responses=outputs,tx=ROOT_TX)
for name in fn_req:operation(name)


# Planning keeps the field lock until commit. The second phase re-authorizes
# all affected tasks, including tasks no longer attached to this list, before
# the first value is changed. No skipped or truncated rewrite is accepted.
requested_option=t(CMD+'option_id')
replacement=t(CMD+'replacement_id')
revision_path='params.plan.version'
match_id=dict(const=requested_option)
references=dict(type='object',required=['value'],properties=dict(value=dict(anyOf=[
    dict(required=['option_id'],properties=dict(option_id=match_id)),
    dict(required=['option_ids'],properties=dict(option_ids=dict(contains=match_id)))])))
plan_schema=obj(dict(id=ID,version=ID,rows=dict(type='array',maxItems=1000,items=dict(type='object'))))
refs=page('refs','task_field_value','id task_id field_id row_version value',choice,[
   join('task_item','task','task_id',task_public_id='public_id',creator='creator_member_id',task_version='row_version')],order='task_id')
refs['inputs']['pageSize']=1000
leaf('tasks__field_option_plan',dict(access=permission,command=remove_req,if_match=MATCH),plan_schema,[
   *locked_source(),*attached_source(),*manages(),*revision(),
   read('option','task_field_option','id',[*choice,cond('public_id',requested_option)],'update'),exists('option',INVALID),
   branch('replacement',eq(CMD+'strategy','replace'),'other','refs'),
   check('other',cmp(CMD+'replacement_id','ne','strict',requested_option),INVALID),
   read('substitute','task_field_option','id',[*choice,cond('public_id',replacement)]),exists('substitute',INVALID),
   refs,check('all',eq('blocks.refs.outputs.hasNextPage',False),CHECK)],
   dict(id=definition,version=t(SOURCE+'row_version'),rows=t('blocks.refs.outputs.datas',p('array_filter',references))))
row='params.row.'
task_public=t(row+'task_public_id')
leaf('tasks__field_option_authorize',dict(row=dict(type='object')),obj(dict(allowed=BOOL)),[
   call('visible','tasks__task_visibility',task_id=task_public),check('editor',t('blocks.visible.outputs.result.can_edit'),DENY),
   call('access','tasks__task_access',task_id=task_public),check('locked',t('blocks.access.outputs.result.can_edit'),DENY),
   check('version',eq(row+'task_version',t('blocks.access.outputs.result.row_version')),CAS)],dict(allowed=True))
leaf('tasks__field_option_item',dict(command=remove_req,id=UUID),obj(dict(id=dict(anyOf=[UUID,dict(type='null')]))),[
    branch('affected',eq('params.id',requested_option),'replace',None),
    branch('replace',eq(CMD+'strategy','replace'),None,None)],
    responses=dict(affected_no=dict(id=t('params.id')),replace_yes=dict(id=replacement),replace_no=dict(id=None)),tx=None)
leaf('tasks__field_option_remap',dict(command=remove_req,ids=dict(type='array',items=UUID,maxItems=100)),
    obj(dict(ids=dict(type='array',items=UUID,maxItems=100))),[
    loop('choices',t('params.ids'),'tasks__field_option_item',dict(command=t('params.command'),id=t(item)),'mapped',100),
    check('mapped',eq('blocks.choices.outputs.results.length',t('params.ids.length')),CAS)],
    dict(ids=t('blocks.choices.outputs.results',p('array_filter',dict(required=['id'],properties=dict(id=UUID))),
         p('array_map','/id'),'array_unique')),tx=None)
ref_key=[*own,cond('id',t(row+'id')),cond('task_id',t(row+'task_id')),cond('field_id',t(row+'field_id')),
        cond('row_version',t(row+'row_version'))]
ref_task=[*own,cond('id',t(row+'task_id')),cond('row_version',t(row+'task_version'))]
task_auth=dict(tenant_id=subject,id=t(row+'task_id'),public_id=task_public,kind='task',
          version=t(row+'task_version'),owner=eq(row+'creator',MEMBER),owner_member_id=t(row+'creator'))
leaf('tasks__field_option_apply',dict(row=dict(type='object'),command=remove_req,at=AT),obj(dict(updated=BOOL)),[
   branch('single',eq(row+'value.kind','single'),'replace','map'),
   branch('replace',eq(CMD+'strategy','replace'),'rewrite','remove'),
   update('rewrite','task_field_value',dict(value=dict(kind='single',option_id=replacement),updated_at=when),ref_key),
   {**one('rewrite'),'nextBlock':'bump'},
   call('map','tasks__field_option_remap',command=t('params.command'),ids=t(row+'value.option_ids')),
   branch('more',cmp('blocks.map.outputs.result.ids.length','gt','integer',0),'multi','remove'),
   update('multi','task_field_value',dict(value=dict(kind='multi',option_ids=t('blocks.map.outputs.result.ids')),updated_at=when),ref_key),
   {**one('multi'),'nextBlock':'bump'},
   delete('remove','task_field_value',ref_key),one('remove'),
   update('bump','task_item',dict(updated_at=when),ref_task),one('bump'),
   call('event','tasks__grant_record',access=task_auth,action='fieldOptionRemove',version=t(row+'task_version',p('integer_add',1)))],
   dict(updated=True))
leaf('tasks__field_option_write',dict(command=remove_req,access=permission,plan=plan_schema,at=AT),RECEIPT,[
   branch('restrict',eq(CMD+'strategy','reject_if_used'),'unused','apply'),
   check('unused',eq('params.plan.rows.length',0),'OPTION_IN_USE'),
   loop('apply',t('params.plan.rows'),'tasks__field_option_apply',
        dict(row=t(item),command=t('params.command'),at=when),'delete',1000),
   delete('delete','task_field_option',[*own,cond('field_id',t('params.plan.id')),cond('public_id',requested_option)]),one('delete'),
   update('bump','task_field',dict(updated_at=when),[*own,cond('id',t('params.plan.id')),cond('row_version',t(revision_path))]),
   one('bump'),call('event','tasks__grant_record',access=ACCESS,action='fieldOptionRemove',version=t(revision_path,p('integer_add',1)))],
   dict(id=field,version=t(revision_path,p('integer_add',1))))

