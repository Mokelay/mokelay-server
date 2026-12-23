"""Admin and capability endpoints compiled from the authored Docs contract."""
from copy import deepcopy
from pathlib import Path
import json,os
from docs_dsl_contracts import authored
from messenger_dsl import DB,F,ID,ROOT,ROOT_TX,UUID,branch,call,check,cond,eq,graph,leaf,node,obj,p,result,save,t
design=Path(os.getenv('LARK_SPEC_ROOT',Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
schemas,catalog=authored(design)
ops={entry['operationId']:entry for entry in json.loads((design/'platform/dsl/operation-manifest.json').read_text())['operations'] if entry['module']=='docs'}
def resolve(s):
    if isinstance(s,list):return [resolve(it) for it in s]
    if not isinstance(s,dict):return s
    if '$ref' in s:return resolve(schemas[s['$ref'].split('/')[-1]])
    return {k:resolve(v) for k,v in s.items()}
def api(op,nodes,response=None,responses=None):
    info=ops[op]
    route=catalog[op]
    asset=Path(info['targetAssetFile']).stem
    fn='docs__'+asset[5:]
    fields=[];parameters={};required=[]
    for field in route['parameters']:
        if field['in']!='query':continue
        key=field['name']
        parameters[key]=resolve(field['schema'])
        args=dict(key=key)
        if key in ['limit','cursor']:
            args['processors']=[p('default_value',[50 if key=='limit' else '','missing'])]
            required.append(key)
        if key=='limit':args['processors'].append(p('integer_add',0))
        fields.append(args)
    query=obj(parameters);query['required']=required
    output=resolve(route['response_schema'])
    request=dict(query=fields,body=[],header=[])
    save(ROOT/'apis'/(asset+'.json'),dict(schemaVersion=2,module='docs',uuid=info['reservedDslUuid'],method='GET',alias=op,
       request=request,inputSchema=obj(dict(query=query,body=obj({}),header=obj({}))),resultSchema=output,
       blocks=graph([call('command',fn,command=t('request.query'))]),response=result('command')))
    for kind,schema in [('request',query),('response',output)]:
        save(ROOT/'contracts/docs'/(asset[5:]+'.'+kind+'.json'),schema)
    leaf(fn,dict(command=query),output,deepcopy(nodes),response,responses=responses,tx=ROOT_TX)
def optional(field,val,kind='EQ'):
    return dict(**cond(field,val,kind),optional=True)
def get(key):
    return t('params.command.'+key,p('default_value',[None,'missing']))
def check_role():
    return [check('mfa',eq('identity.authLevel','admin_mfa'),'MFA_REQUIRED'),
        call('permission','organization__require_global_permission',permission='docs.audit.read')]

# The read model deliberately excludes IP addresses, changes, request payloads
# and any stored metadata that might contain document bodies or credentials.
ANY=dict(type='object')
limit=t('params.command.limit')
session=call('session','docs__session')
filters={k:get(k) for k in ['resource_id','from_time','to_time','action','limit']}
select=node('events','page',dict(datasource=DB,table='feishu_admin.audit_event',
    fields='id public_id actor_member_id object_key action outcome occurred_at'.split(),
    conditions=[cond('tenant_id',t('identity.tenantId')),cond('object_type',['doc','docs'],'IN'),
        optional('object_key',get('resource_id')),optional('action',get('action')),
        optional('occurred_at',get('from_time'),'GE'),optional('occurred_at',get('to_time'),'LT'),
        optional('id',t('params.position.id',p('default_value',[None,'missing'])),'LT')],
    orderBy=[dict(fieldName='id',direction='DESC')],page=1,pageSize=t('params.command.limit')),['datas','hasNextPage'])
leaf('audit__docs_metadata',dict(command=ANY,position=ANY),obj(dict(rows=dict(type='array',items=ANY,maxItems=100),more=dict(type='boolean'))),[
    select],dict(rows=t('blocks.events.outputs.datas'),more=t('blocks.events.outputs.hasNextPage')))
leaf('docs__audit_actor',dict(entry=ANY),obj(dict(actor_id=dict(type='string'))),[
    branch('local',t('params.entry.actor_member_id','not_null'),'member',None),
    call('member','organization__docs_public_member',tenant_id=t('identity.tenantId'),member_id=t('params.entry.actor_member_id'))],
    responses=dict(local_no=dict(actor_id='external_or_system'),member=dict(actor_id=t('blocks.member.outputs.result.public_id'))))
def event(outcome):
    return dict(id=t('params.entry.public_id'),resource_id=t('params.entry.object_key'),action=t('params.entry.action'),
       actor_id=t('blocks.actor.outputs.result.actor_id'),occurred_at=t('params.entry.occurred_at'),result=outcome)
leaf('docs__audit_item',dict(entry=ANY),resolve(schemas['Audit']),[
    call('actor','docs__audit_actor',entry=t('params.entry')),branch('failure',eq('params.entry.outcome','failure'),None,None)],
    responses=dict(failure_yes=event('failed'),failure_no=event(t('params.entry.outcome'))))
leaf('docs__audit_next',dict(row=dict(type='array',minItems=1,maxItems=1)),obj(dict(id=ID)),[
    check('single',eq('params.row.length',1),'VALIDATION')],dict(id=t('params.row[0].id')),tx=None)
rows='blocks.query.outputs.result.rows'
api('docAuditList',[session,*check_role(),
    branch('start',t('params.command.from_time',p('default_value',[None,'missing']),'not_null'),'end','position'),
    branch('end',t('params.command.to_time',p('default_value',[None,'missing']),'not_null'),'range','position'),
    check('range',t('params.command.from_time',p('compare',dict(operator='lt',type='datetime',value=t('params.command.to_time')))),'VALIDATION'),
    call('position','docs__resource_position',scope='docAuditList',filters=filters,cursor=t('params.command.cursor')),
    call('query','audit__docs_metadata',command=t('params.command'),position=t('blocks.position.outputs.result.position')),
    dict(uuid='items',type='controller',functionName='for_each_controller',inputs=dict(
        items=t(rows),maxItems=100,fragmentUuid='docs__audit_item',params=dict(entry=t('iteration.item'))),
        nodes=[dict(uuid='items_done',value='done',nextBlock='more')]),
    branch('more',t('blocks.query.outputs.result.more'),'next',None),
    call('next','docs__audit_next',row=t(rows,p('array_slice',[t('params.command.limit',p('integer_add',-1)),1]))),
    call('cursor','docs__cursor_seal',scope='docAuditList',filter_hash=t('blocks.position.outputs.result.hash'),position=result('next'))],
    responses={k:dict(items=t('blocks.items.outputs.results'),has_more=k=='cursor',
       next_cursor=t('blocks.cursor.outputs.result.cursor') if k=='cursor' else None) for k in ['more_no','cursor']})

# The installed content types belong to this release, never to user input.
# The active tenant's file limit is read with the same transaction.
enabled=dict(document='正文编辑、版本和多人协作',folder='多层目录与继承权限',shortcut='指向已有资源的快捷方式',wiki='知识库空间与目录')
future=dict(sheet='电子表格',base='多维表格',slides='幻灯片',whiteboard='画板',form='问卷',minutes='智能纪要')
capabilities=[dict(type=name,description=desc,phase='P0',enabled=True) for name,desc in enabled.items()]
capabilities.append(dict(type='file',description=dict(template='文件上传与下载，单文件最多 {{blocks.policy.outputs.result.file_bytes_max}} 字节。'),
    phase='P0',enabled=t('blocks.policy.outputs.result.file_bytes_max',p('compare',dict(operator='gt',value=0,type='integer')))))
capabilities.extend(dict(type=name,description=desc+'编辑器尚未启用。',phase='P1',enabled=False) for name,desc in future.items())
api('docCapabilities',[session,call('policy','docs__tenant_policy')],dict(items=capabilities,has_more=False,next_cursor=None))

