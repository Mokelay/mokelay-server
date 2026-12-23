"""Regenerate Tasks commands, without publishing."""
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
assets = root / 'server/assets/lark'
frags = assets / 'apis/fragment'
schemas = assets / 'contracts/tasks'


def save(path, value):
    encoded=json.dumps(value,ensure_ascii=False,indent=2)+'\n'
    if not path.exists() or path.read_text()!=encoded:
        path.write_text(encoded)


def obj(props, required=None):
    return dict(type='object', properties=props,
                required=list(props) if required is None else required,
                additionalProperties=False)


uuid = dict(type='string', format='uuid')
ident = dict(type='string', pattern='^[1-9][0-9]{0,18}$')
version = dict(type='integer', minimum=1, maximum=9007199254740991)
boolean = dict(type='boolean')
key = dict(type='string', minLength=1, maxLength=128)
digest = dict(type='string', pattern='^[a-f0-9]{64}$')
tx = dict(datasource='Lark', isolationLevel='read committed', retries=0)
conflict = 'IDEMPOTENCY_CONFLICT'
missing = 'TASK_UNAVAILABLE'
cas = 'VERSION_CONFLICT'


def proc(name, param):
    return dict(processor=name, param=param)


def t(path, *ops):
    return {'template': '{{' + path + '}}', **({'processors': list(ops)} if ops else {})}


def p(path, *ops):
    return t('params.' + path, *ops)


def b(path, *ops):
    first, _, suffix = path.partition('.')
    return t('blocks.' + first + '.outputs.' + suffix, *ops)


def cmp(value, op='eq', typ='strict'):
    return proc('compare', dict(operator=op, type=typ, value=value))


def inc(step='1'):
    return proc('integer_add', dict(representation='int64', addend=step))


as_number = proc('integer_add', 0)
tenant = t('identity.tenantId')
member = t('identity.memberId')
own = dict(identity_tenant_id=tenant, member_id=member)


def step(name, fn, inputs, output=None, **options):
    return dict(uuid=name, functionName=fn, inputs=inputs, outputs=[output] if output else [], **options)


def cond(where):
    return [dict(group=False, fieldName=k, fieldValue=v, conditionType='ISNULL' if v is None else 'EQ')
            for k, v in where.items()]


def db(name, fn, table, output, where=None, **kwargs):
    inputs = dict(datasource='Lark', table='feishu_admin.' + table, **kwargs)
    if where:
        inputs['conditions'] = cond(where)
    return step(name, fn, inputs, output)


def read(name, table, fields, where, lock=None):
    return db(name, 'read', table, 'data', where, fields=fields.split(), **({'lock': lock} if lock else {}))


def create(name, table, fields):
    return db(name, 'create', table, 'uuid', fields=fields, idField='public_id')


def call(name, fn, params=None, scope=None, **kwargs):
    if '__' not in fn:
        fn = 'tasks__' + fn
    inputs = dict(fragmentUuid=fn, params=params or {})
    if scope:
        inputs['writeScope'] = scope
    return step(name, 'executeFragment', inputs, 'result', **kwargs)


def check(name, condition, code=missing, **kw):
    return step(name, 'assert', dict(condition=condition, code=code), **kw)


def exists(name, code=missing):
    return check(name + '_present', b(name + '.data', 'not_null'), code)


def one(name, code=cas, **kw):
    return check(name + '_one', b(name + '.affected', cmp(1)), code, **kw)


def branch(name, condition, yes, no):
    return dict(uuid=name, type='controller', functionName='if_controller', inputs=dict(value=condition),
                nodes=[dict(uuid=name + '_yes', value=True, nextBlock=yes), dict(uuid=name + '_no', value=False, nextBlock=no)])


def loop(name, items, fragment, params, limit, after):
    return dict(uuid=name, type='controller', functionName='for_each_controller',
                inputs=dict(items=items, fragmentUuid='tasks__'+fragment, params=params, maxItems=limit),
                nodes=[dict(uuid=name+'_done', value='done', nextBlock=after)])


def clock(name='clock'):
    return step(name, 'callDbFunction', dict(datasource='Lark', functionName='feishu_admin.current_database_time',
                                            mode='read', args=[], fields=['at'], limit=1), 'data')


def random(name='uuid'):
    return step(name, 'randomId', dict(format='uuid'), 'value')


def graph(nodes):
    nodes = [dict(uuid='starter'), *(dict(n) for n in nodes)]
    assert len(set(i['uuid'] for i in nodes)) == len(nodes)
    for index, node in enumerate(nodes):
        if 'nodes' not in node:
            node.setdefault('nextBlock', nodes[index+1]['uuid'] if index+1 < len(nodes) else None)
    return nodes


def fragment(name, inputs, outputs, nodes, response=None, responses=None, transaction=tx, module='tasks'):
    uid = module + '__' + name
    item = dict(schemaVersion=2, module=module, uuid=uid, fragment=True,
                params=[dict(key=k) if k not in inputs.get('required',[]) or isinstance(inputs['properties'][k].get('type'),list) else k for k in inputs['properties']], inputSchema=inputs, resultSchema=outputs,
                blocks=graph(nodes))
    if transaction:
        item['transaction'] = transaction
    if name=='command_schedule_view':
        item['resultSchema']=obj(dict(schedule=outputs))
        responses={k:dict(schedule=v)for k,v in responses.items()}
    if responses:
        item['responses'] = responses
    else:
        item['response'] = response
    save(frags / (uid + '.json'), item)


def contract(name, schema):
    save(schemas / (name + '.json'), schema)


def load(name):
    return json.loads((frags / ('tasks__' + name + '.json')).read_text())



schemas.mkdir(exist_ok=True)
lark=root.parents[2]/'mokelay-lark-workspace/design'
ops='taskGet taskCreate taskUpdate subtaskCreate taskList taskComplete taskReopen taskDelete taskRestore trashList taskHistory activityList parentSet assignmentSet followerSet milestoneSet scheduleUpdate recurrenceSet recurrenceStop reminderSet dependencyAdd dependencyRemove schedulePreview scheduleApply'.split()
ledger={e['operationId']:e for e in json.loads((lark/'platform/dsl/operation-manifest.json').read_text())['operations'] if e['module']=='tasks' and e['operationId'] in ops}
assert len(ledger)==len(ops)
spec=json.loads((lark/'tasks/tech-doc/api/openapi.json').read_text())
def scope(task):
    return dict(fragmentUuid='tasks__task_subject',params=dict(task_id=task))


def dbfn(name,fn,fields,args,limit=1):
    return step(name,'callDbFunction',dict(datasource='Lark',functionName='feishu_admin.'+fn,
             fields=fields.split(),args=args,limit=limit,mode='read'),'data' if limit==1 else 'datas')


permitted='FORBIDDEN'
validation='VALIDATION'
readable='can_read'
attribute_fields='task_id public_id tenant_id tenant_public_id creator_tenant_id creator_member_id creator_public_id creator_status actor_creator actor_assigned actor_follower actor_editor actor_viewer list_owner list_editor list_viewer'
item_fields='id public_id tenant_id creator_tenant_id creator_member_id title description_ast state completion_mode parent_id schedule_kind timezone start_date due_date start_at due_at schedule_version milestone completed_at deleted_at row_version created_at updated_at'
facts=lambda name,task:dbfn(name,'read_task_visibility_facts',attribute_fields,[task])
public=p('task_id')
target=obj(dict(task_id=uuid))
fragment('task_subject',target,obj(dict(tenantId=ident,memberId=ident)),[
    facts('route',public),exists('route'),
    check('owns',b('route.data.tenant_id',cmp(b('route.data.creator_tenant_id'))))
],dict(tenantId=b('route.data.tenant_id'),memberId=b('route.data.creator_member_id')))
vis=obj(dict(can_read=boolean,can_edit=boolean,can_delete=boolean,facts=dict(type=['object','null'])))
fragment('task_caller_scope',obj({}),obj(dict(tenantId=ident,memberId=ident)),[],dict(tenantId=tenant,memberId=member))
fragment('task_locked',target,obj(dict(task=dict(type='object'))),[
    read('plan','task_item','id',dict(public_id=public,tenant_id=t('subject.tenantId'))),exists('plan'),
    db('links','list','task_list_item','datas',dict(task_id=b('plan.data.id'),tenant_id=t('subject.tenantId')),
       fields=['list_id'],orderBy=[dict(fieldName='list_id',direction='ASC')],limit=1001),
    check('bounded',b('links.datas.length',cmp(1000,'le')),cas),
    loop('lists',b('links.datas'),'files_list_lock',dict(list_id=t('iteration.item.list_id')),1000,'row'),
    read('row','task_item',item_fields,dict(id=b('plan.data.id'),public_id=public,tenant_id=t('subject.tenantId')),'update'),
    exists('row'),db('current','list','task_list_item','datas',dict(task_id=b('plan.data.id'),tenant_id=t('subject.tenantId')),
       fields=['list_id'],orderBy=[dict(fieldName='list_id',direction='ASC')],limit=1001),
    check('same',b('links.datas','canonical_json',cmp(b('current.datas','canonical_json'))),cas)
],dict(task=b('row.data')))

no_access=dict(can_read=False,can_edit=False,can_delete=False,facts=None)
read_access=dict(can_read=True,can_edit=False,can_delete=False,facts=b('facts.data'))
editor_access={**read_access,'can_edit':True}
creator_access={**editor_access,'can_delete':True}
fragment('task_visibility',target,vis,[
    facts('facts',public),
    branch('found',b('facts.data','not_null'),'own',None),
    branch('own',b('facts.data.tenant_id',cmp(tenant)),'creator','external'),
    step('external','executeFragment',dict(fragmentUuid='tasks__list_policy',params={},readScope=dict(fragmentUuid='tasks__task_caller_scope',params={})),'result'),
    branch('caller_allowed',b('external.result.allowed'),'owner',None),
    step('owner','executeFragment',dict(fragmentUuid='tasks__list_policy',params={},readScope=scope(public)),'result'),
    branch('owner_allowed',b('owner.result.allowed'),'creator',None),
    branch('creator',b('facts.data.actor_creator',cmp('1')),None,'assignment'),
    branch('assignment',b('facts.data.actor_assigned',cmp('1')),None,'edit'),
    branch('edit',b('facts.data.actor_editor',cmp('1')),None,'list_owner'),
    branch('list_owner',b('facts.data.list_owner',cmp('1')),None,'list_edit'),
    branch('list_edit',b('facts.data.list_editor',cmp('1')),None,'view'),
    branch('view',b('facts.data.actor_viewer',cmp('1')),None,'list_view'),
    branch('list_view',b('facts.data.list_viewer',cmp('1')),None,'follow'),
    branch('follow',b('facts.data.actor_follower',cmp('1')),None,None),
],responses=dict(found_no=no_access,caller_allowed_no=no_access,owner_allowed_no=no_access,creator_yes=creator_access,
    assignment_yes=editor_access,edit_yes=editor_access,list_owner_yes=editor_access,list_edit_yes=editor_access,
    view_yes=read_access,list_view_yes=read_access,follow_yes=read_access,follow_no=no_access))
access_result=obj(dict(tenant_id=ident,id=ident,row_version=ident,can_edit=boolean,can_delete=boolean,
                       task=dict(type='object'),facts=dict(type='object')))
