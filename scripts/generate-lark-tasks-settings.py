"""Tasks preferences and administration. Only public settings and versions leave the transaction."""
import json
import os
from pathlib import Path
from messenger_dsl import DB, ROOT, ROOT_TX, UUID, branch, call, check, clock, cond, eq, graph, leaf, node, obj, p, read, result, save, t

design=Path(os.getenv('LARK_SPEC_ROOT', Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
ops={x['operationId']:x for x in json.loads((design/'platform/dsl/operation-manifest.json').read_text())['operations'] if x['module']=='tasks'}
spec=json.loads((design/'tasks/tech-doc/api/openapi.json').read_text())['components']['schemas']
tenant=t('identity.tenantId')
member=t('identity.memberId')
key=dict(type='string',minLength=1,maxLength=128)
boolean=dict(type='boolean')
number=p('integer_add',0)
digest=t('params.command','canonical_json',p('digest','hex'))


def endpoint(operation,body,response):
    row=ops[operation]
    name=Path(row['targetAssetFile']).stem
    command='tasks__'+name.removeprefix('tasks_')
    write=row['target']['method']=='POST'
    headers={'Idempotency-Key':key} if write else {}
    params={'command':t('request.body'),'key':t('request.header["Idempotency-Key"]')} if write else {}
    api=dict(schemaVersion=2,module='tasks',uuid=row['reservedDslUuid'],alias=operation,method=row['target']['method'],
        request=dict(header=list(headers),query=[],body=[dict(key=k) for k in body['properties']]),
        inputSchema=obj(dict(header=obj(headers),query=obj({}),body=body)),resultSchema=response,
        blocks=graph([call('command',command,**params)]),response=result('command'))
    save(ROOT/'apis'/(name+'.json'),api)
    for suffix,schema in [('request',body),('response',response)]:
        save(ROOT/'contracts/tasks'/(name.removeprefix('tasks_')+'.'+suffix+'.json'),schema)
    return command


def settings(name,model):
    policy=name=='policy'
    table='task_'+name
    output=spec[model]
    body=spec[name+'UpdateRequest']
    keys=list(body['properties'])
    fields={k:t('params.command.'+k) for k in keys}
    scope=dict(tenant_id=tenant)
    if not policy:scope.update(viewer_tenant_id=tenant,viewer_member_id=member)
    where=[cond(k,v) for k,v in scope.items()]
    def get(name,lock):
        return read(name,table,'public_id row_version '+' '.join(keys),where,lock)
    def guard():
        return [call('access','organization__require_global_permission',permission='tasks.policy.manage')] if policy else [call('access','tasks__session')]
    defaults={k:True for k in keys}
    def expose(block):
        path='blocks.'+block+'.outputs.data.'
        return dict(version=t(path+'row_version',number),**{k:t(path+k,'boolean_value') for k in keys})
    getter=endpoint(name+'Get',obj({}),output)
    leaf(getter,{},output,[*guard(),get('current','share'),branch('configured',t('blocks.current.outputs.data','not_null'),None,None)],
         responses=dict(configured_yes=expose('current'),configured_no=dict(**defaults,version=1 if policy else 0)),tx=ROOT_TX)

    operation=name+'Update'
    change=endpoint(operation,body,output)
    db=dict(datasource=DB,table='feishu_admin.'+table)
    public=t('blocks.create_id.outputs.value')
    version=t('blocks.saved.outputs.data.row_version',number)
    identifier=t('blocks.saved.outputs.data.public_id')
    # The idempotency receipt is a reference, not a full mutable resource. A matching
    # digest proves the old boolean values, even if a later command changed the row.
    start=[call('tenant','organization__lock_tenant_exclusive',tenant_id=tenant),*guard(),
        call('receipt','tasks__request_begin',tenant_id=tenant,operation=operation,
             target_key=tenant if policy else member,key=t('params.key'),request_hash=digest),
        branch('replay',t('blocks.receipt.outputs.result.replayed'),None,'clock'),
        clock(),node('create_id','randomId',dict(format='uuid'),['value'])]
    if policy:
        start.append(node('ensure','upsert',dict(**db,idField='public_id',conflictAction='doNothing',conflictFields=['tenant_id'],
            fields=dict(public_id=public,**scope,**defaults)),['uuid']))
    start.append(get('previous','update'))
    if not policy:
        start += [branch('configured',t('blocks.previous.outputs.data','not_null'),'change','insert'),
          dict(node('insert','create',dict(**db,idField='public_id',fields=dict(public_id=public,**scope,**fields)),['uuid']),nextBlock='saved')]
    start += [node('change','update',dict(**db,fields=dict(**fields,updated_at=t('blocks.clock.outputs.data.at')),
              conditions=[*where,cond('row_version',t('blocks.previous.outputs.data.row_version'))],increments=dict(row_version='1')),['affected']),
          check('changed',eq('blocks.change.outputs.affected',1),'VERSION_CONFLICT'),get('saved','update'),
          check('written',t('blocks.saved.outputs.data','not_null'),'VERSION_CONFLICT')]
    if policy:
        # task_notification requires a real task or list. Publish the tenant-wide
        # invalidation on the management Outbox without fabricating either object.
        start += [call('event','platformjobs__emit_management',event='tasks.policy.changed',kind='task_policy',
            id=identifier,payload=dict(version=version,external_allowed=fields['external_allowed'])),
            call('audit','audit__record_task_change',id=identifier,action='tasks.policy.update',
                 changes=dict(version=version,external_allowed=fields['external_allowed']))]
    start.append(call('finish','tasks__request_finish',id=t('blocks.receipt.outputs.result.id'),
        request_hash=digest,result=dict(id=identifier,version=version)))
    leaf(change,dict(command=body,key=key),output,start,responses=dict(
        replay_yes=dict(**fields,version=t('blocks.receipt.outputs.result.result.version')),finish=expose('saved')),tx=ROOT_TX)


settings('preference','Preferences')
settings('policy','Policy')
