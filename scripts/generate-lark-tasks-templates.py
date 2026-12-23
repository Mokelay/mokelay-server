"""Tasks v2 template fragments.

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


def endpoint(operation,req,res):
    meta=OPS[operation]
    name=Path(meta['targetAssetFile']).stem
    slug='tasks__'+name[len('tasks_'):]
    method=meta['target']['method']
    write=method=='POST'
    match=False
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


TEMPLATE=spec('Template')
PAGE=spec('TemplatePage')
LIST=spec('List')
preview=req('templatePreview')
instantiate=req('templateInstantiate')
instantiate['properties']['name'].update(minLength=1,pattern=r'\S')
code=TEMPLATE['properties']['code']
group=obj(dict(name=dict(type='string',minLength=1,maxLength=100),sample_titles=dict(type='array',maxItems=20,
      items=dict(type='string',minLength=1,maxLength=300))))
definition=spec('fieldCreateRequest')
definition['properties']['name']['minLength']=1
definition['properties']['options'].update(minItems=1,maxItems=20,uniqueItems=True)
definition['oneOf']=[dict(properties=dict(kind=dict(enum=['single','multi'])),required=['options']),
    dict(properties=dict(kind=dict(enum=['text','number','date','person'])),**{'not':dict(required=['options'])})]
structure=obj(dict(groups=dict(type='array',items=group,minItems=1,maxItems=5),fields=dict(type='array',items=definition,maxItems=10)))
save(ROOT/'contracts/tasks/template.structure.json',structure)
catalog=obj(dict(id=UUID,name=dict(type='string',minLength=1,maxLength=100),code=code,version=VERSION,structure=structure))
builtin=obj(dict(code=code,name=dict(type='string'),structure=structure,version=VERSION))
def option(name,labels):
    return dict(name=name,kind='single',options=[dict(label=label,color=color) for label,color in zip(labels,['#168764','#E68A17','#AC4455'])])
def preset(slug,name,groups,fields):
    return dict(code=slug,name=name,version=1,structure=dict(groups=[dict(name=k,sample_titles=v) for k,v in groups],fields=fields))
templates=[
  preset('project','项目管理',[
     ('需求梳理',['整理项目目标与验收标准','确认交付范围和里程碑']),('执行中',['制作首版交付物']),('验收',['邀请团队验收并复盘'])],
     [option('优先级',['低','中','高']),dict(name='计划交付日',kind='date')]),
  preset('meeting','会议待办',[
     ('会前',['汇总议程与背景材料']),('待跟进',['确认会议决议与行动项']),('已跟进',['回顾上次会议待办'])],
     [dict(name='会议日期',kind='date'),dict(name='会议纪要',kind='text')]),
  preset('onboarding','新员工入职',[
     ('入职前',['核对入职资料']),('第一天',['完成设备和账号检查']),('第一周',['与导师确认首周计划','回顾培训与待办'])],
     [dict(name='入职日期',kind='date'),dict(name='导师',kind='person'),option('办理状态',['已办结','办理中','待确认'])])]
# Defaults are Git assets; no reads create tenant data. Stable version-8 IDs
# use a tenant-specific custom SHA-256 namespace. Newest tenant version wins,
# even when the override is disabled, so an old release cannot reappear.
leaf('tasks__template_identity',dict(code=code,tenant=UUID,version=VERSION),obj(dict(hash=HASH)),[
   check('tenant',eq('params.tenant',t('identity.tenantPublicId')),DENY)],dict(hash=digest('params')),tx=None)
def segment(i,j):return t('blocks.hash.outputs.result.hash',p('string_slice',[i,j]))
leaf('tasks__template_segments',dict(code=code,version=VERSION),obj({k:dict(type='string') for k in 'abcde'}),[
   call('hash','tasks__template_identity',tenant=t('identity.tenantPublicId'),code=t('params.code'),version=t('params.version'))],
   dict(a=segment(0,8),b=segment(8,12),c=segment(13,16),d=segment(17,20),e=segment(20,32)),tx=None)
pick=obj(dict(enabled=BOOL,entry=dict(anyOf=[catalog,dict(type='null')])))
latest=read('stored','task_template','public_id name code template_version enabled structure',
      [cond('tenant_id',TENANT),cond('code',t('params.default.code'))],None)
latest['inputs']['orderBy']=[dict(fieldName='template_version',direction='DESC')]
stored='blocks.stored.outputs.data.'
seed='params.default.'
leaf('tasks__template_resolve',{'default':builtin},pick,[
   latest,branch('registered',t('blocks.stored.outputs.data','not_null'),'enabled','parts'),
   branch('enabled',t(stored+'enabled','boolean_value'),None,None),
   call('parts','tasks__template_segments',code=t(seed+'code'),version=t(seed+'version'))],
   responses=dict(enabled_yes=dict(enabled=True,entry=dict(id=t(stored+'public_id'),name=t(stored+'name'),code=t(stored+'code'),
       version=t(stored+'template_version',NUMERIC),structure=t(stored+'structure'))),enabled_no=dict(enabled=False,entry=None),
       parts=dict(enabled=True,entry=dict(code=t(seed+'code'),version=t(seed+'version'),name=t(seed+'name'),structure=t(seed+'structure'),
            id={'template':'{{blocks.parts.outputs.result.a}}-{{blocks.parts.outputs.result.b}}-8{{blocks.parts.outputs.result.c}}-8{{blocks.parts.outputs.result.d}}-{{blocks.parts.outputs.result.e}}'}))))
leaf('tasks__template_candidates',{},obj(dict(entries=dict(type='array',items=catalog,maxItems=3))),[
   call('session','tasks__session'),loop('templates',templates,'tasks__template_resolve',{'default':t('iteration.item')},'complete',3),
   check('complete',eq('blocks.templates.outputs.results.length',3),CAS)],
   dict(entries=t('blocks.templates.outputs.results',p('array_filter',dict(properties=dict(enabled=dict(const=True)))),
       p('array_map','/entry'))))
leaf('tasks__template_project',dict(entry=catalog),TEMPLATE,[
   check('subject',t('identity.memberId','not_null'))],dict(**{k:t('params.entry.'+k) for k in ['id','name','version','code']},
         groups=t('params.entry.structure.groups',p('array_map','/name')),
         sample_titles=t('params.entry.structure.groups',p('array_map','/sample_titles'),'array_flatten')),tx=None)
leaf('tasks__template_pick',dict(entries=dict(type='array',items=catalog,maxItems=3)),catalog,[
    check('available',eq('params.entries.length',1),DENY)],t('params.entries[0]'),tx=None)
leaf('tasks__template_find',dict(template_id=UUID),catalog,[
   call('catalog','tasks__template_candidates'),
   call('match','tasks__template_pick',entries=t('blocks.catalog.outputs.result.entries',
         p('array_filter',dict(required=['id'],properties=dict(id=dict(const=t('params.template_id')))))))],result('match'))
tpl=t(CMD+'template_id')
leaf(endpoint('templateList',obj({}),PAGE),dict(command=obj({})),PAGE,[
   call('catalog','tasks__template_candidates'),
   loop('map',t('blocks.catalog.outputs.result.entries'),'tasks__template_project',dict(entry=t('iteration.item')),'ready',3),
   check('ready',eq('blocks.map.outputs.results.length',t('blocks.catalog.outputs.result.entries.length')),CAS)],
   dict(items=t('blocks.map.outputs.results'),next_cursor='',total_visible=t('blocks.map.outputs.results.length')),tx=ROOT_TX)
leaf(endpoint('templatePreview',preview,TEMPLATE),dict(command=preview),TEMPLATE,[
    call('find','tasks__template_find',template_id=tpl),call('view','tasks__template_project',entry=result('find'))],
    result('view'),tx=ROOT_TX)

# Instantiate synthetic data in this one root transaction. The structure
# schema excludes supplied identities, ACLs, subscriptions and delivery data.
list_id=t('params.list_id')
public_list=t('params.public_id')
group_id=t('params.group_id')
position=t('params.position')
task=t('blocks.task.outputs.data.id')
leaf('tasks__template_task',dict(list_id=ID,group_id=ID,position=NUM,title=dict(type='string',minLength=1,maxLength=300)),
    obj(dict(id=UUID)),[
    uid(),create('create','task_item',dict(tenant_id=TENANT,creator_tenant_id=TENANT,creator_member_id=MEMBER,title=t('params.title'),
        description_ast=[],completion_mode='any')),
    read('task','task_item','id',[cond('tenant_id',TENANT),cond('public_id',new)],'update'),exists('task',CAS),
    uid('link_id'),create('link','task_list_item',dict(tenant_id=TENANT,list_id=list_id,group_id=group_id,task_id=task,
        position=position),t('blocks.link_id.outputs.value')),
    uid('assignment_id'),create('assignment','task_assignment',dict(tenant_id=TENANT,task_id=task,assignee_tenant_id=TENANT,
        assignee_member_id=MEMBER),t('blocks.assignment_id.outputs.value'))],dict(id=new))
rank=t('iteration.index',p('integer_add',1))
leaf('tasks__template_group',dict(list_id=ID,group=group,position=NUM,keep=BOOL),obj(dict(id=UUID)),[
    uid(),create('group','task_group',dict(tenant_id=TENANT,list_id=list_id,name=t('params.group.name'),position=position)),
    branch('samples',t('params.keep'),'row',None),
    read('row','task_group','id',[cond('tenant_id',TENANT),cond('public_id',new)],'update'),exists('row',CAS),
    loop('tasks',t('params.group.sample_titles'),'tasks__template_task',dict(list_id=list_id,group_id=t('blocks.row.outputs.data.id'),
        title=t('iteration.item'),position=rank),'done',20),
    check('done',eq('blocks.tasks.outputs.results.length',t('params.group.sample_titles.length')),CAS)],
    responses=dict(samples_no=dict(id=new),done=dict(id=new)))
leaf('tasks__template_option',dict(field_id=ID,option=definition['properties']['options']['items'],position=NUM),obj(dict(id=UUID)),[
   uid(),create('insert','task_field_option',dict(tenant_id=TENANT,field_id=t('params.field_id'),position=position,
       label=t('params.option.label'),color=t('params.option.color')))],dict(id=new))
leaf('tasks__template_field',dict(list_id=ID,public_id=UUID,field=definition,position=NUM),obj(dict(id=UUID)),[
   uid(),create('definition','task_field',dict(tenant_id=TENANT,name=t('params.field.name'),kind=t('params.field.kind'),
      configuration=dict(creator_tenant_id=TENANT,creator_member_id=MEMBER,origin_list_id=public_list))),
   read('field','task_field','id',[cond('tenant_id',TENANT),cond('public_id',new)],'update'),exists('field',CAS),
   uid('link_id'),create('mount','task_field_mount',dict(tenant_id=TENANT,field_id=t('blocks.field.outputs.data.id'),list_id=list_id,
      position=position),t('blocks.link_id.outputs.value')),
   branch('choices',t('params.field.options',p('default_value',[None,'missing']),'not_null'),'options',None),
   loop('options',t('params.field.options'),'tasks__template_option',dict(field_id=t('blocks.field.outputs.data.id'),
        position=rank,option=t('iteration.item')),'done',20),
   check('done',eq('blocks.options.outputs.results.length',t('params.field.options.length')),CAS)],
   responses=dict(choices_no=dict(id=new),done=dict(id=new)))
internal=t('blocks.list.outputs.data.id')
leaf(endpoint('templateInstantiate',instantiate,LIST),dict(command=instantiate,key=KEY),LIST,[
    call('tenant','organization__lock_tenant_exclusive',tenant_id=TENANT),
    call('find','tasks__template_find',template_id=tpl),
    begin('templateInstantiate',TENANT,tpl),branch('replayed',t('blocks.receipt.outputs.result.replayed'),'prior','uuid'),
    stop(call('prior','tasks__list_view',list_id=t('blocks.receipt.outputs.result.result.id'))),
    uid(),create('insert','task_list',dict(tenant_id=TENANT,owner_tenant_id=TENANT,owner_member_id=MEMBER,name=t(CMD+'name'))),
    read('list','task_list','id',[cond('tenant_id',TENANT),cond('public_id',new)],'update'),exists('list',CAS),
    loop('groups',t('blocks.find.outputs.result.structure.groups'),'tasks__template_group',dict(list_id=internal,
        group=t('iteration.item'),position=rank,keep=t(CMD+'keep_sample_data',p('default_value',[True,'missing']))),'fields',5),
    loop('fields',t('blocks.find.outputs.result.structure.fields'),'tasks__template_field',dict(list_id=internal,
        public_id=new,field=t('iteration.item'),position=rank),'record',10),
    call('record','tasks__record_change',task_id=None,list_id=internal,public_id=new,
       actor=dict(tenant_id=TENANT,member_id=MEMBER,reason='user'),action='templateInstantiate',changes=dict(template_id=tpl,
       template_version=t('blocks.find.outputs.result.version'),version=1)),
    finish(dict(id=new,version=1)),call('view','tasks__list_view',list_id=new)],
    responses=dict(prior=result('prior'),view=result('view')),tx=ROOT_TX)