def access_steps():
    return [call('session','session'),call('plan','task_visibility',dict(task_id=public)),
        check('visible',b('plan.result.can_read')),
        call('row','task_locked',dict(task_id=public),scope(public)),
        call('access','task_visibility',dict(task_id=public)),check('current',b('access.result.can_read')),
        check('owner',b('access.result.facts.tenant_id',cmp(b('row.result.task.tenant_id'))),cas)]
access_result_value=dict(tenant_id=b('row.result.task.tenant_id'),id=b('row.result.task.id'),
       row_version=b('row.result.task.row_version'),task=b('row.result.task'),can_edit=b('access.result.can_edit'),
       can_delete=b('access.result.can_delete'),facts=b('access.result.facts'))
fragment('task_access',target,access_result,[*access_steps(),check('live',b('row.result.task.deleted_at','not_null',cmp(False)))],access_result_value)
fragment('task_recovery_access',target,access_result,[*access_steps(),
    check('creator',b('access.result.can_delete'),'CREATOR_REQUIRED')],access_result_value)

def expand(value):
    if isinstance(value,list):
        return [expand(v) for v in value]
    if not isinstance(value,dict):
        return value
    if '$ref' in value:
        return expand(spec['components']['schemas'][value['$ref'].split('/')[-1]])
    return {k:expand(v) for k,v in value.items() if k not in ('example','description','default') or isinstance(v,dict)}


def definition(n):
    return expand(spec['components']['schemas'][n])


task=definition('Task')
identity=definition('Identity')
any_object=dict(type='object')
nullable_object=dict(type=['object','null'])
states=definition('Mutation')
schedule=definition('Schedule')
timestamp=dict(type='string',format='date-time')
quoted=dict(type='string',pattern='^"[1-9][0-9]{0,15}"$')
operations={}
for op in ops:
    asset=ledger[op]
    leaf=''.join('_'+c.lower() if c.isupper() else c for c in op)
    original=next(v for methods in spec['paths'].values() for v in methods.values() if v.get('operationId')==op)
    reading=asset['target']['method']=='GET'
    versioned=not reading and op not in ('taskCreate','followerSet','reminderSet')
    body=definition(op+'Request')
    fields=body['properties']
    required=body.get('required',[])
    if '{task_id}' in asset['canonicalOperation']:
        fields.update(task_id=uuid)
        required.append('task_id')
    for identifier in ('list_id','dependency_id','preview_id'):
        if '{'+identifier+'}' in asset['canonicalOperation']:
            fields[identifier]=uuid
            required.append(identifier)
    if reading:
        for field in original.get('parameters',[]):
            if field.get('in')=='query':
                fields[field['name']]=expand(field['schema'])
    body=obj(fields,required)
    if op=='taskUpdate':
        body['minProperties']=2
    h={} if reading else {'Idempotency-Key':key}
    if versioned:
        h['If-Match']=quoted
    inputs=obj(dict(header=obj(h),query=body if reading else obj({}),body=obj({}) if reading else body))
    args=[dict(key=k,processors=['trim']) if k=='title' else
          dict(key=k,processors=[proc('default_value',[30,'missing']),as_number]) if k=='limit' else
          k if k in required else dict(key=k) for k in fields]
    params=dict(body=t('request.query' if reading else 'request.body'))
    schema=dict(body=body)
    if not reading:
        params.update(key=t('request.header["Idempotency-Key"]'))
        schema.update(key=key)
    if versioned:
        params.update(if_match=t('request.header["If-Match"]'))
        schema.update(if_match=quoted)
    result=states if op in ('taskDelete','taskRestore','followerSet','recurrenceSet','recurrenceStop','reminderSet') else definition('TaskPage') if op in ('trashList','taskList') else definition('ActivityPage') if op in ('taskHistory','activityList') else task
    if op in ('dependencyAdd','dependencyRemove','schedulePreview','scheduleApply'):
        result=definition({'dependencyAdd':'Dependency','schedulePreview':'Preview'}.get(op,'Mutation'))
    endpoint=dict(schemaVersion=2,module='tasks',uuid=asset['reservedDslUuid'],alias=op,method=asset['target']['method'],
        inputSchema=inputs,resultSchema=result,request=dict(header=list(h),query=args if reading else [],body=[] if reading else args),
        blocks=graph([call('command',leaf,params)]),response=b('command.result'))
    operations[op]=(leaf,obj(schema),result,endpoint)


def command(op,nodes,**options):
    leaf,inputs,result,api=operations[op]
    fragment(leaf,inputs,result,nodes,transaction={**tx,'retries':3},**options)
    save(root/ledger[op]['targetAssetFile'],api)
    contract(leaf.replace('_','-')+'.request',api['inputSchema'])
    contract(leaf.replace('_','-')+'.response',result)


def optional(v=None):
    return proc('default_value',[v,'missing'])


def array(item=any_object,maximum=100):
    return dict(type='array',items=item,maxItems=maximum)


def merge(name,items):
    return call(name,'command_merge',dict(items=items))


fragment('command_merge',obj(dict(items=array())),any_object,[],p('items','object_merge'),transaction=None)
fragment('command_schedule_view',obj(dict(task=any_object)),schedule,[
    branch('date',p('task.schedule_kind',cmp('date')),'start_date','time'),
    branch('start_date',p('task.start_date','not_null'),None,None),
    branch('time',p('task.schedule_kind',cmp('time')),'start_time',None),
    branch('start_time',p('task.start_at','not_null'),None,None)
],responses=dict(start_date_yes=dict(kind='date',timezone=p('task.timezone'),start_date=p('task.start_date'),due_date=p('task.due_date')),
                 start_date_no=dict(kind='date',timezone=p('task.timezone'),due_date=p('task.due_date')),
                 time_no=dict(kind='none',timezone=p('task.timezone')),
                 start_time_yes=dict(kind='time',timezone=p('task.timezone'),start_at=p('task.start_at'),due_at=p('task.due_at')),
                 start_time_no=dict(kind='time',timezone=p('task.timezone'),due_at=p('task.due_at'))),transaction=None)
fragment('task_assignment_view',obj(dict(assignment=any_object,people=array(any_object,1000))),obj(dict(value=nullable_object)),[
    call('people','command_select_person',dict(people=p('people',proc('array_filter',
        dict(required=['member_id','tenant_id','kind','account_status'],properties=dict(member_id=dict(const=p('assignment.assignee_member_id')),
             tenant_id=dict(const=p('assignment.assignee_tenant_id')),kind=dict(const='assignee'),account_status=dict(const='active'))))))),
    branch('found',b('people.result.person','not_null'),'completed',None),
    branch('completed',p('assignment.completed_at','not_null'),None,None)
],responses=dict(found_no=dict(value=None),**{k:dict(value=dict(identity=dict(
        tenant_id=b('people.result.person.tenant_public_id'),member_id=b('people.result.person.member_public_id')),
        display_name=b('people.result.person.display_name'),completed=v,
        **(dict(completed_at=p('assignment.completed_at')) if v else {}))) for k,v in [('completed_yes',True),('completed_no',False)]}),
        transaction=None)
fragment('command_select_person',obj(dict(people=array(any_object,1))),obj(dict(person=nullable_object)),[
    branch('present',p('people.length',cmp(1)),None,None)
],responses=dict(present_yes=dict(person=p('people[0]')),present_no=dict(person=None)),transaction=None)
for resource in ('task','list'):
    fragment('task_visible_'+resource,obj(dict(public_id=uuid)),obj(dict(value=dict(type=['string','null'],format='uuid'))),[
        call('visible',resource+'_visibility',{resource+'_id':p('public_id')}),
        branch('granted',b('visible.result.can_read'),None,None)
    ],responses=dict(granted_yes=dict(value=p('public_id')),granted_no=dict(value=None)))
fragment('task_parent_view',obj(dict(parent=nullable_object)),any_object,[
    branch('known',p('parent','not_null'),'access',None),
    call('access','task_visibility',dict(task_id=p('parent.public_id'))),
    branch('allowed',b('access.result.can_read'),None,None)
],responses=dict(known_no=dict(fields={}),allowed_no=dict(fields={}),allowed_yes=dict(fields=dict(parent_id=p('parent.public_id')))))
fragment('task_completed_view',obj(dict(task=any_object)),any_object,[
    branch('complete',p('task.completed_at','not_null'),None,None)
],responses=dict(complete_no=dict(fields={}),complete_yes=dict(fields=dict(completed_at=p('task.completed_at')))),transaction=None)

pk=p('task.id')
owner=t('subject.tenantId')
fragment('task_projection_locked',obj(dict(task=any_object)),obj(dict(assignees=array(),lists=array(),parent=nullable_object,children=array(),schedule=any_object)),[
    check('owner',p('task.tenant_id',cmp(owner))),
    db('assignees','list','task_assignment','datas',dict(task_id=pk,tenant_id=owner,revoked_at=None),
        fields='assignee_tenant_id assignee_member_id completed_at'.split(),orderBy=[dict(fieldName='id',direction='ASC')],limit=101),
    db('lists','page','task_list_item','datas',dict(task_id=pk,tenant_id=owner,**{'l.deleted_at':None}),
       fields=['id'],orderBy=[dict(fieldName='list_id',direction='ASC')],page=1,pageSize=101,
       relations=[dict(type='inner',table='feishu_admin.task_list',alias='l',localField='list_id',foreignField='id',
           fields=[{'field':'public_id','as':'public_id'}])]),
    db('children','list','task_item','datas',dict(parent_id=pk,tenant_id=owner,deleted_at=None),fields=['public_id'],
       orderBy=[dict(fieldName='id',direction='ASC')],limit=101),
    call('detail','command_schedule_detail',dict(task=p('task'))),
    branch('has_parent',p('task.parent_id','not_null'),'parent',None),
    read('parent','task_item','public_id',dict(id=p('task.parent_id'),tenant_id=owner,deleted_at=None))
],responses={n:dict(assignees=b('assignees.datas'),lists=b('lists.datas'),children=b('children.datas'),parent=v,schedule=b('detail.result'))
             for n,v in [('has_parent_no',None),('parent',b('parent.data'))]})
