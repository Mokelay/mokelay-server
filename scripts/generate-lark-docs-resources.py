"""Build Docs resource and lifecycle JSON DSL from the canonical operation mapping."""
import json, os, re
from copy import deepcopy
from pathlib import Path
from messenger_dsl import (DB, F, ID, ROOT, ROOT_TX, TX, UUID, branch, call, check, clock, cond, eq, exists, graph,
                           leaf as write_leaf, node, obj, original, p, read, result, save, t, values)

DESIGN=Path(os.getenv('LARK_SPEC_ROOT',Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
from docs_dsl_contracts import authored
SPECS,CATALOG=authored(DESIGN)
OPS={o['operationId']:o for o in json.loads((DESIGN/'platform/dsl/operation-manifest.json').read_text())['operations'] if o['module']=='docs'}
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

CAS='VERSION_CONFLICT'
CHECK='VALIDATION'
DENY='FORBIDDEN'
MISSING='RESOURCE_UNAVAILABLE'
CONFLICT='IDEMPOTENCY_CONFLICT'
ANY=dict(type='object')
ALLOWED=obj(dict(allowed=BOOL))
ID_NULL=dict(anyOf=[ID,dict(type='null')])
UUID_NULL=dict(anyOf=[UUID,dict(type='null')])
AT_NULL=dict(anyOf=[AT,dict(type='null')])
T='blocks.receipt.outputs.result.result.'
CMD='params.command.'
RID=t(CMD+'resource_id')
SID=t(CMD+'space_id')
NEW=t('blocks.uuid.outputs.value')
OWNER=[cond('tenant_id',TENANT)]
ST=t('subject.tenantId')
lock=call('lock','organization__lock_tenant_exclusive',tenant_id=TENANT)
session=call('session','docs__session')
item=t('iteration.item')
S='blocks.space.outputs.data.'
R='blocks.resource.outputs.data.'
A='blocks.access.outputs.result.'
SM='doc_space_member'
DS='doc_space'
DR='doc_resource'
MR='managed_resource'
R_FIELDS='id public_id tenant_id managed_resource_id space_id parent_id kind title owner_member_id shortcut_target_id state break_inheritance comment_role copy_role download_role external_allowed trashed_at trash_batch original_parent_id purge_after current_file_version row_version created_at updated_at'
S_FIELDS='id public_id tenant_id owner_member_id name description kind visibility create_role tree_version state row_version created_at updated_at'

def leaf(name,fields,result_schema,steps,*args,**kwargs):
    write_leaf(name,fields,result_schema,deepcopy(steps),*args,**kwargs)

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

def absent(path):
    return t(path,'not_null',p('compare',dict(operator='eq',type='strict',value=False)))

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

def exists_param(path):
    return t(path,p('default_value',[None,'missing']),'not_null')

def delegate(block,resolver,params,write=False):
    block['inputs']['writeScope' if write else 'readScope']=dict(fragmentUuid=resolver,params=params)
    return block

def cas(path):
    return check('cas',eq('params.if_match',{'template':'"{{'+path+'}}"'}),CAS)

def optional_fields(fn,*keys):
    definition=original(fn)
    definition['params']=[dict(key=k) if k in keys else k for k in definition['params']]
    save(F/(fn+'.json'),definition)

def opt(fn,*keys):
    definition=original(fn)
    definition['params']=[dict(key=k) if k in keys else k for k in definition['params']]
    for key in keys:definition['inputSchema']['required'].remove(key)
    save(F/(fn+'.json'),definition)

def rows(name,table,fields,conditions,order='id',limit=201):
    return node(name,'list',db(table,fields=fields.split(),conditions=conditions,
       orderBy=[dict(fieldName=order,direction='ASC')],limit=limit),['datas'])

def joined(name,table,fields,conditions,relations,limit=200):
    return node(name,'page',db(table,fields=fields.split(),conditions=conditions,page=1,pageSize=limit,
        orderBy=[dict(fieldName='id',direction='ASC')],relations=relations),['datas','hasNextPage'])

def join(table,alias,key,**mapping):
    return dict(type='inner',table='feishu_admin.'+table,alias=alias,localField=key,foreignField='id',
         fields=[{'field':column,'as':k} for k,column in mapping.items()])

def pick(path,value):
    return t(path,p('default_value',[value,'missing']))

def optable(name):
    return t(name,p('default_value',[None,'missing']))

def selected(block,key='value',include='include'):
    return t('blocks.'+block+'.outputs.results',p('array_filter',dict(required=[include],
             properties={include:dict(const=True)})),p('array_map','/'+key))

def no_more(name='items'):
    return check('bounded',cmp('blocks.'+name+'.outputs.datas.length','lt','integer',1000),CHECK)

def replay(target='prior',first='clock'):
    return branch('replay',t('blocks.receipt.outputs.result.replayed'),target,first)

def increment(path):
    return t(path,NUMERIC,p('integer_add',1))

def filter_schema(**mapping):
    return p('array_filter',dict(required=list(mapping),properties=mapping))

def recently_changed(name):
    return [cond('id',t(name+'id')),cond('row_version',t(name+'row_version'))]

def empty_after(path,*ops):
    return t(path,*ops,'canonical_json',p('compare',dict(operator='eq',type='strict',value='[]')))

def api(operation):
    op=CATALOG[operation]
    info=OPS[operation]
    asset=Path(info['targetAssetFile']).stem
    target='docs__'+asset[len('docs_'):]
    method=info['target']['method']
    post=method=='POST'
    headers={}
    args=dict(command=t('request.body' if post else 'request.query'))
    params={}
    req=resolve_schema(op['request_schema']) if op['request'] else obj({})
    req.setdefault('required',[])
    for param in op.get('parameters',[]):
        name=param['name']
        if param['in']=='header':
            if name in ['Idempotency-Key','If-Match']:
                key='key' if name=='Idempotency-Key' else 'if_match'
                headers[name]=params[key]=KEY if key=='key' else resolve_schema(param['schema'])
                args[key]=t('request.header["'+name+'"]')
        else:
            req['properties'][name]=resolve_schema(param['schema'])
            if param['required']:req['required'].append(name)
    if operation=='docSpaceUpdate':req['minProperties']=2
    fields=[]
    defaults=dict(view='recent',sort='updated_desc',limit=50,cursor='')
    for k,v in req['properties'].items():
        field=dict(key=k)
        if k in ['title','name']:
            v.update(minLength=1,pattern=r'\S')
            field['processors']=['trim']
        if not post and k in defaults:
            field['processors']=[p('default_value',[defaults[k],'missing'])]
            if k=='limit':field['processors'].append(NUMERIC)
            req['required'].append(k)
        fields.append(field)
    res=spec(op['response'])
    save(ROOT/'apis'/(asset+'.json'),dict(schemaVersion=2,module='docs',uuid=info['reservedDslUuid'],alias=operation,
        method=method,request=dict(header=list(headers),query=[] if post else fields,body=fields if post else []),
        inputSchema=obj(dict(header=obj(headers),query=obj({}) if post else req,body=req if post else obj({}))),
        resultSchema=res,blocks=graph([call('command',target,**args)]),response=result('command')))
    for k,v in [('request',req),('response',res)]:save(ROOT/'contracts/docs'/(asset[len('docs_'):]+'.'+k+'.json'),v)
    return target,dict(command=req,**params),res
def http(operation,steps,response=None,**kw):
    leaf(*api(operation),steps,response,tx=ROOT_TX,**kw)
def claim(operation):
    return call('receipt','docs__request_begin',operation=operation,key=t('params.key'),request_hash=digest('params'))
def changes(operation,first='clock'):
    return [claim(operation),replay(first=first),clock()]
def finish(value):
    return call('finish','docs__request_finish',id=t('blocks.receipt.outputs.result.id'),request_hash=digest('params'),result=value)
def record(op,public_id,resource_id,version,scope=False,**changes):
    payload=dict(id=public_id,**changes)
    return [call('audit','audit__record_docs_file' if scope else 'audit__record_doc_tree',action=op,id=public_id,changes=payload),
       call('event','docs__record_subject_event' if scope else 'docs__record_event',resource_id=resource_id,
           type=op,version=version,payload=payload)]
def scoped(block,resource_id=RID):
    return delegate(block,'docs__files_owner_subject',dict(target_id=resource_id),True)
def tree(name,ids,direction='ancestors',fields='id public_id parent_id'):
    return node(name,'treeQuery',db(DR,startIds=ids,fields=fields.split(),direction=direction,maxDepth=20,maxNodes=1000),['datas'])
def access(value=RID,name='access'):
    return call(name,'docs__access',resource_id=value)
def prior_view(name,public_id):
    return call(name,'docs__resource_view',resource_id=public_id)
views=dict(saved=result('saved'),prior=result('prior'))
def next_version(path):
    return t(path,PLUS)
def allowed(path,rank=2):
    return check('rank',cmp(path+'rank','ge','integer',rank),DENY)
def resource_row(name,value,lock='share'):
    return read(name,DR,R_FIELDS,[*OWNER,cond('public_id',value)],lock)
def space_row(value,lock='update'):
    return read('space',DS,S_FIELDS,[*OWNER,cond('public_id',value),cond('state','active')],lock)
def advance_space():
    return [update('bump',DS,dict(updated_at=NOW),recently_changed(S),tree_version='1'),one('bump')]
def no_duplicate(name):
    return check(name+'_absent',absent('blocks.'+name+'.outputs.data'),CHECK)

# Keep shared projections in their owning module. No document contents, titles
# or ACLs are embedded into an audit event or an outbox wakeup.
leaf('audit__record_doc_tree',dict(action=OP,id=UUID,changes=ANY),ALLOWED,[
    node('audit','create',db('audit_event',idField='public_id',fields=dict(tenant_id=TENANT,actor_member_id=MEMBER,
        action=t('params.action'),object_type='doc',object_key=t('params.id'),outcome='success',
        request_id=t('traceId'),changes=t('params.changes'))),['uuid'])],dict(allowed=True))

policy=original('organization__require_global_permission')
policy['uuid']='organization__docs_create_library'
policy['blocks'][0]['nextBlock']='permission'
policy['blocks']=[v for v in policy['blocks'] if v['uuid']!='session']
for v in policy['blocks']:
    if v.get('functionName')=='assert':v['inputs']['code']=DENY
    if v['uuid']=='permission':
        for c in v['inputs']['conditions']:
            if c['fieldName']=='code':c['fieldValue']='docs.space.create'
policy['params']=[]
policy['inputSchema']=obj({})
save(F/(policy['uuid']+'.json'),policy)

space_view=dict(id=t(S+'public_id'),name=t(S+'name'),kind=t(S+'kind'),description=t(S+'description'),
    visibility=t(S+'visibility'),create_role=t(S+'create_role'),version=t(S+'row_version',NUMERIC),tree_version=t(S+'tree_version',NUMERIC))
space_input=dict(space_id=UUID)
leaf('docs__space_subject',space_input,obj(dict(tenantId=ID,memberId=ID)),[
    routine('route','read_docs_space_route',[t('params.space_id')],'tenant_id owner_member_id space_id'),exists('route',MISSING)],
    dict(tenantId=t('blocks.route.outputs.data.tenant_id'),memberId=t('blocks.route.outputs.data.owner_member_id')))
leaf('docs__space_read',space_input,spec('Space'),[
    read('space',DS,S_FIELDS,[cond('tenant_id',ST),cond('public_id',t('params.space_id')),cond('state','active')],None),
    exists('space',MISSING)],space_view)
leaf('docs__space_view',space_input,obj(dict(value=spec('Space'))),[
    delegate(call('view','docs__space_read',space_id=t('params.space_id')),'docs__space_subject',
             dict(space_id=t('params.space_id')))],dict(value=result('view')))
leaf('docs__space_local',space_input,spec('Space'),[
    space_row(t('params.space_id'),'share'),exists('space',MISSING)],space_view)
leaf('docs__space_role',dict(space=ANY),obj(dict(rank=NUM)),[
    branch('owner',eq('params.space.owner_member_id',MEMBER),None,'member'),
    read('member',SM,'role',[*OWNER,cond('space_id',t('params.space.id')),cond('member_tenant_id',TENANT),cond('member_id',MEMBER)]),
    branch('found',t('blocks.member.outputs.data','not_null'),'role','public'),
    branch('public',eq('params.space.visibility','tenant'),None,None),
    call('role','docs__files_role_rank',role=t('blocks.member.outputs.data.role'))],
    responses=dict(owner_yes=dict(rank=4),public_yes=dict(rank=1),public_no=dict(rank=0),role=dict(rank=t('blocks.role.outputs.result.rank'))))
leaf('docs__policy_ensure',{},ALLOWED,[
    read('policy','doc_policy','id',OWNER,'update'),branch('exists',t('blocks.policy.outputs.data','not_null'),None,'uuid'),
    uid(),create('save','doc_policy',dict(tenant_id=TENANT))],responses=dict(exists_yes=dict(allowed=True),save=dict(allowed=True)))
def emit_page(operation,items,**filters):
    return [call('page','docs__command_page',scope=operation,items=items,
          filters=dict(limit=t(CMD+'limit'),**filters),cursor=t(CMD+'cursor')),
          branch('last',eq('blocks.page.outputs.result.next_cursor',''),None,None)]
pages=dict(last_yes=dict(items=t('blocks.page.outputs.result.items'),has_more=False,next_cursor=None),
           last_no=dict(items=t('blocks.page.outputs.result.items'),has_more=True,next_cursor=t('blocks.page.outputs.result.next_cursor')))
http('docSpaceList',[session,routine('items','read_docs_visible_spaces',['0'],'space_id space_public_id',1000),no_more(),
   loop('views',t('blocks.items.outputs.datas'),'docs__space_view',dict(space_id=t('iteration.item.space_public_id')),'page'),
   *emit_page('docSpaceList',t('blocks.views.outputs.results'))],responses=pages)
for op in ('docSpaceCreate','docSpaceUpdate'):
    insert=op.endswith('Create')
    public_id=NEW if insert else SID
    version='1' if insert else next_version(S+'row_version')
    cmds=[lock,session]
    if insert:
        cmds.extend([branch('personal',eq(CMD+'kind','personal'),'receipt','library'),
            call('library','organization__docs_create_library'),*changes(op),call('policy','docs__policy_ensure'),
            branch('individual',eq(CMD+'kind','personal'),'duplicate','uuid'),
            read('duplicate',DS,'id',[*OWNER,cond('owner_member_id',MEMBER),cond('kind','personal')]),no_duplicate('duplicate'),
            uid(),create('insert',DS,dict(tenant_id=TENANT,owner_member_id=MEMBER,name=t(CMD+'name'),
                kind=t(CMD+'kind'),description=pick(CMD+'description',''))),space_row(NEW),exists('space',MISSING),
            uid('membership_id'),create('membership',SM,dict(tenant_id=TENANT,space_id=t(S+'id'),member_tenant_id=TENANT,
               member_id=MEMBER,role='manager'),t('blocks.membership_id.outputs.value'))])
    else:
        cmds.extend([space_row(SID),exists('space',MISSING),call('role','docs__space_role',space=t('blocks.space.outputs.data')),
            allowed('blocks.role.outputs.result.',3),*changes(op),cas(S+'row_version'),
            update('save',DS,dict(updated_at=NOW,**{k:pick(CMD+k,t(S+k)) for k in ['name','description','visibility','create_role']}),
                recently_changed(S),tree_version='1'),one('save')])
    cmds.extend([*record(op,public_id,None,version),finish(dict(id=public_id)),
        stop(call('saved','docs__space_local',space_id=public_id)),call('prior','docs__space_local',space_id=t(T+'id'))])
    http(op,cmds,responses=views)


# Target creation checks. The space lock serializes structural changes. The
# public parent may be a folder or a document, never a shortcut/file.
parent_output=obj(dict(id=ID_NULL,managed_id=ID_NULL,depth=NUM))
leaf('docs__create_parent',dict(space=ANY,parent_id=UUID_NULL),parent_output,[
   branch('root',t('params.parent_id','not_null'),'access','role'),
   call('role','docs__space_role',space=t('params.space')),
   call('required','docs__files_role_rank',role=t('params.space.create_role')),
   stop(check('authorized',cmp('blocks.role.outputs.result.rank','ge','integer',t('blocks.required.outputs.result.rank')),DENY)),
   access(t('params.parent_id')),allowed(A),check('same_tenant',eq(A+'resource.tenant_id',TENANT),DENY),
   check('same_space',eq(A+'resource.space_id',t('params.space.id')),DENY),
   branch('folder',eq(A+'resource.kind','folder'),'ancestors','document'),
   check('document',eq(A+'resource.kind','document'),CHECK),
   tree('ancestors',[t(A+'resource.id')]),check('depth',cmp('blocks.ancestors.outputs.datas.length','lt','integer',20),'TREE_DEPTH_LIMIT')],
   responses=dict(authorized=dict(id=None,managed_id=None,depth=0),
      depth=dict(id=t(A+'resource.id'),managed_id=t(A+'resource.managed_resource_id'),depth=t('blocks.ancestors.outputs.datas.length'))))
optional_fields('docs__create_parent','parent_id')
title=dict(type='string',minLength=1,maxLength=200,pattern=r'\S')
leaf('files__docs_managed_create',dict(public_id=UUID,title=title,parent_id=ID_NULL),obj(dict(id=ID)),[
    uid(),create('store',MR,dict(tenant_id=TENANT,title=t('params.title'),kind='doc',owner_member_id=MEMBER,
        external_key=dict(template='docs:{{params.public_id}}'),parent_resource_id=t('params.parent_id'))),
    read('saved',MR,'id',[*OWNER,cond('public_id',NEW)]),exists('saved',MISSING)],dict(id=t('blocks.saved.outputs.data.id')))
optional_fields('files__docs_managed_create','parent_id')
leaf('docs__resource_init',dict(kind=dict(type='string'),initialize=BOOL,resource_id=ID,source_id=ID_NULL),ALLOWED,[
   branch('document',eq('params.kind','document'),'init',None),branch('init',t('params.initialize'),'source',None),
   branch('source',t('params.source_id','not_null'),'copy','empty'),
   stop(call('copy','docs__content_copy',tenant_id=TENANT,resource_id=t('params.resource_id'),source_resource_id=t('params.source_id'))),
   call('empty','docs__content_initialize',tenant_id=TENANT,resource_id=t('params.resource_id'))],
   responses={k:dict(allowed=True) for k in ['document_no','init_no','copy','empty']})
optional_fields('docs__resource_init','source_id')
leaf('docs__shortcut_target',dict(kind=dict(type='string'),source_id=ID_NULL),obj(dict(id=ID_NULL)),[
   branch('shortcut',eq('params.kind','shortcut'),'present',None),check('present',t('params.source_id','not_null'),CHECK)],
   responses=dict(shortcut_no=dict(id=None),present=dict(id=t('params.source_id'))),tx=None)
optional_fields('docs__shortcut_target','source_id')
insert_fields=dict(space_id=UUID,parent_id=UUID_NULL,kind=dict(enum=['document','file','shortcut','folder']),
    title=title,initialize=BOOL,source_id=ID_NULL)
insert_result=obj(dict(id=ID,managed_id=ID,public_id=UUID,space_id=ID))
leaf('docs__resource_insert',insert_fields,insert_result,[
    space_row(t('params.space_id')),exists('space',MISSING),
    call('parent','docs__create_parent',space=t('blocks.space.outputs.data'),parent_id=t('params.parent_id')),
    call('shortcut','docs__shortcut_target',kind=t('params.kind'),source_id=optable('params.source_id')),
    call('generation','docs__file_generation',kind=t('params.kind'),source_id=optable('params.source_id')),
    uid(),clock(),call('managed','files__docs_managed_create',title=t('params.title'),public_id=NEW,
       parent_id=t('blocks.parent.outputs.result.managed_id')),
    create('save',DR,dict(tenant_id=TENANT,managed_resource_id=t('blocks.managed.outputs.result.id'),space_id=t(S+'id'),
       parent_id=t('blocks.parent.outputs.result.id'),kind=t('params.kind'),title=t('params.title'),owner_member_id=MEMBER,
       shortcut_target_id=t('blocks.shortcut.outputs.result.id'),current_file_version=t('blocks.generation.outputs.result.version'))),
    resource_row('resource',NEW),exists('resource',MISSING),
    call('content','docs__resource_init',kind=t('params.kind'),initialize=t('params.initialize'),resource_id=t(R+'id'),
         source_id=optable('params.source_id')),
    call('binary','docs__copy_file_if_needed',kind=t('params.kind'),source_id=optable('params.source_id'),target_id=t(R+'id')),
    *advance_space(),*record('docCreate',NEW,t(R+'id'),'1',kind=t('params.kind'),space_id=t('params.space_id'))],
    dict(id=t(R+'id'),public_id=NEW,managed_id=t('blocks.managed.outputs.result.id'),space_id=t(S+'id')))
optional_fields('docs__resource_insert','parent_id')
opt('docs__resource_insert','source_id')

# Resource projection uses only the target tenant for ID translation and the
# owning module's authorization result. Parent and owner are public IDs.
leaf('organization__docs_public_member',dict(tenant_id=ID,member_id=ID),obj(dict(public_id=dict(type='string'))),[
    read('member','member','public_id',[cond('tenant_id',t('params.tenant_id')),cond('id',t('params.member_id'))],None),
    exists('member',MISSING)],dict(public_id=t('blocks.member.outputs.data.public_id')))
leaf('docs__resource_profile',dict(resource=ANY),obj(dict(owner_id=dict(type='string'),parent_id=UUID_NULL)),[
    check('scope',eq('params.resource.tenant_id',ST),MISSING),
    call('member','organization__docs_public_member',tenant_id=ST,member_id=t('params.resource.owner_member_id')),
    branch('nested',t('params.resource.parent_id','not_null'),'parent',None),
    read('parent',DR,'public_id',[cond('tenant_id',ST),cond('id',t('params.resource.parent_id'))],None),exists('parent',MISSING)],
    responses=dict(nested_no=dict(owner_id=t('blocks.member.outputs.result.public_id'),parent_id=None),
        parent_exists=dict(owner_id=t('blocks.member.outputs.result.public_id'),parent_id=t('blocks.parent.outputs.data.public_id'))))
AR='params.access.resource.'
def projected():
    return dict(id=t(AR+'public_id'),space_id=t('params.access.space.public_id'),**values('profile',['owner_id','parent_id']),
       kind=t(AR+'kind'),title=t(AR+'title'),version=t(AR+'row_version',NUMERIC),
       permission=t('params.access.permission'),state=t(AR+'state'),created_at=t(AR+'created_at'),updated_at=t(AR+'updated_at'))
leaf('docs__resource_projection',dict(access=ANY),spec('Resource'),[
    check('visible',cmp('params.access.rank','ge','integer',1),MISSING),
    scoped(call('profile','docs__resource_profile',resource=t('params.access.resource')),t(AR+'public_id'))],projected())
leaf('docs__resource_view',dict(resource_id=UUID),spec('Resource'),[
    access(t('params.resource_id')),call('view','docs__resource_projection',access=result('access'))],result('view'))
http('docGet',[session,prior_view('view',RID)],result('view'))
def resource_insert(kind,title,source=None):
    return call('insert','docs__resource_insert',space_id=SID,parent_id=optable(CMD+'parent_id'),kind=kind,title=title,
        initialize=True,**({'source_id':source} if source is not None else {}))
def complete_insert():
    published_id=t('blocks.insert.outputs.result.public_id')
    return [finish(dict(id=published_id)),stop(prior_view('saved',published_id)),prior_view('prior',t(T+'id'))]
http('docCreate',[lock,session,*changes('docCreate'),resource_insert(t(CMD+'kind'),t(CMD+'title')),*complete_insert()],
    responses=views)
for op in ['docShortcutCreate','docCopy']:
    shortcut=op=='docShortcutCreate'
    source=A+'resource.'
    cmds=[lock,session,access(),check('local',eq(source+'tenant_id',TENANT),DENY),
        check('target_kind',cmp(source+'kind','ne','strict','shortcut'),CHECK)]
    if not shortcut:
        cmds.extend([check('permission',t(A+'permission.can_copy'),'COPY_FORBIDDEN'),
            check('copy_type',cmp(source+'kind','ne','strict','folder'),'COPY_FORBIDDEN')])
    cmds.extend([*changes(op),resource_insert('shortcut' if shortcut else t(source+'kind'),
        t(source+'title') if shortcut else t(CMD+'title'),t(source+'id'))])
    cmds.extend(complete_insert())
    http(op,cmds,responses=views)

leaf('files__docs_managed_rename',dict(id=ID,title=title,at=AT),ALLOWED,[
    update('save',MR,dict(title=t('params.title'),updated_at=t('params.at')),
       [cond('tenant_id',ST),cond('id',t('params.id')),cond('kind','doc'),cond('status','active')]),one('save')],dict(allowed=True))
leaf('docs__resource_rename',dict(resource=ANY,title=title,at=AT),ALLOWED,[
    check('local',eq('params.resource.tenant_id',ST),MISSING),
    update('write',DR,dict(title=t('params.title'),updated_at=t('params.at')),recently_changed('params.resource.')),one('write'),
    call('managed','files__docs_managed_rename',id=t('params.resource.managed_resource_id'),title=t('params.title'),at=t('params.at')),
    *record('docRename',t('params.resource.public_id'),t('params.resource.id'),next_version('params.resource.row_version'),True)],
    dict(allowed=True))
http('docRename',[session,access(),allowed(A),*changes('docRename'),cas(A+'resource.row_version'),
    scoped(call('rename','docs__resource_rename',resource=t(A+'resource'),title=t(CMD+'title'),at=NOW)),
    finish(dict(id=RID)),stop(prior_view('saved',RID)),prior_view('prior',RID)],responses=views)


# Personal state is a relation with the current member, not a property of the
# resource. A revocation must not prevent clearing a stale favorite or watch.
PERSONAL='doc_personal'
def member_flags(name,resource_id,lock='share'):
    return read(name,PERSONAL,'id row_version favorite watching last_visited_at',
         [cond('tenant_id',ST),cond('member_id',MEMBER),cond('resource_id',resource_id)],lock)
leaf('docs__personal_update',dict(resource_id=UUID,operation=OP,command=ANY,at=AT),obj(dict(ok=BOOL,version=ID)),[
    read('resource',DR,'id public_id',[cond('tenant_id',ST),cond('public_id',t('params.resource_id'))],'update'),
    exists('resource',MISSING),member_flags('relation',t(R+'id'),'update'),
    branch('new',absent('blocks.relation.outputs.data'),'create_or_clear','save'),
    branch('create_or_clear',eq('params.operation','docVisit'),'uuid','checked'),
    branch('checked',pick(CMD+'favorite',pick(CMD+'watching',False)),'uuid',None),
    uid(),create('insert',PERSONAL,dict(tenant_id=ST,resource_id=t(R+'id'),member_id=MEMBER,
        favorite=pick(CMD+'favorite',False),watching=pick(CMD+'watching',False),last_visited_at=optable(CMD+'visited'))),
    stop(check('inserted',t('blocks.insert.outputs.uuid','not_null'),CHECK)),
    update('save',PERSONAL,dict(favorite=pick(CMD+'favorite',t('blocks.relation.outputs.data.favorite')),
       watching=pick(CMD+'watching',t('blocks.relation.outputs.data.watching')),
       last_visited_at=pick(CMD+'visited',t('blocks.relation.outputs.data.last_visited_at')),updated_at=t('params.at')),
       recently_changed('blocks.relation.outputs.data.')),one('save')],
    responses=dict(checked_no=dict(ok=True,version='1'),inserted=dict(ok=True,version='1'),
        save_one=dict(ok=True,version=next_version('blocks.relation.outputs.data.row_version'))))
for op,field in [('docVisit','visited'),('docFavoriteSet','favorite'),('docWatchSet','watching')]:
    cmds=[session]
    if op!='docVisit':cmds.append(branch('grant',t(CMD+field),'access','receipt'))
    cmds.extend([access(),*changes(op),scoped(call('write','docs__personal_update',resource_id=RID,
       operation=op,command={field:NOW if op=='docVisit' else t(CMD+field)},at=NOW)),
       *record(op,RID,None,t('blocks.write.outputs.result.version')),
       stop(finish(result('write'))),check('prior',eq(T+'ok',True),CONFLICT)])
    http(op,cmds,responses=dict(finish=dict(ok=True,version=t('blocks.write.outputs.result.version',NUMERIC)),prior=dict(ok=True,version=t(T+'version',NUMERIC))))

# Stable keyset pagination uses actor-bound encrypted cursors, and compares a
# (typed sort key, public UUID) tuple. No unauthorized counts leave the graph.
candidate=obj(dict(include=BOOL,value=ANY))
skip=dict(include=False,value={})
leaf('docs__resource_visited',dict(resource_id=ID),obj(dict(at=AT_NULL)),[
    member_flags('row',t('params.resource_id')),
    branch('known',t('blocks.row.outputs.data','not_null'),None,None)],
    responses=dict(known_no=dict(at=None),known_yes=dict(at=t('blocks.row.outputs.data.last_visited_at'))))
def resource_rows(name='items',state='active',view=None):
    return routine(name,'read_docs_visible_resources',[state,optable(CMD+'space_id'),view or 'all','0'],
        'resource_id resource_public_id',1000)
def candidate_body(status='active'):
    visibility='docs__visibility' if status=='active' else 'docs__trash_visibility'
    return [call('access',visibility,resource_id=t('params.resource_id')),
        branch('allowed',t(A+'can_read'),'kind',None),
        branch('kind',exists_param(CMD+'kind'),'type','parent'),
        branch('type',eq(CMD+'kind',t(A+'resource.kind')),'parent',None),
        branch('parent',exists_param(CMD+'parent_id'),'compare','view'),
        call('compare','docs__resource_projection',access=result('access')),
        branch('match',eq(CMD+'parent_id',t('blocks.compare.outputs.result.parent_id')),'view',None),
        call('view','docs__resource_projection',access=result('access')),
        scoped(call('visited','docs__resource_visited',resource_id=t(A+'resource.id')),t('params.resource_id'))]
list_input=dict(resource_id=UUID,command=ANY)
candidate_responses=dict(allowed_no=skip,type_no=skip,match_no=skip,
   visited=dict(include=True,value=dict(resource=result('view'),
      visited=default('blocks.visited.outputs.result.at','0001-01-01T00:00:00Z'))))
leaf('docs__resource_candidate',list_input,candidate,candidate_body(),responses=candidate_responses)
def tuple_sort(key):
    return p('array_sort',dict(keys=[dict(pointer='/key',type='string' if key=='title_asc' else 'datetime',
        direction='asc' if key=='title_asc' else 'desc'),dict(pointer='/id',type='string',direction='asc')]))
leaf('docs__resource_tuple',dict(entry=ANY,sort=dict(type='string')),obj(dict(value=ANY,id=UUID,key=dict(type='string'))),[
    branch('title',eq('params.sort','title_asc'),None,'visited'),branch('visited',eq('params.sort','visited_desc'),None,None)],
    responses={k:dict(value=t('params.entry.resource'),id=t('params.entry.resource.id'),key=t('params.entry.'+v))
       for k,v in [('title_yes','resource.title'),('visited_yes','visited'),('visited_no','resource.updated_at')]},tx=None)
leaf('docs__resource_position',dict(scope=OP,filters=ANY,cursor=dict(type='string',maxLength=2048)),
    obj(dict(position=ANY,hash=HASH)),[
    branch('start',eq('params.cursor',''),None,'open'),
    call('open','docs__cursor_open',scope=t('params.scope'),cursor=t('params.cursor'),filter_hash=digest('params.filters'))],
    responses=dict(start_yes=dict(position={},hash=digest('params.filters')),
       open=dict(position=t('blocks.open.outputs.result.position'),hash=digest('params.filters'))))
optional_fields('docs__resource_position','cursor')
leaf('docs__resource_after',dict(entry=ANY,position=ANY,sort=dict(type='string')),candidate,[
    branch('start',exists_param('params.position.id'),'equal',None),
    branch('equal',eq('params.entry.key',t('params.position.key')),'id','title'),
    branch('id',cmp('params.entry.id','gt','strict',t('params.position.id')),None,None),
    branch('title',eq('params.sort','title_asc'),'asc','desc'),
    branch('asc',cmp('params.entry.key','gt','strict',t('params.position.key')),None,None),
    branch('desc',cmp('params.entry.key','lt','datetime',t('params.position.key')),None,None)],
    responses={k:dict(include=k in ['start_no','id_yes','asc_yes','desc_yes'],value=t('params.entry'))
       for k in ['start_no','id_yes','id_no','asc_yes','asc_no','desc_yes','desc_no']},tx=None)
leaf('docs__resource_order',dict(rows=dict(type='array'),sort=dict(type='string')),obj(dict(rows=dict(type='array'))),[
   branch('title',eq('params.sort','title_asc'),None,None)],
   responses={k:dict(rows=t('params.rows',tuple_sort(v))) for k,v in [('title_yes','title_asc'),('title_no','updated_desc')]},tx=None)
leaf('docs__resource_limited',dict(rows=dict(type='array'),limit=NUM),obj(dict(items=dict(type='array'),last=ANY,more=BOOL)),[
   loop('first',t('params.rows',p('array_slice',[0,100])),'docs__command_page_item',
        dict(item=item,index=t('iteration.index'),limit=t('params.limit')),'more',100),
   branch('more',cmp('params.rows.length','gt','integer',t('params.limit')),'end',None),
   call('end','docs__resource_anchor',row=t('params.rows',p('array_slice',[t('params.limit',p('integer_add',-1)),1])))],
   responses={k:dict(items=t('blocks.first.outputs.results',p('array_map','/value'),p('array_filter',ANY)),
        more=k=='end',last=result('end') if k=='end' else {}) for k in ['more_no','end']},tx=None)
leaf('docs__resource_anchor',dict(row=dict(type='array',minItems=1,maxItems=1)),obj(dict(id=UUID,key=dict(type='string'))),[
    check('single',eq('params.row.length',1),CHECK)],dict(id=t('params.row[0].id'),key=t('params.row[0].key')),tx=None)
def resource_page(op,view,order,target,state='active'):
    filters={k:optable(CMD+k) for k in ['view','kind','sort','space_id','parent_id']}
    return [session,call('position','docs__resource_position',scope=op,filters=filters,cursor=t(CMD+'cursor')),
        resource_rows(state=state,view=view),no_more(),loop('views',t('blocks.items.outputs.datas'),target,
            dict(resource_id=t('iteration.item.resource_public_id'),command=t('params.command')),'tuples'),
        loop('tuples',selected('views'),'docs__resource_tuple',dict(entry=item,sort=order),'sort'),
        call('sort','docs__resource_order',rows=t('blocks.tuples.outputs.results'),sort=order),
        loop('after',t('blocks.sort.outputs.result.rows'),'docs__resource_after',dict(entry=item,
            position=t('blocks.position.outputs.result.position'),sort=order),'page'),
        call('page','docs__resource_limited',rows=selected('after'),limit=t(CMD+'limit')),
        branch('more',t('blocks.page.outputs.result.more'),'cursor',None),
        call('cursor','docs__cursor_seal',scope=op,filter_hash=t('blocks.position.outputs.result.hash'),
             position=t('blocks.page.outputs.result.last'))]
list_pages={k:dict(items=t('blocks.page.outputs.result.items'),has_more=k=='cursor',
    next_cursor=t('blocks.cursor.outputs.result.cursor') if k=='cursor' else None) for k in ['more_no','cursor']}
http('docList',resource_page('docList',t(CMD+'view'),t(CMD+'sort'),'docs__resource_candidate'),responses=list_pages)


# Copy live bindings atomically. Each destination gets a fresh binding UUID.
# The source must still be authorized for copy by the calling command.
mapping_item=obj({'from':UUID,'to':UUID})
binding='params.binding.'
leaf('files__docs_copy_reference',dict(source_id=UUID,target_id=UUID,source_binding=UUID,target_binding=UUID,object_id=ID),ALLOWED,[
    read('object','stored_object','resource_id',[
        *OWNER,cond('id',t('params.object_id')),cond('object_state','ready'),cond('scan_state','clean')],'update'),
    exists('object','FILE_NOT_READY'),
    read('active',MR,'id',[*OWNER,cond('id',t('blocks.object.outputs.data.resource_id')),cond('status','active')]),
    exists('active','FILE_NOT_READY'),
    read('binding','file_reference','id',[*OWNER,cond('resource_kind','doc'),cond('stored_object_id',t('params.object_id')),
        cond('resource_public_id',t('params.source_id')),cond('binding_public_id',t('params.source_binding')),
        cond('removed_at',None,'ISNULL')]),exists('binding','FILE_NOT_READY'),
    uid(),create('save','file_reference',dict(tenant_id=TENANT,stored_object_id=t('params.object_id'),resource_kind='doc',
        resource_public_id=t('params.target_id'),binding_public_id=t('params.target_binding')))],dict(allowed=True))
leaf('docs__copy_reference',dict(source_id=UUID,target_id=UUID,target_pk=ID,binding=ANY),mapping_item,[
   uid(),call('ref','files__docs_copy_reference',source_id=t('params.source_id'),target_id=t('params.target_id'),
        source_binding=t(binding+'public_id'),target_binding=NEW,object_id=t(binding+'stored_object_id')),
   create('save','doc_file_binding',dict(tenant_id=TENANT,resource_id=t('params.target_pk'),stored_object_id=t(binding+'stored_object_id'),
       usage=t(binding+'usage'),file_version=t(binding+'file_version')))],
   {'from':t(binding+'public_id'),'to':NEW})
copy_input=dict(source_id=ID,target_id=ID)
leaf('docs__copy_references',copy_input,obj(dict(mapping=dict(type='array',items=mapping_item))),[
    read('source',DR,'public_id kind current_file_version',[*OWNER,cond('id',t('params.source_id')),cond('state','active')]),
    exists('source',MISSING),read('target',DR,'public_id kind',[*OWNER,cond('id',t('params.target_id')),
        cond('owner_member_id',MEMBER),cond('state','active')]),exists('target',MISSING),
    check('independent',cmp('params.source_id','ne','strict',t('params.target_id')),CHECK),
    branch('file',eq('blocks.source.outputs.data.kind','file'),'binary','bindings'),
    read('binary','doc_file_binding','id',[*OWNER,cond('resource_id',t('params.source_id')),cond('usage','content'),
        cond('removed_at',None,'ISNULL')]),exists('binary','FILE_NOT_READY'),
    rows('bindings','doc_file_binding','public_id stored_object_id usage file_version',[
       *OWNER,cond('resource_id',t('params.source_id')),cond('removed_at',None,'ISNULL'),
       cond('usage',['content','attachment'],'IN')],'stored_object_id',1000),
    no_more('bindings'),
    loop('mapped',t('blocks.bindings.outputs.datas'),'docs__copy_reference',dict(source_id=t('blocks.source.outputs.data.public_id'),
       target_id=t('blocks.target.outputs.data.public_id'),target_pk=t('params.target_id'),binding=item),'done'),
    check('done',eq('blocks.mapped.outputs.results.length',t('blocks.bindings.outputs.datas.length')),'FILE_NOT_READY')],
    dict(mapping=t('blocks.mapped.outputs.results')))
leaf('docs__copy_file_if_needed',dict(kind=dict(type='string'),source_id=ID_NULL,target_id=ID),ALLOWED,[
   branch('file',eq('params.kind','file'),'copy',None),branch('copy',t('params.source_id','not_null'),'refs',None),
   call('refs','docs__copy_references',source_id=t('params.source_id'),target_id=t('params.target_id'))],
   responses=dict(file_no=dict(allowed=True),copy_no=dict(allowed=True),refs=dict(allowed=True)))
optional_fields('docs__copy_file_if_needed','source_id')
leaf('docs__file_generation',dict(kind=dict(type='string'),source_id=ID_NULL),obj(dict(version=dict(anyOf=[VERSION,dict(type='null')]))),[
   branch('file',eq('params.kind','file'),'copy',None),branch('copy',t('params.source_id','not_null'),'source',None),
   read('source',DR,'current_file_version',[*OWNER,cond('id',t('params.source_id')),cond('kind','file')]),
   exists('source',MISSING)],
   responses=dict(file_no=dict(version=None),copy_no=dict(version=None),
        source_exists=dict(version=t('blocks.source.outputs.data.current_file_version'))))
optional_fields('docs__file_generation','source_id')


# Each visible descendant contributes at most one edge for the requested
# parent. Missing title permissions produce an anonymous path, never siblings.
path_fields='id public_id parent_id kind'
paths=dict(type='array',items=ANY,maxItems=20)
leaf('docs__resource_tree_path',dict(id=ID),obj(dict(nodes=paths)),[
    tree('ancestors',[t('params.id')],fields=path_fields),
    check('depth',cmp('blocks.ancestors.outputs.datas.length','le','integer',20),'TREE_DEPTH_LIMIT')],
    dict(nodes=t('blocks.ancestors.outputs.datas',p('array_map','/node'))))
leaf('docs__tree_parent',dict(matches=paths),obj(dict(id=ID_NULL,matched=BOOL)),[
    branch('found',eq('params.matches.length',1),None,None)],
    responses=dict(found_yes=dict(id=t('params.matches[0].id'),matched=True),found_no=dict(id=None,matched=False)),tx=None)
leaf('docs__tree_edge',dict(nodes=paths,parent_id=UUID_NULL),obj(dict(edges=paths)),[
    branch('nested',t('params.parent_id','not_null'),'parent',None),
    call('parent','docs__tree_parent',matches=t('params.nodes',filter_schema(public_id=dict(const=t('params.parent_id'))))),
    branch('visible',t('blocks.parent.outputs.result.matched'),None,None)],
    responses=dict(nested_no=dict(edges=t('params.nodes',filter_schema(parent_id=dict(const=None)))),
        visible_no=dict(edges=[]),visible_yes=dict(edges=t('params.nodes',filter_schema(parent_id=dict(const=t('blocks.parent.outputs.result.id')))))),tx=None)
optional_fields('docs__tree_edge','parent_id')
edge='blocks.point.outputs.result.edges[0].'
def edge_data(placeholder):
    return dict(include=True,value=dict(weight=1 if placeholder else 0,value=dict(
       resource_id=t(edge+'public_id'),parent_id=t('params.parent_id'),kind=t(edge+'kind'),
       title=None if placeholder else t(A+'resource.title'),placeholder=placeholder)))
leaf('docs__tree_candidate',dict(resource_id=UUID,parent_id=UUID_NULL),candidate,[
    call('access','docs__visibility',resource_id=t('params.resource_id')),
    branch('allowed',t(A+'can_read'),'chain',None),
    scoped(call('chain','docs__resource_tree_path',id=t(A+'resource.id')),t('params.resource_id')),
    call('point','docs__tree_edge',nodes=t('blocks.chain.outputs.result.nodes'),parent_id=t('params.parent_id')),
    branch('found',eq('blocks.point.outputs.result.edges.length',1),'target',None),
    branch('target',eq(edge+'public_id',t('params.resource_id')),None,None)],
    responses=dict(allowed_no=skip,found_no=skip,target_yes=edge_data(False),target_no=edge_data(True)))
optional_fields('docs__tree_candidate','parent_id')
def order_keys(*specs):
    return p('array_sort',dict(keys=[dict(pointer='/'+name,type=type_,direction=direction) for name,type_,direction in specs]))
leaf('docs__tree_order',dict(rows=dict(type='array')),obj(dict(rows=dict(type='array'))),[
    check('bounded',cmp('params.rows.length','le','integer',1000),CHECK)],
    dict(rows=t('params.rows',order_keys(('weight','number','asc')),
        p('array_unique',dict(keyPointers=['/value/resource_id'])),order_keys(('value/resource_id','string','asc')))),tx=None)
http('docTree',[session,resource_rows(),no_more(),
    loop('candidates',t('blocks.items.outputs.datas'),'docs__tree_candidate',dict(
        resource_id=t('iteration.item.resource_public_id'),parent_id=optable(CMD+'parent_id')),'order'),
    call('order','docs__tree_order',rows=selected('candidates')),
    *emit_page('docTree',t('blocks.order.outputs.result.rows'),space_id=SID,parent_id=optable(CMD+'parent_id'))],responses=pages)


# A trash manager still has to pass the same authorization, membership,
# contact-generation and ordered-lock checks as a live reader. Make a separate
# graph rather than relaxing the active-state predicate in the Files graph.
trash_variants={'docs__'+k:'docs__trash_'+v for k,v in dict(
    files_plan='plan',files_snapshot='snapshot',files_active_node='active_node',files_lock_node='lock_node',
    resolve_access='resolve',access_details='details',visibility='visibility',access='access').items()}
for src,dst in trash_variants.items():
    variant=original(src)
    variant['uuid']=dst
    for block in variant['blocks']:
        inputs=block.get('inputs',{})
        ref=inputs.get('fragmentUuid')
        if ref in trash_variants:inputs['fragmentUuid']=trash_variants[ref]
        if src.endswith(('_active_node','_lock_node')) and block['uuid']=='active':
            path='params.item.node.state' if src.endswith('_active_node') else 'blocks.node.outputs.data.state'
            inputs['condition']=cmp(path,'ne','strict','purged')
        if src.endswith('access_details') and block['uuid']=='resource':
            for c in inputs['conditions']:
                if c['fieldName']=='state':c['fieldValue']='trashed'
        if src.endswith('resolve_access') and block['uuid']=='editor':
            inputs['condition']=cmp('blocks.max.outputs.result.rank','ge','integer',3)
    save(F/(dst+'.json'),variant)

leaf('docs__trash_candidate',list_input,candidate,candidate_body('trashed'),responses=candidate_responses)
http('docTrashList',resource_page('docTrashList','all','updated_desc','docs__trash_candidate','trashed'),responses=list_pages)
leaf('docs__trash_view',dict(resource_id=UUID),spec('Resource'),[
    call('access','docs__trash_access',resource_id=t('params.resource_id')),
    call('view','docs__resource_projection',access=result('access'))],result('view'))
fields='id public_id row_version parent_id space_id state managed_resource_id trash_batch original_parent_id purge_after kind'
def subtree(root):
    return tree('subtree',[root],'descendants',fields)
def ordered():
    return t('blocks.subtree.outputs.datas',order_keys(('node/id','integer','asc')))
def space_lock():
    return [space_row(t(A+'space.public_id')),exists('space',MISSING)]
def local_mgr():
    return [allowed(A,3),check('tenant',eq(A+'resource.tenant_id',TENANT),DENY)]
def visibility_locks(restore=False):
    target='docs__trash_access' if restore else 'docs__access'
    steps=[branch('included',eq('params.node.node.state','trashed' if restore else 'active'),
                  'batch' if restore else 'access',None)]
    if restore:
        steps.extend([branch('batch',eq('params.node.node.trash_batch',t('params.batch')),'access',None)])
    steps.extend([call('access',target,resource_id=t('params.node.node.public_id')),*local_mgr(),
       check('space',eq(A+'resource.space_id',t('params.space_id')),DENY),
       check('same',eq(A+'resource.row_version',t('params.node.node.row_version')),CAS)])
    if restore:steps.append(check('expiry',cmp(A+'resource.purge_after','gt','datetime',t('params.at')),MISSING))
    return steps
for restore in [False,True]:
    op='restore' if restore else 'trash'
    responses=dict(included_no=skip)
    if restore:responses['batch_no']=skip
    locks=visibility_locks(restore)
    responses[locks[-1]['uuid']]=dict(include=True,value=dict(resource=t(A+'resource'),depth=t('params.node.depth')))
    leaf('docs__'+op+'_lock',dict(node=ANY,space_id=ID,batch=UUID,at=AT),candidate,locks,responses=responses)

leaf('files__docs_managed_trash',dict(id=ID,at=AT),ALLOWED,[
    update('save',MR,dict(status='trashed',trashed_at=t('params.at'),updated_at=t('params.at')),
       [*OWNER,cond('id',t('params.id')),cond('kind','doc'),cond('status','active')]),one('save')],dict(allowed=True))
leaf('files__docs_managed_restore',dict(id=ID,at=AT,parent_id=ID_NULL),ALLOWED,[
    update('save',MR,dict(status='active',trashed_at=None,parent_resource_id=t('params.parent_id'),updated_at=t('params.at')),
       [*OWNER,cond('id',t('params.id')),cond('kind','doc'),cond('status','trashed')]),one('save')],dict(allowed=True))
optional_fields('files__docs_managed_restore','parent_id')
Z='params.entry.resource.'
def revoke_reads():
    return [delete('tickets','doc_ticket',[*OWNER,cond('resource_id',t(Z+'id'))]),
       delete('index','doc_search',[*OWNER,cond('resource_id',t(Z+'id'))])]
leaf('docs__trash_one',dict(entry=ANY,at=AT,batch=UUID),ALLOWED,[
    update('save',DR,dict(state='trashed',trashed_at=t('params.at'),trash_batch=t('params.batch'),
       original_parent_id=t(Z+'parent_id'),purge_after=t('params.at',p('datetime_normalize',dict(offsetSeconds=30*86400,precision='microsecond'))),updated_at=t('params.at')),
       recently_changed(Z)),one('save'),*revoke_reads(),
    call('managed','files__docs_managed_trash',id=t(Z+'managed_resource_id'),at=t('params.at')),
    *record('docTrash',t(Z+'public_id'),t(Z+'id'),next_version(Z+'row_version'))],dict(allowed=True))
def locks_for(op,batch,following):
    return loop('checks',ordered(),'docs__'+op+'_lock',
        dict(node=item,space_id=t(S+'id'),at=NOW,batch=batch),following)
def prior(recycle=False,name='prior'):
    return call(name,'docs__trash_view' if recycle else 'docs__resource_view',resource_id=RID)
http('docTrash',[lock,session,*changes('docTrash'),access(),*local_mgr(),cas(A+'resource.row_version'),
    *space_lock(),uid(),subtree(t(A+'resource.id')),locks_for('trash',NEW,'trash'),
    loop('trash',selected('checks'),'docs__trash_one',dict(entry=item,at=NOW,batch=NEW),'bump'),
    *advance_space(),finish(dict(id=RID)),stop(prior(True,'saved')),prior(True)],responses=views)


def offset_seconds(at,seconds):
    return t(at,p('datetime_normalize',dict(offsetSeconds=seconds,precision='microsecond')))
restore_required='RESTORE_TARGET_REQUIRED'
leaf('docs__restore_target',dict(command=ANY,original=ID_NULL,space=ANY),parent_output,[
    branch('chosen',exists_param('params.command.target_parent_id'),'explicit','prior'),
    stop(call('explicit','docs__create_parent',space=t('params.space'),parent_id=t('params.command.target_parent_id'))),
    branch('prior',t('params.original','not_null'),'row','top'),
    stop(call('top','docs__create_parent',space=t('params.space'),parent_id=None)),
    read('row',DR,'public_id',[*OWNER,cond('id',t('params.original')),cond('space_id',t('params.space.id')),cond('state','active')]),
    exists('row',restore_required),call('check','docs__visibility',resource_id=t('blocks.row.outputs.data.public_id')),
    check('allowed',cmp('blocks.check.outputs.result.rank','ge','integer',2),restore_required),
    call('old','docs__create_parent',space=t('params.space'),parent_id=t('blocks.row.outputs.data.public_id'))],
    responses={k:result(k) for k in ['explicit','top','old']})
optional_fields('docs__restore_target','original')
leaf('docs__restore_parent',dict(entry=ANY,target=ANY),obj(dict(id=ID_NULL,managed_id=ID_NULL)),[
    branch('root',eq('params.entry.depth',0),None,'current'),
    read('current',DR,'id managed_resource_id',[*OWNER,cond('id',t(Z+'parent_id'))]),exists('current',MISSING)],
    responses=dict(root_yes=dict(id=t('params.target.id'),managed_id=t('params.target.managed_id')),
        current_exists=dict(id=t('blocks.current.outputs.data.id'),managed_id=t('blocks.current.outputs.data.managed_resource_id'))))
def depth_check(relative,target):
    return check('depth',t(relative,p('integer_add',t(target)),p('compare',dict(operator='lt',type='strict',value=20))),'TREE_DEPTH_LIMIT')
leaf('docs__restore_one',dict(entry=ANY,at=AT,target=ANY),ALLOWED,[
    depth_check('params.entry.depth','params.target.depth'),
    call('parent','docs__restore_parent',entry=t('params.entry'),target=t('params.target')),
    update('save',DR,dict(state='active',trashed_at=None,trash_batch=None,purge_after=None,original_parent_id=None,
       parent_id=t('blocks.parent.outputs.result.id'),updated_at=t('params.at')),recently_changed(Z)),one('save'),
    call('managed','files__docs_managed_restore',id=t(Z+'managed_resource_id'),at=t('params.at'),parent_id=t('blocks.parent.outputs.result.managed_id')),
    *record('docRestore',t(Z+'public_id'),t(Z+'id'),next_version(Z+'row_version'))],dict(allowed=True))
http('docRestore',[lock,session,*changes('docRestore'),call('access','docs__trash_access',resource_id=RID),*local_mgr(),
    cas(A+'resource.row_version'),*space_lock(),subtree(t(A+'resource.id')),
    locks_for('restore',t(A+'resource.trash_batch'),'target'),
    call('target','docs__restore_target',space=t('blocks.space.outputs.data'),original=t(A+'resource.original_parent_id'),command=t('params.command')),
    loop('restore',selected('checks'),'docs__restore_one',dict(entry=item,at=NOW,target=result('target')),'bump'),
    *advance_space(),finish(dict(id=RID)),stop(prior(False,'saved')),prior(False)],responses=views)


# Move preview stores only encrypted IDs, timestamps and version digests in
# the client token. Commit resolves those IDs inside the same locked space.
import hashlib
move_filter=hashlib.sha256(b'docs.move.preview.v1').hexdigest()
STALE='PREVIEW_STALE'
MOVE='docMovePreview'
M='blocks.plan.outputs.result.'
P='blocks.token.outputs.result.position.'
ids=dict(type='array',items=ID,maxItems=100,minItems=1,uniqueItems=True)
changes_output=resolve_schema(CATALOG['docMovePreview']['response_schema']['properties']['changes'])
move_out=obj(dict(id=ID,version=ID,digest=HASH,change=changes_output['items']))
leaf('docs__move_source',dict(resource_id=UUID,space_id=ID),obj(dict(id=ID)),[
    resource_row('resource',t('params.resource_id')),exists('resource',MISSING),check('same',eq(R+'space_id',t('params.space_id')),DENY)],
    dict(id=t(R+'id')))
leaf('docs__move_node',dict(node=ANY,target=ANY,space_id=ID,sources=ids),obj(dict(id=ID,version=ID,permission=ANY)),[
    check('cycle',cmp('params.node.node.id','ne','strict',t('params.target.id')),'TREE_CYCLE'),
    depth_check('params.node.depth','params.target.depth'),
    branch('child',eq('params.node.depth',0),'access','overlap'),
    check('overlap',empty_after('params.sources',p('array_filter',dict(const=t('params.node.node.id')))),CHECK),
    access(t('params.node.node.public_id')),*local_mgr(),
    check('same',eq(A+'resource.space_id',t('params.space_id')),DENY),
    check('current',eq(A+'resource.row_version',t('params.node.node.row_version')),STALE)],
    dict(id=t(A+'resource.id'),version=t(A+'resource.row_version'),permission=t(A+'permission')))
def old_parent():
    return call('profile','docs__parent_public',id=t(R+'parent_id'))
leaf('docs__parent_public',dict(id=ID_NULL),obj(dict(id=UUID_NULL)),[
    branch('set',t('params.id','not_null'),'parent',None),
    read('parent',DR,'public_id',[*OWNER,cond('id',t('params.id'))]),exists('parent',MISSING)],
    responses=dict(parent_exists=dict(id=t('blocks.parent.outputs.data.public_id')),set_no=dict(id=None)))
optional_fields('docs__parent_public','id')
def change_dto(desc):
    return dict(id=t(R+'id'),version=t(R+'row_version'),digest=digest('blocks.locks.outputs.results'),
        change=dict(resource_id=t(R+'public_id'),from_parent_id=t('blocks.profile.outputs.result.id'),
           to_parent_id=t('params.parent_id'),permission_change=desc))
leaf('docs__move_root',dict(id=ID,space_id=ID,target=ANY,parent_id=UUID_NULL,sources=ids),move_out,[
    read('resource',DR,R_FIELDS,[*OWNER,cond('id',t('params.id')),cond('state','active')],'update'),exists('resource',STALE),
    check('space',eq(R+'space_id',t('params.space_id')),DENY),subtree(t(R+'id')),
    loop('locks',t('blocks.subtree.outputs.datas',filter_schema(node=dict(properties=dict(state=dict(const='active')))),order_keys(('node/id','integer','asc'))),
        'docs__move_node',dict(node=item,space_id=t('params.space_id'),sources=t('params.sources'),target=t('params.target')),'profile'),
    old_parent(),branch('breaks',t(R+'break_inheritance'),None,'same'),branch('same',eq(R+'parent_id',t('params.target.id')),None,None)],
    responses=dict(breaks_yes=change_dto('已中断继承，保留资源直接授权。'),
       same_yes=change_dto('父级未变，继承权限不变。'),same_no=change_dto('移除原父级路径的继承权限，改用目标路径的继承权限，直接授权保留。')))
optional_fields('docs__move_root','parent_id')
leaf('docs__move_plan',dict(ids=ids,space=ANY,parent_id=UUID_NULL),obj(dict(target=ANY,roots=dict(type='array',items=move_out))),[
    call('target','docs__create_parent',space=t('params.space'),parent_id=t('params.parent_id')),
    loop('roots',t('params.ids'),'docs__move_root',dict(id=item,space_id=t('params.space.id'),target=result('target'),
       parent_id=t('params.parent_id'),sources=t('params.ids')),'valid',100),
    check('valid',eq('blocks.roots.outputs.results.length',t('params.ids.length')),STALE)],
    dict(target=result('target'),roots=t('blocks.roots.outputs.results')))
optional_fields('docs__move_plan','parent_id')
expire=offset_seconds('blocks.clock.outputs.data.at',120)
source_ids=t('blocks.sources.outputs.results',p('array_map','/id'))
http('docMovePreview',[lock,session,space_row(t(CMD+'target_space_id')),exists('space',MISSING),
    loop('sources',t(CMD+'resource_ids'),'docs__move_source',dict(resource_id=item,space_id=t(S+'id')),'plan',100),
    call('plan','docs__move_plan',ids=source_ids,space=t('blocks.space.outputs.data'),parent_id=t(CMD+'target_parent_id')),
    clock(),call('seal','docs__cursor_seal',scope=MOVE,filter_hash=move_filter,position=dict(
        i=source_ids,s=t(S+'public_id'),p=t(CMD+'target_parent_id'),v=t(S+'tree_version'),d=digest('blocks.plan.outputs.result'),e=expire))],
    dict(preview_token=t('blocks.seal.outputs.result.cursor'),expires_at=expire,tree_version=t(S+'tree_version',NUMERIC),
        changes=t(M+'roots',p('array_map','/change'))))
leaf('files__docs_managed_move',dict(id=ID,parent_id=ID_NULL,at=AT),ALLOWED,[
    update('save',MR,dict(parent_resource_id=t('params.parent_id'),updated_at=t('params.at')),
       [*OWNER,cond('id',t('params.id')),cond('kind','doc'),cond('status','active')]),one('save')],dict(allowed=True))
optional_fields('files__docs_managed_move','parent_id')
leaf('docs__move_one',dict(entry=move_out,target=ANY,at=AT),ALLOWED,[
    read('resource',DR,R_FIELDS,[*OWNER,cond('id',t('params.entry.id')),cond('row_version',t('params.entry.version'))],'update'),
    exists('resource',STALE),update('save',DR,dict(parent_id=t('params.target.id'),updated_at=t('params.at')),recently_changed(R)),one('save',STALE),
    call('managed','files__docs_managed_move',id=t(R+'managed_resource_id'),parent_id=t('params.target.managed_id'),at=t('params.at')),
    *record('docMoveCommit',t(R+'public_id'),t(R+'id'),next_version(R+'row_version'))],dict(allowed=True))
token_leaf=original('docs__cursor_open')
token_leaf['uuid']='docs__move_open'
for block in token_leaf['blocks']:
    if block.get('functionName')=='assert':block['inputs']['code']=STALE
save(F/'docs__move_open.json',token_leaf)
moved=dict(moved_ids=t(M+'roots',p('array_map','/change/resource_id')),tree_version=increment(S+'tree_version'))
http('docMoveCommit',[lock,session,*changes('docMoveCommit'),
    call('token','docs__move_open',scope=MOVE,filter_hash=move_filter,cursor=t(CMD+'preview_token')),
    check('fresh',cmp(P+'e','gt','datetime',NOW),STALE),
    space_row(t(P+'s')),exists('space',STALE),check('version',eq(S+'tree_version',t(P+'v')),STALE),
    call('plan','docs__move_plan',ids=t(P+'i'),space=t('blocks.space.outputs.data'),parent_id=t(P+'p')),
    check('digest',t('blocks.plan.outputs.result','canonical_json',p('digest','hex'),p('compare',dict(operator='eq',type='strict',value=t(P+'d')))),STALE),
    loop('moves',t(M+'roots'),'docs__move_one',dict(entry=item,target=t(M+'target'),at=NOW),'bump',100),
    *advance_space(),stop(finish(moved)),check('prior',cmp(T+'tree_version','ge','integer',1),CONFLICT)],
    responses=dict(finish=moved,prior=dict(moved_ids=t(T+'moved_ids'),tree_version=t(T+'tree_version'))))


# Reuse Auth's password/OIDC/SAML step-up flow. The return destination carries
# an operation digest, never passwords, invitation tokens, or document titles.
# A completed flow is terminal. Failure anywhere in this transaction rolls
# back the flow consumption together with the requested operation.
x='blocks.flow.outputs.data.'
acct=t('identity.accountId')
reauth_parts=dict(operation=dict(enum=['docPurge','docTransferCreate']),resource_id=UUID,version=VERSION,
   value=dict(type='string',maxLength=200))
leaf('auth__docs_reauth_path',dict(payload=obj(reauth_parts)),obj(dict(digest=HASH)),[
    check('bound',t('identity.accountId','not_null'),DENY)],
    dict(digest=digest('params.payload')),tx=None)
leaf('auth__docs_reauthenticate',dict(payload=obj(reauth_parts),token=dict(type='string',maxLength=2048)),ALLOWED,[
    call('session','auth__require_session'),
    call('path','auth__docs_reauth_path',payload=t('params.payload')),
    read('account','tenant_account','id public_id auth_version status',[
       *OWNER,cond('id',acct),cond('member_id',MEMBER),cond('status','active')],'share'),exists('account',DENY),
    read('flow','auth_flow','id public_id first_factor_method first_factor_at expires_at row_version state next_action completed_at',[
       cond('public_id',t('params.token')),cond('intent','step_up'),
       cond('browser_session_id',t('browser.id')),cond('source_context_id',t('identity.sessionPublicId')),
       cond('target_tenant_id',TENANT),cond('target_account_id',acct),
       cond('return_path',dict(template='/docs/reauth/{{blocks.path.outputs.result.digest}}'))],'update'),
    exists('flow',DENY),
    check('state',t(x+'state',p('regex',['^(channel_verified|account_selected|factor_required|ready)$','test'])),DENY),
    check('pending',absent(x+'completed_at'),DENY),
    check('method',t(x+'first_factor_method',p('regex',['^(password|oidc|saml)$','test'])),DENY),
    read('proof','auth_flow_account','verified_at expires_at',[
       cond('flow_id',t(x+'id')),cond('target_tenant_id',TENANT),cond('target_account_id',acct),
       cond('auth_version',t('blocks.account.outputs.data.auth_version')),cond('proof_method',t(x+'first_factor_method'))],'share'),
    exists('proof',DENY),call('assess','auth__assess_selected',flow_id=t(x+'public_id'),candidate=dict(
       account_id=acct,member_id=MEMBER,tenant_id=TENANT,public_id=t('blocks.account.outputs.data.public_id'),status='active')),
    check('verified',eq('blocks.assess.outputs.result.decision.next_action','COMPLETE'),DENY),
    clock(),check('fresh',cmp(x+'first_factor_at','gt','datetime',offset_seconds('blocks.clock.outputs.data.at',-300)),DENY),
    check('past',cmp(x+'first_factor_at','le','datetime',NOW),DENY),
    check('expiry',cmp(x+'expires_at','gt','datetime',NOW),DENY),
    check('proof_live',cmp('blocks.proof.outputs.data.expires_at','gt','datetime',NOW),DENY),
    update('close','auth_flow',dict(state='completed',next_action='COMPLETE',completed_at=NOW,updated_at=NOW),[
       *recently_changed(x),cond('state',t(x+'state'))]),one('close',DENY)],dict(allowed=True))
def reauth(op,key):
    return call('proof','auth__docs_reauthenticate',token=t(CMD+'reauth_token'),payload=dict(
        operation=op,resource_id=RID,version=t(A+'resource.row_version',NUMERIC),value=t(CMD+key)))
def owner_checks():
    return [check('tenant',eq(A+'resource.tenant_id',TENANT),DENY),
       check('owner',eq(A+'resource.owner_member_id',MEMBER),DENY),cas(A+'resource.row_version')]

# The recipient need not be a current reader, but must be an active member of
# the same tenant. A transfer invitation never conveys resource read access.
transfer_fields='id public_id tenant_id resource_id from_member_id to_member_id resource_version state expires_at row_version'
transfer='doc_transfer'
TR='blocks.transfer.outputs.data.'
T_STALE='TRANSFER_STALE'
member_id=dict(type='string',minLength=1,maxLength=100)
leaf('organization__docs_transfer_member',dict(public_id=member_id),obj(dict(id=ID)),[
    read('subject','member','id',[*OWNER,cond('public_id',t('params.public_id')),cond('account_status','active')],'share'),
    exists('subject',DENY)],dict(id=t('blocks.subject.outputs.data.id')))
leaf('docs__transfer_view',dict(resource_id=UUID,transfer_id=UUID),resolve_schema(CATALOG['docTransferCreate']['response_schema']),[
    resource_row('resource',t('params.resource_id')),exists('resource',MISSING),
    read('transfer',transfer,transfer_fields,[*OWNER,cond('resource_id',t(R+'id')),cond('public_id',t('params.transfer_id'))]),
    exists('transfer',MISSING),branch('source',eq(TR+'from_member_id',MEMBER),'recipient','to'),
    check('to',eq(TR+'to_member_id',MEMBER),DENY),
    call('recipient','organization__docs_public_member',tenant_id=TENANT,member_id=t(TR+'to_member_id'))],
    dict(id=t(TR+'public_id'),resource_id=t('params.resource_id'),to_member_id=t('blocks.recipient.outputs.result.public_id'),
         state=t(TR+'state'),expires_at=t(TR+'expires_at'),version=t(TR+'row_version',NUMERIC)))
def invitations(id):
    return [finish(dict(id=id)),stop(call('saved','docs__transfer_view',resource_id=RID,transfer_id=id)),
       call('prior','docs__transfer_view',resource_id=RID,transfer_id=t(T+'id'))]
TID=t(CMD+'transfer_id')
to=t('blocks.recipient.outputs.result.id')
http('docTransferCreate',[lock,session,*changes('docTransferCreate'),access(),*owner_checks(),
    call('recipient','organization__docs_transfer_member',public_id=t(CMD+'to_member_id')),
    check('different',cmp('blocks.recipient.outputs.result.id','ne','strict',MEMBER),CHECK),
    reauth('docTransferCreate','to_member_id'),
    update('expire',transfer,dict(state='expired',updated_at=NOW),[
       *OWNER,cond('resource_id',t(A+'resource.id')),cond('state','pending'),cond('expires_at',NOW,'LE')]),
    read('pending',transfer,'id',[*OWNER,cond('resource_id',t(A+'resource.id')),cond('state','pending')]),
    check('available',absent('blocks.pending.outputs.data'),T_STALE),
    uid(),create('save',transfer,dict(tenant_id=TENANT,resource_id=t(A+'resource.id'),from_member_id=MEMBER,
       to_member_id=to,resource_version=t(A+'resource.row_version'),state='pending',expires_at=offset_seconds('blocks.clock.outputs.data.at',7*86400))),
    *record('transfer',RID,t(A+'resource.id'),t(A+'resource.row_version'),action='docTransferCreate',transfer_id=NEW),
    read('posted','doc_event','id',[*OWNER,cond('seq',t('blocks.event.outputs.result.seq')),cond('resource_id',t(A+'resource.id'))]),
    exists('posted',MISSING),uid('notification_id'),
    create('notice','doc_notification',dict(tenant_id=TENANT,resource_id=t(A+'resource.id'),event_id=t('blocks.posted.outputs.data.id'),
       recipient_member_id=to,channel='inbox',state='delivered'),t('blocks.notification_id.outputs.value')),
    *invitations(NEW)],responses=views)
leaf('files__docs_managed_transfer',dict(id=ID,expected=ID,at=AT),ALLOWED,[
    update('save',MR,dict(owner_member_id=MEMBER,updated_at=t('params.at')),
       [*OWNER,cond('id',t('params.id')),cond('kind','doc'),cond('status','active'),cond('owner_member_id',t('params.expected'))]),
    one('save',T_STALE)],dict(allowed=True))
acl_filters=[*OWNER,cond('resource_id',t('params.resource.id')),cond('principal_kind','member'),
   cond('principal_tenant_id',TENANT),cond('principal_public_id',t('blocks.owner.outputs.result.public_id'))]
leaf('docs__former_owner_manager',dict(resource=ANY,at=AT),ALLOWED,[
    call('owner','organization__docs_public_member',tenant_id=TENANT,member_id=t('params.resource.owner_member_id')),
    read('existing','doc_acl','id row_version',acl_filters,'update'),
    branch('known',t('blocks.existing.outputs.data','not_null'),'upgrade','uuid'),
    update('upgrade','doc_acl',dict(role='manager',expires_at=None,updated_at=t('params.at')),recently_changed('blocks.existing.outputs.data.')),
    stop(one('upgrade')),uid(),create('grant','doc_acl',dict(tenant_id=TENANT,resource_id=t('params.resource.id'),principal_kind='member',
        principal_tenant_id=TENANT,principal_public_id=t('blocks.owner.outputs.result.public_id'),role='manager'))],
    dict(allowed=True))
leaf('docs__transfer_decide',dict(decision=dict(enum=['accept','reject']),resource=ANY,transfer=ANY,at=AT),ALLOWED,[
    branch('accept',eq('params.decision','accept'),'source','reject'),
    update('reject',transfer,dict(state='rejected',updated_at=t('params.at')),recently_changed('params.transfer.')),one('reject',T_STALE),
    *record('docTransferDecide',t('params.resource.public_id'),t('params.resource.id'),t('params.resource.row_version'),decision='reject'),
    update('source',DR,dict(owner_member_id=MEMBER,updated_at=t('params.at')),recently_changed('params.resource.')),one('source',T_STALE),
    call('managed','files__docs_managed_transfer',id=t('params.resource.managed_resource_id'),expected=t('params.transfer.from_member_id'),at=t('params.at')),
    call('acl','docs__former_owner_manager',resource=t('params.resource'),at=t('params.at')),
    update('approve',transfer,dict(state='accepted',updated_at=t('params.at')),recently_changed('params.transfer.')),one('approve',T_STALE),
    call('audit_accept','audit__record_doc_tree',action='docTransferDecide',id=t('params.resource.public_id'),changes=dict(decision='accept')),
    call('event_accept','docs__record_event',resource_id=t('params.resource.id'),type='docTransferDecide',version=next_version('params.resource.row_version'),
        payload=dict(id=t('params.resource.public_id'),decision='accept'))],dict(allowed=True))
decision=original('docs__transfer_decide')
for step in decision['blocks']:
    if step['uuid']=='event':step['nextBlock']=None
save(F/'docs__transfer_decide.json',decision)
http('docTransferDecide',[lock,session,*changes('docTransferDecide'),resource_row('resource',RID,'update'),exists('resource',MISSING),
    read('transfer',transfer,transfer_fields,[*OWNER,cond('resource_id',t(R+'id')),cond('public_id',TID)],'update'),exists('transfer',MISSING),
    check('target',eq(TR+'to_member_id',MEMBER),DENY),check('pending',eq(TR+'state','pending'),T_STALE),
    check('timely',cmp(TR+'expires_at','gt','datetime',NOW),T_STALE),
    check('source',eq(TR+'from_member_id',t(R+'owner_member_id')),T_STALE),
    check('resource_version',eq(TR+'resource_version',t(R+'row_version')),T_STALE),check('active',eq(R+'state','active'),T_STALE),
    call('decide','docs__transfer_decide',decision=t(CMD+'decision'),resource=t('blocks.resource.outputs.data'),transfer=t('blocks.transfer.outputs.data'),at=NOW),
    *invitations(TID)],responses=views)


# Permanent deletion is two-phase. Request and platform job are committed
# together. A fresh Worker lease and retention check precede every deletion.
purge_kind='docs.purge'
busy='RETENTION_HELD'
job_fields='id public_id resource_id kind state format error_code expires_at conversion_report row_version requester_member_id platform_job_id'
purge_payload=obj(dict(resource_id=UUID,job_id=UUID,batch=UUID))
pp='params.payload.'
key=dict(template='docs.purge:{{params.payload.job_id}}')
save(ROOT/'contracts/docs/purge.job.json',purge_payload)
save(ROOT/'jobs/docs.purge.json',dict(schemaVersion=1,module='docs',kind=purge_kind,trigger='command',
   workerRole='default',inputContract='contracts/docs/purge.job.json',retry=dict(maxAttempts=5),
   lease=dict(seconds=60,renewSeconds=20),budget=dict(timeoutMs=30000,maxSteps=30000,maxItems=1000),
   fragmentUuid='docs__purge_commit'))
leaf('platformjobs__docs_purge_queue',dict(payload=purge_payload),obj(dict(id=ID)),[
    uid(),clock(),create('queue','platform_job',dict(tenant_id=TENANT,dedupe_key=key,
        source_event_id=key,kind=purge_kind,available_at=NOW,payload=t('params.payload'),max_attempts=5)),
    read('job','platform_job','id',[*OWNER,cond('public_id',NEW)]),exists('job',MISSING)],
    dict(id=t('blocks.job.outputs.data.id')))
def holds(name,predicate):
    return [read(name,'retention_hold','id',[*OWNER,cond('resource_id',t('params.id')),cond('released_at',None,'ISNULL'),predicate],'share'),
        check(name+'_clear',absent('blocks.'+name+'.outputs.data'),busy)]
leaf('files__docs_purge_check',dict(id=ID),ALLOWED,[
    read('managed',MR,'id',[*OWNER,cond('id',t('params.id')),cond('kind','doc'),cond('status','trashed')],'update'),
    exists('managed',MISSING),clock(),*holds('forever',cond('expires_at',None,'ISNULL')),
    *holds('open',cond('expires_at',NOW,'GT'))],dict(allowed=True))
leaf('docs__purge_mark',dict(entry=ANY,at=AT),ALLOWED,[
    check('owner',eq(Z+'owner_member_id',MEMBER),DENY),
    call('check','files__docs_purge_check',id=t(Z+'managed_resource_id')),
    update('save',DR,dict(state='purging',trashed_at=None,updated_at=t('params.at')),recently_changed(Z)),one('save'),
    *revoke_reads(),*record('docPurge',t(Z+'public_id'),t(Z+'id'),next_version(Z+'row_version'))],dict(allowed=True))
leaf('docs__purge_lock',dict(node=ANY,space_id=ID,batch=UUID),candidate,[
    branch('state',eq('params.node.node.state','trashed'),'batch',None),
    branch('batch',eq('params.node.node.trash_batch',t('params.batch')),'access',None),
    call('access','docs__trash_access',resource_id=t('params.node.node.public_id')),
    check('tenant',eq(A+'resource.tenant_id',TENANT),DENY),check('owner',eq(A+'resource.owner_member_id',MEMBER),DENY),
    check('space',eq(A+'resource.space_id',t('params.space_id')),DENY),
    check('same',eq(A+'resource.row_version',t('params.node.node.row_version')),CAS)],
    responses=dict(state_no=skip,batch_no=skip,same=dict(include=True,value=dict(resource=t(A+'resource')))))
leaf('docs__purge_view',dict(resource_id=UUID,job_id=UUID),resolve_schema(CATALOG['docPurge']['response_schema']),[
    resource_row('resource',t('params.resource_id')),exists('resource',MISSING),
    read('job','doc_job',job_fields,[*OWNER,cond('requester_member_id',MEMBER),cond('public_id',t('params.job_id')),
       cond('resource_id',t(R+'id')),cond('kind','purge')]),exists('job',MISSING),
    call('view','docs__job_view',job=t('blocks.job.outputs.data'),resource_id=t('params.resource_id'))],result('view'))
http('docPurge',[lock,session,*changes('docPurge'),call('access','docs__trash_access',resource_id=RID),*owner_checks(),
    check('title',eq(A+'resource.title',t(CMD+'confirm_title')),CHECK),
    reauth('docPurge','confirm_title'),*space_lock(),subtree(t(A+'resource.id')),
    loop('checks',ordered(),'docs__purge_lock',dict(node=item,space_id=t(S+'id'),batch=t(A+'resource.trash_batch')),'mark'),
    loop('mark',selected('checks'),'docs__purge_mark',dict(entry=item,at=NOW),'bump'),
    *advance_space(),uid(),call('queue','platformjobs__docs_purge_queue',
        payload=dict(job_id=NEW,resource_id=RID,batch=t(A+'resource.trash_batch'))),
    create('job','doc_job',dict(tenant_id=TENANT,resource_id=t(A+'resource.id'),kind='purge',requester_member_id=MEMBER,
        format='original',state='pending',platform_job_id=t('blocks.queue.outputs.result.id'),conversion_report=dict(messages=[]))),
    finish(dict(id=NEW)),stop(call('saved','docs__purge_view',resource_id=RID,job_id=NEW)),
    call('prior','docs__purge_view',resource_id=RID,job_id=t(T+'id'))],responses=views)
leaf('platformjobs__docs_purge_lease',dict(payload=purge_payload),obj(dict(id=ID)),[
    check('kind',eq('job.kind',purge_kind),DENY),clock(),
    read('lease','platform_job','id payload',[
        *OWNER,cond('kind',purge_kind),cond('public_id',t('job.publicId')),cond('state','running'),
        cond('lease_owner',t('job.owner')),cond('lease_token',t('job.token')),cond('lease_until',NOW,'GT'),
        cond('source_event_id',key),cond('dedupe_key',key)],None),
    exists('lease',DENY),check('saved',t('blocks.lease.outputs.data.payload','canonical_json',p('digest','hex'),
        p('compare',dict(operator='eq',type='strict',value=digest('params.payload')))),DENY)],
    dict(id=t('blocks.lease.outputs.data.id')))
leaf('files__docs_purge_unlink',dict(resource_id=UUID,id=ID,at=AT),ALLOWED,[
    call('held','files__docs_purge_check',id=t('params.id')),
    update('release','file_reference',dict(removed_at=t('params.at'),updated_at=t('params.at')),
        [*OWNER,cond('resource_kind','doc'),cond('resource_public_id',t('params.resource_id')),cond('removed_at',None,'ISNULL')]),
    update('managed',MR,dict(status='purged',title='[purged]',size_bytes=0,parent_resource_id=None,trashed_at=None,
        purged_at=t('params.at'),updated_at=t('params.at')),[*OWNER,cond('id',t('params.id')),cond('status','trashed')]),one('managed')],
    dict(allowed=True))
def purge_where(field='resource_id'):
    return [*OWNER,cond(field,t(R+'id'))]
leaf('docs__purge_comment',dict(id=ID),ALLOWED,[
    delete('mentions','doc_mention',[*OWNER,cond('comment_id',t('params.id'))])],dict(allowed=True))
leaf('docs__purge_thread',dict(id=ID),ALLOWED,[
    rows('items','doc_comment','id',[*OWNER,cond('thread_id',t('params.id'))],limit=1000),no_more(),
    loop('comments',t('blocks.items.outputs.datas'),'docs__purge_comment',dict(id=t('iteration.item.id')),'delete'),
    delete('delete','doc_comment',[*OWNER,cond('thread_id',t('params.id'))])],dict(allowed=True))
leaf('docs__purge_link',dict(id=ID),ALLOWED,[
    delete('sessions','doc_link_session',[*OWNER,cond('link_id',t('params.id'))])],dict(allowed=True))
purge_tables='doc_comment_thread doc_share_link doc_personal doc_notification doc_transfer doc_access_request doc_acl doc_ticket doc_file_binding doc_search doc_update doc_content doc_version'.split()
leaf('docs__purge_one',dict(node=ANY,batch=UUID,at=AT,requester=ID),ALLOWED,[
    branch('marked',eq('params.node.node.state','purging'),'same',None),
    branch('same',eq('params.node.node.trash_batch',t('params.batch')),'resource',None),
    read('resource',DR,R_FIELDS,[*OWNER,cond('id',t('params.node.node.id')),cond('state','purging'),
         cond('trash_batch',t('params.batch')),cond('owner_member_id',t('params.requester'))],'update'),exists('resource',MISSING),
    call('unlink','files__docs_purge_unlink',resource_id=t(R+'public_id'),id=t(R+'managed_resource_id'),at=t('params.at')),
    rows('threads','doc_comment_thread','id',purge_where(),limit=1000),no_more('threads'),
    loop('thread',t('blocks.threads.outputs.datas'),'docs__purge_thread',dict(id=t('iteration.item.id')),'links'),
    rows('links','doc_share_link','id',purge_where(),limit=1000),check('link_budget',cmp('blocks.links.outputs.datas.length','lt','integer',1000),CHECK),
    loop('link',t('blocks.links.outputs.datas'),'docs__purge_link',dict(id=t('iteration.item.id')),'templates'),
    delete('templates','doc_template',purge_where('source_resource_id')),
    delete('converted','doc_job',[*purge_where(),cond('kind','purge','NEQ')]),
    *[delete('remove_'+table,table,purge_where()) for table in purge_tables],
    update('tombstone',DR,dict(state='purged',title='[purged]',parent_id=None,original_parent_id=None,trash_batch=None,purge_after=None,
        current_file_version=None,updated_at=t('params.at')),recently_changed(R)),one('tombstone')],dict(allowed=True))
leaf('docs__purge_commit',dict(payload=purge_payload),obj(dict(purged=BOOL)),[
    call('lease','platformjobs__docs_purge_lease',payload=t('params.payload')),clock(),
    resource_row('resource',t(pp+'resource_id'),'update'),exists('resource',MISSING),
    read('job','doc_job',job_fields,[*OWNER,cond('resource_id',t(R+'id')),cond('public_id',t(pp+'job_id')),
       cond('platform_job_id',t('blocks.lease.outputs.result.id')),cond('kind','purge')],'update'),exists('job',MISSING),
    check('state',eq('blocks.job.outputs.data.state','pending'),CAS),
    check('purging',eq(R+'state','purging'),CAS),check('batch',eq(R+'trash_batch',t(pp+'batch')),CAS),subtree(t(R+'id')),
    loop('clean',ordered(),'docs__purge_one',dict(node=item,batch=t(pp+'batch'),at=NOW,requester=t('blocks.job.outputs.data.requester_member_id')),'complete'),
    update('complete','doc_job',dict(state='succeeded',updated_at=NOW),recently_changed('blocks.job.outputs.data.')),one('complete')],
    dict(purged=True),tx=ROOT_TX)


# Space membership. Resolve peers through Contacts before and after taking
# both tenants in numeric order. A renewed pair has a different version.
peer=original('contacts__target_peer')
peer['uuid']='contacts__docs_space_member_peer'
for step in peer['blocks']:
    if step.get('functionName')=='assert':step['inputs']['code']=DENY
save(F/(peer['uuid']+'.json'),peer)
pair=original('contacts__pair_for_target')
pair['uuid']='contacts__docs_space_member_pair'
for step in pair['blocks']:
    if step.get('functionName')=='assert':step['inputs']['code']=DENY
    if step['uuid']=='pair':step['inputs']['lock']='update'
save(F/(pair['uuid']+'.json'),pair)
subject=obj(dict(member_id=member_id,tenant_id=UUID))
grant_fields=obj(dict(member_id=ID,member_tenant_id=ID,source_pair_id=ID_NULL,source_pair_version=ID_NULL))
peer_id=t('blocks.peer.outputs.result.tenant_id')
target=t('params.target')
leaf('organization__docs_space_member_local',dict(public_id=member_id),obj(dict(id=ID)),[
    read('member','member','id',[*OWNER,cond('public_id',t('params.public_id')),cond('account_status','active'),
       cond('employment_status','departed','NEQ'),cond('deleted_at',None,'ISNULL')],'share'),exists('member',DENY)],
    dict(id=t('blocks.member.outputs.data.id')))
leaf('docs__space_member_target',dict(target=subject,role=dict(enum=['viewer','editor','manager'])),grant_fields,[
    branch('local',eq('params.target.tenant_id',t('identity.tenantPublicId')),'lock','lower'),
    lock,stop(call('local_member','organization__docs_space_member_local',public_id=t('params.target.member_id'))),
    check('lower',cmp('params.role','ne','strict','manager'),'EXTERNAL_ROLE_FORBIDDEN'),
    call('peer','contacts__docs_space_member_peer',target=target),
    call('order','contacts__tenant_order',tenant_id=peer_id),
    loop('locks',t('blocks.order.outputs.result.tenants'),'contacts__lock_target_tenant',
        dict(tenant_id=item,mutation=True),'policy',2),
    read('policy','doc_policy','external_collab_allowed',OWNER,'share'),exists('policy',DENY),
    check('enabled',t('blocks.policy.outputs.data.external_collab_allowed'),DENY),
    call('pair','contacts__docs_space_member_pair',target=target),
    call('verified','contacts__docs_space_member_peer',target=target),
    check('same_tenant',eq('blocks.verified.outputs.result.tenant_id',peer_id),DENY),
    check('same_member',eq('blocks.verified.outputs.result.member_id',t('blocks.peer.outputs.result.member_id')),DENY)],
    responses=dict(local_member=dict(member_id=t('blocks.local_member.outputs.result.id'),member_tenant_id=TENANT,
        source_pair_id=None,source_pair_version=None),
        same_member=dict(member_id=t('blocks.peer.outputs.result.member_id'),member_tenant_id=peer_id,
        source_pair_id=t('blocks.pair.outputs.result.row.id'),source_pair_version=t('blocks.pair.outputs.result.row.row_version'))))
def manager():
    return [space_row(SID),exists('space',MISSING),call('role','docs__space_role',space=t('blocks.space.outputs.data')),
       allowed('blocks.role.outputs.result.',3)]
def membership(source):
    return [read('membership',SM,'id public_id role row_version',[*OWNER,cond('space_id',t(S+'id')),
       cond('member_tenant_id',t(source+'member_tenant_id')),cond('member_id',t(source+'member_id'))],'update')]
EX='blocks.membership.outputs.data.'
grant_version=obj(dict(version=VERSION))
leaf('docs__space_member_write',dict(space=ANY,recipient=grant_fields,role=dict(enum=['viewer','editor','manager']),at=AT),
    grant_version,[
    branch('owner',eq('params.space.owner_member_id',t('params.recipient.member_id')),'keep','membership'),
    check('keep',eq('params.role','manager'),DENY),
    read('membership',SM,'id row_version',[*OWNER,cond('space_id',t('params.space.id')),
       cond('member_tenant_id',t('params.recipient.member_tenant_id')),cond('member_id',t('params.recipient.member_id'))],'update'),
    branch('known',t('blocks.membership.outputs.data','not_null'),'write','uuid'),
    update('write',SM,dict(role=t('params.role'),source_pair_id=t('params.recipient.source_pair_id'),
       source_pair_version=t('params.recipient.source_pair_version'),updated_at=t('params.at')),recently_changed(EX)),
    stop(one('write')),uid(),create('grant',SM,dict(tenant_id=TENANT,space_id=t('params.space.id'),
       member_tenant_id=t('params.recipient.member_tenant_id'),member_id=t('params.recipient.member_id'),role=t('params.role'),
       source_pair_id=t('params.recipient.source_pair_id'),source_pair_version=t('params.recipient.source_pair_version')))],
    responses=dict(write_one=dict(version=increment(EX+'row_version')),grant=dict(version=1)))
def membership_finish(operation,version):
    return [*advance_space(),*record(operation,SID,None,next_version(S+'row_version'),member_id=t(CMD+'member_id'),
        member_tenant_id=default(CMD+'member_tenant_id',t('identity.tenantPublicId'))),
        stop(finish(dict(ok=True,version=version))),check('prior',eq(T+'ok',True),CONFLICT)]
def membership_responses(version):
    return dict(finish=dict(ok=True,version=version),prior=dict(ok=True,version=t(T+'version')))
target_tenant=default(CMD+'member_tenant_id',t('identity.tenantPublicId'))
v=t('blocks.write.outputs.result.version')
http('docSpaceMemberUpsert',[session,
    call('recipient','docs__space_member_target',target=dict(member_id=t(CMD+'member_id'),tenant_id=target_tenant),role=t(CMD+'role')),
    *manager(),*changes('docSpaceMemberUpsert'),call('write','docs__space_member_write',space=t('blocks.space.outputs.data'),
        role=t(CMD+'role'),recipient=result('recipient'),at=NOW),
    *membership_finish('docSpaceMemberUpsert',v)],responses=membership_responses(v))
v=increment(EX+'row_version')
http('docSpaceMemberDelete',[lock,session,*manager(),*changes('docSpaceMemberDelete'),
    routine('target','read_docs_space_member',[SID,target_tenant,t(CMD+'member_id')],'member_tenant_id member_id'),
    exists('target',MISSING),check('nonowner',cmp('blocks.target.outputs.data.member_id','ne','strict',t(S+'owner_member_id')),DENY),
    *membership('blocks.target.outputs.data.'),exists('membership',MISSING),cas(EX+'row_version'),
    delete('remove',SM,recently_changed(EX)),one('remove'),
    *membership_finish('docSpaceMemberDelete',v)],responses=membership_responses(v))

