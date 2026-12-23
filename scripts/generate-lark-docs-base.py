"""Docs command boundaries, authorization and member-scoped replay."""
import os,json
from pathlib import Path
from messenger_dsl import ROOT,ROOT_TX,TX,F,ID,UUID,DB,original,save,obj,t,p,values,leaf,graph,check,call,clock,cond,eq,node,branch,read,result

design=Path(os.getenv('LARK_SPEC_ROOT',Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
ops={x['operationId']:x for x in json.loads((design/'platform/dsl/operation-manifest.json').read_text())['operations'] if x['module']=='docs'}
spec=json.loads((design/'docs/tech-doc/api/openapi.json').read_text())['components']['schemas']
tenant=t('identity.tenantId')
member=t('identity.memberId')
bool_t=dict(type='boolean')
integer=dict(type='integer',minimum=1)
any_obj=dict(type='object')
maybe_obj=dict(type=['object','null'])
hash_t=dict(type='string',pattern='^[a-f0-9]{64}$')
param=lambda f:t('params.'+f)
val=lambda b,f:t('blocks.'+b+'.outputs.result.'+f)
row=lambda f:t('blocks.row.outputs.data.'+f)
stamp=t('blocks.clock.outputs.data.at')
uid=t('blocks.uid.outputs.value')
random=lambda name='uid':node(name,'randomId',dict(format='uuid'),['value'])
compare=lambda op,v,kind='strict':p('compare',dict(type=kind,operator=op,value=v))
opt=lambda value:p('default_value',[value,'missing'])
missing='RESOURCE_UNAVAILABLE'
conflict='IDEMPOTENCY_CONFLICT'
def db(table,**options):
    return dict(datasource=DB,table='feishu_admin.'+table,**options)

def update(name,table,fields,conditions):
    return node(name,'update',db(table,conditions=conditions,fields={**fields,'updated_at':stamp},increments=dict(row_version='1')),['affected'])

def make(name,table,fields):
    return node(name,'create',db(table,fields=fields,idField='public_id'),['uuid'])

def affected(name,code='VERSION_CONFLICT'):
    return check(name+'_one',eq('blocks.'+name+'.outputs.affected',1),code)

for part in ['session','cursor_encode','cursor_decode','cursor_open','cursor_seal','command_page','command_offset','command_filter_hash','command_page_item']:
    target='docs__'+part
    data=json.loads(json.dumps(original('calendar__'+part)).replace('calendar__','docs__').replace('calendar.cursor','docs.cursor'))
    data.update(module='docs')
    save(F/(target+'.json'),data)

# The idempotency record belongs to the authenticated actor's tenant, even
# when the resource belongs to another tenant. Never persist bearer secrets.
current=dict(tenant_id=tenant,member_id=member)
keys=dict(**current,operation=param('operation'),idempotency_key=param('key'))
expiry=t('blocks.clock.outputs.data.at',p('datetime_normalize',dict(offsetSeconds=86400,precision='microsecond')))
receipt=dict(request_hash=param('request_hash'),http_status=200,response=dict(pending=True),expires_at=expiry)
where=[cond(k,v)for k,v in current.items()]
leaf('docs__request_begin',dict(operation=dict(type='string',minLength=1,maxLength=80),key=dict(type='string',minLength=1,maxLength=128),request_hash=hash_t),
    obj(dict(id=ID,replayed=bool_t,result=maybe_obj)),[
    random(),clock(),node('claim','upsert',db('doc_idempotency',idField='public_id',fields=dict(public_id=uid,**keys,**receipt),
        conflictAction='doNothing',conflictFields=list(keys)),['uuid']),
    read('row','doc_idempotency','id public_id request_hash response expires_at row_version',[cond(k,v)for k,v in keys.items()],'update'),
    check('exists',t('blocks.row.outputs.data','not_null'),conflict),
    branch('new',eq('blocks.row.outputs.data.public_id',uid),None,'expired'),
    branch('expired',t('blocks.row.outputs.data.expires_at',compare('le',stamp,'datetime')),'renew','same'),
    update('renew','doc_idempotency',receipt,where+[cond('id',row('id')),cond('row_version',row('row_version'))]),
    dict(affected('renew',conflict),nextBlock=None),
    check('same',eq('blocks.row.outputs.data.request_hash',param('request_hash')),conflict),
    check('complete',t('blocks.row.outputs.data.response.pending',opt(False),compare('eq',False)),conflict)],
    responses=dict(new_yes=dict(id=row('id'),replayed=False,result=None),renew_one=dict(id=row('id'),replayed=False,result=None),
        complete=dict(id=row('id'),replayed=True,result=row('response'))))
leaf('docs__request_finish',dict(id=ID,request_hash=hash_t,result=any_obj),obj(dict(saved=bool_t)),[
    clock(),update('save','doc_idempotency',dict(response=param('result')),where+[cond('id',param('id')),cond('request_hash',param('request_hash'))]),
    affected('save',conflict)],dict(saved=True))


resource_cols='id public_id tenant_id managed_resource_id space_id parent_id kind title owner_member_id shortcut_target_id state break_inheritance comment_role copy_role download_role external_allowed trashed_at trash_batch original_parent_id purge_after current_file_version row_version created_at updated_at'
space_cols='id public_id tenant_id owner_member_id name description kind visibility create_role tree_version state row_version created_at updated_at'
policy_cols='id tenant_id external_allowed external_collab_allowed event_head version_retention_days trash_days file_bytes_max row_version'
rid=param('resource_id')
owner=t('subject.tenantId')
rank_type=dict(type='integer',minimum=1,maximum=4)
permission=spec['Permission']
scope=dict(resource_id=UUID)
def delegated(block,resource_id=rid):
    block['inputs']['writeScope']=dict(fragmentUuid='docs__files_owner_subject',params=dict(target_id=resource_id))
    return block

leaf('docs__access_details',scope,obj(dict(resource=any_obj,space=any_obj,policy=any_obj)),[
    read('resource','doc_resource',resource_cols,[cond('public_id',rid),cond('tenant_id',owner),cond('state','active')]),
    check('current',t('blocks.resource.outputs.data','not_null'),missing),
    read('space','doc_space',space_cols,[cond('tenant_id',owner),cond('id',t('blocks.resource.outputs.data.space_id'))]),
    read('policy','doc_policy',policy_cols,[cond('tenant_id',owner)])],
    {k:t('blocks.'+k+'.outputs.data')for k in ['resource','space','policy']})

def projection(role,source,inherited):
    return dict(role=role,inherited=inherited,sources=[source],**{'can_'+k:t('params.rank',compare('ge',val(k,'rank'))) for k in ['comment','copy','download']})
leaf('docs__permission',dict(rank=rank_type,resource=any_obj,direct=bool_t),permission,[
    *[call(k,'docs__files_role_rank',role=param('resource.'+k+'_role')) for k in ['comment','copy','download']],
    branch('owner',eq('params.rank',4),None,'manager'),
    branch('manager',eq('params.rank',3),'manage','editor'),
    branch('editor',eq('params.rank',2),'edit','view'),
    *[branch(k,param('direct'),None,None)for k in ['manage','edit','view']]],
    responses={'owner_yes':projection('owner','owner',False),
        **{k+'_'+suffix:projection(role,'direct' if direct else 'inherited',not direct)for k,role in [('manage','manager'),('edit','editor'),('view','viewer')]
          for direct,suffix in [(True,'yes'),(False,'no')]}})

# Compile from the same locked plan as Files, including group membership,
# contact-pair generation, tenant policy and ancestor inheritance checks.
access_output=dict(resource=any_obj,space=any_obj,policy=any_obj,permission=permission,rank=rank_type)
facts=original('docs__files_access_facts')
nodes=facts['blocks'][1:]
for b in nodes:
    if b['uuid']=='kind':
        b['inputs']['condition']['processors'][0]['param'][0]='^(document|file|folder|shortcut)$'
    if b['uuid']=='editor':
        b['inputs']['code']=missing
        b['nextBlock']='details'
    if b['uuid']=='link':
        b['inputs']['params']['session_hash']=None
acl_node=next(k for k in nodes if k['uuid']=='acls')
# Both member paths in docs__files_principal reject a different tenant or
# member before looking up contact provenance. Elide only those zero ranks,
# after the unfiltered plan, ACL budget, locks and snapshot checks. Keep the
# full principal evaluation for matching members and every other ACL kind.
actor_acl=p('array_filter',{
    'type':'object',
    'if':dict(properties=dict(principal_kind=dict(const='member')),required=['principal_kind']),
    'then':dict(properties=dict(principal_tenant_id=dict(const=tenant),
                                principal_public_id=dict(const=t('identity.memberPublicId'))),
                required=['principal_tenant_id','principal_public_id'])})
acl_node['inputs']['items']=t('blocks.snapshot.outputs.result.acls',actor_acl)
rank=val('max','rank')
direct=json.loads(json.dumps(acl_node))
direct.update(uuid='direct',nodes=[dict(uuid='direct_done',value='done',nextBlock='assigned')])
direct['inputs']['items']=t('blocks.snapshot.outputs.result.acls',actor_acl,p('array_filter',dict(type='object',properties=dict(
   resource_id=dict(const=val('snapshot','resource.id'))),required=['resource_id'])))
leaf('docs__resolve_access',dict(target_id=UUID),obj(access_output),[
    *nodes,delegated(call('details','docs__access_details',resource_id=param('target_id')),param('target_id')),direct,
    call('assigned','docs__files_max_rank',ranks=t('blocks.direct.outputs.results',p('array_map','/rank'))),
    call('permission','docs__permission',resource=val('details','resource'),rank=rank,direct=eq('blocks.assigned.outputs.result.rank',rank))],
    dict(**values('details',['resource','space','policy']),permission=result('permission'),rank=rank),tx={**TX,'mode':'savepoint'})

def soft_access(name,output,denied,granted):
    known=['FILE_UNAVAILABLE','RESOURCE_UNAVAILABLE','EXTERNAL_DISABLED','FORBIDDEN']
    leaf('docs__'+name,scope,obj(output),[
        dict(call('resolved','docs__resolve_access',target_id=rid),nextBlock='granted',errorNextBlock='known'),
        dict(check('granted',t('blocks.resolved.outputs.result.rank',compare('ge',1)),missing),nextBlock=None),
        dict(call('retried','docs__resolve_access',target_id=rid),nextBlock='fresh',errorNextBlock='again'),
        dict(check('fresh',t('blocks.retried.outputs.result.rank',compare('ge',1)),missing),nextBlock=None),
        dict(uuid='again',type='controller',functionName='switch_controller',inputs=dict(value=t('error.code'),dataType='string'),
            nodes=[dict(uuid='again_'+str(i),value=c,nextBlock='denied') for i,c in enumerate(known)]+[dict(uuid='last',type='DEFAULT',nextBlock='failed')]),
        dict(uuid='known',type='controller',functionName='switch_controller',inputs=dict(value=t('error.code'),dataType='string'),
             nodes=[dict(uuid='retry_version',value='VERSION_CONFLICT',nextBlock='retried')]+[dict(uuid='deny_'+str(i),value=c,nextBlock='denied')for i,c in enumerate(known)]+[dict(uuid='other',type='DEFAULT',nextBlock='failed')]),
        dict(check('failed',False,'POLICY_UNAVAILABLE'),nextBlock='denied'),
        check('denied',True if name=='visibility' else False,missing)],
        responses=dict(granted=granted,fresh=json.loads(json.dumps(granted).replace('blocks.resolved.', 'blocks.retried.')),denied=denied))
soft_access('access',access_output,values('resolved',access_output),values('resolved',access_output))
visibility={**{k:maybe_obj for k in ['resource','space','policy','permission']},'rank':dict(type='integer',minimum=0,maximum=4),
            **{k:bool_t for k in ['can_read','can_comment','can_copy','can_download']}}
soft_access('visibility',visibility,{k:False if k.startswith('can_') else 0 if k=='rank' else None for k in visibility},
    dict(**values('resolved',access_output),can_read=True,**{k:val('resolved','permission.'+k) for k in ['can_comment','can_copy','can_download']}))


for name,target in [('docs__record_event','docs__record_subject_event'),('platformjobs__emit_management','platformjobs__emit_docs_subject')]:
    data=json.loads(json.dumps(original(name)).replace('identity.tenantId','subject.tenantId')
        .replace('platformjobs__emit_management','platformjobs__emit_docs_subject'))
    data['uuid']=target
    save(F/(target+'.json'),data)


# Queue only document resource changes. Policy events use a null resource and
# never schedule a document conversion or external action inside the transaction.
event=original('docs__record_subject_event')
next(b for b in event['blocks'] if b['uuid']=='event')['inputs']['fields']['actor_member_id']=member
event['blocks'][-1]['nextBlock']='schedule'
event['blocks'].append(dict(call('schedule','docs__index_schedule_subject',resource_id=rid,type=param('type'),seq=event['response']['seq']),nextBlock=None))
save(F/'docs__record_subject_event.json',event)
audit=original('audit__record_calendar_change')
audit['uuid']='audit__record_docs_change'
audit['blocks'][1]['inputs']['fields']['object_type']='docs'
save(F/'audit__record_docs_change.json',audit)

def expand(x):
    if isinstance(x,list):return [expand(y) for y in x]
    if not isinstance(x,dict):return x
    if '$ref'in x:return expand(spec[x['$ref'].split('/')[-1]])
    return {k:expand(v)for k,v in x.items()if k not in ('example','default') and (k!='description' or isinstance(v,dict))}

def schema(name):
    return expand(spec[name])

def api(name,input_schema,reply,nodes,response=None,*,responses=None,cas=False,defaults=None):
    op=ops[name]
    stem=Path(op['targetAssetFile']).stem
    slug=stem.removeprefix('docs_')
    fn='docs__'+slug
    method=op['target']['method']
    post=method=='POST'
    head={}
    if post:head['Idempotency-Key']=dict(type='string',minLength=1,maxLength=128)
    if cas:head['If-Match']=dict(type='string',pattern='^"[1-9][0-9]{0,18}"$')
    req=obj(dict(header=obj(head),body=input_schema if post else obj({}),query=obj({}) if post else input_schema))
    output=schema(reply)
    parameters=dict(command=input_schema)
    args=dict(command=t('request.body' if post else 'request.query'))
    for field,key in [('Idempotency-Key','key'),('If-Match','if_match')]:
        if field in head:
            parameters[key]=head[field]
            args[key]=t('request.header["'+field+'"]')
    fields=[]
    for k in input_schema['properties']:
        chain=[opt(defaults[k])] if defaults and k in defaults else []
        if not post and k=='limit':chain.append(p('integer_add',0))
        fields.append(dict(key=k,processors=chain) if chain else dict(key=k))
    payload=dict(schemaVersion=2,module='docs',uuid=op['reservedDslUuid'],method=method,alias=name,
        request=dict(header=list(head),body=fields if post else [],query=fields if not post else []),inputSchema=req,resultSchema=output,
        blocks=graph([call('execute',fn,**args)]),response=result('execute'))
    save(ROOT/'apis'/(stem+'.json'),payload)
    for part,contract in [('request',req),('response',output)]:
        save(ROOT/'contracts/docs'/(slug.replace('_','-')+'.'+part+'.json'),contract)
    leaf(fn,parameters,output,nodes,response,responses=responses,tx=ROOT_TX)

def command(n,**other):
    request=schema(n+'Request')
    request['properties'].update(other)
    request['required'].extend(other)
    return request

def session():
    return call('session','docs__session')

def start():
    return [call('lock','organization__lock_tenant_exclusive',tenant_id=tenant),session()]

def admin(code='docs.policy.manage'):
    return [check('mfa',eq('identity.authLevel','admin_mfa'),'MFA_REQUIRED'),call('admin','organization__require_global_permission',permission=code)]

cmd='params.command.'
signature=t('params','canonical_json',p('digest','hex'))
replay=val('receipt','replayed')
saved=val('receipt','result')
def receipt(n):
    return call('receipt','docs__request_begin',operation=n,key=param('key'),request_hash=signature)

def finish(value):
    return call('finish','docs__request_finish',id=val('receipt','id'),request_hash=signature,result=value)

def version(path):
    return check('version',eq('params.if_match',dict(template='"{{'+path+'}}"')),'VERSION_CONFLICT')

def audit_log(action,id,changes):
    return call('audit','audit__record_docs_change',action='docs.'+action,id=id,changes=changes)

num=p('integer_add',0)
self_tenant=[cond('tenant_id',tenant)]
policy=schema('Policy')
policy_keys=['external_allowed','external_collab_allowed','version_retention_days']
def policy_row(name,lock='share'):
    return read(name,'doc_policy',policy_cols,self_tenant,lock)

policy_value=dict(external_allowed=False,external_collab_allowed=True,version_retention_days=30,trash_days=30,file_bytes_max=104857600,version=1)
leaf('docs__tenant_policy',{},policy,[policy_row('row'),branch('present',t('blocks.row.outputs.data','not_null'),None,None)],
    responses=dict(present_no=policy_value,present_yes=dict(**{k:row(k)for k in policy_keys},
        file_bytes_max=t('blocks.row.outputs.data.file_bytes_max',num),trash_days=row('trash_days'),version=t('blocks.row.outputs.data.row_version',num))))
api('docTenantPolicyGet',obj({}),'Policy',[session(),*admin(),call('current','docs__tenant_policy')],result('current'))
edits=command('docTenantPolicyUpdate')
edits['minProperties']=1
edits['properties']['version_retention_days']['maximum']=2147483647
# Both database models bump row_version on each doc_policy update.
# Publish the policy and advance its event counter with a single CAS.
policy_event=original('docs__record_event')
policy_tail=json.dumps(policy_event['blocks'][-3:]).replace('blocks.policy.outputs.data.event_head','params.previous_head')
policy_tail=json.loads(policy_tail)
policy_tail[1]['inputs']['fields']['actor_member_id']=member
leaf('docs__policy_event',dict(previous_head=dict(type='string'),resource_id=policy_event['inputSchema']['properties']['resource_id'],
    version=ID,type=dict(type='string'),payload=any_obj),obj(dict(saved=bool_t)),policy_tail,dict(saved=True))
tmp=original('docs__policy_event')
tmp['params']=[dict(key=k) if k=='resource_id' else k for k in tmp['params']]
save(F/'docs__policy_event.json',tmp)
api('docTenantPolicyUpdate',edits,'Policy',[
    *start(),*admin(),receipt('docTenantPolicyUpdate'),branch('prior',replay,None,'find'),policy_row('find','update'),
    branch('exists',t('blocks.find.outputs.data','not_null'),'row','seed'),
    node('seed','create',db('doc_policy',fields=dict(tenant_id=tenant),idField='tenant_id'),['uuid']),
    policy_row('row','update'),version('blocks.row.outputs.data.row_version'),clock(),
    update('write','doc_policy',dict(**{k:t(cmd+k,opt(row(k)))for k in policy_keys},event_head=t('blocks.row.outputs.data.event_head',p('integer_add',dict(representation='int64',addend='1')))),[*self_tenant,cond('row_version',row('row_version'))]),affected('write'),
    call('current','docs__tenant_policy'),audit_log('policy.update',t('identity.tenantPublicId'),result('current')),
    call('event','docs__policy_event',previous_head=row('event_head'),resource_id=None,type='policy.update',version=t('blocks.row.outputs.data.row_version',p('integer_add',dict(representation='int64',addend='1'))),
        payload=dict(version=val('current','version'))),finish(result('current'))],
    responses=dict(prior_yes=saved,finish=result('current')),cas=True)


# Even when inheritance of grants is broken, the strictest ancestor content
# threshold still applies. These internal rows never enter an API projection.
def loop(name,items,slug,params,after,limit=1000):
    return dict(uuid=name,type='controller',functionName='for_each_controller',inputs=dict(items=items,maxItems=limit,
        fragmentUuid='docs__'+slug,params=params),nodes=[dict(uuid=name+'_done',value='done',nextBlock=after)])

thresholds=['comment','copy','download']
leaf('docs__threshold',dict(node=any_obj),obj({k:integer for k in thresholds}),[
    call(k,'docs__files_role_rank',role=param('node.'+k+'_role'))for k in thresholds],{k:val(k,'rank')for k in thresholds})
det=original('docs__access_details')
det['blocks'][-1]['nextBlock']='chain'
chain=next(b for b in original('docs__files_snapshot')['blocks']if b['uuid']=='chain')
chain['inputs'].update(fields=['id','parent_id','comment_role','copy_role','download_role'],startIds=[t('blocks.resource.outputs.data.id')])
chain['nextBlock']='thresholds'
det['blocks']+=graph([chain,loop('thresholds',t('blocks.chain.outputs.datas'),'threshold',dict(node=t('iteration.item.node')),'comment',20),
    *[call(k,'docs__files_max_rank',ranks=t('blocks.thresholds.outputs.results',p('array_map','/'+k)))for k in thresholds]])[1:]
det['response']['limits']={k:val(k,'rank')for k in thresholds}
det['resultSchema']['properties']['limits']=obj({k:integer for k in thresholds})
det['resultSchema']['required'].append('limits')
save(F/'docs__access_details.json',det)
perm=original('docs__permission')
perm['params'].append('limits')
perm['inputSchema']['properties']['limits']=det['resultSchema']['properties']['limits']
perm['inputSchema']['required'].append('limits')
for response in perm['responses'].values():
    for k in thresholds:
        response['can_'+k]=t('params.rank',compare('ge',param('limits.'+k)))
perm['blocks']=perm['blocks'][:1]+perm['blocks'][4:]
perm['blocks'][0]['nextBlock']='owner'
save(F/'docs__permission.json',perm)
resolve=original('docs__resolve_access')
resolve['blocks'][-1]['inputs']['params']['limits']=val('details','limits')
save(F/'docs__resolve_access.json',resolve)

resource=t(cmd+'resource_id')
authority='blocks.access.outputs.result.'
r=authority+'resource.'
def access():
    return call('access','docs__access',resource_id=resource)

def manager():
    return check('manager',t(authority+'rank',compare('ge',3)),'FORBIDDEN')

def page(items,scope,filters):
    return call('page','docs__command_page',scope=scope,items=items,filters=dict(**filters,limit=t(cmd+'limit')),cursor=t(cmd+'cursor'))

def listed(name,table,fields,conditions,limit=1000):
    return node(name,'list',db(table,fields=fields.split(),conditions=conditions,limit=limit,
        orderBy=[dict(fieldName='id',direction='ASC')]),['datas'])

def routine(name,fn,args,fields):
    return node(name,'callDbFunction',dict(datasource=DB,functionName='feishu_admin.'+fn,fields=fields.split(),args=args,limit=1,mode='read'),['data'])

def page_query(**props):
    return obj(dict(**props,cursor=dict(type='string',maxLength=2048),limit=dict(type='integer',minimum=1,maximum=100)))

paged=dict(cursor='',limit=50)
res_id=val('access','resource.id')
gr_cols='id public_id resource_id principal_kind principal_tenant_id principal_public_id role expires_at row_version'
grant=schema('Grant')
def grant_view(prefix,public_tenant):
    return dict(id=t(prefix+'public_id'),principal_kind=t(prefix+'principal_kind'),principal_tenant_id=public_tenant,
        principal_id=t(prefix+'principal_public_id'),role=t(prefix+'role'),expires_at=t(prefix+'expires_at'),version=t(prefix+'row_version',num))

leaf('docs__grant_item',dict(item=any_obj),obj(dict(value=grant)),[
    routine('tenant','read_docs_grant_tenant',[param('item.resource_id'),param('item.principal_tenant_id')],'tenant_public_id'),
    check('resolved',t('blocks.tenant.outputs.data','not_null'),missing)],
    dict(value=grant_view('params.item.',t('blocks.tenant.outputs.data.tenant_public_id'))))
leaf('docs__permission_page',page_query(**scope)['properties'],schema('Permissions'),[
    call('access','docs__access',resource_id=rid),
    branch('manager',t(authority+'rank',compare('ge',3)),'acl',None),
    listed('acl','doc_acl',gr_cols,[cond('tenant_id',t(r+'tenant_id')),cond('resource_id',res_id)]),
    check('budget',t('blocks.acl.outputs.datas.length',compare('lt',1000)),'POLICY_UNAVAILABLE'),
    loop('map',t('blocks.acl.outputs.datas'),'grant_item',dict(item=t('iteration.item')),'page'),
    call('page','docs__command_page',scope='docPermissionGet',items=t('blocks.map.outputs.results'),
        filters=dict(limit=param('limit'),resource_id=rid,version=t(r+'row_version')),cursor=param('cursor')),
    branch('more',eq('blocks.page.outputs.result.next_cursor',''),None,None)],
    responses={name:dict(effective=val('access','permission'),**{k:t(r+k)for k in ['break_inheritance','external_allowed','comment_role','copy_role','download_role']},
        version=t(r+'row_version',num),grants=[] if name=='manager_no' else val('page','items'),
        next_cursor=val('page','next_cursor') if name=='more_no' else None) for name in ['manager_no','more_yes','more_no']})
data=original('docs__permission_page')
data['params']=[dict(key=k) if k=='cursor' else k for k in data['params']]
save(F/'docs__permission_page.json',data)
api('docPermissionGet',page_query(**scope),'Permissions',[session(),
    call('page','docs__permission_page',resource_id=resource,cursor=t(cmd+'cursor'),limit=t(cmd+'limit'))],result('page'),defaults=paged)

def begin(n,cas=False):
    return [*start(),access(),manager(),receipt(n),branch('replay',replay,None,'version' if cas else 'clock'),
         *([version(r+'row_version')] if cas else []),clock()]

def local_owner():
    return check('local_owner',eq(r+'tenant_id',tenant),'FORBIDDEN')

increment=p('integer_add',dict(representation='int64',addend='1'))
new_version=t(r+'row_version',p('integer_add',1))
def commit(action,fields=None):
    return [node('tree','update',db('doc_space',fields=dict(updated_at=stamp),increments=dict(tree_version='1'),
      conditions=[*self_tenant,cond('id',t(r+'space_id')),cond('tree_version',t(authority+'space.tree_version'))]),['affected']),affected('tree'),
      update('resource','doc_resource',fields or {},[*self_tenant,cond('id',res_id),cond('row_version',t(r+'row_version'))]),affected('resource'),
      audit_log(action,resource,dict(version=new_version)),
      call('event','docs__record_resource_event',resource_id=res_id,type=action,version=t(r+'row_version',increment),payload=dict(version=new_version))]

patch=command('docPolicyUpdate',**scope)
patch['minProperties']=2
api('docPolicyUpdate',patch,'Permissions',[
    *begin('docPolicyUpdate',True),local_owner(),
    *commit('resource.policy',{k:t(cmd+k,opt(t(r+k)))for k in patch['properties'] if k!='resource_id'}),
    call('page','docs__permission_page',resource_id=resource,cursor='',limit=50),finish(result('page'))],
    responses=dict(replay_yes=saved,finish=result('page')),cas=True)

def mutation(ok=True):
    return dict(ok=ok,version=new_version)
api('docGrantDelete',obj(dict(**scope,grant_id=UUID)),'Result',[
    *begin('docGrantDelete',True),local_owner(),
    node('remove','delete',db('doc_acl',conditions=[*self_tenant,cond('resource_id',res_id),cond('public_id',t(cmd+'grant_id'))]),['affected']),
    affected('remove',missing),*commit('grant.revoke'),finish(mutation())],
    responses=dict(replay_yes=dict(ok=val('receipt','result.ok'),version=val('receipt','result.version')),finish=mutation()),cas=True)

# Grant source is derived from the authenticated manager, never from request fields.
def optional_params(slug,*keys):
    data=original(slug)
    data['params']=[dict(key=k) if k in keys else k for k in data['params']]
    save(F/(slug+'.json'),data)

def choose(name,value,targets,fallback):
    return dict(uuid=name,type='controller',functionName='switch_controller',inputs=dict(value=value,dataType='string'),
        nodes=[dict(uuid=name+'_'+k,value=k,nextBlock=v)for k,v in targets.items()]+[dict(uuid=name+'_otherwise',type='DEFAULT',nextBlock=fallback)])

def absent(name):
    return t('blocks.'+name+'.outputs.data','not_null')
def field(name,k):
    return t('blocks.'+name+'.outputs.data.'+k)
def unbound(k):
    return t(cmd+k,opt(None))
def val_or(key,default):
    return t(key,p('default_value',[default]))

principal=grant['properties']['principal_id']
grant_cmd=command('docGrantUpsert',**scope)
local_grant=dict(tenant_id=tenant,pair_id=None,pair_version=None)
nullable_id=dict(anyOf=[ID,dict(type='null')])
origin=obj(dict(tenant_id=ID,pair_id=nullable_id,pair_version=nullable_id))
leaf('organization__docs_grant_local',dict(kind=grant['properties']['principal_kind'],public_id=principal),obj(dict(allowed=bool_t)),[
    choose('principal',param('kind'),dict(member='member',department='department',user_group='user_group'),'tenant'),
    *[b for k in ['member','department','user_group']for b in [
        read(k,k,'id', [*self_tenant,cond('public_id',param('public_id'))]+(
            [cond('account_status','active'),cond('deleted_at',None,'ISNULL')] if k=='member' else
            [cond('deleted_at',None,'ISNULL')] if k=='department' else [])),
        dict(check('found_'+k,absent(k),'FORBIDDEN'),nextBlock=None)]],
    read('tenant','tenant','id',[cond('id',tenant),cond('public_id',param('public_id'))]),check('found_tenant',absent('tenant'),'FORBIDDEN')],
    responses={'found_'+k:dict(allowed=True) for k in ['member','department','user_group','tenant']})

binding=original('contacts__pair_for_target')
binding['uuid']='contacts__docs_grant_pair'
next(b for b in binding['blocks'] if b['uuid']=='pair')['inputs']['lock']='share'
save(F/'contacts__docs_grant_pair.json',binding)

group=original('messenger__files_group_plan')
group['uuid']='messenger__docs_grant_group'
for block in group['blocks'][1:]:
    inp=block['inputs']
    if 'table' in inp:inp['lock']='share'
    if block['uuid']=='group':
        inp['conditions']=[c for c in inp['conditions'] if c['fieldName']!='owner_tenant_id']
        for block2 in group['blocks']:
            if block2['uuid']!='group':
                copy=json.loads(json.dumps(block2).replace('params.owner_tenant_id','blocks.group.outputs.data.owner_tenant_id'))
                block2.update(copy)
group['params']=['public_id']
del group['inputSchema']['properties']['owner_tenant_id']
group['inputSchema']['required']=['public_id']
for key,resp in group['responses'].items():
    if 'params.owner_tenant_id' in str(resp):resp['owner_tenant_id']=field('group','owner_tenant_id') if resp['allowed'] else None
save(F/'messenger__docs_grant_group.json',group)

target=dict(tenant_id=param('tenant_public'),member_id=param('command.principal_id'))
leaf('docs__grant_source',dict(command=grant_cmd,own=UUID,tenant_public=UUID,collaboration=bool_t),origin,[
    branch('local',eq('params.tenant_public',param('own')),'kind','collab'),
    check('collab',param('collaboration'),'FORBIDDEN'),
    check('role',t(cmd+'role',compare('ne','manager')),'EXTERNAL_ROLE_FORBIDDEN'),
    branch('chat',eq(cmd+'principal_kind','chat_group'),'group','person'),
    check('person',eq(cmd+'principal_kind','member'),'FORBIDDEN'),
    call('peer','contacts__target_peer',target=target),
    dict(call('relationship','contacts__docs_grant_pair',target=target),nextBlock=None),
    branch('kind',eq(cmd+'principal_kind','chat_group'),'group','user'),
    dict(call('user','organization__docs_grant_local',kind=t(cmd+'principal_kind'),public_id=t(cmd+'principal_id')),nextBlock=None),
    call('group','messenger__docs_grant_group',public_id=t(cmd+'principal_id')),
    check('joined',val('group','allowed'),'FORBIDDEN')],
    responses=dict(user=local_grant,relationship=dict(tenant_id=val('peer','tenant_id'),pair_id=val('relationship','row.id'),
        pair_version=val('relationship','row.row_version')),joined=dict(tenant_id=val('group','owner_tenant_id'),pair_id=None,pair_version=None)))

grant_key=dict(tenant_id=tenant,resource_id=rid,principal_kind=param('kind'),principal_tenant_id=param('source.tenant_id'),principal_public_id=param('principal'))
grant_match=[cond(k,v) for k,v in grant_key.items()]
new_fields=dict(role=param('role'),expires_at=param('expires'),source_pair_id=param('source.pair_id'),source_pair_version=param('source.pair_version'))
leaf('docs__grant_set',dict(resource_id=ID,principal=principal,kind=grant['properties']['principal_kind'],source=origin,
    role=grant['properties']['role'],expires=grant['properties']['expires_at']),grant,[
    clock(),branch('until',t('params.expires','not_null'),'future','current'),
    check('future',t('params.expires',compare('gt',stamp,'datetime')),'VALIDATION'),
    read('current','doc_acl','id',grant_match,'update'),branch('exists',absent('current'),'change','uid'),
    update('change','doc_acl',new_fields,[*self_tenant,cond('id',field('current','id'))]),dict(affected('change'),nextBlock='row'),
    random(),make('insert','doc_acl',dict(**grant_key,**new_fields,public_id=uid)),
    read('row','doc_acl',gr_cols,grant_match),call('view','docs__grant_item',item=t('blocks.row.outputs.data'))],
    val('view','value'))
optional_params('docs__grant_set','expires')
own_id=field('own','public_id')
leaf('organization__docs_grant_tenant',{},obj(dict(public_id=UUID)),[
    read('own','tenant','public_id',[cond('id',tenant)])],dict(public_id=own_id))
grant_tenant=val_or(cmd+'principal_tenant_id',val('own','public_id'))
api('docGrantUpsert',grant_cmd,'Grant',[
    *begin('docGrantUpsert'),local_owner(),call('own','organization__docs_grant_tenant'),
    call('source','docs__grant_source',command=param('command'),own=val('own','public_id'),tenant_public=grant_tenant,
        collaboration=val('access','policy.external_collab_allowed')),
    call('grant','docs__grant_set',resource_id=res_id,principal=t(cmd+'principal_id'),kind=t(cmd+'principal_kind'),
        source=result('source'),role=t(cmd+'role'),expires=unbound('expires_at')),
    check('tenant',t('blocks.grant.outputs.result.principal_tenant_id',compare('eq',grant_tenant)),'FORBIDDEN'),
    *commit('grant.upsert'),finish(result('grant'))],responses=dict(replay_yes=saved,finish=result('grant')))

# Keep the anonymous receipt independent of the existence and key of a resource.
request_cols='id public_id resource_id requester_member_id requested_role state expires_at row_version'
pending=[*self_tenant,cond('resource_id',row('id')),cond('requester_member_id',member),cond('state','pending')]
request_fields=dict(requested_role=t(cmd+'role'),reason=t(cmd+'reason',opt('')),
    expires_at=t('blocks.clock.outputs.data.at',p('datetime_normalize',dict(offsetSeconds=7*86400,precision='microsecond'))))
request_receipt=dict(accepted=True,receipt_id=uid)
api('docAccessRequest',command('docAccessRequest',**scope),'RequestReceipt',[
    *start(),receipt('docAccessRequest'),branch('replay',replay,None,'clock'),clock(),random(),
    read('row','doc_resource','id row_version',[*self_tenant,cond('public_id',resource),cond('state','active')],'update'),
    branch('visible',absent('row'),'pending','finish'),
    read('pending','doc_access_request',request_cols,pending,'update'),
    branch('old',absent('pending'),'unexpired','new'),
    branch('unexpired',t('blocks.pending.outputs.data.expires_at',compare('gt',stamp,'datetime')),'refresh','expire'),
    update('expire','doc_access_request',dict(state='expired'),pending),affected('expire'),random('new'),
    dict(make('insert','doc_access_request',dict(tenant_id=tenant,public_id=t('blocks.new.outputs.value'),requester_member_id=member,
        resource_id=row('id'),**request_fields)),nextBlock='log'),
    update('refresh','doc_access_request',request_fields,pending),affected('refresh'),
    dict(audit_log('access.request',resource,dict(role=t(cmd+'role'))),uuid='log'),
    call('event','docs__record_resource_event',resource_id=row('id'),version=row('row_version'),type='access.request',payload=dict(role=t(cmd+'role'))),
    finish(request_receipt)],responses=dict(replay_yes=dict(accepted=True,receipt_id=val('receipt','result.receipt_id')),finish=request_receipt))

request=schema('AccessRequest')
def access_view(state):
    return dict(value=dict(id=param('item.public_id'),resource_id=rid,requester_id=field('actor','member_public_id'),
        role=param('item.requested_role'),state=state,expires_at=param('item.expires_at'),version=t('params.item.row_version',num)))
leaf('docs__request_item',dict(item=any_obj,resource_id=UUID,now=dict(type='string')),obj(dict(value=request)),[
    routine('actor','read_docs_request_actor',[param('item.resource_id'),param('item.requester_member_id')],'member_public_id'),
    check('requester',absent('actor'),missing),branch('pending',eq('params.item.state','pending'),'current',None),
    branch('current',t('params.item.expires_at',compare('gt',param('now'),'datetime')),None,None)],
    responses=dict(pending_no=access_view(param('item.state')),current_yes=access_view('pending'),current_no=access_view('expired')))

def page_views():
    return dict(more_yes=dict(items=val('page','items'),next_cursor=None,has_more=False),
        more_no=dict(items=val('page','items'),next_cursor=val('page','next_cursor'),has_more=True))
def more():
    return branch('more',eq('blocks.page.outputs.result.next_cursor',''),None,None)
request_scope=[*self_tenant,cond('resource_id',res_id)]
api('docAccessList',page_query(**scope),'AccessRequestPage',[
    session(),access(),manager(),local_owner(),clock(),
    listed('requests','doc_access_request',request_cols,[*request_scope,cond('state','pending')]),
    check('budget',t('blocks.requests.outputs.datas.length',compare('lt',1000)),'POLICY_UNAVAILABLE'),
    loop('map',t('blocks.requests.outputs.datas'),'request_item',dict(resource_id=resource,item=t('iteration.item'),now=stamp),'page'),
    page(t('blocks.map.outputs.results'),'docAccessList',dict(resource_id=resource,version=t(authority+'policy.event_head'))),more()],
    responses=page_views(),defaults=paged)

def decide(state):
    return [update(state,'doc_access_request',dict(state=state,decider_member_id=member),
        [*request_scope,cond('id',row('id')),cond('state','pending'),cond('row_version',row('row_version'))]),
        dict(affected(state),nextBlock='tree')]
request_id=t(cmd+'request_id')
api('docAccessDecide',command('docAccessDecide',**scope,request_id=UUID),'AccessRequest',[
    *begin('docAccessDecide'),local_owner(),read('row','doc_access_request',request_cols,[*request_scope,cond('public_id',request_id)],'update'),
    check('exists',absent('row'),missing),version('blocks.row.outputs.data.row_version'),
    check('pending',eq('blocks.row.outputs.data.state','pending'),'REQUEST_STALE'),
    check('current',t('blocks.row.outputs.data.expires_at',compare('gt',stamp,'datetime')),'REQUEST_STALE'),
    routine('actor','read_docs_request_actor',[res_id,row('requester_member_id')],'member_public_id'),
    check('available',absent('actor'),missing),call('member','organization__docs_transfer_member',public_id=field('actor','member_public_id')),
    check('identity',eq('blocks.member.outputs.result.id',row('requester_member_id')),'REQUEST_STALE'),
    branch('decision',eq(cmd+'decision','approve'),'grant','rejected'),
    call('grant','docs__grant_set',resource_id=res_id,source=local_grant,kind='member',principal=field('actor','member_public_id'),
        role=row('requested_role'),expires=None),*decide('approved'),*decide('rejected'),*commit('access.decide'),
    read('stored','doc_access_request',request_cols,[*request_scope,cond('id',row('id'))]),
    call('view','docs__request_item',resource_id=resource,item=t('blocks.stored.outputs.data'),now=stamp),
    finish(val('view','value'))],responses=dict(replay_yes=saved,finish=val('view','value')),cas=True)
# Comments are resource-scoped. A trusted owner scope is entered only after
# resolving access, and no nested call is allowed to override the author.
thread_cols='id public_id resource_id author_member_id epoch block_id anchor_state state row_version'
comment_cols='id public_id thread_id author_member_id body created_at deleted_at row_version'
thread=schema('Thread')
comment=schema('Comment')
thread['properties']['has_more_comments']=dict(type='boolean',description='为 true 时以 thread_id 请求单线程回复列表并按 next_cursor 继续读取。')
spec['Thread']=thread
resource_key=[cond('tenant_id',owner),cond('resource_id',rid)]
topic=t(cmd+'thread_id')
memo=t(cmd+'comment_id')
own_scope=[cond('tenant_id',owner)]
def find_thread(target,lock='share'):
    return [read('thread','doc_comment_thread',thread_cols,[*resource_key,cond('public_id',target)],lock),check('found',absent('thread'),missing)]

def comment_fields(source,who):
    return dict(id=t(source+'public_id'),thread_id=param('thread_id'),author_id=who,body=t(source+'body'),
        deleted=t(source+'deleted_at','not_null'),created_at=t(source+'created_at'),version=t(source+'row_version',num))
leaf('docs__comment_item',dict(resource_id=ID,thread_id=UUID,item=any_obj),comment,[
    routine('actor','read_docs_comment_actor',[rid,param('item.author_member_id')],'member_public_id'),
    check('actor_live',absent('actor'),missing)],comment_fields('params.item.',field('actor','member_public_id')))

def window(name,table,fields,where,limit):
    return node(name,'page',db(table,fields=fields.split(),conditions=where,page=1,pageSize=limit,
        orderBy=[dict(fieldName='id',direction='ASC')]),['datas','hasNextPage'])

def last_item(name):
    return t('blocks.'+name+'.outputs.datas',p('array_slice',[t('params.limit',p('integer_add',-1)),1]))
def after():
    return cond('id',t('params.start.key',opt('0')),'GT')
thread_result=dict(id=param('item.public_id'),state=param('item.state'),anchor_state=param('item.anchor_state'),
    epoch=t('params.item.epoch',num),block_id=param('item.block_id'),comments=t('blocks.comments.outputs.results'),
    has_more_comments=t('blocks.rows.outputs.hasNextPage'),version=t('params.item.row_version',num))
thread_part=obj(dict(value=thread,more=bool_t,next=any_obj))
leaf('docs__thread_item',dict(item=any_obj,start=any_obj,limit=integer),thread_part,[
    window('rows','doc_comment',comment_cols,[*own_scope,cond('thread_id',param('item.id')),after()],param('limit')),
    loop('comments',t('blocks.rows.outputs.datas'),'comment_item',dict(resource_id=param('item.resource_id'),thread_id=param('item.public_id'),
        item=t('iteration.item')),'more',100),
    branch('more',t('blocks.rows.outputs.hasNextPage'),'end',None),
    call('end','docs__content_page_end',rows=last_item('rows'),key='id')],
    responses=dict(more_no=dict(value=thread_result,more=False,next={}),end=dict(value=thread_result,more=True,next=result('end'))))

def thread_summary(name,source):
    return call(name,'docs__thread_item',item=source,start={},limit=100)
thread_filters=dict(state=t(cmd+'state',opt(None)),thread_id=t(cmd+'thread_id',opt(None)))
thread_page=obj(dict(items=dict(type='array',items=thread),more=bool_t,next=any_obj))
leaf('docs__threads',dict(resource_id=ID,command=any_obj,start=any_obj,limit=integer),thread_page,[
    branch('target',t(cmd+'thread_id',opt(None),'not_null'),'only','rows'),
    read('only','doc_comment_thread',thread_cols,[*resource_key,cond('public_id',topic),dict(cond('state',thread_filters['state']),optional=True)]),
    check('present',absent('only'),missing),
    dict(call('detail','docs__thread_item',item=t('blocks.only.outputs.data'),start=param('start'),limit=param('limit')),nextBlock=None),
    window('rows','doc_comment_thread',thread_cols,[*resource_key,after(),dict(cond('state',thread_filters['state']),optional=True)],param('limit')),
    loop('threads',t('blocks.rows.outputs.datas'),'thread_item',dict(item=t('iteration.item'),start={},limit=100),'more',100),
    branch('more',t('blocks.rows.outputs.hasNextPage'),'end',None),call('end','docs__content_page_end',rows=last_item('rows'),key='id')],
    responses=dict(detail=dict(items=[val('detail','value')],**values('detail',['more','next'])),
        **{k:dict(items=t('blocks.threads.outputs.results',p('array_map','/value')),more=k=='end',next=result('end') if k=='end' else {})
        for k in ['end','more_no']}))
q=page_query(**scope,state=dict(type='string',enum=['open','resolved']),thread_id=UUID)
q['required']=[k for k in q['required'] if k not in thread_filters]
api('docThreadList',q,'ThreadPage',[session(),access(),
    call('position','docs__resource_position',scope='docThreadList',filters=dict(resource_id=resource,**thread_filters,
        limit=t(cmd+'limit'),head=val('access','policy.event_head')),cursor=t(cmd+'cursor')),
    delegated(call('list','docs__threads',resource_id=res_id,command=param('command'),start=val('position','position'),limit=t(cmd+'limit')),resource),
    branch('more',val('list','more'),'seal',None),
    call('seal','docs__cursor_seal',scope='docThreadList',filter_hash=val('position','hash'),position=val('list','next'))],
    responses=dict(more_no=dict(items=val('list','items'),has_more=False,next_cursor=None),
        seal=dict(items=val('list','items'),has_more=True,next_cursor=val('seal','cursor'))),defaults=paged)

leaf('docs__comment_mention',dict(resource_id=ID,comment_id=ID,public_id=principal),obj(dict(id=ID)),[
    call('recipient','docs__mention_subject_target',resource_id=rid,public_id=param('public_id')),
    random(),make('mention','doc_mention',dict(tenant_id=owner,public_id=uid,member_id=val('recipient','id'),comment_id=param('comment_id')))],
    dict(id=val('recipient','id')))
def thread_event(kind,public,mention=False):
    payload=dict(thread_id=public)
    if mention:payload.update(mention_ids=t(cmd+'mentions',opt([])),comment_id=t('blocks.comment_uid.outputs.value'))
    return [call('audit','audit__record_docs_file',action='docs.'+kind,id=resource,changes=dict(thread_id=public)),
        call('event','docs__record_subject_event',resource_id=rid,type=kind,version=param('version'),payload=payload)]
def add_comment(topic_id,public,after):
    return [random('comment_uid'),make('insert_comment','doc_comment',dict(public_id=t('blocks.comment_uid.outputs.value'),
        tenant_id=owner,thread_id=topic_id,author_member_id=member,body=t(cmd+'body'),created_at=stamp)),
        read('comment','doc_comment',comment_cols,[*own_scope,cond('thread_id',topic_id),cond('public_id',t('blocks.comment_uid.outputs.value'))]),
        check('created',absent('comment'),missing),
        loop('mention',t(cmd+'mentions',opt([])),'comment_mention',dict(resource_id=rid,comment_id=field('comment','id'),
            public_id=t('iteration.item')),after,50)]
def comment_api(n,inputs,reply,slug,nodes,output,cas=False):
    internal=dict(resource_id=ID,command=inputs,version=ID,rank=rank_type)
    args=dict(resource_id=res_id,command=param('command'),version=t(r+'row_version'),rank=val('access','rank'))
    if cas:
        internal['if_match']=dict(type='string')
        args['if_match']=param('if_match')
    leaf('docs__'+slug,internal,schema(reply),[clock(),*nodes],output)
    api(n,inputs,reply,[session(),access(),check('doc',eq(r+'kind','document'),missing),
        *([] if n=='docCommentDelete' else [check('writer',val('access','permission.can_comment'),'FORBIDDEN')]),
        receipt(n),branch('prior',replay,None,'change'),
        delegated(call('change','docs__'+slug,**args),resource),finish(result('change'))],
        responses=dict(prior_yes=saved,finish=result('change')),cas=cas)

create=command('docThreadCreate',**scope)
reply=command('docCommentReply',**scope,thread_id=UUID)
for definition in [create,reply]:
    definition['properties']['mentions']['uniqueItems']=True
for endpoint in ['start','end']:
    create['properties']['relative_anchor']['properties'][endpoint].update(pattern='^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$',minLength=4)
leaf('docs__comment_anchor',dict(command=create,render=any_obj),obj(dict(state=thread['properties']['anchor_state'])),[
    branch('block',t(cmd+'block_id',opt(None),'not_null'),'found','relative'),
    branch('relative',t(cmd+'relative_anchor',opt(None),'not_null'),None,None),
    branch('found',t('params.render.blocks',p('array_filter',dict(type='object',properties=dict(id=dict(const=t(cmd+'block_id'))),
        required=['id'])),'canonical_json',compare('ne','[]')),None,None)],
    responses={k:dict(state=v)for k,v in dict(relative_yes='orphaned',relative_no='document',found_yes='attached',found_no='orphaned').items()})
thread_pk=field('thread','id')
comment_api('docThreadCreate',create,'Thread','thread_start',[
    read('content','doc_content','epoch render_json',resource_key),check('exists',absent('content'),missing),
    check('epoch',t('blocks.content.outputs.data.epoch',num,compare('eq',t(cmd+'epoch'))),'EPOCH_MISMATCH'),
    call('anchor','docs__comment_anchor',command=param('command'),render=field('content','render_json')),
    random(),make('create','doc_comment_thread',dict(public_id=uid,tenant_id=owner,resource_id=rid,author_member_id=member,
        epoch=field('content','epoch'),anchor_state=val('anchor','state'),block_id=unbound('block_id'),relative_anchor=unbound('relative_anchor'))),
    *find_thread(uid),*add_comment(thread_pk,uid,'audit'),*thread_event('thread.create',uid,True),
    thread_summary('view',t('blocks.thread.outputs.data'))],val('view','value'))
comment_api('docCommentReply',reply,'Comment','thread_reply',[
    *find_thread(topic,'update'),*add_comment(thread_pk,topic,'audit'),*thread_event('comment.reply',topic,True),
    call('view','docs__comment_item',item=t('blocks.comment.outputs.data'),resource_id=rid,thread_id=topic)],result('view'))
comment_api('docThreadState',command('docThreadState',**scope,thread_id=UUID),'Thread','thread_change',[
    *find_thread(topic,'update'),version('blocks.thread.outputs.data.row_version'),
    update('save','doc_comment_thread',dict(state=t(cmd+'state')),[*resource_key,cond('id',thread_pk),cond('row_version',field('thread','row_version'))]),
    affected('save'),*thread_event('thread.state',topic),read('stored','doc_comment_thread',thread_cols,[*resource_key,cond('id',thread_pk)]),
    thread_summary('view',t('blocks.stored.outputs.data'))],val('view','value'),True)
comment_api('docCommentDelete',obj(dict(**scope,comment_id=UUID)),'Result','thread_delete',[
    read('comment','doc_comment',comment_cols,[*own_scope,cond('public_id',memo)]),check('exists',absent('comment'),missing),
    read('thread','doc_comment_thread','id public_id',[*resource_key,cond('id',field('comment','thread_id'))],'update'),
    check('parent',absent('thread'),missing),
    branch('self',eq('blocks.comment.outputs.data.author_member_id',member),'version','manager'),
    check('manager',t('params.rank',compare('ge',3)),'FORBIDDEN'),version('blocks.comment.outputs.data.row_version'),
    update('clear','doc_comment',dict(deleted_at=stamp,body=''),[*own_scope,cond('thread_id',thread_pk),
        cond('id',field('comment','id')),cond('deleted_at',None,'ISNULL'),cond('row_version',field('comment','row_version'))]),
    affected('clear'),*thread_event('comment.delete',field('thread','public_id'))],
    dict(ok=True,version=t('blocks.comment.outputs.data.row_version',p('integer_add',1))),True)