clean=lambda k,typ:b(k+'.results',proc('array_map','/value'),proc('array_filter',dict(type=typ)))
raw=lambda f:b('row.result.task.'+f)
project_nodes=[
    dbfn('people','read_task_participant_facts','tenant_id tenant_public_id member_id member_public_id display_name account_status kind',
         [raw('public_id')],1000),
    call('relations','task_projection_locked',dict(task=b('row.result.task')),scope(raw('public_id'))),
    call('schedule','command_schedule_view',dict(task=b('row.result.task'))),
    call('parent','task_parent_view',dict(parent=b('relations.result.parent'))),
    call('completed','task_completed_view',dict(task=b('row.result.task'))),
    loop('assignments',b('relations.result.assignees'),'task_assignment_view',dict(assignment=t('iteration.item'),people=b('people.datas')),100,'lists'),
    loop('lists',b('relations.result.lists'),'task_visible_list',dict(public_id=t('iteration.item.public_id')),100,'children'),
    loop('children',b('relations.result.children'),'task_visible_task',dict(public_id=t('iteration.item.public_id')),100,'fields'),
    call('fields','command_visible_fields',dict(task_id=raw('public_id'),list_ids=clean('lists','string'))),
    merge('projection',[dict(id=raw('public_id'),title=raw('title'),owner_tenant_id=b('row.result.facts.tenant_public_id'),
        description=raw('description_ast'),creator=dict(tenant_id=b('row.result.facts.tenant_public_id'),member_id=b('row.result.facts.creator_public_id')),
        state=raw('state'),completion_mode=raw('completion_mode'),assignees=clean('assignments','object'),
        followers=b('people.datas',proc('array_filter',dict(properties=dict(kind=dict(const='follower'),account_status=dict(const='active')))),
                    proc('array_map',dict(fields=dict(tenant_id=dict(pointer='/tenant_public_id'),member_id=dict(pointer='/member_public_id'))))),
        schedule=b('schedule.result.schedule'),schedule_version=b('row.result.task.schedule_version',as_number),
        list_ids=clean('lists','string'),subtask_ids=clean('children','string'),milestone=b('row.result.task.milestone','boolean_value'),
        version=b('row.result.row_version',as_number),capabilities=dict(can_read=True,can_comment=True,can_edit=b('row.result.can_edit'),
             can_complete=b('row.result.can_edit'),can_delete=b('row.result.can_delete'),can_share=b('row.result.can_edit'))),
        b('parent.result.fields'),b('completed.result.fields'),b('relations.result.schedule.rule'),b('relations.result.schedule.reminder'),b('fields.result.extra')])
]
command('taskGet',[call('row','task_access',dict(task_id=p('body.task_id'))),*project_nodes],response=b('projection.result'))


def hashed(path='params'):
    return t(path,'canonical_json',proc('digest','hex'))


def begin(operation,target,source=tenant):
    return call('receipt','request_begin',dict(tenant_id=source,operation=operation,target_key=target,
       key=p('key'),request_hash=hashed()))


def finish(result):
    return call('finish','request_finish',dict(id=b('receipt.result.id'),request_hash=hashed(),result=result))


def lock():
    return [call('guard','organization__lock_tenant_exclusive',dict(tenant_id=tenant)),call('session','session')]


def recorded(operation,task_id,public_id,version_number):
    return call('record','record_change',dict(task_id=task_id,list_id=None,public_id=public_id,
            actor=dict(tenant_id=tenant,member_id=member,reason='user'),action=operation,changes=dict(version=version_number)))


def scoped_policy(name,subject):
    return step(name,'executeFragment',dict(fragmentUuid='tasks__list_policy',params={},readScope=subject),'result')


def choice(k,v):
    return p('body.'+k,optional(v))


def present(v):
    return p(v,optional(),'not_null')


def absent(v):
    return p(v,optional(),'not_null',cmp(False))


saved=obj(dict(saved=boolean))
reference=obj(dict(id=uuid,version=version))
done=dict(saved=True)
stamp=b('clock.data.at')
current=b('uuid.value')
item=b('row.data.id')
mismatch='OWNER_TENANT_MISMATCH'
content='CONTENT_INVALID'
invalid='INVALID_SCHEDULE'
locked='EXTERNAL_DISABLED'
prior=b('receipt.result.result.id')
op_id=p('body.task_id')
expected=lambda k:check('version',p('if_match',cmp(dict(template='"{{blocks.'+k+'.outputs.result.row_version}}"'))),cas)
actor=dict(tenant_id=tenant,member_id=member,reason='user')
fragment('task_verify_text',obj(dict(title=dict(type='string'),description=definition('Description'))),saved,[
    check('title',p('title','trim',cmp('','ne')),content),
    check('length',p('description',proc('array_map','/text'),proc('array_join',dict(separator='',maxItemCodepoints=10000)),proc('max',10000),'not_null'),content)
],done,transaction=None)

# The submitted half-open shape must match kind even when start is omitted.
fragment('command_schedule',obj(dict(schedule=schedule)),obj(dict(schedule=schedule)),[
    check('zone',p('schedule.timezone','timezone_check',cmp('','ne')),invalid),
    branch('date',p('schedule.kind',cmp('date')),'no_start_at','no_start_date'),
    check('no_start_at',absent('schedule.start_at'),invalid),
    check('no_due_at',absent('schedule.due_at'),invalid),
    check('due_date',present('schedule.due_date'),invalid),
    branch('start_date',present('schedule.start_date'),'dates',None),
    dict(check('dates',p('schedule.start_date',cmp(p('schedule.due_date'),'le')),invalid),nextBlock=None),
    check('no_start_date',absent('schedule.start_date'),invalid),
    check('no_due_date',absent('schedule.due_date'),invalid),
    branch('time',p('schedule.kind',cmp('time')),'due_at','no_start'),
    check('due_at',present('schedule.due_at'),invalid),
    branch('start_at',present('schedule.start_at'),'times',None),
    dict(check('times',p('schedule.start_at',cmp(p('schedule.due_at'),'le','datetime')),invalid),nextBlock=None),
    check('no_start',absent('schedule.start_at'),invalid),check('no_due',absent('schedule.due_at'),invalid)
],dict(schedule=p('schedule')),transaction=None)

fragment('task_assignee_subject',obj(dict(target=identity)),obj(dict(tenantId=ident,memberId=ident)),[
    call('route','contacts__target_candidate',dict(target=p('target')))
],dict(tenantId=b('route.result.tenant_id'),memberId=b('route.result.member_id')))
fragment('task_assignee',obj(dict(target=identity)),obj(dict(tenant_id=ident,member_id=ident)),[
    call('route','contacts__target_candidate',dict(target=p('target'))),
    branch('local',b('route.result.tenant_id',cmp(tenant)),None,'caller'),
    scoped_policy('caller',dict(fragmentUuid='tasks__task_caller_scope',params={})),
    check('sender',b('caller.result.allowed'),locked),
    scoped_policy('policy',dict(fragmentUuid='tasks__task_assignee_subject',params=dict(target=p('target')))),
    check('receiver',b('policy.result.allowed'),locked)
],dict(tenant_id=b('route.result.tenant_id'),member_id=b('route.result.member_id')))
fragment('task_new_assignment',obj(dict(task_id=ident,tenant_id=ident,member_id=ident)),saved,[
    random(),create('assigned','task_assignment',dict(public_id=current,tenant_id=tenant,task_id=public,
                   assignee_tenant_id=p('tenant_id'),assignee_member_id=p('member_id')))
],done)
fragment('task_new_list',obj(dict(task_id=ident,list_id=uuid)),saved,[
    call('access','list_access',dict(list_id=p('list_id'))),
    check('owner',b('access.result.tenant_id',cmp(tenant)),mismatch),
    check('editor',b('access.result.can_edit'),permitted),random(),
    create('attached','task_list_item',dict(public_id=current,tenant_id=tenant,task_id=public,list_id=b('access.result.id')))
],done)
fragment('task_parent',obj(dict(parent_id=dict(type=['string','null'],format='uuid'),tenant_id=ident)),
           obj(dict(id=dict(type=['string','null']))),[
    branch('present',p('parent_id','not_null'),'access',None),
    call('access','task_access',dict(task_id=p('parent_id'))),
    check('owner',b('access.result.tenant_id',cmp(p('tenant_id'))),mismatch),
    check('editor',b('access.result.can_edit'),permitted)
],responses=dict(present_no=dict(id=None),editor=dict(id=b('access.result.id'))))
assignee_args=dict(task_id=item)
default_schedule=dict(kind='none',timezone='Asia/Singapore')
raw_schedule=lambda k,v=None:b('schedule.result.schedule.'+k,optional(v))
fragment('insert_task',obj(dict(body=definition('taskCreateRequest'))),reference,[
    *lock(),
    call('text','task_verify_text',dict(title=p('body.title'),description=choice('description',[]))),
    call('schedule','command_schedule',dict(schedule=choice('schedule',default_schedule))),
    call('parent','task_parent',dict(parent_id=choice('parent_id',None),tenant_id=tenant)),
    random(),clock(),
    create('insert','task_item',dict(public_id=current,tenant_id=tenant,creator_tenant_id=tenant,creator_member_id=member,
        title=p('body.title','trim'),description_ast=choice('description',[]),completion_mode=choice('completion_mode','any'),
        schedule_kind=raw_schedule('kind','none'),timezone=raw_schedule('timezone','Asia/Singapore'),
        **{k:raw_schedule(k)for k in ('due_at','start_at','due_date','start_date')},parent_id=b('parent.result.id'),
        created_at=stamp,updated_at=stamp)),
    read('row','task_item','id',dict(tenant_id=tenant,public_id=current),'update'),exists('row'),
    branch('assigned',present('body.assignees'),'resolve','self'),
    dict(call('self','task_new_assignment',dict(**assignee_args,tenant_id=tenant,member_id=member)),nextBlock='lists'),
    loop('resolve',p('body.assignees',proc('array_unique',dict(keyPointers=['/tenant_id','/member_id']))),
          'task_assignee',dict(target=t('iteration.item')),100,'assign'),
    loop('assign',b('resolve.results',proc('array_unique',dict(keyPointers=['/tenant_id','/member_id']))),
         'task_new_assignment',dict(**assignee_args,tenant_id=t('iteration.item.tenant_id'),member_id=t('iteration.item.member_id')),100,'lists'),
    loop('lists',p('body.list_ids',optional([]),'array_unique'),'task_new_list',dict(task_id=item,list_id=t('iteration.item')),100,'record'),
    recorded('taskCreate',item,current,1)
],dict(id=current,version=1))
for op in ('taskCreate','subtaskCreate'):
    child=op=='subtaskCreate'
    nodes=[*lock(),*([call('parent','task_access',dict(task_id=op_id)),
           check('editor',b('parent.result.can_edit'),permitted),
           check('owner',b('parent.result.tenant_id',cmp(tenant)),mismatch)]if child else []),
        begin(op,op_id if child else tenant),
        branch('replay',b('receipt.result.replayed'),'prior','version' if child else 'insert'),
        call('prior','task_get',dict(body=dict(task_id=prior)),nextBlock=None)]
    if child:
        nodes.extend([expected('parent'),branch('assigned',present('body.assignees'),'assigned_insert','alone'),
             call('assigned_insert','insert_task',dict(body=dict(title=p('body.title'),assignees=p('body.assignees'),parent_id=op_id)),nextBlock='combined'),
             call('alone','insert_task',dict(body=dict(title=p('body.title'),parent_id=op_id)),nextBlock='empty_result'),
             dict(call('combined','request_finish',dict(id=b('receipt.result.id'),request_hash=hashed(),result=b('assigned_insert.result'))),nextBlock='assigned_view'),
             call('assigned_view','task_get',dict(body=dict(task_id=b('assigned_insert.result.id'))),nextBlock=None),
             dict(finish(b('alone.result')),uuid='empty_result'),
             call('view','task_get',dict(body=dict(task_id=b('alone.result.id'))))])
    else:
        nodes.extend([call('insert','insert_task',dict(body=p('body'))),finish(b('insert.result')),
             call('view','task_get',dict(body=dict(task_id=b('insert.result.id'))))])
    command(op,nodes,responses={k:b(k+'.result')for k in (['prior','view','assigned_view']if child else ['prior','view'])})


