"""Build the Tasks viewer's personal context, sidebar and named views."""
import json
import os
from pathlib import Path
from messenger_dsl import (DB,F,ROOT,ROOT_TX,UUID,branch,call,check,clock,cond,eq,graph,
                           leaf,node,obj,original,p,read,result,save,t)

design=Path(os.getenv('LARK_SPEC_ROOT', Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
ops={x['operationId']:x for x in json.loads((design/'platform/dsl/operation-manifest.json').read_text())['operations'] if x['module']=='tasks'}
spec=json.loads((design/'tasks/tech-doc/api/openapi.json').read_text())['components']['schemas']
tenant=t('identity.tenantId')
member=t('identity.memberId')
key=dict(type='string',minLength=1,maxLength=128)
number=p('integer_add',0)
version=dict(type='integer',minimum=1,maximum=2147483647)
boolean=dict(type='boolean')
scope=dict(tenant_id=tenant,viewer_tenant_id=tenant,viewer_member_id=member)
where=[cond(k,v) for k,v in scope.items()]
empty=obj({})
match=dict(type='string',pattern='^"[1-9][0-9]{0,9}"$')
page=obj(dict(limit=dict(type='integer',minimum=1,maximum=100),cursor=dict(type='string',maxLength=2048)))


def resolve(value):
    if isinstance(value,list):return [resolve(x) for x in value]
    if not isinstance(value,dict):return value
    if '$ref' in value:return schema(value['$ref'].split('/')[-1])
    return {k:resolve(v) for k,v in value.items() if k not in ('example','default','description')}


def schema(name):
    return resolve(spec[name])


def compare(path,op,val,kind='strict'):
    return t(path,p('compare',dict(operator=op,type=kind,value=val)))


def loop(name,items,fn,params,after,max_items=100):
    return dict(uuid=name,type='controller',functionName='for_each_controller',inputs=dict(items=items,maxItems=max_items,
                fragmentUuid='tasks__'+fn,params=params),nodes=[dict(uuid=name+'_done',value='done',nextBlock=after)])


def endpoint(op,command,output,nodes,responses):
    row=ops[op]
    name=Path(row['targetAssetFile']).stem
    slug=name.removeprefix('tasks_')
    target='tasks__'+slug
    write=row['target']['method']=='POST'
    headers={'Idempotency-Key':key} if write else {}
    params=dict(command=t('request.body' if write else 'request.query'))
    fields=dict(command=command)
    if write:
        params.update(key=t('request.header["Idempotency-Key"]'))
        fields.update(key=key)
    if op=='viewDelete':
        headers['If-Match']=fields['if_match']=match
        params['if_match']=t('request.header["If-Match"]')
    query=[] if op!='viewList' else [
       dict(key='limit',processors=[p('default_value',[30,'missing']),number]),
       dict(key='cursor',processors=[p('default_value',['','missing'])])]
    request=obj(dict(header=obj(headers),query=empty if write else command,body=command if write else empty))
    api=dict(schemaVersion=2,module='tasks',uuid=row['reservedDslUuid'],alias=op,method=row['target']['method'],
        request=dict(header=list(headers),query=query,body=[dict(key=k) for k in command['properties']] if write else []),
        inputSchema=request,resultSchema=output,blocks=graph([call('command',target,**params)]),response=result('command'))
    save(ROOT/'apis'/(name+'.json'),api)
    for suffix,s in [('request',request),('response',output)]:
        save(ROOT/'contracts/tasks'/(slug+'.'+suffix+'.json'),s)
    leaf(target,fields,output,nodes,responses=responses,tx=ROOT_TX)


def db(table,**opts):
    return dict(datasource=DB,table='feishu_admin.'+table,**opts)


def changed(name):
    return check(name+'_one',eq('blocks.'+name+'.outputs.affected',1),'VERSION_CONFLICT')


def session():
    return call('session','tasks__session')


def begin(operation):
    return [call('tenant','organization__lock_tenant_exclusive',tenant_id=tenant),session(),
            call('receipt','tasks__request_begin',operation=operation,tenant_id=tenant,target_key=member,
                key=t('params.key'),request_hash=digest)]


def finish(action,table,id,ver):
    # No private configuration leaves the viewer's own row.
    return [call('audit','audit__record_task_change',id=id,action=action,changes=dict(version=ver)),
       call('event','platformjobs__emit_management',event=action,kind=table,id=id,payload=dict(version=ver)),
       call('finish','tasks__request_finish',id=t('blocks.receipt.outputs.result.id'),request_hash=digest,
            result=dict(id=id,version=ver))]


digest=t('params.command','canonical_json',p('digest','hex'))
clock_at=t('blocks.clock.outputs.data.at')
uid=node('uid','randomId',dict(format='uuid'),['value'])
created=t('blocks.uid.outputs.value')
replay=branch('replay',t('blocks.receipt.outputs.result.replayed'),None,'clock')
prior=dict(id=t('blocks.receipt.outputs.result.result.id'),version=t('blocks.receipt.outputs.result.result.version'))
new_id=t('blocks.saved.outputs.data.public_id')
new_version=t('blocks.saved.outputs.data.row_version',number)
after=dict(id=new_id,version=new_version,replayed=False)
folder=schema('SidebarFolder')
folder['properties']['name'].update(minLength=1,pattern=r'\S')
folder['properties']['list_ids']['uniqueItems']=True
folders=dict(type='array',items=folder,maxItems=100)
view=schema('View')
view['properties']['name'].update(minLength=1,pattern=r'\S')
view['properties']['configuration']['properties']['field_ids']['uniqueItems']=True
mutation=schema('Mutation')
path='params.command.'
view_key=t(path+'id')
view_name=t(path+'name')
configuration=t(path+'configuration')
view_body=schema('viewSaveRequest')
view_body['properties'].update({k:view['properties'][k] for k in ['name','configuration']})
view_pk=where+[cond('public_id',view_key)]
session_ok=check('viewer',t('identity.memberId','not_null'),'SESSION_REVOKED')

# Membership is checked on save and re-evaluated on every context read.
leaf('tasks__sidebar_reference',dict(id=UUID,strict=boolean),obj(dict(visible=boolean,id=UUID)),[
    call('access','tasks__list_visibility',list_id=t('params.id')),
    branch('strict',t('params.strict'),'valid',None),
    check('valid',t('blocks.access.outputs.result.can_read'),'FORBIDDEN')],
    responses={k:dict(visible=t('blocks.access.outputs.result.can_read'),id=t('params.id')) for k in ['valid','strict_no']})
leaf('tasks__sidebar_folder',dict(folder=folder,strict=boolean),folder,[
    loop('links',t('params.folder.list_ids'),'sidebar_reference',dict(id=t('iteration.item'),strict=t('params.strict')),None)],
    dict(name=t('params.folder.name'),list_ids=t('blocks.links.outputs.results',
      p('array_filter',dict(properties=dict(visible=dict(const=True)),required=['visible'])),p('array_map','/id'))))
def folder_loop(items,strict,after):
    return loop('folders',items,'sidebar_folder',dict(folder=t('iteration.item'),strict=strict),after)

sidebar_get=lambda name,lock:read(name,'task_sidebar','public_id row_version configuration',where,lock)
sidebar_config=t('params.command.folders')
endpoint('sidebarSave',obj(dict(folders=folders)),mutation,[
    *begin('sidebarSave'),folder_loop(sidebar_config,True,'replay'),replay,clock(),dict(uid),sidebar_get('previous','update'),
    branch('configured',t('blocks.previous.outputs.data','not_null'),'update','create'),
    dict(node('create','create',db('task_sidebar',idField='public_id',fields=dict(**scope,public_id=created,
        configuration=sidebar_config)),['uuid']),nextBlock='saved'),
    node('update','update',db('task_sidebar',fields=dict(configuration=sidebar_config,updated_at=clock_at),
        conditions=where+[cond('row_version',t('blocks.previous.outputs.data.row_version'))],increments=dict(row_version='1')),['affected']),
    changed('update'),sidebar_get('saved','update'),*finish('tasks.sidebar.save','task_sidebar',new_id,new_version)],
    dict(replay_yes=dict(**prior,replayed=True),finish=after))

leaf('tasks__context_version',{},obj(dict(version=version)),[
    read('policy','task_policy','row_version',[cond('tenant_id',tenant)]),
    branch('present',t('blocks.policy.outputs.data','not_null'),None,None)],
    responses=dict(present_yes=dict(version=t('blocks.policy.outputs.data.row_version',number)),present_no=dict(version=1)))
leaf('tasks__context_policy',{},obj(dict(manage=boolean,version=version)),[
    call('policy','tasks__context_version'),
    branch('mfa',eq('identity.authLevel','admin_mfa'),'role',None),
    call('role','organization__admin_eligibility',member_id=member),
    branch('active',t('blocks.role.outputs.result.active'),'access',None),
    call('access','organization__permission_global',permission='tasks.policy.manage')],
    responses={k:dict(manage=t('blocks.access.outputs.result.allowed') if k=='access' else False,
        version=t('blocks.policy.outputs.result.version')) for k in ['access','active_no','mfa_no']})
external=call('external','tasks__list_policy')
external['inputs']['readScope']=dict(fragmentUuid='tasks__task_caller_scope',params={})
context=dict(identity=dict(tenant_id=t('identity.tenantPublicId'),member_id=t('identity.memberPublicId')),
    external_allowed=t('blocks.external.outputs.result.allowed'),can_manage_policy=t('blocks.policy.outputs.result.manage'),
    policy_version=t('blocks.policy.outputs.result.version'),
    service_adapter_ready=t('now',p('env_value','larkTasksCardMember'),p('compare',dict(operator='ne',type='strict',value=''))))
endpoint('contextGet',empty,schema('Context'),[session(),external,call('policy','tasks__context_policy'),
    sidebar_get('row','share'),branch('saved',t('blocks.row.outputs.data','not_null'),'folders',None),
    folder_loop(t('blocks.row.outputs.data.configuration'),False,None)],
    dict(saved_no=dict(**context,sidebar=[]),folders_done=dict(**context,sidebar=t('blocks.folders.outputs.results'))))

view_cols='public_id name layout configuration row_version'
endpoint('viewSave',view_body,view,[
    *begin('viewSave'),branch('bound',t(path+'configuration.list_id',p('default_value',[None,'missing']),'not_null'),'access','replay'),
    call('access','tasks__list_access',list_id=t(path+'configuration.list_id')),replay,clock(),dict(uid),
    branch('edit',t(path+'id',p('default_value',[None,'missing']),'not_null'),'previous','create'),
    dict(node('create','create',db('task_view',idField='public_id',fields=dict(**scope,public_id=created,name=view_name,
        layout=t(path+'configuration.layout'),configuration=configuration)),['uuid']),nextBlock='inserted'),
    dict(read('inserted','task_view',view_cols,where+[cond('public_id',created)],'update'),nextBlock='audit_insert'),
    read('previous','task_view',view_cols,view_pk,'update'),
    check('owner',t('blocks.previous.outputs.data','not_null'),'FORBIDDEN'),
    node('update','update',db('task_view',fields=dict(name=view_name,layout=t(path+'configuration.layout'),
        configuration=configuration,updated_at=clock_at),conditions=view_pk+[cond('row_version',t('blocks.previous.outputs.data.row_version'))],
        increments=dict(row_version='1')),['affected']),
    changed('update'),read('saved','task_view',view_cols,view_pk,'update'),
    *finish('tasks.view.save','task_view',new_id,new_version)[:-1],
    dict(finish('tasks.view.save','task_view',new_id,new_version)[-1],nextBlock=None),
    *[dict(x,uuid=x['uuid']+'_insert') for x in finish('tasks.view.save','task_view',created,1)]],
    dict(replay_yes=dict(**prior,name=view_name,configuration=configuration),
        finish=dict(id=new_id,version=new_version,name=view_name,configuration=configuration),
        finish_insert=dict(id=created,version=1,name=view_name,configuration=configuration)))


# The delete precondition participates in the idempotency signature.
digest=t('params','canonical_json',p('digest','hex'))
delete_where=where+[cond('public_id',t(path+'view_id'))]
deleted_version=t('blocks.previous.outputs.data.row_version',p('integer_add',1))
endpoint('viewDelete',obj(dict(view_id=UUID)),mutation,[
    *begin('viewDelete'),replay,clock(),read('previous','task_view','public_id row_version',delete_where,'update'),
    check('owned',t('blocks.previous.outputs.data','not_null'),'FORBIDDEN'),
    check('match',eq('params.if_match',{'template':'"{{blocks.previous.outputs.data.row_version}}"'}),'VERSION_CONFLICT'),
    node('remove','delete',db('task_view',conditions=delete_where+[cond('row_version',t('blocks.previous.outputs.data.row_version'))]),['affected']),
    changed('remove'),*finish('tasks.view.delete','task_view',t(path+'view_id'),deleted_version)],
    dict(replay_yes=dict(**prior,replayed=True),finish=dict(id=t(path+'view_id'),version=deleted_version,replayed=False)))

# Pagination binds the complete sorted set of current IDs/versions to the viewer and login.
leaf('tasks__view_project',dict(row=dict(type='object'),index=dict(type='integer'),limit=dict(type='integer')),
     obj(dict(include=boolean,item=view)),[session_ok],dict(include=compare('params.index','lt',t('params.limit'),'integer'),
     item=dict(name=t('params.row.name'),id=t('params.row.public_id'),configuration=t('params.row.configuration'),
        version=t('params.row.row_version',number))),tx=None)
hashed=t('blocks.rows.outputs.datas','canonical_json',p('digest','hex'))
args=dict(scope='viewList',filter_hash=hashed)
leaf('tasks__view_offset',dict(query=page,filter_hash=dict(type='string')),obj(dict(offset=dict(type='integer'))),[
    branch('first',eq('params.query.cursor',''),None,'open'),
    call('open','tasks__cursor_open',scope='viewList',filter_hash=t('params.filter_hash'),cursor=t('params.query.cursor'))],
    responses=dict(first_yes=dict(offset=0),open=dict(offset=t('blocks.open.outputs.result.position.offset'))))
offset=t('blocks.offset.outputs.result.offset')
advanced=p('integer_add',t(path+'limit'))
total=t('blocks.rows.outputs.datas.length')
content=dict(items=t('blocks.project.outputs.results',p('array_filter',dict(properties=dict(include=dict(const=True)),required=['include'])),
        p('array_map','/item')),total_visible=total)
endpoint('viewList',page,schema('ViewPage'),[session(),
    node('rows','list',db('task_view',fields=view_cols.split(),conditions=where,orderBy=[dict(fieldName='id',direction='ASC')],limit=1000),['datas']),
    check('bounded',compare('blocks.rows.outputs.datas.length','lt',1000,'integer'),'VALIDATION'),
    call('offset','tasks__view_offset',query=t('params.command'),filter_hash=hashed),
    loop('project',t('blocks.rows.outputs.datas',p('array_slice',[offset,100])),'view_project',
        dict(index=t('iteration.index'),row=t('iteration.item'),limit=t(path+'limit')),'more'),
    branch('more',t('blocks.offset.outputs.result.offset',advanced,p('compare',dict(type='integer',operator='lt',value=total))),'seal',None),
    call('seal','tasks__cursor_seal',**args,position=dict(offset=t('blocks.offset.outputs.result.offset',advanced)))],
    dict(more_no=dict(**content,next_cursor=''),seal=dict(**content,next_cursor=t('blocks.seal.outputs.result.cursor'))))