# Rebind the existing recurrence graph to the scoped task owner, without
# granting a web request the offboarding worker's privileged routines.
rebuilt={}
def specialize(name):
    if name in rebuilt:return rebuilt[name]
    x=load(name)
    changed=False
    for node in x['blocks']:
        child=node.get('inputs',{}).get('fragmentUuid','')
        if child.startswith('tasks__'):
            target='tasks__'+specialize(child[7:])
            changed=changed or target!=child
            node['inputs']['fragmentUuid']=target
    plain=json.dumps(x)
    modified=plain.replace('identity.tenantId','subject.tenantId').replace(
             'feishu_admin.read_task_assignment_facts','feishu_admin.read_web_task_assignment_facts')
    if name=='repeat_window':
        rebuilt[name]='command_repeat_window'
        return rebuilt[name]
    if name=='record_change':
        rebuilt[name]='command_record'
        return rebuilt[name]
    if changed or modified!=plain:
        rebuilt[name]='command_'+name
        x=json.loads(modified); x['uuid']='tasks__'+rebuilt[name]
        save(frags/(x['uuid']+'.json'),x)
    else:
        rebuilt[name]=name
    return rebuilt[name]


specialize('recompute_locked')
record_input=load('record_change')['inputSchema']
recorded_result=obj(dict(recorded=boolean))
recorded_value=dict(recorded=True)
event_id=b('uuid.value')
activity_payload=dict(object_id=p('public_id'),action=p('action'),reason=p('actor.reason'))
activity_args=dict(activity_id=event_id,public_id=p('public_id'),changes=p('changes'),actor=p('actor'),action=p('action'))
activity_schema=obj({**{k:v for k,v in record_input['properties'].items()if k in ('public_id','actor','action','changes')},'activity_id':uuid})
audit_payload=dict(tenant_id=owner,action=p('action'),object_type='task_activity',object_key=p('activity_id'),
      outcome='success',request_id=t('traceId'),changes=dict(**activity_payload,actor_tenant_id=tenant,actor_member_id=member,
                                                           details=p('changes')))
fragment('task_command_event',activity_schema,recorded_result,[
   db('event','create','outbox_event','uuid',fields=dict(tenant_id=owner,event_type='tasks.changed',
      aggregate_type='task_activity',aggregate_key=p('activity_id'),payload=activity_payload),idField='event_key')
],recorded_value,module='platformjobs')
fragment('task_command_actor',activity_schema,recorded_result,[
    branch('own',t('identity.tenantId',cmp(owner)),'local','external'),
    dict(create('local','audit_event',dict(**audit_payload,actor_member_id=member)),nextBlock=None),
    create('external','audit_event',audit_payload)
],recorded_value,module='audit')
fragment('command_record',record_input,recorded_result,[
    random(),create('activity','task_activity',dict(public_id=event_id,tenant_id=owner,task_id=p('task_id'),list_id=None,
        actor_tenant_id=tenant,actor_member_id=member,event_key=event_id,action=p('action'),changes=p('changes'))),
    call('audit','audit__task_command_actor',activity_args),
    call('outbox','platformjobs__task_command_event',activity_args)
],recorded_value)


def change(name,table,where,fields,**options):
    return db(name,'update',table,'affected',where,fields=fields,increments={'row_version':'1'},**options)


active=dict(tenant_id=owner,task_id=pk)
when=p('at')
mutation_args=dict(task=any_object,body=any_object,at=timestamp)
mut_base=[check('owned',p('task.tenant_id',cmp(owner)),cas)]
committed=dict(id=p('task.public_id'),version=p('task.row_version',as_number,proc('integer_add',1)))
task_where=dict(tenant_id=owner,id=pk,row_version=p('task.row_version'))


def write(name,extra,params=None,fields=None,before=None,after=None):
    params=params or {}
    commands=list(extra)
    if fields is not None:
        commands.extend([change('write','task_item',task_where,dict(**fields,updated_at=when)),one('write')])
    commands.extend(after or [])
    commands.append(call('record','command_record',dict(task_id=pk,list_id=None,public_id=p('task.public_id'),actor=actor,
                 action=name,changes=dict(version=committed['version']))))
    leaf=operations[name][0]+'_write'
    fragment(leaf,obj(dict(**mutation_args,**{k:v[0]for k,v in params.items()})),reference,[*mut_base,*commands],committed)
    recover=name in ('taskDelete','taskRestore')
    following=name=='followerSet'
    mutation_result=recover or following or name in ('recurrenceSet','recurrenceStop')
    nodes=[call('session','session'),call('plan','task_visibility',dict(task_id=op_id)),check('visible',b('plan.result.can_read')),
        call('guard','organization__lock_tenant_exclusive',dict(tenant_id=b('plan.result.facts.tenant_id')),scope(op_id)),
        call('row','task_recovery_access' if recover else 'task_access',dict(task_id=op_id)),
        *([] if following else [check('edit',b('row.result.can_edit'),permitted)]),
        begin(name,op_id,b('row.result.tenant_id')),branch('replay',b('receipt.result.replayed'),None if mutation_result else 'view','clock' if following else 'version'),
        *([] if following else [expected('row')]),clock(),*(before or []),
        call('change',leaf,dict(task=b('row.result.task'),body=p('body'),at=stamp,**{k:v[1]for k,v in params.items()}),scope(op_id)),
        finish(b('change.result'))]
    if mutation_result:
        command(name,nodes,responses=dict(replay_yes=dict(id=prior,version=b('receipt.result.result.version'),replayed=True),
                finish=dict(id=b('change.result.id'),version=b('change.result.version'),replayed=False)))
    else:
        command(name,[*nodes,call('view','task_get',dict(body=dict(task_id=op_id)))],response=b('view.result'))


edited=dict(title=p('body.title',optional(p('task.title')),'trim'),
            description_ast=p('body.description',optional(p('task.description_ast'))))
write('taskUpdate',[call('text','task_verify_text',dict(title=edited['title'],description=edited['description_ast']))],fields=edited)
write('parentSet',[
    branch('has_parent',p('parent_id','not_null'),'ancestors','write'),
    db('ancestors','treeQuery','task_item','datas',startIds=[p('parent_id')],fields=['id'],maxDepth=64,direction='ancestors'),
    check('acyclic',b('ancestors.datas',proc('array_map','/node/id'),proc('array_filter',dict(const=pk)),'canonical_json',cmp('[]')),
          'HIERARCHY_CYCLE')
],params=dict(parent_id=(dict(type=['string','null']),b('parent.result.id'))),fields=dict(parent_id=p('parent_id')),
  before=[call('parent','task_parent',dict(parent_id=choice('parent_id',None),tenant_id=b('row.result.tenant_id')))])
write('taskReopen',[check('completed',p('task.state',cmp('completed')),cas)],
    fields=dict(state='open',completed_at=None),after=[
    change('reset','task_assignment',dict(**active,revoked_at=None),dict(completed_at=None,updated_at=when)),
    change('detach','task_occurrence',dict(**active,detached_at=None),dict(detached_at=when,updated_at=when))])
write('taskDelete',[check('active',p('task.deleted_at','not_null',cmp(False)),cas)],
    fields=dict(deleted_at=when,parent_id=None),after=[
    change('children','task_item',dict(tenant_id=owner,parent_id=pk),dict(parent_id=None,updated_at=when)),
    call('cancel','command_cancel_task_reminders',dict(task_id=pk,at=when)),
    read('recurring','task_occurrence','id series_id',dict(**active,detached_at=None),'update'),
    branch('found',b('recurring.data','not_null'),'stop','record'),
    change('stop','task_series',dict(tenant_id=owner,id=b('recurring.data.series_id'),stopped_at=None),
           dict(stopped_at=when,updated_at=when))])
write('taskRestore',[
    check('deleted',p('task.deleted_at','not_null'),cas),
    check('window',p('task.deleted_at',cmp(p('at',proc('datetime_normalize',dict(subtractDays=30,precision='microsecond'))),
                                      'gt','datetime')),'RESTORE_EXPIRED')],fields=dict(deleted_at=None))
aggregate_args=dict(task=p('task'),actor=actor,at=when)
write('taskComplete',[
    check('open',p('task.state',cmp('open')),cas),
    branch('whole',p('body.scope',cmp('whole')),'finish_whole','assignment'),
    call('finish_whole','command_complete_locked',aggregate_args,nextBlock=None),
    read('assignment','task_assignment','id completed_at row_version',dict(**active,
          assignee_tenant_id=tenant,assignee_member_id=member,revoked_at=None),'update'),exists('assignment',permitted),
    check('incomplete',b('assignment.data.completed_at','not_null',cmp(False)),cas),
    change('mark','task_assignment',dict(**active,id=b('assignment.data.id'),row_version=b('assignment.data.row_version'),
                    completed_at=None),dict(completed_at=when,updated_at=when)),one('mark'),
    call('aggregate','command_recompute_locked',aggregate_args),
    branch('completed',b('aggregate.result.completed'),None,'write')
],fields={})


# Authorized candidate summaries bind the result order and ACL state to the
# cursor. A cursor never bypasses fresh policy/assignment checks.
num=dict(type='integer',minimum=0)
page_args=obj(dict(scope=key,items=array(any_object,1000),filters=any_object))
page_shape=obj(dict(items=array(),next_cursor=dict(type='string'),total_visible=num))
fragment('command_filter_hash',page_args,obj(dict(hash=digest)),[],dict(hash=hashed()),transaction=None)
fragment('command_page_item',obj(dict(item=any_object,index=num,limit=num)),obj(dict(value=nullable_object)),[
    branch('take',p('index',cmp(p('limit'),'lt')),None,None)
],responses=dict(take_yes=dict(value=p('item.value')),take_no=dict(value=None)),transaction=None)
fragment('command_offset',obj(dict(scope=key,filter_hash=digest,cursor=dict(type=['string','null'],maxLength=2048))),
       obj(dict(offset=num)),[
    branch('present',p('cursor','not_null'),'supplied',None),
    branch('supplied',p('cursor',cmp('','ne')),'open',None),
    call('open','cursor_open',dict(scope=p('scope'),filter_hash=p('filter_hash'),cursor=p('cursor')))
],responses=dict(present_no=dict(offset=0),supplied_no=dict(offset=0),open=dict(offset=b('open.result.position.offset'))))
page_scope=dict(scope=p('scope'),filter_hash=b('hash.result.hash'))
page_value=dict(items=clean('slice','object'),total_visible=p('items.length'))
page_position=b('offset.result.offset',proc('integer_add',p('filters.limit')))
fragment('command_page',obj(dict(**page_args['properties'],cursor=dict(type=['string','null'],maxLength=2048))),page_shape,[
    call('hash','command_filter_hash',dict(scope=p('scope'),items=p('items'),filters=p('filters'))),
    call('offset','command_offset',dict(**page_scope,cursor=p('cursor'))),
    loop('slice',p('items',proc('array_slice',[b('offset.result.offset'),100])),'command_page_item',
        dict(item=t('iteration.item'),index=t('iteration.index'),limit=p('filters.limit')),100,'more'),
    branch('more',b('offset.result.offset',proc('integer_add',p('filters.limit')),cmp(p('items.length'),'lt')),'seal',None),
    call('seal','cursor_seal',dict(**page_scope,position=dict(offset=page_position)))
],responses=dict(more_no=dict(**page_value,next_cursor=''),seal=dict(**page_value,next_cursor=b('seal.result.cursor'))))


def paging(operation,items,name='page',**kw):
    schema=operations[operation][1]['properties']['body']
    start={k:choice(k,30 if k=='limit' else None)for k in schema['properties']if k!='cursor'}
    return call(name,'command_page',dict(scope=operation,items=items,filters=start,cursor=choice('cursor',None)),**kw)


def ordering(*keys):
    return proc('array_sort',dict(keys=[dict(pointer='/'+k,type=v,direction=d)for k,v,d in keys]))


def catalog(resource='task'):
    tasksource=resource=='task'
    name='candidates'if tasksource else 'list_candidates'
    result=resource+'_id public_id tenant_id'
    fn='read_visible_tasks_after' if tasksource else 'read_visible_task_lists'
    return [dbfn(name,fn,result,['0'],1000),branch(name+'_full',b(name+'.datas.length',cmp(1000)),name+'_overflow',
        'select'if tasksource else 'lists'),
        dbfn(name+'_overflow',fn,result,[b(name+'.datas[999].'+resource+'_id')],1000),
        check(name+'_budget',b(name+'_overflow.datas.length',cmp(0)),validation)]


candidate_input=obj(dict(task_id=uuid,body=any_object,at=timestamp,recover=boolean))
fragment('task_search',obj(dict(id=ident,search=dict(type=['string','null']))),obj(dict(match=boolean)),[
    db('match','read','task_item','data',fields=['id'],conditions=[*cond(dict(id=p('id'),tenant_id=owner)),
          dict(group=True,groupType='OR',groups=[dict(group=False,fieldName=f,fieldValue=p('search'),conditionType='CONTAINS',optional=True)
              for f in ['title','description_ast']])])
],dict(match=b('match.data','not_null')))
fragment('task_due',obj(dict(task=any_object,at=timestamp)),obj(dict(day=dict(type='string'),overdue=boolean)),[
    branch('time',p('task.schedule_kind',cmp('time')),None,'date'),
    branch('date',p('task.schedule_kind',cmp('date')),None,None)
],responses=dict(
    time_yes=dict(day=p('task.due_at',proc('datetime_normalize',dict(format='local_date',timeZone=p('task.timezone')))),
                  overdue=p('task.due_at',cmp(when,'lt','datetime'))),
    date_yes=dict(day=p('task.due_date'),overdue=p('task.due_date',cmp(p('at',proc('datetime_normalize',
                      dict(format='local_date',timeZone=p('task.timezone')))),'lt'))),
    date_no=dict(day='9999-12-31',overdue=False)),transaction=None)
candidate_out=obj(dict(value=nullable_object))
skip=dict(value=None)
state_is=lambda x:b('row.result.task.state',cmp(x))
status_is=lambda x:p('body.status',optional('all'),cmp(x))
cat_is=lambda x:p('body.category',optional('all'),cmp(x))
role_is=lambda x:b('facts.result.facts.actor_'+x,cmp('1'))
match_array=lambda key,v:b('projection.result.'+key,proc('array_filter',v),'canonical_json',cmp('[]','ne'))
candidate_nodes=[
    call('facts','task_visibility',dict(task_id=public)),
    branch('visible',b('facts.result.can_read'),'created',None),
    branch('created',cat_is('created'),'creator','assigned'),
    branch('creator',role_is('creator'),'access',None),
    branch('assigned',cat_is('assigned'),'assignee','mine'),
    branch('mine',cat_is('mine'),'mine_creator','following'),
    branch('mine_creator',role_is('creator'),'access','assignee'),
    branch('assignee',role_is('assigned'),'access',None),
    branch('following',cat_is('following'),'follower','access'),
    branch('follower',role_is('follower'),'access',None),
    call('row','task_view_access',dict(task_id=public,recover=p('recover'))),
    call('match','task_search',dict(id=b('row.result.id'),search=choice('search',None)),scope(public)),
    branch('found',b('match.result.match'),'category_completed',None),
    branch('category_completed',cat_is('completed'),'complete','all'),
    branch('complete',state_is('completed'),'all',None),
    branch('all',status_is('all'),'due','overdue'),
    branch('overdue',status_is('overdue'),'open','state'),
    branch('state',b('row.result.task.state',cmp(p('body.status'))),'due',None),
    branch('open',state_is('open'),'due',None),
    call('due','task_due',dict(task=b('row.result.task'),at=when)),
    branch('late',status_is('overdue'),'expired','from'),
    branch('expired',b('due.result.overdue'),'from',None),
    branch('from',present('body.due_from'),'lower','to'),
    branch('lower',b('due.result.day',cmp(p('body.due_from'),'ge')),'scheduled',None),
    branch('scheduled',b('row.result.task.schedule_kind',cmp('none','ne')),'to',None),
    branch('to',present('body.due_to'),'upper','people'),
    branch('upper',b('due.result.day',cmp(p('body.due_to'),'le')),'people',None),
    *project_nodes,
    branch('has_list',present('body.list_id'),'listed','assigned_to'),
    branch('listed',match_array('list_ids',dict(const=p('body.list_id'))),'assigned_to',None),
    branch('assigned_to',present('body.assignee_tenant_id'),'person',None),
    branch('person',match_array('assignees',dict(properties=dict(identity=dict(properties=dict(
         tenant_id=dict(const=p('body.assignee_tenant_id')),member_id=dict(const=p('body.assignee_member_id'))))))),None,None)
]
# Both lifecycle states use exactly the same locked view. Trash discovery
# precedes this call and live reads recheck deletion after acquiring the lock.
for part in candidate_nodes:
    for edge in part.get('nodes',[]):
        if edge.get('nextBlock')=='access':edge['nextBlock']='row'
fragment('task_view_access',obj(dict(task_id=uuid,recover=boolean)),access_result,[
    branch('recovery',p('recover'),'deleted','live'),
    call('deleted','task_recovery_access',dict(task_id=public),nextBlock=None),
    call('live','task_access',dict(task_id=public))
],responses=dict(deleted=b('deleted.result'),live=b('live.result')))
chosen=dict(value=dict(value=b('projection.result'),id=b('row.result.id'),due=b('due.result.day'),created=raw('created_at'),
                       acl=b('row.result.facts','canonical_json',proc('digest','hex'))))
candidate_responses={e['uuid']:skip for n in candidate_nodes for e in n.get('nodes',[]) if not e['nextBlock']}
candidate_responses.update(assigned_to_no=chosen,person_yes=chosen)
fragment('task_candidate',candidate_input,candidate_out,candidate_nodes,responses=candidate_responses)
id_desc=('id','integer','desc')
due_sort=ordering(('due','string','asc'),id_desc)
created_sort=ordering(('created','datetime','desc'),id_desc)
matched=lambda *sort:b('select.results',proc('array_map','/value'),proc('array_filter',dict(type='object')),*sort)
command('taskList',[
    call('session','session'),clock(),
    check('pair',p('body.assignee_tenant_id',optional(),'not_null',cmp(p('body.assignee_member_id',optional(),'not_null'))),validation),
    *catalog(),loop('select',b('candidates.datas'),'task_candidate',dict(
                task_id=t('iteration.item.public_id'),body=p('body'),at=stamp,recover=False),1000,'sort'),
    branch('sort',p('body.sort',optional('custom'),cmp('due_asc')),'due','created'),
    branch('created',p('body.sort',optional('custom'),cmp('created_desc')),'time','custom'),
    paging('taskList',matched(due_sort),'due',nextBlock=None),
    paging('taskList',matched(created_sort),'time',nextBlock=None),
    paging('taskList',matched(),'custom')
],responses={k:b(k+'.result')for k in ['due','time','custom']})
command('trashList',[
    call('session','session'),clock(),
    db('trash','list','task_item','datas',fields=['public_id'],conditions=[
        *cond(dict(tenant_id=tenant,creator_tenant_id=tenant,creator_member_id=member)),
        dict(group=False,fieldName='deleted_at',conditionType='GT',fieldValue=b('clock.data.at',proc('datetime_normalize',
             dict(subtractDays=30,precision='microsecond'))))],
        orderBy=[dict(fieldName='deleted_at',direction='DESC'),dict(fieldName='id',direction='DESC')],limit=1001),
    check('budget',b('trash.datas.length',cmp(1000,'le')),validation),
    loop('select',b('trash.datas'),'task_candidate',dict(task_id=t('iteration.item.public_id'),body=p('body'),at=stamp,recover=True),1000,'page'),
    paging('trashList',matched())
],response=b('page.result'))


write('milestoneSet',[
    branch('milestone',p('body.milestone'),'due','write'),
    check('due',p('task.schedule_kind',cmp('none','ne')),invalid)
],fields=dict(milestone=p('body.milestone')))

following=dict(**active,follower_tenant_id=tenant,follower_member_id=member)
write('followerSet',[
    read('current','task_follower','id row_version revoked_at',following,'update'),
    branch('follow',p('body.following'),'existing','drop'),
    branch('existing',b('current.data','not_null'),'enable','uuid'),
    random(),dict(create('new','task_follower',dict(**following,public_id=current)),nextBlock='write'),
    change('enable','task_follower',dict(**following,id=b('current.data.id')),dict(revoked_at=None,updated_at=when)),
    dict(one('enable'),nextBlock='write'),
    change('drop','task_follower',dict(**following,revoked_at=None),dict(revoked_at=when,updated_at=when))
],fields={})

def reminder(name,task,target_tenant,target_member):
    return create(name,'task_reminder',dict(public_id=current,tenant_id=owner,task_id=p(task+'.id'),
            recipient_tenant_id=target_tenant,recipient_member_id=target_member,mode='default',
            before_minutes=None,fire_at=b('fire.result.at'),schedule_version=p(task+'.schedule_version'),state='pending'))


fragment('command_remind',obj(dict(task=any_object,assignee=any_object,at=timestamp)),saved,[
    branch('open',p('task.state',cmp('open')),'due',None),
    branch('due',p('task.schedule_kind',cmp('none','ne')),'fire',None),
    call('fire','default_reminder_time',dict(task=p('task'))),
    branch('future',b('fire.result.at',cmp(when,'gt','datetime')),'uuid',None),
    random(),reminder('reminder','task',p('assignee.assignee_tenant_id'),p('assignee.assignee_member_id'))
],done)
write('scheduleUpdate',[
    call('schedule','command_schedule',dict(schedule=p('body.schedule'))),
    branch('clear',p('body.schedule.kind',cmp('none')),'not_milestone','write'),
    check('not_milestone',p('task.milestone','boolean_value',cmp(False)),invalid),
    db('series','page','task_occurrence','datas',dict(**active,detached_at=None,**{'s.stopped_at':None}),
        fields=['id'],page=1,pageSize=1,relations=[dict(table='feishu_admin.task_series',alias='s',type='inner',localField='series_id',
               foreignField='id',fields=[dict(field='id',**{'as':'series'})])]),
    check('independent',b('series.datas.length',cmp(0)),invalid)
],fields=dict(schedule_version=p('task.schedule_version',inc()),schedule_kind=p('body.schedule.kind'),timezone=p('body.schedule.timezone'),
       **{k:raw_schedule(k)for k in ('start_date','start_at','due_date','due_at')}),after=[
    call('cancel','command_cancel_task_reminders',dict(task_id=pk,at=when)),
    read('updated','task_item',item_fields,dict(id=pk,tenant_id=owner)),exists('updated'),
    call('recipients','command_effective_assignments',dict(task_id=pk)),
    loop('reminders',b('recipients.result.rows'),'command_remind',dict(task=b('updated.data'),assignee=t('iteration.item'),at=when),100,'record')
])

# Resolve retained assignments from the current visible task. Contacts
# eligibility is required for additions, not for keeping a prior grant.
internal_identity=obj(dict(tenant_id=ident,member_id=ident))
fragment('command_identity',obj(dict(target=identity,existing=array(any_object,1000))),internal_identity,[
    call('known','command_select_person',dict(people=p('existing',proc('array_filter',dict(properties=dict(
          kind=dict(const='assignee'),account_status=dict(const='active'),
          tenant_public_id=dict(const=p('target.tenant_id')),member_public_id=dict(const=p('target.member_id')))))))),
    branch('retained',b('known.result.person','not_null'),None,'eligible'),
    call('eligible','task_assignee',dict(target=p('target')))
],responses=dict(retained_yes=dict(tenant_id=b('known.result.person.tenant_id'),member_id=b('known.result.person.member_id')),
                 eligible=dict(tenant_id=b('eligible.result.tenant_id'),member_id=b('eligible.result.member_id'))))
selected_members=b('resolve.results',proc('array_unique',dict(keyPointers=['/tenant_id','/member_id'])))
target_user=dict(assignee_member_id=p('user.member_id'),assignee_tenant_id=p('user.tenant_id'))
fragment('command_assign',obj(dict(user=internal_identity,task=any_object,at=timestamp)),saved,[
   read('current','task_assignment','id revoked_at',dict(**active,**target_user),'update'),
   branch('exists',b('current.data','not_null'),'disabled','uuid'),
   branch('disabled',b('current.data.revoked_at','not_null'),'restore',None),
   change('restore','task_assignment',dict(**active,**target_user,id=b('current.data.id')),dict(revoked_at=None,completed_at=None,updated_at=when)),
   dict(one('restore'),nextBlock='notice'),
   random(),create('add','task_assignment',dict(public_id=current,**active,**target_user)),
   step('notice','randomId',dict(format='uuid'),'value'),
   step('event','randomId',dict(format='uuid'),'value'),
   create('notify','task_notification',dict(public_id=b('notice.value'),**active,recipient_tenant_id=p('user.tenant_id'),
          recipient_member_id=p('user.member_id'),event_key=b('event.value'),kind='assignment',state='pending'))
],done)
fragment('command_unassign',obj(dict(user=any_object,task=any_object,at=timestamp,selected=array(internal_identity))),saved,[
    branch('drop',p('selected',proc('array_filter',dict(properties=dict(member_id=dict(const=p('user.assignee_member_id')),
        tenant_id=dict(const=p('user.assignee_tenant_id'))))),'canonical_json',cmp('[]')),'remove',None),
    change('remove','task_assignment',dict(**active,id=p('user.id'),revoked_at=None),dict(revoked_at=when,updated_at=when)),one('remove'),
    change('cancel','task_reminder',dict(**active,recipient_tenant_id=p('user.assignee_tenant_id'),
               recipient_member_id=p('user.assignee_member_id'),state='pending'),dict(state='cancelled',updated_at=when))
],done)
write('assignmentSet',[
   db('assigned','list','task_assignment','datas',dict(**active,revoked_at=None),fields='id assignee_tenant_id assignee_member_id'.split(),limit=101),
   loop('remove',b('assigned.datas'),'command_unassign',dict(user=t('iteration.item'),task=p('task'),at=when,selected=p('selected')),100,'set'),
   loop('set',p('selected'),'command_assign',dict(user=t('iteration.item'),task=p('task'),at=when),100,'mode'),
   db('mode','update','task_item','affected',task_where,fields=dict(completion_mode=p('body.completion_mode'))),
   read('updated','task_item',item_fields,task_where),exists('updated'),
   call('aggregate','command_recompute_locked',dict(task=b('updated.data'),actor=actor,at=when)),
   branch('completed',b('aggregate.result.completed'),'record','write')
],params=dict(selected=(array(internal_identity),selected_members)),fields={},before=[
   dbfn('existing','read_task_participant_facts','tenant_id tenant_public_id member_id member_public_id display_name account_status kind',[op_id],1000),
   loop('resolve',p('body.assignees',proc('array_unique',dict(keyPointers=['/tenant_id','/member_id']))),
       'command_identity',dict(target=t('iteration.item'),existing=b('existing.datas')),100,'change')
])


# A typed activity projection deliberately excludes raw change payloads,
# internal member IDs, and security audit data.
activity_kind=dict(enum=['task','list'])
activity_item=obj(dict(row=any_object,resource=uuid,kind=activity_kind,search=dict(type=['string','null'])))
event_projection=dict(id=p('row.public_id'),action=p('row.action'),summary=p('row.action'),
     actor=dict(tenant_id=p('row.actor_tenant_public_id'),member_id=p('row.actor_member_public_id')),
     occurred_at=p('row.created_at'))
event_key=dict(id=p('row.id'),at=p('row.created_at'))
fragment('activity_item',activity_item,candidate_out,[
   branch('searching',p('search','not_null'),'match','task'),
   branch('match',p('row.action',proc('text_match',dict(query=p('search'),mode='contains'))),'task',None),
   branch('task',p('kind',cmp('task')),None,None)
],responses=dict(match_no=skip,task_yes=dict(value=dict(**event_key,value=dict(**event_projection,task_id=p('resource')))),
                 task_no=dict(value=dict(**event_key,value=event_projection))),transaction=None)
activity_rows=obj(dict(rows=array(any_object,1000)))
activity_parameters=obj(dict(resource=uuid,kind=activity_kind,search=dict(type=['string','null'])))
fragment('activity_rows',activity_parameters,activity_rows,[
   dbfn('events','read_task_activity_facts','id public_id action actor_tenant_public_id actor_member_public_id created_at',
        [p('kind'),p('resource')],1000),
   check('budget',b('events.datas.length',cmp(1000,'lt')),validation),
   loop('projection',b('events.datas'),'activity_item',dict(kind=p('kind'),resource=p('resource'),row=t('iteration.item'),
        search=p('search')),1000,None)
],dict(rows=clean('projection','object')))
for kind in ('task','list'):
    fragment('activity_source_'+kind,obj(dict(resource=uuid,search=dict(type=['string','null']))),activity_rows,[
       call('visibility',kind+'_visibility',{kind+'_id':p('resource')}),
       branch('visible',b('visibility.result.can_read'),'access',None),
       call('access',kind+'_access',{kind+'_id':p('resource')}),
       call('rows','activity_rows',dict(kind=kind,resource=p('resource'),search=p('search')))
    ],responses=dict(visible_no=dict(rows=[]),rows=dict(rows=b('rows.result.rows'))))
activity_sort=ordering(('at','datetime','desc'),id_desc)
command('taskHistory',[
    call('session','session'),call('access','task_access',dict(task_id=op_id)),
    call('events','activity_rows',dict(resource=op_id,kind='task',search=choice('search',None))),
    paging('taskHistory',b('events.result.rows',activity_sort))
],response=b('page.result'))
fragment('activity_join',obj(dict(groups=array(dict(type='array'),2))),activity_rows,[],
          dict(rows=p('groups','array_flatten',activity_sort)),transaction=None)
feed_args=dict(resource=t('iteration.item.public_id'),search=choice('search',None))
feed=lambda block:b(block+'.results',proc('array_map','/rows'),'array_flatten')
command('activityList',[
    call('session','session'),*catalog(),
    loop('select',b('candidates.datas'),'activity_source_task',feed_args,1000,'list_candidates'),
    *catalog('list'),loop('lists',b('list_candidates.datas'),'activity_source_list',feed_args,1000,'combine'),
    call('combine','activity_join',dict(groups=[feed('select'),feed('lists')])),
    paging('activityList',b('combine.result.rows'))
],response=b('page.result'))


participant=[branch('creator',b('row.result.can_delete'),'change','assignee'),
             check('assignee',b('row.result.facts.actor_assigned',cmp('1')),permitted)]
occurrence_where=active
rule=lambda k:p('body.rule.'+k)
series_binding=dict(frequency=rule('frequency'),interval_value=rule('interval'),timezone=p('body.rule.timezone','timezone_check'),
    end_date=p('body.rule.end_date',optional()),max_occurrences=p('body.rule.max_occurrences',optional()))
series_fields='id row_version stopped_at next_ordinal'
occurrence=b('occurrence.data.series_id')
occurrence_fields='id series_id ordinal detached_at row_version'
joined=dict(id=occurrence,tenant_id=owner)
recent=[read('series','task_series',series_fields,joined,'update'),exists('series'),
        check('latest',b('series.data.next_ordinal',cmp(b('occurrence.data.ordinal',inc()))),cas)]
open_task=check('open',p('task.state',cmp('open')),cas)
write('recurrenceSet',[
    open_task,check('due',p('task.schedule_kind',cmp('none','ne')),invalid),
    call('anchor','task_due',dict(task=dict(schedule_kind=p('task.schedule_kind'),due_at=p('task.due_at'),due_date=p('task.due_date'),timezone=p('body.rule.timezone','timezone_check')),at=when)),
    branch('bounded',present('body.rule.end_date'),'window','occurrence'),
    check('window',p('body.rule.end_date',cmp(b('anchor.result.day'),'ge')),invalid),
    read('occurrence','task_occurrence',occurrence_fields,occurrence_where,'update'),
    branch('present',b('occurrence.data','not_null'),'attached','uuid'),
    check('attached',b('occurrence.data.detached_at','not_null',cmp(False)),invalid),
    *recent,
    branch('count',present('body.rule.max_occurrences'),'enough','replace'),
    check('enough',p('body.rule.max_occurrences',cmp(b('occurrence.data.ordinal'),'ge','integer')),invalid),
    change('replace','task_series',dict(**joined,row_version=b('series.data.row_version')),
           dict(**series_binding,stopped_at=None,updated_at=when)),
    dict(one('replace'),nextBlock='write'),
    random(),create('new','task_series',dict(public_id=current,tenant_id=owner,anchor_task_id=pk,**series_binding,
            anchor_date=b('anchor.result.day'),created_at=when,updated_at=when)),
    read('created','task_series','id',dict(public_id=current,tenant_id=owner),'update'),exists('created'),
    random('occurrence_id'),create('link','task_occurrence',dict(**active,public_id=b('occurrence_id.value'),series_id=b('created.data.id'),
           ordinal='1',scheduled_date=b('anchor.result.day')))
],fields={},before=participant)
write('recurrenceStop',[
    open_task,read('occurrence','task_occurrence',occurrence_fields,dict(**occurrence_where,detached_at=None),'update'),
    exists('occurrence'),*recent,
    change('stop','task_series',dict(**joined,row_version=b('series.data.row_version'),stopped_at=None),
         dict(stopped_at=when,updated_at=when)),one('stop')
],fields={},before=participant)


# Personal reminder preferences have no task-content CAS. Serialize them
# under task access and keep other recipients' scheduled rows intact.
mode=p('body.mode')
mine=dict(**active,recipient_tenant_id=tenant,recipient_member_id=member)
fire=b('fire.result.at')
custom=dict(mode=mode,before_minutes=choice('before_minutes',None))
fragment('personal_fire',obj(dict(task=any_object,body=any_object)),obj(dict(at=timestamp)),[
    branch('before',p('body.mode',cmp('before')),'timed','default'),
    check('timed',p('task.schedule_kind',cmp('time')),invalid),
    dict(check('minutes',present('body.before_minutes'),invalid),nextBlock=None),
    check('default',absent('body.before_minutes'),invalid),
    call('standard','default_reminder_time',dict(task=p('task')))
],responses=dict(minutes=dict(at=p('task.due_at',proc('datetime_normalize',
        dict(subtractMinutes=p('body.before_minutes'),precision='microsecond')))),standard=dict(at=b('standard.result.at'))))
fragment('reminder_set_write',obj(mutation_args),reference,[
   *mut_base,change('clear','task_reminder',dict(**mine,state='pending'),dict(state='cancelled',updated_at=when)),
   branch('none',p('body.mode',cmp('none')),'none_fields','open'),
   dict(check('none_fields',absent('body.before_minutes'),invalid),nextBlock=None),
   open_task,check('deadline',p('task.schedule_kind',cmp('none','ne')),invalid),
   call('fire','personal_fire',dict(task=p('task'),body=p('body'))),
   branch('future',b('fire.result.at',cmp(when,'gt','datetime')),'known',None),
   read('known','task_reminder','id state row_version',dict(**mine,fire_at=fire,schedule_version=p('task.schedule_version')),'update'),
   branch('present',b('known.data','not_null'),'available','uuid'),
   check('available',b('known.data.state',cmp('cancelled')),cas),
   change('restore','task_reminder',dict(**mine,id=b('known.data.id'),state='cancelled'),dict(**custom,state='pending',updated_at=when)),
   dict(one('restore'),nextBlock=None),random(),
   create('add','task_reminder',dict(public_id=current,**mine,**custom,fire_at=fire,schedule_version=p('task.schedule_version'),state='pending'))
],dict(id=p('task.public_id'),version=p('task.row_version',as_number)))
command('reminderSet',[
   call('row','task_access',dict(task_id=op_id)),begin('reminderSet',op_id,b('row.result.tenant_id')),
   branch('replay',b('receipt.result.replayed'),None,'clock'),clock(),
   call('change','reminder_set_write',dict(task=b('row.result.task'),body=p('body'),at=stamp),scope(op_id)),
   finish(b('change.result'))
],responses=dict(replay_yes=dict(id=prior,version=b('receipt.result.result.version'),replayed=True),
          finish=dict(id=b('change.result.id'),version=b('change.result.version'),replayed=False)))


# Starting at completion alone can emit the current occurrence a second
# time when a future task is finished early. Seek the later calendar point,
# then drop the current occurrence before the strict instant comparison.
today=p('at',proc('datetime_normalize',dict(format='local_date',timeZone=p('series.timezone'))))
date_type='string'
window=load('repeat_window')['inputSchema']
window_args=dict(anchor=b('anchor.result.anchor'),series=p('series'))
cal_days=p('task.due_at',proc('datetime_normalize',dict(format='local_date',timeZone=p('series.timezone'))))
def future_window(name,after):
    return dict(page=dict(items=b(name+'.result.page.items',proc('array_filter',{'not':dict(properties=dict(date=dict(const=after)))})),
                     exhausted=b(name+'.result.page.exhausted')))


fragment('command_repeat_window',window,any_object,[
   call('anchor','repeat_anchor',dict(series=p('series'),anchor_task=p('anchor_task'))),
   branch('date',p('task.schedule_kind',cmp('date')),'early_day','early_time'),
   branch('early_day',p('task.due_date',cmp(today,'ge')),'due_date','today'),
   branch('early_time',p('task.due_at',cmp(when,'ge','datetime')),'due_at','now'),
   *[call(k,'repeat_expand',{**window_args,'from':v},nextBlock=None)for k,v in
      [('due_date',p('task.due_date')),('today',today),('due_at',p('task.due_at')),('now',when)]]
],responses={k:future_window(k,p('task.due_date') if k in ('due_date','today') else cal_days)
   for k in ['due_date','today','due_at','now']},transaction=None)


fragment('command_rule_view',obj(dict(rows=array(any_object,1))),obj(dict(fields=any_object)),[
   branch('visible',p('rows.length',cmp(1)),'last',None),
   branch('last',p('rows[0].end_date','not_null'),'both','count'),
   branch('both',p('rows[0].max_occurrences','not_null'),None,None),
   branch('count',p('rows[0].max_occurrences','not_null'),None,None)
],responses=dict(visible_no=dict(fields={}),**{
 k:dict(fields=dict(recurrence=dict(frequency=p('rows[0].frequency'),interval=p('rows[0].interval_value',as_number),
      timezone=p('rows[0].timezone'),**(dict(end_date=p('rows[0].end_date'))if end else {}),
      **(dict(max_occurrences=p('rows[0].max_occurrences',as_number))if count else {}))))
 for k,end,count in [('both_yes',True,True),('both_no',True,False),('count_yes',False,True),('count_no',False,False)]}),
 transaction=None)
fragment('command_notice_view',obj(dict(row=nullable_object)),obj(dict(fields=any_object)),[
   branch('visible',p('row','not_null'),'before',None),
   branch('before',p('row.mode',cmp('before')),None,None)
],responses=dict(visible_no=dict(fields={}),before_yes=dict(fields=dict(reminder=dict(mode='before',
        before_minutes=p('row.before_minutes',as_number),fire_at=p('row.fire_at')))),
        before_no=dict(fields=dict(reminder=dict(mode=p('row.mode'),fire_at=p('row.fire_at'))))),transaction=None)
fragment('command_schedule_detail',obj(dict(task=any_object)),any_object,[
   db('rule','page','task_occurrence','datas',dict(**active,detached_at=None,**{'s.stopped_at':None}),
       fields=['id'],page=1,pageSize=1,relations=[dict(type='inner',table='feishu_admin.task_series',alias='s',
       localField='series_id',foreignField='id',fields=[dict(field=k,**{'as':k})
       for k in 'frequency interval_value timezone end_date max_occurrences'.split()])]),
   read('notice','task_reminder','mode before_minutes fire_at',dict(**mine,schedule_version=p('task.schedule_version'),state='pending')),
   call('recurrence','command_rule_view',dict(rows=b('rule.datas'))),call('personal','command_notice_view',dict(row=b('notice.data'))),
],dict(rule=b('recurrence.result.fields'),reminder=b('personal.result.fields')))


cycle='DEPENDENCY_CYCLE'
stale='PREVIEW_STALE'
schedule_conflict='SCHEDULE_CONFLICT'
list_uuid=p('body.list_id')
edge_uuid=p('body.dependency_id')
preview_uuid=p('body.preview_id')
list_pk=p('access.id')
access=b('access.result')
owner_list=dict(tenant_id=owner,list_id=list_pk)
list_schema=load('list_access')['resultSchema']
edge_schema=definition('Dependency')
def list_scope(list_id):
    return dict(fragmentUuid='tasks__list_subject',params=dict(list_id=list_id,subject='owner'))


def writable_list(list_id):
    return [call('access','list_access',dict(list_id=list_id)),check('editor',b('access.result.can_edit'),permitted)]


def advance(action):
    return call('advance','list_advance',dict(access=p('access'),action=action,at=when,acl=False))


def route(kind,public_id):
    return dbfn('route','read_task_schedule_target','list_public_id',[kind,public_id])


def edge_result(k):
    row=lambda f:b(k+'.data.'+f)
    return dict(id=row('public_id'),list_id=list_uuid,predecessor_id=p('body.predecessor_id'),
                successor_id=p('body.successor_id'),lag_days=b(k+'.data.lag_days',as_number),version=b(k+'.data.row_version',as_number))


# Validate the complete list DAG while list_access holds the owner partition.
fragment('dependency_validate',obj(dict(edges=array(any_object,1001))),obj(dict(graph=any_object)),[],
         dict(graph=t('params','graph_check')),transaction=None)
edge_keys=dict(predecessor_id=p('first'),successor_id=p('second'))
edge_conditions=dict(**owner_list,**edge_keys)
edge_args=dict(access=list_schema,first=ident,second=ident,body=any_object)
has_list=check('scope',p('access.tenant_id',cmp(owner)),permitted)
edge_columns='public_id row_version lag_days'
fragment('dependency_write',obj(dict(**edge_args,at=timestamp)),edge_schema,[
    has_list,
    read('a','task_list_item','id',dict(**owner_list,task_id=p('first')),'update'),exists('a'),
    read('b','task_list_item','id',dict(**owner_list,task_id=p('second')),'update'),exists('b'),
    read('prior','task_dependency',edge_columns,edge_conditions,'update'),
    branch('known',b('prior.data','not_null'),'lag','links'),
    dict(check('lag',b('prior.data.lag_days',cmp(choice('lag_days',0),'eq','integer')),schedule_conflict),nextBlock=None),
    db('links','list','task_dependency','datas',owner_list,fields=['predecessor_id','successor_id'],limit=1000),
    check('bounded',b('links.datas.length',cmp(1000,'lt')),validation),
    call('dependency','command_concat',dict(items=[b('links.datas'),[edge_keys]])),
    call('verify','dependency_validate',dict(edges=b('dependency.result.items',proc('array_map',dict(fields={
           'from':dict(pointer='/predecessor_id'),'to':dict(pointer='/successor_id')}))))),
    check('acyclic',b('verify.result.graph.acyclic'),cycle),
    random(),create('edge','task_dependency',dict(public_id=current,**edge_conditions,lag_days=choice('lag_days',0))),
    advance('dependencyAdd'),read('saved','task_dependency',edge_columns,edge_conditions),exists('saved')
],responses=dict(lag=edge_result('prior'),saved_present=edge_result('saved')))
fragment('command_concat',obj(dict(items=dict(type='array',items=dict(type='array'),maxItems=2))),obj(dict(items=array(any_object,1000))),
          [],dict(items=p('items','array_flatten')),transaction=None)
fragment('dependency_present',obj(dict(**edge_args,public_id=uuid)),edge_schema,[
    has_list,read('current','task_dependency',edge_columns,dict(**edge_conditions,public_id=p('public_id'))),exists('current')
],edge_result('current'))
edge_input=dict(access=access,body=p('body'),first=b('first.result.id'),second=b('second.result.id'))
command('dependencyAdd',[
    *writable_list(list_uuid),
    check('distinct',p('body.predecessor_id',cmp(p('body.successor_id'),'ne')),cycle),
    *[node for k,col in [('first','predecessor_id'),('second','successor_id')]for node in (
       call(k,'task_access',dict(task_id=p('body.'+col))),
       check(k+'_owner',b(k+'.result.tenant_id',cmp(b('access.result.tenant_id'))),mismatch),
       check(k+'_editor',b(k+'.result.can_edit'),permitted))],
    begin('dependencyAdd',list_uuid,b('access.result.tenant_id')),
    branch('replay',b('receipt.result.replayed'),'prior','version'),
    call('prior','dependency_present',dict(**edge_input,public_id=prior),list_scope(list_uuid),nextBlock=None),
    expected('access'),clock(),
    call('apply','dependency_write',dict(**edge_input,at=stamp),list_scope(list_uuid)),
    finish(dict(id=b('apply.result.id'),version=b('apply.result.version')))
],responses=dict(prior=b('prior.result'),finish=b('apply.result')))
fragment('dependency_remove_write',obj(dict(access=list_schema,body=any_object,at=timestamp,if_match=quoted)),reference,[
    has_list,
    read('edge','task_dependency','id row_version',dict(**owner_list,public_id=edge_uuid),'update'),exists('edge'),
    check('version',p('if_match',cmp(dict(template='"{{blocks.edge.outputs.data.row_version}}"'))),cas),
    db('remove','delete','task_dependency','affected',dict(**owner_list,id=b('edge.data.id'),row_version=b('edge.data.row_version'))),
    one('remove'),advance('dependencyRemove')
],b('advance.result'))
fragment('dependency_route',obj(dict(public_id=uuid,key=key)),obj(dict(list_id=uuid)),[
   route('dependency',p('public_id')),branch('present',b('route.data','not_null'),None,'receipt'),
   read('receipt','task_idempotency','result_ref expires_at',dict(actor_member_id=member,actor_tenant_id=tenant,
           operation_id='dependencyRemove',target_key=p('public_id'),request_key=p('key'))),exists('receipt'),
   clock(),check('valid',b('receipt.data.expires_at',cmp(stamp,'gt','datetime'))),
   merge('record',[b('receipt.data.result_ref','json_parse',proc('schema_check',reference))])
],responses=dict(present_yes=dict(list_id=b('route.data.list_public_id')),record=dict(list_id=b('record.result.id'))))


routed_list=b('resolve.result.list_id')
command('dependencyRemove',[
   call('session','session'),call('resolve','dependency_route',dict(public_id=edge_uuid,key=p('key'))),
   *writable_list(routed_list),begin('dependencyRemove',edge_uuid,b('access.result.tenant_id')),
   branch('replay',b('receipt.result.replayed'),None,'clock'),clock(),
   call('remove','dependency_remove_write',dict(access=access,body=p('body'),at=stamp,if_match=p('if_match')),list_scope(routed_list)),
   finish(b('remove.result'))
],responses=dict(replay_yes=dict(id=edge_uuid,version=b('receipt.result.result.version'),replayed=True),
                finish=dict(id=edge_uuid,version=b('remove.result.version'),replayed=False)))


def relation(alias,field):
    return dict(type='inner',table='feishu_admin.task_item',alias=alias,localField=field,foreignField='id',
            fields=[dict(field='public_id',**{'as':alias+'_uuid'})])


graph_summary=obj(dict(tasks=array(any_object,1000),edges=array(any_object,1000)))
fragment('schedule_graph',obj(dict(access=list_schema)),graph_summary,[
    has_list,
    db('tasks','page','task_list_item','datas',dict(**owner_list,**{'item.deleted_at':None}),fields=['task_id'],
       orderBy=[dict(fieldName='task_id',direction='ASC')],page=1,pageSize=1001,relations=[relation('item','task_id')]),
    check('tasks_bounded',b('tasks.datas.length',cmp(1000,'le')),validation),
    db('edges','page','task_dependency','datas',dict(**owner_list,**{'pred.deleted_at':None,'succ.deleted_at':None}),
       fields=['id','lag_days'],orderBy=[dict(fieldName='id',direction='ASC')],page=1,pageSize=1001,
       relations=[relation('pred','predecessor_id'),relation('succ','successor_id')]),
    check('edges_bounded',b('edges.datas.length',cmp(1000,'le')),validation)
],dict(tasks=b('tasks.datas'),edges=b('edges.datas',proc('array_map',dict(fields={
        'from':dict(pointer='/pred_uuid'),'to':dict(pointer='/succ_uuid'),'lag_days':dict(pointer='/lag_days')})))))
vertex=obj(dict(id=uuid,version=version,schedule=schedule))
fragment('schedule_vertex',obj(dict(id=uuid,owner=ident)),vertex,[
    call('access','task_access',dict(task_id=p('id'))),
    check('editor',b('access.result.can_edit'),missing),
    check('same_owner',b('access.result.tenant_id',cmp(p('owner'))),mismatch),
    call('shape','command_schedule_view',dict(task=b('access.result.task')))
],dict(id=p('id'),version=b('access.result.row_version',as_number),schedule=b('shape.result.schedule')))
calculation=obj(dict(nodes=array(vertex,1000),edges=array(any_object,1000),target=uuid,schedule=schedule,
                     mode=dict(enum=['free','fixed','avoid_overlap'])))
fragment('schedule_compute',calculation,obj(dict(status=dict(enum=['ok','cycle','conflict']),
          changes=array(definition('ScheduleChange')),critical=array(uuid,1000))),[],t('params','schedule_calculate'),transaction=None)
snapshot_schema=obj(dict(changes=array(definition('ScheduleChange')),snapshot=digest))
digest_schema=obj(dict(hash=digest))
fragment('command_hash',obj(dict(value=any_object)),digest_schema,[],dict(hash=hashed('params.value')),transaction=None)
computed=dict(nodes=b('vertices.results'),edges=b('graph.result.edges'),target=op_id,schedule=p('body.schedule'),mode=p('body.mode'))
fragment('schedule_snapshot',obj(dict(access=list_schema,body=any_object)),snapshot_schema,[
   call('validate','command_schedule',dict(schedule=p('body.schedule'))),
   call('graph','schedule_graph',dict(access=p('access')),list_scope(list_uuid)),
   check('membership',b('graph.result.tasks',proc('array_filter',dict(properties=dict(item_uuid=dict(const=op_id)))),
                      'canonical_json',cmp('[]','ne')),missing),
   loop('vertices',b('graph.result.tasks'),'schedule_vertex',dict(id=t('iteration.item.item_uuid'),owner=p('access.tenant_id')),1000,'compute'),
   call('compute','schedule_compute',computed),
   check('cycle',b('compute.result.status',cmp('cycle','ne')),cycle),
   check('conflict',b('compute.result.status',cmp('ok')),schedule_conflict),
   call('snapshot','command_hash',dict(value=dict(inputs=computed,changes=b('compute.result.changes'),list_id=list_uuid,
         list_version=p('access.row_version'),acl_version=p('access.acl_version'),actor=actor)))
],dict(changes=b('compute.result.changes'),snapshot=b('snapshot.result.hash')))
preview_fields='id public_id mode changes digest expires_at applied_at row_version'
preview_scope=dict(**owner_list,actor_tenant_id=tenant,actor_member_id=member)
fragment('schedule_save',obj(dict(access=list_schema,body=any_object,at=timestamp,proposal=snapshot_schema)),definition('Preview'),[
   has_list,random(),
   create('save','task_schedule_preview',dict(**preview_scope,public_id=current,mode=p('body.mode'),
          changes=dict(command=p('body'),changes=p('proposal.changes')),
          digest=p('proposal.snapshot'),expires_at=p('at',proc('datetime_normalize',dict(offsetSeconds=300,precision='microsecond'))))),
   read('saved','task_schedule_preview',preview_fields,dict(**preview_scope,public_id=current)),exists('saved',stale)
],dict(id=current,changes=b('saved.data.changes.changes'),digest=b('saved.data.digest'),expires_at=b('saved.data.expires_at')))
fragment('schedule_load',obj(dict(access=list_schema,id=uuid,at=timestamp)),obj(dict(row=any_object)),[
   has_list,
   read('preview','task_schedule_preview',preview_fields,dict(**preview_scope,public_id=p('id')),'update'),exists('preview',stale),
   check('pending',b('preview.data.applied_at','not_null',cmp(False)),stale),
   check('expires',b('preview.data.expires_at',cmp(when,'gt','datetime')),stale)
],dict(row=b('preview.data')))


def confirm_preview(operation,id,public,token=None):
    reloaded=b('load.result.row.changes.command')
    return [call('load','schedule_load',dict(access=access,id=id,at=stamp),list_scope(public)),
            *([check('expected',p('if_match',cmp(dict(template='"{{blocks.load.outputs.result.row.row_version}}"'))),stale),
               check('digest',b('load.result.row.digest',cmp(token)),stale)]if token else []),
            call('recompute','schedule_snapshot',dict(access=access,body=reloaded)),
            check('unchanged',b('recompute.result.snapshot',cmp(b('load.result.row.digest'))),stale),
            check('identical',b('recompute.result.changes','canonical_json',cmp(b('load.result.row.changes.changes','canonical_json'))),stale)]


command('schedulePreview',[
   *writable_list(list_uuid),begin('schedulePreview',list_uuid,b('access.result.tenant_id')),clock(),
   branch('replay',b('receipt.result.replayed'),'load','version'),
   expected('access'),call('plan','schedule_snapshot',dict(access=access,body=p('body'))),
   call('preview','schedule_save',dict(access=access,body=p('body'),at=stamp,proposal=b('plan.result')),list_scope(list_uuid)),
   dict(finish(dict(id=b('preview.result.id'),version=1)),nextBlock=None),
   *confirm_preview('schedulePreview',prior,list_uuid)
],responses=dict(finish={k:b('preview.result.'+k) for k in ('id','digest','changes','expires_at')},identical=dict(id=prior,digest=b('load.result.row.digest'),
    changes=b('recompute.result.changes'),expires_at=b('load.result.row.expires_at'))))
preview_list=b('route.data.list_public_id')
fragment('schedule_apply_item',obj(dict(change=definition('ScheduleChange'),at=timestamp)),reference,[
    call('lock','task_access',dict(task_id=p('change.task_id'))),
    check('allowed',b('lock.result.can_edit'),missing),
    check('fresh',b('lock.result.row_version',cmp(p('change.version'),'eq','integer')),stale),
    call('change','schedule_update_write',dict(task=b('lock.result.task'),body=dict(schedule=p('change.after')),at=when),
        scope(p('change.task_id')))
],b('change.result'))
fragment('schedule_commit',obj(dict(access=list_schema,at=timestamp,preview=any_object)),reference,[
    has_list,change('claim','task_schedule_preview',dict(**preview_scope,id=p('preview.id'),row_version=p('preview.row_version'),
            applied_at=None),dict(applied_at=when,updated_at=when)),one('claim',stale),advance('scheduleApply')
],b('advance.result'))
command('scheduleApply',[
   call('session','session'),route('preview',preview_uuid),exists('route',stale),*writable_list(preview_list),
   begin('scheduleApply',preview_uuid,b('access.result.tenant_id')),branch('replay',b('receipt.result.replayed'),None,'clock'),
   clock(),*confirm_preview('scheduleApply',preview_uuid,preview_list,p('body.digest')),
   loop('write',b('recompute.result.changes'),'schedule_apply_item',dict(change=t('iteration.item'),at=stamp),100,'current'),
   clock('current'),check('in_time',b('load.result.row.expires_at',cmp(b('current.data.at'),'gt','datetime')),stale),
   call('commit','schedule_commit',dict(access=access,at=b('current.data.at'),preview=b('load.result.row')),list_scope(preview_list)),
   finish(dict(id=preview_uuid,version=b('commit.result.version')))
],responses=dict(replay_yes=dict(id=prior,version=b('receipt.result.result.version'),replayed=True),
          finish=dict(id=preview_uuid,version=b('commit.result.version'),replayed=False)))


fragment('command_visible_fields',obj(dict(task_id=uuid,list_ids=array(uuid))),obj(dict(extra=any_object)),[
    branch('mounted',p('list_ids.length',cmp(0,'gt')),'visible',None),
    call('visible','visible_fields',dict(task_id=public,list_ids=p('list_ids'))),
    branch('populated',b('visible.result.fields.length',cmp(0,'gt')),None,None)
],responses=dict(mounted_no=dict(extra={}),populated_no=dict(extra={}),populated_yes=dict(extra=dict(fields=b('visible.result.fields')))))

